import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOOK_SILENCE_MS } from '../../src/shared/attention'
import type {
  HooksStatus,
  IngestEvent,
  IngestStats,
  OfficeState,
  SessionState
} from '../../src/shared/types'
import {
  hookSilenceText,
  lastHookEventAt,
  msUntilHookSilenceChange,
  socketLastEventAt,
  type HookSilenceInput
} from '../../src/renderer/ui/hookSilenceModel'
import { createHookSilence } from '../../src/renderer/ui/hookSilenceStore'
import { createHooksStatusStore } from '../../src/renderer/ui/hooksStatusStore'

const T0 = 1_800_000_000_000
const MIN = 60_000

function session(id: string, lastEventAt: number): SessionState {
  return {
    id,
    project: 'p',
    status: 'idle',
    agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: lastEventAt } },
    lastEventAt
  }
}

function officeState(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: T0 }
}

const current: HooksStatus = { state: 'installed-current', settingsPath: '/s.json' }

function input(over: Partial<HookSilenceInput> = {}): HookSilenceInput {
  return { hooks: current, state: officeState(session('a', T0)), lastSocketEventAt: T0, ...over }
}

function stats(lastEventAt: number): IngestStats {
  return {
    socket: { accepted: 1, rejected: {}, lastEventAt },
    tcp: { accepted: 0, rejected: {}, lastEventAt: 0 }
  }
}

describe('hookSilenceText (US-009 AC1/AC2)', () => {
  it('appears exactly at HOOK_SILENCE_MS (10 min), not 1 ms before', () => {
    expect(HOOK_SILENCE_MS).toBe(10 * MIN)
    expect(hookSilenceText(input(), T0 + HOOK_SILENCE_MS - 1)).toBe('')
    expect(hookSilenceText(input(), T0 + HOOK_SILENCE_MS)).toBe('no hook events for 10m')
  })

  it('formats the silence with formatAge', () => {
    expect(hookSilenceText(input(), T0 + 12 * MIN + 59_999)).toBe('no hook events for 12m')
    expect(hookSilenceText(input(), T0 + 65 * MIN)).toBe('no hook events for 1h 5m')
  })

  it('is never shown with no sessions', () => {
    const none = input({ state: officeState() })
    expect(hookSilenceText(none, T0 + 60 * MIN)).toBe('')
    expect(hookSilenceText(input({ state: undefined }), T0 + 60 * MIN)).toBe('')
    expect(msUntilHookSilenceChange(none, T0)).toBe(Infinity)
  })

  it.each([['not-installed' as const], ['installed-outdated' as const], ['error' as const]])(
    'is never shown when hooks are %s',
    (state) => {
      const other = input({ hooks: { state } })
      expect(hookSilenceText(other, T0 + 60 * MIN)).toBe('')
      expect(msUntilHookSilenceChange(other, T0)).toBe(Infinity)
    }
  )

  it('is not shown before the hooks status is known', () => {
    expect(hookSilenceText(input({ hooks: undefined }), T0 + 60 * MIN)).toBe('')
  })

  it('follows the socket, not session activity from other transports', () => {
    const state = officeState(session('a', T0 + 20 * MIN))
    expect(hookSilenceText(input({ state }), T0 + 20 * MIN)).toBe('no hook events for 20m')
  })

  it('a new socket event removes it', () => {
    const later = input({ lastSocketEventAt: T0 + 15 * MIN })
    expect(hookSilenceText(later, T0 + 15 * MIN)).toBe('')
  })

  it('before any socket event the newest session event is the baseline', () => {
    const state = officeState(session('a', T0), session('b', T0 + 3 * MIN))
    const never = input({ state, lastSocketEventAt: 0 })
    expect(lastHookEventAt(never)).toBe(T0 + 3 * MIN)
    expect(hookSilenceText(never, T0 + 12 * MIN)).toBe('')
    expect(hookSilenceText(never, T0 + 13 * MIN)).toBe('no hook events for 10m')
    const zero = input({ state: officeState(session('a', 0)), lastSocketEventAt: 0 })
    expect(lastHookEventAt(zero)).toBeUndefined()
  })

  it('a clock behind the last event shows nothing', () => {
    expect(hookSilenceText(input(), T0 - MIN)).toBe('')
  })
})

describe('msUntilHookSilenceChange', () => {
  it('waits until the threshold, then at most one minute per label change', () => {
    expect(msUntilHookSilenceChange(input(), T0)).toBe(HOOK_SILENCE_MS)
    expect(msUntilHookSilenceChange(input(), T0 + HOOK_SILENCE_MS - 1)).toBe(1)
    expect(msUntilHookSilenceChange(input(), T0 + HOOK_SILENCE_MS)).toBe(MIN)
    expect(msUntilHookSilenceChange(input(), T0 + 12 * MIN + 59_000)).toBe(1_000)
    const at = T0 + 12 * MIN + 59_000
    // The label changes exactly when the deadline is reached.
    const next = at + msUntilHookSilenceChange(input(), at)
    expect(hookSilenceText(input(), next - 1)).toBe('no hook events for 12m')
    expect(hookSilenceText(input(), next)).toBe('no hook events for 13m')
  })
})

describe('socketLastEventAt', () => {
  it('reads the socket counter, 0 when unknown', () => {
    expect(socketLastEventAt(stats(T0))).toBe(T0)
    expect(socketLastEventAt(undefined)).toBe(0)
    expect(socketLastEventAt({ socket: { lastEventAt: NaN } } as IngestStats)).toBe(0)
  })
})

// ---- stores ---------------------------------------------------------------------------------

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('createHooksStatusStore', () => {
  it('refreshes on first subscribe and on triggers; a published status beats a stale refresh', async () => {
    const answers: ReturnType<typeof deferred<HooksStatus>>[] = []
    let trigger: () => void = () => {}
    let stopped = 0
    const store = createHooksStatusStore({
      fetch: () => {
        const d = deferred<HooksStatus>()
        answers.push(d)
        return d.promise
      },
      triggers: (refresh) => {
        trigger = refresh
        return () => stopped++
      }
    })
    const seen: Array<HooksStatus | undefined> = []
    const off = store.subscribe(() => seen.push(store.get()))
    expect(answers).toHaveLength(1)
    answers[0].resolve(current)
    await flush()
    expect(store.get()).toEqual(current)

    trigger()
    expect(answers).toHaveLength(2)
    const applied: HooksStatus = { state: 'not-installed', settingsPath: '/s.json' }
    store.publish(applied)
    answers[1].resolve(current)
    await flush()
    expect(store.get()).toEqual(applied)

    const off2 = store.subscribe(() => {})
    expect(answers).toHaveLength(2)
    off()
    off2()
    expect(stopped).toBe(1)
    expect(seen.at(-1)).toEqual(applied)
  })
})

interface Harness {
  store: ReturnType<typeof createHookSilence>
  pushState: (s: OfficeState) => void
  pushEvent: () => void
  setHooks: (s: HooksStatus | undefined) => void
  socketAt: { value: number }
  statsCalls: () => number
  timers: () => number
}

function harness(initial: OfficeState): Harness {
  const socketAt = { value: T0 }
  let hooks: HooksStatus | undefined = current
  const hookListeners = new Set<() => void>()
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
    getStats: async () => {
      calls++
      return stats(socketAt.value)
    },
    onEvent: (cb) => {
      eventCb = cb
      return () => (eventCb = undefined)
    },
    clock: { now: () => Date.now(), subscribe: () => () => {} },
    setTimer: (cb, ms) => {
      armed++
      return setTimeout(cb, ms)
    }
  })
  return {
    store,
    socketAt,
    pushState: (s) => stateCb?.(s),
    pushEvent: () => eventCb?.({} as IngestEvent),
    setHooks: (s) => {
      hooks = s
      for (const l of [...hookListeners]) l()
    },
    statsCalls: () => calls,
    timers: () => armed
  }
}

describe('createHookSilence (one timer, minute ticks)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('appears at 10 min, ticks per minute, and an event removes it', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const seen: string[] = []
    const off = h.store.subscribe(() => seen.push(h.store.get()))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')

    await vi.advanceTimersByTimeAsync(HOOK_SILENCE_MS)
    expect(h.store.get()).toBe('no hook events for 10m')

    const armedBefore = h.timers()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(h.store.get()).toBe('no hook events for 12m')
    // One wake per minute label, not a polling loop.
    expect(h.timers() - armedBefore).toBeLessThanOrEqual(3)

    h.socketAt.value = T0 + 12 * MIN
    h.pushEvent()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    expect(seen).toEqual([
      'no hook events for 10m',
      'no hook events for 11m',
      'no hook events for 12m',
      ''
    ])
    off()
  })

  it('hides at once when the last session ends or hooks stop being current', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(11 * MIN)
    expect(h.store.get()).toBe('no hook events for 11m')

    h.pushState(officeState())
    expect(h.store.get()).toBe('')
    h.pushState(officeState(session('a', T0)))
    expect(h.store.get()).toBe('no hook events for 11m')

    h.setHooks({ state: 'installed-outdated', settingsPath: '/s.json' })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    off()
  })

  it('does not flash a stale marker while fresher stats are on the way', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState())
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    // 20 min of silence without sessions; a new session's socket event arrives.
    await vi.advanceTimersByTimeAsync(20 * MIN)
    expect(Date.now()).toBe(T0 + 20 * MIN)
    h.socketAt.value = T0 + 20 * MIN
    h.pushEvent()
    h.pushState(officeState(session('a', T0 + 20 * MIN)))
    expect(h.store.get()).toBe('')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.get()).toBe('')
    off()
  })

  it('sleeps with no timer when the marker cannot appear', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState())
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    off()
  })

  it('ignores events while hooks are not current and stops when unsubscribed', async () => {
    vi.useFakeTimers({ now: T0 })
    const h = harness(officeState(session('a', T0)))
    h.setHooks({ state: 'not-installed', settingsPath: '/s.json' })
    const off = h.store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    const calls = h.statsCalls()
    h.pushEvent()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statsCalls()).toBe(calls)
    off()
    expect(vi.getTimerCount()).toBe(0)
  })
})
