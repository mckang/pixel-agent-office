// tenx-board US-001 T1: raw cwd extraction, the main-only session → cwd registry, and its
// pruning from the store's session keys (SessionEnd, cap eviction, tick expiry).
import { request } from 'node:http'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { startDemoScenario } from '../../src/main/demo/scenario'
import { createEventServer, TOKEN_HEADER, type EventServer } from '../../src/main/server'
import { STATE_LIMITS, STATE_TIMING } from '../../src/main/state/reducer'
import { createStateStore, type StoreTimers } from '../../src/main/state/store'
import { CWD_MAX_LENGTH, extractCwd } from '../../src/main/tenx/cwd'
import { createSessionCwdRegistry, REGISTRY_MAX_SESSIONS } from '../../src/main/tenx/registry'
import { wireTenxRegistry } from '../../src/main/tenx/wiring'
import type { IngestEvent } from '../../src/shared/types'

describe('extractCwd', () => {
  it('returns a normalised absolute path', () => {
    expect(extractCwd({ cwd: '/Users/me/work/pixel' })).toBe('/Users/me/work/pixel')
    expect(extractCwd({ cwd: '/Users/me/work/pixel/' })).toBe('/Users/me/work/pixel')
    expect(extractCwd({ cwd: '/Users//me/./work/../work/pixel///' })).toBe('/Users/me/work/pixel')
    expect(extractCwd({ cwd: '/' })).toBe('/')
    expect(extractCwd({ cwd: '/Users/me/블로그-리뉴얼' })).toBe('/Users/me/블로그-리뉴얼')
  })

  it('refuses anything that is not a usable absolute path', () => {
    for (const cwd of [
      undefined,
      null,
      42,
      ['/a'],
      { path: '/a' },
      '',
      'relative/dir',
      './dir',
      '~/dir',
      '/a\u0000b',
      '/a\nb',
      '/a\u001b[31mb',
      '/a‮b',
      '/a b',
      '/' + 'x'.repeat(CWD_MAX_LENGTH)
    ]) {
      expect(extractCwd({ cwd })).toBeUndefined()
    }
    expect(extractCwd({ cwd: '/' + 'x'.repeat(CWD_MAX_LENGTH - 1) })).toBeDefined()
  })

  it('reads only an own `cwd` of a plain object payload', () => {
    expect(extractCwd(null)).toBeUndefined()
    expect(extractCwd('/a')).toBeUndefined()
    expect(extractCwd(['/a'])).toBeUndefined()
    expect(extractCwd(Object.create({ cwd: '/inherited' }))).toBeUndefined()
    expect(extractCwd({})).toBeUndefined()
  })
})

describe('SessionCwdRegistry', () => {
  it('dedupes sessions into projects ordered by first-seen', () => {
    const registry = createSessionCwdRegistry()
    expect(registry.note('s1', '/w/b')).toBe(true)
    expect(registry.note('s2', '/w/a')).toBe(true)
    expect(registry.note('s3', '/w/b')).toBe(false)
    expect(registry.note('s1', '/w/b')).toBe(false)
    expect(registry.projects().map((p) => [p.cwd, p.sessionIds])).toEqual([
      ['/w/b', ['s1', 's3']],
      ['/w/a', ['s2']]
    ])
  })

  it('moves a session that changed cwd and drops the project it left', () => {
    const registry = createSessionCwdRegistry()
    registry.note('s1', '/w/a')
    expect(registry.note('s1', '/w/b')).toBe(true)
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/b'])
  })

  it('prune keeps live sessions and drops a project only with its last session', () => {
    const registry = createSessionCwdRegistry()
    registry.note('s1', '/w/a')
    registry.note('s2', '/w/a')
    registry.note('s3', '/w/b')
    expect(registry.prune(['s1', 's2', 's3'])).toBe(false)
    expect(registry.prune(['s2', 's3'])).toBe(false)
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/a', '/w/b'])
    expect(registry.prune(['s3'])).toBe(true)
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/b'])
    // A project that comes back is new (ordered after the others).
    registry.note('s4', '/w/a')
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/b', '/w/a'])
  })

  it('stays bounded under a flood of session ids', () => {
    const registry = createSessionCwdRegistry()
    for (let i = 0; i < REGISTRY_MAX_SESSIONS + 50; i++) registry.note(`s${i}`, `/w/p${i}`)
    expect(registry.size()).toBe(REGISTRY_MAX_SESSIONS)
    expect(registry.projects()).toHaveLength(REGISTRY_MAX_SESSIONS)
    expect(registry.projects()[0]!.cwd).toBe('/w/p50')
  })
})

/** Manual timers for the store (the emit delay and the expiry tick are driven by hand). */
function manualTimers(): StoreTimers & { flush: () => void } {
  let pending: (() => void) | undefined
  return {
    setTimeout: (callback) => {
      pending = callback
      return 1
    },
    clearTimeout: () => {
      pending = undefined
    },
    setInterval: () => 2,
    clearInterval: () => {},
    flush: () => {
      const run = pending
      pending = undefined
      run?.()
    }
  }
}

const T0 = 1_765_000_000_000

function event(kind: IngestEvent['kind'], sessionId: string, at: number): IngestEvent {
  return { kind, name: kind, sessionId, project: 'p', receivedAt: at }
}

interface Wired {
  store: ReturnType<typeof createStateStore>
  registry: ReturnType<typeof createSessionCwdRegistry>
  service: { refreshNow: ReturnType<typeof vi.fn> }
  ingest: (e: IngestEvent, cwd: string) => void
  timers: ReturnType<typeof manualTimers>
  setNow: (t: number) => void
}

function wired(): Wired {
  let now = T0
  const timers = manualTimers()
  const store = createStateStore({ now: () => now, timers })
  const registry = createSessionCwdRegistry()
  const service = { refreshNow: vi.fn(async () => {}) }
  const onCwd = wireTenxRegistry({
    registry,
    service,
    subscribe: (listener) => store.subscribe(listener)
  })
  /** The server path: cwd first, then the bus → store. */
  const ingest = (e: IngestEvent, cwd: string): void => {
    onCwd(e, cwd)
    store.apply(e)
    timers.flush()
  }
  return {
    store,
    registry,
    service,
    ingest,
    timers,
    setNow: (t: number) => {
      now = t
    }
  }
}

describe('registry pruned from the store session keys', () => {
  it('keeps a live session and drops it on SessionEnd (refresh on both changes)', () => {
    const { registry, service, ingest } = wired()
    ingest(event('SessionStart', 's1', T0), '/w/a')
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/a'])
    expect(service.refreshNow).toHaveBeenCalledTimes(1)
    ingest(event('PreToolUse', 's1', T0 + 1), '/w/a')
    expect(service.refreshNow).toHaveBeenCalledTimes(1)
    ingest(event('SessionEnd', 's1', T0 + 2), '/w/a')
    expect(registry.projects()).toEqual([])
    expect(service.refreshNow).toHaveBeenCalledTimes(2)
  })

  it('an event the reducer ignores (kind unknown) never registers its cwd (security L1)', () => {
    const { store, registry, service, ingest } = wired()
    ingest(event('unknown', 'ghost', T0), '/w/ghost')
    expect(Object.keys(store.getState().sessions)).toEqual([])
    expect(registry.size()).toBe(0)
    expect(registry.projects()).toEqual([])
    expect(service.refreshNow).not.toHaveBeenCalled()
    // A known session's unknown event does not move it either.
    ingest(event('SessionStart', 's1', T0 + 1), '/w/a')
    ingest(event('unknown', 's1', T0 + 2), '/w/elsewhere')
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/a'])
  })

  it('drops a session evicted by the session cap', () => {
    const { store, registry, ingest } = wired()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      ingest(event('SessionStart', `s${i}`, T0 + i), `/w/p${i}`)
    }
    expect(registry.size()).toBe(STATE_LIMITS.sessions)
    ingest(event('SessionStart', 'new', T0 + 1_000), '/w/new')
    const live = Object.keys(store.getState().sessions)
    expect(live).not.toContain('s0')
    expect(registry.size()).toBe(STATE_LIMITS.sessions)
    expect(registry.projects().map((p) => p.cwd)).not.toContain('/w/p0')
    expect(registry.projects().map((p) => p.cwd)).toContain('/w/new')
  })

  it('drops a session removed by tick expiry', () => {
    const { store, registry, ingest, timers, setNow } = wired()
    ingest(event('SessionStart', 's1', T0), '/w/a')
    setNow(T0 + STATE_TIMING.removeAfterMs / 2)
    ingest(event('SessionStart', 's2', T0 + STATE_TIMING.removeAfterMs / 2), '/w/b')
    setNow(T0 + STATE_TIMING.removeAfterMs + 1)
    store.tick()
    timers.flush()
    expect(registry.projects().map((p) => p.cwd)).toEqual(['/w/b'])
  })
})

describe('demo scenario feeds cwds', () => {
  it('passes each payload cwd to onCwd before emit; the event stays basename-only', () => {
    const order: string[] = []
    const cwds = new Set<string>()
    const scenario = startDemoScenario({
      emit: (e) => {
        order.push(`emit ${e.sessionId}`)
        expect(e.project.includes('/')).toBe(false)
        expect(Object.keys(e)).not.toContain('cwd')
      },
      onCwd: (e, cwd) => {
        order.push(`cwd ${e.sessionId}`)
        cwds.add(cwd)
      },
      now: () => 0,
      timers: { setTimeout: () => 0, clearTimeout: () => {} }
    })
    scenario.stop()
    expect(order.length).toBeGreaterThan(0)
    expect(order[0]!.startsWith('cwd ')).toBe(true)
    expect([...cwds].every((cwd) => cwd.startsWith('/Users/demo/work/'))).toBe(true)
  })
})

describe('event server feeds cwds', () => {
  const TOKEN = 'b2'.repeat(32)
  let server: EventServer | undefined
  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  function post(port: number, body: unknown): Promise<number> {
    const text = JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/events',
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(text)),
          [TOKEN_HEADER]: TOKEN
        }
      })
      req.on('response', (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.end(text)
    })
  }

  async function start(onCwd: (e: IngestEvent, cwd: string) => void): Promise<{
    events: IngestEvent[]
    logger: { debug: Mock; info: Mock; warn: Mock; error: Mock }
    port: number
  }> {
    const events: IngestEvent[] = []
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    server = createEventServer({
      port: 0,
      token: TOKEN,
      version: '1.0.0',
      onEvent: (e) => events.push(e),
      onCwd,
      logger
    })
    const status = await server.start()
    return { events, logger, port: (status.tcp as { port: number }).port }
  }

  it('passes the normalised cwd before onEvent; the event keeps the basename only', async () => {
    const order: string[] = []
    const cwds: string[] = []
    const { events, port } = await start((e, cwd) => {
      order.push('cwd')
      cwds.push(cwd)
      expect(e.sessionId).toBe('s-1')
    })
    const body = { hook_event_name: 'Stop', session_id: 's-1', cwd: '/Users/x/work/pixel/' }
    expect(await post(port, body)).toBe(202)
    expect(await post(port, { hook_event_name: 'Stop', session_id: 's-2', cwd: 'rel' })).toBe(202)
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(cwds).toEqual(['/Users/x/work/pixel'])
    expect(order).toEqual(['cwd'])
    expect(events[0]!.project).toBe('pixel')
    expect(JSON.stringify(events)).not.toContain('/Users')
  })

  it('a throwing onCwd never stops the event', async () => {
    const { events, logger, port } = await start(() => {
      throw new Error('registry broke')
    })
    expect(await post(port, { hook_event_name: 'Stop', session_id: 's-1', cwd: '/a/b' })).toBe(202)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(logger.error).toHaveBeenCalledWith('cwd handler failed', { message: 'registry broke' })
  })
})
