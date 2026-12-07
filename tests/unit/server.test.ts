import { request } from 'node:http'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEventServer,
  MAX_BODY_BYTES,
  TCP_MAX_CONNECTIONS,
  type EventServer
} from '../../src/main/server'
import type { IngestEvent, ServerStatus } from '../../src/shared/types'

const TOKEN = 'a1'.repeat(32)
const VERSION = '9.8.7'
const NOW = 1_764_806_400_000
/** The smallest body that passes validation. */
const VALID = '{"hook_event_name":"Stop","session_id":"s-1"}'
const VALID_EVENT: IngestEvent = {
  kind: 'Stop',
  name: 'Stop',
  sessionId: 's-1',
  project: '',
  receivedAt: NOW
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
  json: () => unknown
}

interface SendOptions {
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: string | Buffer
  /** Override the Host header (defaults to 127.0.0.1:<port>). */
  host?: string
}

/** Raw node:http client so tests control Host/Origin and survive early server responses. */
function send(port: number, options: SendOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path ?? '/health',
      headers: {
        Host: options.host ?? `127.0.0.1:${port}`,
        ...(options.body !== undefined && !options.headers?.['Transfer-Encoding']
          ? { 'Content-Length': String(Buffer.byteLength(options.body)) }
          : {}),
        ...options.headers
      },
      agent: false
    })
    let settled = false
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        settled = true
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          json: () => JSON.parse(body)
        })
      })
    })
    // Writing a too-large body may fail with EPIPE/ECONNRESET after the server has answered.
    req.on('error', (error) => {
      if (!settled) setTimeout(() => !settled && reject(error), 200)
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function postEvent(
  port: number,
  body: string | Buffer,
  headers: Record<string, string> = {}
): Promise<Reply> {
  return send(port, {
    method: 'POST',
    path: '/events',
    headers: { 'Content-Type': 'application/json', 'X-Pixel-Office-Token': TOKEN, ...headers },
    body
  })
}

const servers: EventServer[] = []

async function startServer(
  onEvent: (event: IngestEvent) => void = () => {},
  port = 0
): Promise<{ server: EventServer; status: ServerStatus; port: number }> {
  const server = createEventServer({
    port,
    token: TOKEN,
    version: VERSION,
    onEvent,
    now: () => NOW
  })
  servers.push(server)
  const status = await server.start()
  return { server, status, port: status.tcp.port }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
})

describe('event server lifecycle', () => {
  it('listens on 127.0.0.1 and reports the actual ephemeral port', async () => {
    const { status } = await startServer()
    expect(status.state).toBe('listening')
    expect(status.socket).toBeUndefined()
    if (status.tcp.state !== 'listening') return
    expect(status.tcp.host).toBe('127.0.0.1')
    expect(status.tcp.port).toBeGreaterThan(0)
  })

  it('resolves an EADDRINUSE error status when the port is taken', async () => {
    const first = await startServer()
    const second = createEventServer({
      port: first.port,
      token: TOKEN,
      version: VERSION,
      onEvent: () => {}
    })
    servers.push(second)
    const status = await second.start()
    expect(status).toEqual({
      state: 'error',
      tcp: {
        state: 'error',
        code: 'EADDRINUSE',
        port: first.port,
        message: `port ${first.port} in use`
      }
    })
    // The first server is unaffected.
    expect((await send(first.port)).status).toBe(200)
  })

  it('resolves an error status for an invalid port instead of throwing', async () => {
    const server = createEventServer({
      port: 70000,
      token: TOKEN,
      version: VERSION,
      onEvent: () => {}
    })
    servers.push(server)
    const status = await server.start()
    expect(status.state).toBe('error')
  })

  it('stop() is safe on a server that never started', async () => {
    const server = createEventServer({ port: 0, token: TOKEN, version: VERSION, onEvent: () => {} })
    await expect(server.stop()).resolves.toBeUndefined()
  })
})

describe('GET /health', () => {
  it('returns 200 with app name and version, no token needed', async () => {
    const { port } = await startServer()
    const reply = await send(port)
    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toMatch(/^application\/json/)
    expect(reply.json()).toEqual({ ok: true, app: 'pixel-office', version: VERSION })
  })

  it('accepts localhost:<port> as Host and ignores a query string', async () => {
    const { port } = await startServer()
    const reply = await send(port, { host: `localhost:${port}`, path: '/health?probe=1' })
    expect(reply.status).toBe(200)
  })

  it('rejects a foreign Host header with 403 (DNS rebinding)', async () => {
    const { port } = await startServer()
    for (const host of [
      'evil.example',
      `evil.example:${port}`,
      '127.0.0.1',
      `127.0.0.1:${port + 1}`
    ]) {
      const reply = await send(port, { host })
      expect(reply.status, host).toBe(403)
    }
  })

  it('returns 405 with Allow: GET for other methods', async () => {
    const { port } = await startServer()
    const reply = await send(port, { method: 'POST', body: '{}' })
    expect(reply.status).toBe(405)
    expect(reply.headers['allow']).toBe('GET')
  })
})

describe('POST /events', () => {
  it('returns 202 and hands only the validated IngestEvent to onEvent, exactly once', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const event = {
      hook_event_name: 'PreToolUse',
      session_id: 's-1',
      cwd: '/work/acme',
      tool_name: 'Bash',
      tool_use_id: 'toolu_1',
      tool_input: { command: 'npm test --secret-flag' },
      prompt: 'secret prompt',
      nested: { n: [1, 2] }
    }
    const reply = await postEvent(port, JSON.stringify(event))
    expect(reply.status).toBe(202)
    expect(reply.json()).toEqual({ accepted: true })
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent.mock.calls[0]![0]).toStrictEqual({
      kind: 'PreToolUse',
      name: 'PreToolUse',
      sessionId: 's-1',
      project: 'acme',
      tool: 'Bash',
      toolUseId: 'toolu_1',
      target: 'npm test',
      receivedAt: NOW
    })
  })

  it('accepts an unknown event name as kind "unknown" (forward compatible)', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const reply = await postEvent(port, '{"hook_event_name":"Future","session_id":"s","x":1}')
    expect(reply.status).toBe(202)
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      kind: 'unknown',
      name: 'Future',
      sessionId: 's',
      project: '',
      receivedAt: NOW
    })
  })

  it('stamps receivedAt with Date.now() by default and ignores a client value', async () => {
    const onEvent = vi.fn()
    const server = createEventServer({ port: 0, token: TOKEN, version: VERSION, onEvent })
    servers.push(server)
    const port = (await server.start()).tcp.port
    const before = Date.now()
    await postEvent(port, '{"hook_event_name":"Stop","session_id":"s","receivedAt":0}')
    const { receivedAt } = onEvent.mock.calls[0]![0] as IngestEvent
    expect(receivedAt).toBeGreaterThanOrEqual(before)
    expect(receivedAt).toBeLessThanOrEqual(Date.now())
  })

  it('accepts any content type and a body exactly at the 256 KB limit', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const prefix = '{"hook_event_name":"Stop","session_id":"s","pad":"'
    const suffix = '"}'
    const body = prefix + 'x'.repeat(MAX_BODY_BYTES - prefix.length - suffix.length) + suffix
    expect(Buffer.byteLength(body)).toBe(MAX_BODY_BYTES)
    const reply = await postEvent(port, body, { 'Content-Type': 'text/plain' })
    expect(reply.status).toBe(202)
    expect(onEvent).toHaveBeenCalledTimes(1)
  })

  it('returns 401 for a missing, wrong, or wrong-length token', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const cases: Record<string, string>[] = [
      {},
      { 'X-Pixel-Office-Token': 'b2'.repeat(32) },
      { 'X-Pixel-Office-Token': 'short' },
      { 'X-Pixel-Office-Token': TOKEN + '00' }
    ]
    for (const headers of cases) {
      const reply = await send(port, {
        method: 'POST',
        path: '/events',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: '{"a":1}'
      })
      expect(reply.status).toBe(401)
    }
    expect(onEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['invalid JSON', '{not json'],
    ['empty body', ''],
    ['array', '[1,2]'],
    ['null', 'null'],
    ['number', '42'],
    ['string', '"hello"'],
    ['boolean', 'true'],
    ['a missing session_id', '{"hook_event_name":"Stop"}'],
    ['a non-string session_id', '{"hook_event_name":"Stop","session_id":7}'],
    ['a missing hook_event_name', '{"session_id":"s"}'],
    [
      '33 levels of nesting',
      `{"hook_event_name":"Stop","session_id":"s","d":${'['.repeat(32)}${']'.repeat(32)}}`
    ],
    ['~100k levels of nesting', `{"d":${'['.repeat(100_000)}${']'.repeat(100_000)}}`]
  ])('returns 400 for %s', async (_label, body) => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const reply = await postEvent(port, body)
    expect(reply.status).toBe(400)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns 413 for a body over 256 KB (streamed, no Content-Length)', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const body = `{"pad":"${'x'.repeat(MAX_BODY_BYTES)}"}`
    // Chunked transfer: the server must count bytes while streaming.
    const reply = await postEvent(port, body, { 'Transfer-Encoding': 'chunked' })
    expect(reply.status).toBe(413)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns 413 early for a declared Content-Length over 256 KB', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const body = Buffer.alloc(4 * 1024 * 1024, 0x20)
    const reply = await postEvent(port, body)
    expect(reply.status).toBe(413)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('cuts off a huge body without storing it and keeps serving', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    // Beyond the linger budget the socket is dropped; the client sees 413 or a reset.
    const outcome = await postEvent(port, Buffer.alloc(32 * 1024 * 1024, 0x20)).then(
      (reply) => reply.status,
      (error: NodeJS.ErrnoException) => error.code
    )
    expect([413, 'ECONNRESET', 'EPIPE']).toContain(outcome)
    expect(onEvent).not.toHaveBeenCalled()
    expect((await send(port)).status).toBe(200)
  })

  it.each([
    ['a web origin', 'https://evil.example'],
    ['the opaque "null" origin', 'null'],
    ['a loopback origin', 'http://127.0.0.1:5173'],
    ['an empty origin', '']
  ])('returns 403 for %s in the Origin header', async (_label, origin) => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const reply = await postEvent(port, '{"a":1}', { Origin: origin })
    expect(reply.status).toBe(403)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['GET /health', 'GET', '/health'],
    ['an unknown path', 'GET', '/nope'],
    ['a wrong method', 'GET', '/events'],
    ['a CORS preflight', 'OPTIONS', '/events']
  ])('returns 403 for any Origin on %s (checked before routing)', async (_label, method, path) => {
    const { port } = await startServer()
    for (const origin of ['https://evil.example', 'null', '']) {
      const reply = await send(port, { method, path, headers: { Origin: origin } })
      expect(reply.status, origin).toBe(403)
      expect(reply.headers['access-control-allow-origin']).toBeUndefined()
    }
  })

  it('returns 403 for a foreign Host header even with a valid token', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const reply = await send(port, {
      method: 'POST',
      path: '/events',
      host: `rebind.example:${port}`,
      headers: { 'X-Pixel-Office-Token': TOKEN },
      body: '{"a":1}'
    })
    expect(reply.status).toBe(403)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns 405 with Allow: POST for GET', async () => {
    const { port } = await startServer()
    const reply = await send(port, { path: '/events' })
    expect(reply.status).toBe(405)
    expect(reply.headers['allow']).toBe('POST')
  })

  it('does not crash when onEvent throws', async () => {
    const { port } = await startServer(() => {
      throw new Error('boom')
    })
    expect((await postEvent(port, VALID)).status).toBe(202)
    expect((await send(port)).status).toBe(200)
  })

  it('accepts 32 levels of nesting (the limit)', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const body = `{"hook_event_name":"Stop","session_id":"s","d":${'['.repeat(31)}${']'.repeat(31)}}`
    expect((await postEvent(port, body)).status).toBe(202)
    expect(onEvent).toHaveBeenCalledOnce()
  })

  it('does not echo input in 400 responses', async () => {
    const { port } = await startServer()
    const reply = await postEvent(port, '{"hook_event_name":"Stop","secret":"SECRET-1"}')
    expect(reply.status).toBe(400)
    expect(reply.json()).toEqual({ error: 'missing session_id' })
  })
})

describe('browser fetch metadata on TCP (EPIC-L1)', () => {
  it.each([
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Site', 'none'],
    ['Sec-Fetch-Mode', 'no-cors'],
    ['Sec-Fetch-Mode', '']
  ])('returns 403 for GET /health with %s: %s (no Origin)', async (name, value) => {
    const { port } = await startServer()
    const reply = await send(port, { headers: { [name]: value } })
    expect(reply.status).toBe(403)
  })

  it('returns 403 for an authenticated POST /events carrying Sec-Fetch-*', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    const reply = await postEvent(port, '{"a":1}', { 'Sec-Fetch-Site': 'same-origin' })
    expect(reply.status).toBe(403)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('checks Sec-Fetch-* before routing (unknown paths also 403)', async () => {
    const { port } = await startServer()
    expect(
      (await send(port, { path: '/nope', headers: { 'Sec-Fetch-Mode': 'navigate' } })).status
    ).toBe(403)
  })
})

describe('other paths and resilience', () => {
  it('returns 404 for unknown paths', async () => {
    const { port } = await startServer()
    for (const path of ['/', '/nope', '/health/', '/events/x']) {
      expect((await send(port, { path })).status, path).toBe(404)
    }
  })

  it('keeps serving after bad requests', async () => {
    const onEvent = vi.fn()
    const { port } = await startServer(onEvent)
    await postEvent(port, '{bad')
    await postEvent(port, `"${'x'.repeat(MAX_BODY_BYTES + 1)}"`, { 'Transfer-Encoding': 'chunked' })
    await send(port, { path: '/missing' })
    await postEvent(port, '{}', { 'X-Pixel-Office-Token': 'wrong' })
    const reply = await postEvent(port, VALID)
    expect(reply.status).toBe(202)
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith(VALID_EVENT)
  })
})

describe('TCP connection cap (EI-US001-L1)', () => {
  const sockets: Socket[] = []
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy()
  })

  /** Opens a raw TCP connection; resolves once connected. */
  function open(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port })
      sockets.push(socket)
      socket.once('connect', () => resolve(socket))
      socket.once('error', reject)
    })
  }

  it(`drops connection ${TCP_MAX_CONNECTIONS + 1} and serves again once others close`, async () => {
    expect(TCP_MAX_CONNECTIONS).toBe(32)
    const { port } = await startServer()
    const held: Socket[] = []
    for (let i = 0; i < TCP_MAX_CONNECTIONS; i++) held.push(await open(port))
    // Let the server accept all of them before the next one arrives.
    await new Promise((done) => setTimeout(done, 100))

    const extra = await open(port)
    extra.on('error', () => undefined)
    const answer = new Promise<string>((resolve) => {
      let data = ''
      extra.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')))
      extra.once('close', () => resolve(data))
    })
    extra.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
    expect(await answer).toBe('')

    for (const socket of held) socket.destroy()
    await expect.poll(async () => (await send(port)).status).toBe(200)
  })
})
