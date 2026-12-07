// event-ingest US-006 AC1: the pixel:state snapshot (plain data, allowlisted fields) and the
// push rate of the app's store (≤ 10/s, trailing: the final state always arrives).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialState, reduce, tick, STATE_TIMING } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { createStateStore, STATE_PUSH_INTERVAL_MS } from '../../src/main/state/store'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: 's1', project: 'acme', receivedAt: T0, ...extra }
}

function busyState(): OfficeState {
  let state = initialState()
  const events: IngestEvent[] = [
    ev('UserPromptSubmit'),
    ev('SubagentStart', { agentId: 'a1', agentType: 'Explore' }),
    ev('PreToolUse', { agentId: 'a1', tool: 'Read', toolUseId: 't1', target: 'x.ts' }),
    ev('PreToolUse', { tool: 'Bash', toolUseId: 'm1' }),
    ev('Notification', { notificationType: 'permission_prompt', agentId: 'a1' }),
    ev('SubagentStart', { sessionId: '__proto__', agentId: 'constructor' }),
    ev('SubagentStop', { sessionId: '__proto__', agentId: 'constructor' })
  ]
  events.forEach((event, i) => (state = reduce(state, event, T0 + i)))
  return state
}

/** Every object in `value` has Object.prototype (or is an array). */
function plainEverywhere(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true
  const proto = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype) return false
  return Object.keys(value).every((key) => plainEverywhere((value as Record<string, unknown>)[key]))
}

describe('toSnapshot', () => {
  it('equals the state, as plain objects only', () => {
    const state = busyState()
    const snapshot = toSnapshot(state)
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(JSON.parse(JSON.stringify(state)))
    expect(plainEverywhere(snapshot)).toBe(true)
    // Prototype-like ids are own keys, not prototypes.
    expect(Object.hasOwn(snapshot.sessions, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(snapshot.sessions)).toBe(Object.prototype)
    expect(Object.hasOwn(snapshot.sessions['__proto__'].agents, 'constructor')).toBe(true)
    expect(snapshot.sessions['s1'].approval).toEqual({
      agentIds: ['a1'],
      tools: [{ agentId: 'a1', tool: 'Read', toolUseId: 't1' }]
    })
    // structuredClone (what Electron IPC uses) keeps it intact.
    expect(structuredClone(snapshot)).toEqual(snapshot)
  })

  it('shares nothing with the state and drops fields outside the shared types', () => {
    const state = busyState()
    const session = state.sessions['s1'] as unknown as Record<string, unknown>
    session['secret'] = 'SECRET'
    const agent = state.sessions['s1'].agents['a1'] as unknown as Record<string, unknown>
    agent['prompt'] = 'SECRET'
    const snapshot = toSnapshot(state)
    expect(JSON.stringify(snapshot)).not.toContain('SECRET')
    expect(snapshot.sessions['s1']).not.toBe(state.sessions['s1'])
    expect(snapshot.sessions['s1'].agents['a1'].activities).not.toBe(
      state.sessions['s1'].agents['a1'].activities
    )
  })

  it('carries an orphaned scope flag', () => {
    let state = initialState()
    state = reduce(state, ev('SubagentStart', { agentId: 'f' }), T0)
    state = reduce(state, ev('SubagentStop', { agentId: 'f' }), T0 + 1)
    state = reduce(
      state,
      ev('Notification', { notificationType: 'permission_prompt', agentId: 'f' }),
      T0 + 2
    )
    state = tick(state, T0 + 1 + STATE_TIMING.doneGraceMs)
    expect(toSnapshot(state).sessions['s1'].approval).toEqual({
      agentIds: ['main'],
      tools: [],
      orphaned: true
    })
  })

  it('empty state', () => {
    expect(toSnapshot(initialState())).toEqual({ sessions: {}, updatedAt: 0 })
  })
})

describe('app store push rate (STATE_PUSH_INTERVAL_MS)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('a 1 kHz stream for 2 s gives ≤ 10 pushes per second; the last push is the final state', () => {
    expect(STATE_PUSH_INTERVAL_MS).toBe(100)
    const store = createStateStore({ emitDelayMs: STATE_PUSH_INTERVAL_MS })
    const pushes: { at: number; state: OfficeState }[] = []
    store.subscribe((state) => pushes.push({ at: Date.now(), state }))
    for (let i = 0; i < 2000; i++) {
      store.apply(ev('PreToolUse', { tool: 'Read', toolUseId: `t${i}` }))
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(STATE_PUSH_INTERVAL_MS)
    expect(pushes.length).toBeGreaterThanOrEqual(15)
    expect(pushes.length).toBeLessThanOrEqual(20)
    for (let i = 1; i < pushes.length; i++) {
      expect(pushes[i].at - pushes[i - 1].at).toBeGreaterThanOrEqual(STATE_PUSH_INTERVAL_MS)
    }
    expect(pushes.at(-1)!.state).toBe(store.getState())
  })

  it('a single change is pushed within one interval', () => {
    const store = createStateStore({ emitDelayMs: STATE_PUSH_INTERVAL_MS })
    const listener = vi.fn()
    store.subscribe(listener)
    store.apply(ev('UserPromptSubmit'))
    vi.advanceTimersByTime(STATE_PUSH_INTERVAL_MS)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
