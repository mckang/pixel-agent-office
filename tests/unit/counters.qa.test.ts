// event-ingest US-007 (QA): ingest counters fed by the real event server for every refusal
// path the hooks/curl can hit on both listeners — 202/400/401/403/413 (incl. the 413 abort path
// that destroys the socket), Host / Sec-Fetch / Origin 403s, a concurrent mixed burst, and a
// client that disconnects mid-body (no response → not counted, server keeps counting).
import { mkdtempSync, rmSync } from 'node:fs'
import { request, type RequestOptions } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIngestCounters, type IngestCounters } from '../../src/main/counters'
import { createEventServer, MAX_BODY_BYTES, type EventServer } from '../../src/main/server'

const TOKEN = 'e5'.repeat(32)
const VALID = '{"hook_event_name":"Stop","session_id":"qa-c"}'

type Target = { port: number } | { socketPath: string }

function send(
  target: Target,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer
): Promise<number> {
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
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    // The 413 abort path may reset the connection after the status line was read.
    req.on('error', reject)
    req.end(body)
  })
}

describe('QA US-007: event server → ingest counters, every refusal path', () => {
  let server: EventServer | undefined
  let dir: string | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  async function start(counters: IngestCounters): Promise<{ sock: Target; tcp: Target }> {
    dir = mkdtempSync(join(tmpdir(), 'po-cq-'))
    const socketPath = join(dir, 's.sock')
    server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: 'qa',
      onEvent: () => {},
      onResponse: counters.record
    })
    const status = await server.start()
    expect(status.state).toBe('listening')
    return { sock: { socketPath }, tcp: { port: (status.tcp as { port: number }).port } }
  }

  const auth = { 'X-Pixel-Office-Token': TOKEN, 'Content-Type': 'application/json' }

  it('202/400/401/403/413 on both listeners are counted per transport and code', async () => {
    let clock = 1_000
    const counters = createIngestCounters({ now: () => clock })
    const { sock, tcp } = await start(counters)
    const big = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'x',
      pad: 'x'.repeat(MAX_BODY_BYTES)
    })

    for (const target of [sock, tcp]) {
      expect(await send(target, 'POST', '/events', auth, VALID)).toBe(202)
      expect(await send(target, 'POST', '/events', auth, '{not json')).toBe(400)
      expect(await send(target, 'POST', '/events', auth, '{"session_id":"no-name"}')).toBe(400)
      expect(
        await send(
          target,
          'POST',
          '/events',
          { ...auth, 'X-Pixel-Office-Token': 'f'.repeat(64) },
          VALID
        )
      ).toBe(401)
      expect(
        await send(target, 'POST', '/events', { 'Content-Type': 'application/json' }, VALID)
      ).toBe(401)
      expect(
        await send(target, 'POST', '/events', { ...auth, Origin: 'https://evil.invalid' }, VALID)
      ).toBe(403)
      // Streamed past the limit: the linger path (body discarded, then 413).
      expect(await send(target, 'POST', '/events', auth, big)).toBe(413)
      clock += 500
    }
    // TCP-only refusals: foreign Host (DNS rebinding) and browser Sec-Fetch headers.
    expect(await send(tcp, 'POST', '/events', { ...auth, Host: 'evil.invalid' }, VALID)).toBe(403)
    expect(await send(tcp, 'GET', '/health', { 'Sec-Fetch-Site': 'cross-site' })).toBe(403)
    // Health probes are not ingest traffic.
    expect(await send(tcp, 'GET', '/health')).toBe(200)
    expect(await send(sock, 'GET', '/health')).toBe(200)

    await vi.waitFor(() =>
      expect(counters.snapshot()).toEqual({
        socket: {
          accepted: 1,
          rejected: { '400': 2, '401': 2, '403': 1, '413': 1 },
          lastEventAt: 1_000
        },
        tcp: {
          accepted: 1,
          rejected: { '400': 2, '401': 2, '403': 3, '413': 1 },
          lastEventAt: 1_500
        }
      })
    )
  })

  it('413 abort path (declared > 8 MB, socket destroyed after the answer) is still counted', async () => {
    const counters = createIngestCounters({ now: () => 1 })
    const { sock, tcp } = await start(counters)
    for (const target of [sock, tcp]) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            ...('port' in target ? { host: '127.0.0.1', port: target.port } : target),
            method: 'POST',
            path: '/events',
            agent: false,
            headers: {
              ...auth,
              Host: 'port' in target ? `127.0.0.1:${target.port}` : 'localhost',
              'Content-Length': String(64 * 1024 * 1024)
            }
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          }
        )
        req.on('error', reject)
        req.write('x'.repeat(1024)) // never finishes the declared body
      })
      expect(status).toBe(413)
    }
    await vi.waitFor(() => {
      const snap = counters.snapshot()
      expect(snap.socket.rejected).toEqual({ '413': 1 })
      expect(snap.tcp.rejected).toEqual({ '413': 1 })
    })
  })

  it('a concurrent mixed burst is counted exactly (no lost updates)', async () => {
    const counters = createIngestCounters({ now: () => 9 })
    const { sock, tcp } = await start(counters)
    const jobs: Promise<number>[] = []
    for (let i = 0; i < 60; i++) {
      const target = i % 2 === 0 ? sock : tcp
      if (i % 3 === 0) jobs.push(send(target, 'POST', '/events', auth, VALID))
      else if (i % 3 === 1)
        jobs.push(send(target, 'POST', '/events', { ...auth, 'X-Pixel-Office-Token': 'x' }, VALID))
      else jobs.push(send(target, 'POST', '/events', auth, '[]'))
    }
    const statuses = await Promise.all(jobs)
    const expected = (transport: 0 | 1, code: number): number =>
      statuses.filter((s, i) => i % 2 === transport && s === code).length
    await vi.waitFor(() =>
      expect(counters.snapshot()).toEqual({
        socket: {
          accepted: expected(0, 202),
          rejected: { '400': expected(0, 400), '401': expected(0, 401) },
          lastEventAt: 9
        },
        tcp: {
          accepted: expected(1, 202),
          rejected: { '400': expected(1, 400), '401': expected(1, 401) },
          lastEventAt: 9
        }
      })
    )
    expect(statuses.filter((s) => s === 202)).toHaveLength(20)
  })

  it('a client gone mid-body is not counted, and counting continues afterwards', async () => {
    const counters = createIngestCounters({ now: () => 3 })
    const { sock } = await start(counters)
    await new Promise<void>((resolve) => {
      const req = request({
        ...(sock as { socketPath: string }),
        method: 'POST',
        path: '/events',
        agent: false,
        headers: { ...auth, Host: 'localhost', 'Content-Length': '1000' }
      })
      req.on('error', () => resolve())
      req.write('{"hook_event_name":')
      setTimeout(() => {
        req.destroy()
        resolve()
      }, 50)
    })
    expect(await send(sock, 'POST', '/events', auth, VALID)).toBe(202)
    await vi.waitFor(() =>
      expect(counters.snapshot().socket).toEqual({ accepted: 1, rejected: {}, lastEventAt: 3 })
    )
  })
})
