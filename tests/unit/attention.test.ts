// glanceability US-002 (ADR-004 §1): the shared attention model — boundaries of stale waits and
// quiet sessions, totals, ordering, age labels and the next self-driven change.
import { describe, expect, it } from 'vitest'
import {
  HOOK_SILENCE_MS,
  QUIET_MS,
  STALE_WAIT_MS,
  attentionOf,
  formatAge,
  msUntilAttentionChange,
  sessionOrder,
  type SessionAttention
} from '../../src/shared/attention'
import type { OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function session(id: string, lastEventAt: number, extra: Partial<SessionState> = {}): SessionState {
  return {
    id,
    project: `p-${id}`,
    status: 'working',
    agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: T0 } },
    lastEventAt,
    ...extra
  }
}

function waiting(id: string, since: number, lastEventAt = since): SessionState {
  return session(id, lastEventAt, {
    waiting: 'approval',
    waitingSince: since,
    approval: {
      agentIds: ['main'],
      tools: [
        { agentId: 'main', tool: 'Bash', toolUseId: 'b1' },
        { agentId: 'main', tool: 'Bash', toolUseId: 'b2' },
        { agentId: 'main', tool: 'Edit', toolUseId: 'e1' }
      ]
    }
  })
}

function office(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: T0 }
}

describe('constants', () => {
  it('match the spec (10 / 15 / 10 min)', () => {
    expect(STALE_WAIT_MS).toBe(600_000)
    expect(QUIET_MS).toBe(900_000)
    expect(HOOK_SILENCE_MS).toBe(600_000)
  })
})

describe('attentionOf', () => {
  it('an approval wait: since, age, distinct blocked tools; never quiet', () => {
    const a = attentionOf(office(waiting('w', T0)), T0 + 42_000).sessions['w']
    expect(a).toEqual({
      waitingApproval: true,
      waitingSince: T0,
      waitAgeMs: 42_000,
      staleWait: false,
      quiet: false,
      quietForMs: 42_000,
      blockedTools: ['Bash', 'Edit']
    })
  })

  it('stale wait boundary: just under 10 min is fresh, exactly 10 min is stale', () => {
    const state = office(waiting('w', T0))
    expect(attentionOf(state, T0 + STALE_WAIT_MS - 1).sessions['w']?.staleWait).toBe(false)
    expect(attentionOf(state, T0 + STALE_WAIT_MS).sessions['w']?.staleWait).toBe(true)
  })

  it('a waiting session is not quiet even after 15 min without events (stale instead)', () => {
    const a = attentionOf(office(waiting('w', T0)), T0 + QUIET_MS + 1).sessions['w']
    expect(a).toMatchObject({ quiet: false, staleWait: true, waitingApproval: true })
  })

  it('quiet boundary: just under 15 min is active, exactly 15 min is quiet', () => {
    const state = office(session('s', T0))
    expect(attentionOf(state, T0 + QUIET_MS - 1).sessions['s']?.quiet).toBe(false)
    const a = attentionOf(state, T0 + QUIET_MS).sessions['s']
    expect(a).toEqual({
      waitingApproval: false,
      staleWait: false,
      quiet: true,
      quietForMs: QUIET_MS,
      blockedTools: []
    })
  })

  it('an input wait (idle prompt) counts as active until quiet', () => {
    const state = office(session('i', T0, { waiting: 'input', status: 'idle' }))
    expect(attentionOf(state, T0 + 1).sessions['i']).toMatchObject({
      waitingApproval: false,
      quiet: false
    })
  })

  it('uses lastEventAt when a snapshot has no waitingSince (older main)', () => {
    const old = waiting('w', T0)
    delete old.waitingSince
    const a = attentionOf(office(old), T0 + 5000).sessions['w']
    expect(a).toMatchObject({ waitingSince: T0, waitAgeMs: 5000 })
  })

  it('a wait without tool refs (agent-level) has no blocked tools', () => {
    const s = session('w', T0, {
      waiting: 'approval',
      waitingSince: T0,
      approval: { agentIds: ['main'], tools: [] }
    })
    expect(attentionOf(office(s), T0).sessions['w']?.blockedTools).toEqual([])
  })

  it('clamps a clock behind the events to 0 (never negative ages)', () => {
    const a = attentionOf(office(waiting('w', T0)), T0 - 5000).sessions['w']
    expect(a).toMatchObject({ waitAgeMs: 0, quietForMs: 0 })
  })

  it('totals count every session once: waiting, else quiet, else active', () => {
    const state = office(
      waiting('w1', T0),
      waiting('w2', T0 - QUIET_MS * 2),
      session('a1', T0),
      session('a2', T0 - QUIET_MS + 1),
      session('q1', T0 - QUIET_MS)
    )
    expect(attentionOf(state, T0).totals).toEqual({ waiting: 2, active: 2, quiet: 1 })
    expect(attentionOf(office(), T0)).toEqual({
      sessions: {},
      totals: { waiting: 0, active: 0, quiet: 0 }
    })
  })

  it('keeps hostile ids as own keys of a plain object', () => {
    const a = attentionOf(office(session('__proto__', T0), session('constructor', T0)), T0)
    expect(Object.getPrototypeOf(a.sessions)).toBe(Object.prototype)
    expect(Object.hasOwn(a.sessions, '__proto__')).toBe(true)
    expect(Object.hasOwn(a.sessions, 'constructor')).toBe(true)
    expect(a.totals.active).toBe(2)
  })
})

describe('sessionOrder', () => {
  it('waiting (oldest wait first) → active (most recent first) → quiet (most recent first)', () => {
    const now = T0 + 60 * 60_000
    const state = office(
      session('quiet-old', T0),
      session('active-new', now - 1000),
      waiting('wait-new', now - 2000),
      session('quiet-new', now - QUIET_MS - 1),
      session('active-old', now - 60_000),
      waiting('wait-old', now - 30 * 60_000, now - 100)
    )
    expect(sessionOrder(attentionOf(state, now))).toEqual([
      'wait-old',
      'wait-new',
      'active-new',
      'active-old',
      'quiet-new',
      'quiet-old'
    ])
  })

  it('breaks ties by id', () => {
    const tie: SessionAttention = {
      waitingApproval: false,
      staleWait: false,
      quiet: false,
      quietForMs: 5,
      blockedTools: []
    }
    expect(sessionOrder({ sessions: { b: tie, a: tie, c: tie } })).toEqual(['a', 'b', 'c'])
  })
})

describe('formatAge', () => {
  it.each([
    [0, '0:00'],
    [999, '0:00'],
    [1000, '0:01'],
    [42_000, '0:42'],
    [59_999, '0:59'],
    [60_000, '1m'],
    [3 * 60_000 + 59_000, '3m'],
    [23 * 60_000, '23m'],
    [59 * 60_000 + 59_999, '59m'],
    [60 * 60_000, '1h 0m'],
    [65 * 60_000, '1h 5m'],
    [25 * 60 * 60_000 + 7 * 60_000, '25h 7m'],
    [-5000, '0:00'],
    [Number.NaN, '0:00'],
    [Number.POSITIVE_INFINITY, '0:00']
  ])('%d ms → %s', (ms, label) => {
    expect(formatAge(ms)).toBe(label)
  })
})

describe('msUntilAttentionChange', () => {
  it('is the time to the nearest quiet or stale crossing', () => {
    const state = office(session('s', T0), waiting('w', T0 + 1000))
    // stale at T0 + 1000 + 10 min comes before quiet at T0 + 15 min
    expect(msUntilAttentionChange(state, T0 + 2000)).toBe(STALE_WAIT_MS - 1000)
    expect(msUntilAttentionChange(state, T0 + 1000 + STALE_WAIT_MS)).toBe(
      QUIET_MS - STALE_WAIT_MS - 1000
    )
  })

  it('is Infinity when every session has crossed already, or there are none', () => {
    const state = office(session('s', T0), waiting('w', T0))
    expect(msUntilAttentionChange(state, T0 + QUIET_MS)).toBe(Infinity)
    expect(msUntilAttentionChange(office(), T0)).toBe(Infinity)
  })
})
