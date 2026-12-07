// glanceability US-009 QA: the hook-silence store at its edges (wake budget, boundary through the
// store, clock offset, failing / slow stats, unsubscribe while a fetch is in flight).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOOK_SILENCE_MS } from '../../src/shared/attention'
import type {
  HooksStatus,
  IngestEvent,
  IngestStats,
  OfficeState,
  SessionState
} from '../../src/shared/types'
import { createHookSilence } from '../../src/renderer/ui/hookSilenceStore'

const T0 = 1_800_000_000_000
const MIN = 60_000
const current: HooksStatus = { state: 'installed-current', settingsPath: '/s.json' }

function session(id: string, lastEventAt: number): SessionState {
  return {
    id,
    project: 'p',
    status: 'idle',
    agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: lastEventAt } },
    lastEventAt
  }
}
const officeState = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})
const stats = (lastEventAt: number): IngestStats => ({
  socket: { accepted: 1, rejected: {}, lastEventAt },
  tcp: { accepted: 0, rejected: {}, lastEventAt: 0 }
})

interface Options {
  hooks?: HooksStatus
  /** Replaces the default (immediate) stats answer. */
  getStats?: () => Promise<IngestStats>
}

type Harness = ReturnType<typeof makeHarness>

function harness(initial: OfficeState, options: Options = {}): Harness {
  return makeHarness(initial, options)
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function makeHarness(initial: OfficeState, options: Options) {
  const socketAt = { value: T0 }
  let hooks: HooksStatus | undefined = options.hooks ?? current
  const hookListeners = new Set<() => void>()
  const clockListeners = new Set<() => void>()
  let offset = 0
  let stateCb: ((s: OfficeState) => void) | undefined
  let eventCb: ((e: IngestEvent) => void) | undefined
  let calls = 0
  let armed = 0
  const store = createHookSilence({
    hooks: {
      get: () => hooks,
      subscribe: (l) => {
        hookListeners.add(l)
        return () => hookListeners.delete(l)
      }
    },
    getState: async () => initial,
    onState: (cb) => {
      stateCb = cb
      return () => (stateCb = undefined)
    },
    getStats: () => {
      calls++
      return options.getStats ? options.getStats() : Promise.resolve(stats(socketAt.value))
    },
    onEvent: (cb) => {
      eventCb = cb
      return () => (eventCb = undefined)
    },
    clock: {
      now: () => Date.now() + offset,
      subscribe: (l) => {
        clockListeners.add(l)
        return () => clockListeners.delete(l)
      }
    },
    setTimer: (cb, ms) => {
      armed++
      return setTimeout(cb, ms)
    }
  })
  return {
    store,
    socketAt,
    pushState: (s: OfficeState) => stateCb?.(s),
    pushEvent: () => eventCb?.({} as IngestEvent),
    setHooks: (s: HooksStatus | undefined) => {
      hooks = s
      for (const l of [...hookListeners]) l()
    },
    setOffset: (ms: number) => {
      offset = ms
      for (const l of [...clockListeners]) l()
    },
    statsCalls: () => calls,
    timers: () => armed
  }
}

describe('QA US-009: hook-silence store edges', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shown for an hour: at most one wake (timer + stats fetch) per minute', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(HOOK_SILENCE_MS)
    expect(h.store.get()).toBe('no hook events for 10m')
    const timers = h.timers()
    const calls = h.statsCalls()
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(h.store.get()).toBe('no hook events for 1h 10m')
    expect(h.timers() - timers).toBeLessThanOrEqual(61)
    expect(h.statsCalls() - calls).toBeLessThanOrEqual(61)
    expect(vi.getTimerCount()).toBe(1)
    off()
  })

  it('before the threshold: a single wake at the deadline, no polling', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    const calls = h.statsCalls()
    await vi.advanceTimersByTimeAsync(HOOK_SILENCE_MS - 1)
    expect(h.store.get()).toBe('')
    expect(h.statsCalls()).toBe(calls)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.store.get()).toBe('no hook events for 10m')
    off()
  })

  it.each([
    ['no sessions', officeState(), current],
    ['hooks not installed', officeState(session('a', T0)), { ...current, state: 'not-installed' }],
    ['hooks outdated', officeState(session('a', T0)), { ...current, state: 'installed-outdated' }]
  ] as const)('%s: no wakes at all over an hour', async (_name, initial, hooks) => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(initial, { hooks: hooks as HooksStatus })
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    const calls = h.statsCalls()
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(h.store.get()).toBe('')
    expect(h.timers()).toBe(0)
    expect(h.statsCalls()).toBe(calls)
    expect(vi.getTimerCount()).toBe(0)
    off()
  })

  it('a clock offset change recomputes at once (both directions)', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    h.setOffset(12 * MIN)
    expect(h.store.get()).toBe('no hook events for 12m')
    h.setOffset(9 * MIN)
    expect(h.store.get()).toBe('')
    off()
  })

  it('a failing stats fetch is logged, keeps the last known value and the timer', async () => {
    vi.useFakeTimers({ now: T0 })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let fail = false
    const h = harness(officeState(session('a', T0)), {
      getStats: () => (fail ? Promise.reject(new Error('boom')) : Promise.resolve(stats(T0)))
    })
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    fail = true
    await vi.advanceTimersByTimeAsync(11 * MIN)
    expect(h.store.get()).toBe('no hook events for 11m')
    expect(error).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)
    off()
    error.mockRestore()
  })

  it('unsubscribing while a stats fetch is in flight leaves no timer behind', async () => {
    vi.useFakeTimers({ now: T0 })
    let resolve: ((s: IngestStats) => void) | undefined
    const h = harness(officeState(session('a', T0)), {
      getStats: () => new Promise<IngestStats>((r) => (resolve = r))
    })
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    off()
    resolve?.(stats(T0))
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('an event while shown: hidden as soon as the fresher stats answer (not at the next minute)', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(10 * MIN + 30_000)
    expect(h.store.get()).toBe('no hook events for 10m')
    h.socketAt.value = Date.now()
    h.pushEvent()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    off()
  })

  it('the first session after a long empty silence: state pushed while stats are slow → no flash', async () => {
    vi.useFakeTimers({ now: T0 })
    let pending: ((s: IngestStats) => void) | undefined
    let slow = false
    const h = harness(officeState(), {
      getStats: () =>
        slow ? new Promise<IngestStats>((r) => (pending = r)) : Promise.resolve(stats(T0))
    })
    const seen: string[] = []
    const off = h.store.subscribe(() => seen.push(h.store.get()))
    await vi.advanceTimersByTimeAsync(30 * MIN)
    slow = true
    h.pushEvent()
    // Main pushes the state ~100 ms after the event; the stats answer is slower still.
    await vi.advanceTimersByTimeAsync(100)
    h.pushState(officeState(session('b', Date.now() - 100)))
    await vi.advanceTimersByTimeAsync(500)
    expect(h.store.get()).toBe('')
    pending?.(stats(T0 + 30 * MIN))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    expect(seen).toEqual([])
    off()
  })

  it('QA-US009-M1 (fixed): hooks turning outdated hide the marker without waiting for a slow stats answer', async () => {
    vi.useFakeTimers({ now: T0 })
    let slow = false
    const h = harness(officeState(session('a', T0)), {
      getStats: () => (slow ? new Promise<IngestStats>(() => {}) : Promise.resolve(stats(T0)))
    })
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(11 * MIN)
    expect(h.store.get()).toBe('no hook events for 11m')
    slow = true
    h.setHooks({ ...current, state: 'installed-outdated' })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    off()
  })
})
