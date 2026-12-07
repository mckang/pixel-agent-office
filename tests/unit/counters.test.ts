// Ingest counters (event-ingest US-007 AC2, SRE G5): unit rules, and the real server feeding
// them over both listeners while `/health` stays exactly as before.
import { mkdtempSync, rmSync } from 'node:fs'
import { request, type RequestOptions } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIngestCounters } from '../../src/main/counters'
import { createEventServer, type EventServer } from '../../src/main/server'

const TOKEN = 'd4'.repeat(32)
const VALID = '{"hook_event_name":"Stop","session_id":"s-1"}'

describe('createIngestCounters', () => {
  it('starts at zero for both transports', () => {
    const counters = createIngestCounters({ now: () => 1 })
    const empty = { accepted: 0, rejected: {}, lastEventAt: 0 }
    expect(counters.snapshot()).toEqual({ socket: empty, tcp: empty })
  })

  it('202 → accepted + last event time; other codes → rejected by code; /health 200 ignored', () => {
    let now = 100
    const counters = createIngestCounters({ now: () => now })
    counters.record({ transport: 'socket', path: '/events', status: 202 })
    now = 250
    counters.record({ transport: 'socket', path: '/events', status: 202 })
    for (const status of [401, 401, 413, 400, 403, 404, 405, 500])
      counters.record({ transport: 'socket', path: '/events', status })
    counters.record({ transport: 'tcp', path: '/health', status: 200 })
    counters.record({ transport: 'tcp', path: '/health', status: 403 })
    counters.record({ transport: 'tcp', path: '/nope', status: 404 })
    expect(counters.snapshot()).toEqual({
      socket: {
        accepted: 2,
        rejected: { '400': 1, '401': 2, '403': 1, '404': 1, '405': 1, '413': 1, '500': 1 },
        lastEventAt: 250
      },
      tcp: { accepted: 0, rejected: { '403': 1, '404': 1 }, lastEventAt: 0 }
    })
  })

  it('snapshot is a plain copy (later records do not change it)', () => {
    const counters = createIngestCounters({ now: () => 7 })
    counters.record({ transport: 'tcp', path: '/events', status: 401 })
    const first = counters.snapshot()
    counters.record({ transport: 'tcp', path: '/events', status: 401 })
    expect(first.tcp.rejected).toEqual({ '401': 1 })
    expect(Object.getPrototypeOf(first.tcp.rejected)).toBe(Object.prototype)
    expect(structuredClone(counters.snapshot())).toEqual(counters.snapshot())
  })

  it('ignores an unknown transport instead of throwing', () => {
    const counters = createIngestCounters()
    expect(() =>
      counters.record({ transport: 'x' as 'tcp', path: '/events', status: 202 })
    ).not.toThrow()
  })
})

describe('event server → counters', () => {
  let server: EventServer | undefined
  let dir: string | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  function send(
    target: { port: number } | { socketPath: string },
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const options: RequestOptions = {
        method,
        path,
        agent: false,
        headers: {
          Host: 'port' in target ? `127.0.0.1:${target.port}` : 'localhost',
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
          ...headers
        },
        ...('port' in target ? { host: '127.0.0.1', port: target.port } : target)
      }
      const req = request(options, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  it('counts per transport and keeps /health free of counters', async () => {
    dir = mkdtempSync(join(tmpdir(), 'po-c-'))
    const socketPath = join(dir, 's.sock')
    const counters = createIngestCounters({ now: () => 4242 })
    server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: '1.0.0',
      onEvent: () => {},
      onResponse: counters.record
    })
    const status = await server.start()
    expect(status.state).toBe('listening')
    const port = (status.tcp as { port: number }).port
    const sock = { socketPath }
    const tcp = { port }
    const auth = { 'X-Pixel-Office-Token': TOKEN }

    expect((await send(sock, 'POST', '/events', auth, VALID)).status).toBe(202)
    expect((await send(sock, 'POST', '/events', auth, VALID)).status).toBe(202)
    expect(
      (await send(sock, 'POST', '/events', { 'X-Pixel-Office-Token': 'bad' }, VALID)).status
    ).toBe(401)
    expect((await send(sock, 'POST', '/events', auth, '[]')).status).toBe(400)
    expect((await send(tcp, 'POST', '/events', auth, VALID)).status).toBe(202)
    expect((await send(tcp, 'GET', '/events')).status).toBe(405)
    expect((await send(tcp, 'GET', '/nope')).status).toBe(404)
    expect((await send(tcp, 'GET', '/health', { Origin: 'https://x.invalid' })).status).toBe(403)
    const health = await send(tcp, 'GET', '/health')
    expect(health.status).toBe(200)
    // AC2: counters never appear on the unauthenticated endpoint.
    expect(JSON.parse(health.body)).toEqual({ ok: true, app: 'pixel-office', version: '1.0.0' })
    expect(health.body).not.toMatch(/accepted|rejected|lastEvent/)

    await vi.waitFor(() =>
      expect(counters.snapshot()).toEqual({
        socket: { accepted: 2, rejected: { '400': 1, '401': 1 }, lastEventAt: 4242 },
        tcp: { accepted: 1, rejected: { '403': 1, '404': 1, '405': 1 }, lastEventAt: 4242 }
      })
    )
  })

  it('a throwing response listener does not break requests', async () => {
    server = createEventServer({
      port: 0,
      token: TOKEN,
      version: '1.0.0',
      onEvent: () => {},
      onResponse: () => {
        throw new Error('boom')
      }
    })
    const status = await server.start()
    const port = (status.tcp as { port: number }).port
    const auth = { 'X-Pixel-Office-Token': TOKEN }
    expect((await send({ port }, 'POST', '/events', auth, VALID)).status).toBe(202)
    expect((await send({ port }, 'POST', '/events', auth, VALID)).status).toBe(202)
  })
})
