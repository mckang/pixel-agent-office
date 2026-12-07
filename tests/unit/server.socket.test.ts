// The event server's Unix-socket listener (event-ingest US-001): same handler as TCP, private
// file mode, stale-socket handling and cleanup.
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { request } from 'node:http'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEventServer,
  MAX_BODY_BYTES,
  TCP_MAX_CONNECTIONS,
  type EventServer
} from '../../src/main/server'
import type { IngestEvent, ServerStatus } from '../../src/shared/types'

const TOKEN = 'c3'.repeat(32)
const VERSION = '1.2.3'

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

interface SendOptions {
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: string | Buffer
}

/** HTTP over the Unix socket, like `curl --unix-socket <path> http://localhost/...`. */
function send(socketPath: string, options: SendOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      method: options.method ?? 'GET',
      path: options.path ?? '/health',
      headers: {
        Host: 'localhost',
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
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
    })
    req.on('error', (error) => {
      if (!settled) setTimeout(() => !settled && reject(error), 200)
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function postEvent(
  socketPath: string,
  body: string | Buffer,
  headers: Record<string, string> = {}
): Promise<Reply> {
  return send(socketPath, {
    method: 'POST',
    path: '/events',
    headers: { 'Content-Type': 'application/json', 'X-Pixel-Office-Token': TOKEN, ...headers },
    body
  })
}

const servers: EventServer[] = []
const blockers: Server[] = []
const dirs: string[] = []

/** A private temp dir with a short path (socket paths must stay under 104 bytes). */
function socketDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'po-'))
  dirs.push(dir)
  return dir
}

async function startServer(
  socketPath: string,
  onEvent: (event: IngestEvent) => void = () => {}
): Promise<{ server: EventServer; status: ServerStatus }> {
  const server = createEventServer({
    port: 0,
    socketPath,
    token: TOKEN,
    version: VERSION,
    onEvent,
    now: () => 5
  })
  servers.push(server)
  return { server, status: await server.start() }
}

/** Leaves a socket file nobody listens on, as a crashed run would (SIGKILLed child). */
async function makeStaleSocket(path: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('ready'))`
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  await new Promise<void>((done) => child.stdout.once('data', () => done()))
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  child.kill('SIGKILL')
  await exited
  expect(lstatSync(path).isSocket()).toBe(true)
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
  await Promise.all(
    blockers.splice(0).map((blocker) => new Promise<void>((done) => blocker.close(() => done())))
  )
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('socket lifecycle', () => {
  it('listens on TCP and the socket, reports both, and sets the socket to 0600', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const { status } = await startServer(path)
    expect(status.state).toBe('listening')
    expect(status.socket).toEqual({ state: 'listening', path })
    expect(status.tcp.state).toBe('listening')
    expect(lstatSync(path).isSocket()).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((await send(path)).status).toBe(200)
  })

  it('removes the socket file on stop and TCP closes too', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const { server, status } = await startServer(path)
    await server.stop()
    expect(existsSync(path)).toBe(false)
    const port = status.tcp.port
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()
    await expect(server.stop()).resolves.toBeUndefined()
  })

  it('replaces a stale socket file left by a crashed run', async () => {
    const path = join(socketDir(), 'pixel.sock')
    await makeStaleSocket(path)
    const staleIno = lstatSync(path).ino
    const { status } = await startServer(path)
    expect(status.socket).toEqual({ state: 'listening', path })
    expect(lstatSync(path).ino).not.toBe(staleIno)
    expect((await send(path)).status).toBe(200)
  })

  it('leaves a live listener alone and reports SOCKET_IN_USE; TCP still starts', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const other = createServer((connection) => connection.end('other'))
    blockers.push(other)
    await new Promise<void>((done) => other.listen(path, done))
    const inode = lstatSync(path).ino

    const { server, status } = await startServer(path)
    expect(status.state).toBe('error')
    expect(status.tcp.state).toBe('listening')
    expect(status.socket).toMatchObject({ state: 'error', code: 'SOCKET_IN_USE', path })
    if (status.socket?.state === 'error') expect(status.socket.message).toContain(path)

    // Stopping our server must not remove the other owner's socket.
    await server.stop()
    expect(lstatSync(path).ino).toBe(inode)
    expect(other.listening).toBe(true)
  })

  it('refuses to replace a path that is not a socket', async () => {
    const path = join(socketDir(), 'pixel.sock')
    writeFileSync(path, 'keep me')
    const { server, status } = await startServer(path)
    expect(status.socket).toMatchObject({ state: 'error', code: 'EEXIST', path })
    await server.stop()
    expect(lstatSync(path).isFile()).toBe(true)
  })

  it('never unlinks a socket whose probe fails with another errno (EACCES → in use)', async () => {
    const path = join(socketDir(), 'pixel.sock')
    await makeStaleSocket(path)
    const inode = lstatSync(path).ino
    // Connecting needs write permission on the socket file: mode 0000 → EACCES.
    chmodSync(path, 0o000)
    const { server, status } = await startServer(path)
    expect(status.socket).toMatchObject({ state: 'error', code: 'SOCKET_IN_USE', path })
    if (status.socket?.state === 'error') expect(status.socket.message).toContain('EACCES')
    await server.stop()
    expect(lstatSync(path).ino).toBe(inode)
  })

  it('reports a listen failure (missing dir) as a socket error without rejecting', async () => {
    const path = join(socketDir(), 'missing', 'pixel.sock')
    const { status } = await startServer(path)
    expect(status.state).toBe('error')
    expect(status.tcp.state).toBe('listening')
    expect(status.socket).toMatchObject({ state: 'error', path })
  })
})

describe('requests over the socket (same rules as TCP, minus Host)', () => {
  it('accepts an authenticated event with 202 and Host: localhost', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const onEvent = vi.fn()
    await startServer(path, onEvent)
    const reply = await postEvent(path, '{"hook_event_name":"Stop","session_id":"s"}')
    expect(reply.status).toBe(202)
    expect(JSON.parse(reply.body)).toEqual({ accepted: true })
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      kind: 'Stop',
      name: 'Stop',
      sessionId: 's',
      project: '',
      receivedAt: 5
    })
  })

  it('returns 401 for a missing or wrong token', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const onEvent = vi.fn()
    await startServer(path, onEvent)
    expect((await postEvent(path, '{}', { 'X-Pixel-Office-Token': 'd4'.repeat(32) })).status).toBe(
      401
    )
    const noToken = await send(path, { method: 'POST', path: '/events', body: '{}' })
    expect(noToken.status).toBe(401)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns 400 for a non-object body and 413 for an oversized one', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const onEvent = vi.fn()
    await startServer(path, onEvent)
    expect((await postEvent(path, '{nope')).status).toBe(400)
    expect((await postEvent(path, '[1]')).status).toBe(400)
    expect((await postEvent(path, '{"hook_event_name":"Stop"}')).status).toBe(400)
    const deep = `{"hook_event_name":"Stop","session_id":"s","d":${'['.repeat(40)}${']'.repeat(40)}}`
    expect((await postEvent(path, deep)).status).toBe(400)
    const big = `{"pad":"${'x'.repeat(MAX_BODY_BYTES)}"}`
    expect((await postEvent(path, big, { 'Transfer-Encoding': 'chunked' })).status).toBe(413)
    expect((await postEvent(path, Buffer.alloc(MAX_BODY_BYTES + 1, 0x20))).status).toBe(413)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns 404 for unknown paths and 405 for wrong methods', async () => {
    const path = join(socketDir(), 'pixel.sock')
    await startServer(path)
    expect((await send(path, { path: '/nope' })).status).toBe(404)
    const wrong = await send(path, { path: '/events' })
    expect(wrong.status).toBe(405)
    expect(wrong.headers['allow']).toBe('POST')
  })

  it('returns 403 for any Origin, even with a valid token', async () => {
    const path = join(socketDir(), 'pixel.sock')
    const onEvent = vi.fn()
    await startServer(path, onEvent)
    for (const origin of ['https://evil.example', 'null', '']) {
      expect((await postEvent(path, '{"a":1}', { Origin: origin })).status, origin).toBe(403)
    }
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('does not apply the TCP Host check (any Host is fine on the socket)', async () => {
    const path = join(socketDir(), 'pixel.sock')
    await startServer(path)
    for (const host of ['localhost', 'evil.example', '127.0.0.1:1']) {
      expect((await send(path, { headers: { Host: host } })).status, host).toBe(200)
    }
  })
})

describe('connection limits', () => {
  it(`does not cap the socket listener at the TCP limit (${TCP_MAX_CONNECTIONS})`, async () => {
    const path = join(socketDir(), 'pixel.sock')
    await startServer(path)
    const open: Socket[] = []
    try {
      for (let i = 0; i < TCP_MAX_CONNECTIONS + 8; i++) {
        const socket = connect({ path })
        open.push(socket)
        await new Promise((done) => socket.once('connect', done))
      }
      await new Promise((done) => setTimeout(done, 100))
      // Every held connection is still served.
      const replies = await Promise.all(
        open.map(
          (socket) =>
            new Promise<string>((resolve) => {
              let data = ''
              socket.on('data', (chunk: Buffer) => {
                data += chunk.toString('utf8')
                if (data.includes('\r\n\r\n')) resolve(data)
              })
              socket.once('close', () => resolve(data))
              socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n')
            })
        )
      )
      for (const reply of replies) expect(reply).toMatch(/^HTTP\/1\.1 200/)
    } finally {
      for (const socket of open) socket.destroy()
    }
  })
})
