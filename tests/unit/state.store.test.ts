// event-ingest US-005: the state store — bus wiring, expiry timer, coalesced notifications.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/main/eventBus'
import { STATE_TIMING } from '../../src/main/state/reducer'
import {
  createStateStore,
  STATE_EMIT_DELAY_MS,
  STATE_TICK_MS,
  type StoreTimers
} from '../../src/main/state/store'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: 's1', project: 'acme', receivedAt: T0, ...extra }
}

describe('createStateStore', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('applies events immediately with the injected clock', () => {
    let clock = T0 + 42
    const store = createStateStore({ now: () => clock })
    expect(store.getState()).toEqual({ sessions: {}, updatedAt: 0 })
    store.apply(ev('UserPromptSubmit'))
    expect(store.getState().sessions['s1']).toMatchObject({
      status: 'working',
      lastEventAt: T0 + 42
    })
    clock += 1
    store.apply(ev('Stop'))
    expect(store.getState().updatedAt).toBe(T0 + 43)
  })

  it('coalesces a burst of changes into one notification with the latest state', () => {
    const store = createStateStore()
    const seen: OfficeState[] = []
    store.subscribe((state) => seen.push(state))
    for (let i = 0; i < 100; i++) store.apply(ev('UserPromptSubmit', { sessionId: `s${i}` }))
    vi.advanceTimersByTime(STATE_EMIT_DELAY_MS - 1)
    expect(seen).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(store.getState())
    expect(Object.keys(seen[0].sessions)).toHaveLength(64)
    expect(STATE_EMIT_DELAY_MS).toBe(50)
  })

  it('notifies at most once per delay under a steady stream', () => {
    const store = createStateStore()
    const listener = vi.fn()
    store.subscribe(listener)
    // One event every 5 ms for 1 s.
    for (let t = 0; t < 1000; t += 5) {
      store.apply(ev('UserPromptSubmit', { sessionId: `s${t % 7}` }))
      vi.advanceTimersByTime(5)
    }
    vi.advanceTimersByTime(STATE_EMIT_DELAY_MS)
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(15)
    expect(listener.mock.calls.length).toBeLessThanOrEqual(1000 / STATE_EMIT_DELAY_MS + 1)
  })

  it('does not notify when an event changes nothing', () => {
    const store = createStateStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.apply(ev('unknown', { name: 'PreCompact' }))
    store.apply(ev('SessionEnd', { sessionId: 'nobody' }))
    store.tick()
    vi.advanceTimersByTime(1000)
    expect(listener).not.toHaveBeenCalled()
  })

  it('the expiry timer marks sessions stale and removes them', () => {
    const store = createStateStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.start()
    store.apply(ev('UserPromptSubmit'))
    vi.advanceTimersByTime(STATE_TIMING.staleAfterMs + STATE_TICK_MS)
    expect(store.getState().sessions['s1']?.status).toBe('stale')
    vi.advanceTimersByTime(STATE_TIMING.removeAfterMs - STATE_TIMING.staleAfterMs)
    expect(store.getState().sessions).toEqual({})
    // Event, stale, removal: three notifications, not one per tick.
    expect(listener).toHaveBeenCalledTimes(3)
    store.stop()
  })

  it('removes a finished subagent within a tick after the grace period', () => {
    const store = createStateStore()
    store.start()
    store.apply(ev('SubagentStart', { agentId: 'a1' }))
    store.apply(ev('SubagentStop', { agentId: 'a1' }))
    vi.advanceTimersByTime(STATE_TIMING.doneGraceMs - STATE_TICK_MS)
    expect(store.getState().sessions['s1']?.agents['a1']).toBeDefined()
    vi.advanceTimersByTime(STATE_TICK_MS)
    expect(store.getState().sessions['s1']?.agents['a1']).toBeUndefined()
    store.stop()
  })

  it('stop clears the timer and a pending notification; start is idempotent', () => {
    const store = createStateStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.start()
    store.start()
    store.apply(ev('UserPromptSubmit'))
    expect(vi.getTimerCount()).toBe(2)
    store.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(STATE_TIMING.removeAfterMs)
    expect(listener).not.toHaveBeenCalled()
    expect(store.getState().sessions['s1']).toBeDefined()
  })

  it('unsubscribe stops notifications; a throwing listener does not stop others', () => {
    const errors: unknown[] = []
    const store = createStateStore({ onListenerError: (error) => errors.push(error) })
    const good = vi.fn()
    const gone = vi.fn()
    store.subscribe(() => {
      throw new Error('boom')
    })
    store.subscribe(good)
    const unsubscribe = store.subscribe(gone)
    unsubscribe()
    store.apply(ev('UserPromptSubmit'))
    vi.advanceTimersByTime(STATE_EMIT_DELAY_MS)
    expect(good).toHaveBeenCalledTimes(1)
    expect(gone).not.toHaveBeenCalled()
    expect(errors).toHaveLength(1)
  })

  it('unrefs its timers and uses the injected ones', () => {
    const unref = vi.fn()
    const calls: string[] = []
    const timers: StoreTimers = {
      setTimeout: (_callback, ms) => {
        calls.push(`timeout ${ms}`)
        return { unref }
      },
      clearTimeout: () => calls.push('clearTimeout'),
      setInterval: (_callback, ms) => {
        calls.push(`interval ${ms}`)
        return { unref }
      },
      clearInterval: () => calls.push('clearInterval')
    }
    const store = createStateStore({ timers, tickMs: 250, emitDelayMs: 20 })
    store.subscribe(() => {})
    store.start()
    store.apply(ev('UserPromptSubmit'))
    store.stop()
    expect(calls).toEqual(['interval 250', 'timeout 20', 'clearInterval', 'clearTimeout'])
    expect(unref).toHaveBeenCalledTimes(2)
  })

  it('takes events from the event bus', () => {
    const bus = new EventBus()
    const store = createStateStore()
    bus.on('event', (event) => store.apply(event))
    bus.emit('event', ev('SessionStart'))
    bus.emit('event', ev('PreToolUse', { tool: 'Read', toolUseId: 't1', target: 'a.ts' }))
    expect(store.getState().sessions['s1']?.agents['main']?.activities?.at(-1)).toEqual({
      tool: 'Read',
      target: 'a.ts',
      toolUseId: 't1',
      since: T0
    })
  })
})
