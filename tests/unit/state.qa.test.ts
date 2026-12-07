// event-ingest US-005 — independent QA tests (qa-engineer). Hook payloads are built from the
// recorded fixtures in tests/fixtures/hooks and replayed through the real pipeline
// parse → toIngestEvent → reduce/tick, plus the store's coalescing under a steady 1 kHz stream.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import {
  initialState,
  reduce,
  STATE_LIMITS,
  STATE_TIMING,
  tick
} from '../../src/main/state/reducer'
import { createStateStore, STATE_EMIT_DELAY_MS } from '../../src/main/state/store'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

const HOOKS = join(import.meta.dirname, '..', 'fixtures', 'hooks')
const T0 = 1_764_806_400_000
const { staleAfterMs, removeAfterMs, doneGraceMs } = STATE_TIMING

const fixtureCache = new Map<string, string>()

function fixture(name: string): Record<string, unknown> {
  let text = fixtureCache.get(name)
  if (text === undefined) {
    text = readFileSync(join(HOOKS, `${name}.json`), 'utf8')
    fixtureCache.set(name, text)
  }
  return JSON.parse(text) as Record<string, unknown>
}

/** A recorded hook payload with overrides, through the real parser and schema. */
function hook(name: string, overrides: Record<string, unknown> = {}, at = T0): IngestEvent {
  const raw: Record<string, unknown> = { ...fixture(name), ...overrides }
  for (const key of Object.keys(raw)) if (raw[key] === undefined) delete raw[key]
  const parsed = parseEventBody(JSON.stringify(raw))
  if (!parsed.ok) throw new Error(parsed.error)
  const result = toIngestEvent(parsed.value, at)
  if (!result.ok) throw new Error(result.error)
  return result.event
}

/** Replays `[at, fixtureName, overrides]` steps; `tick` steps run expiry. */
type Step = [number, string, Record<string, unknown>?] | [number, 'tick']
function replay(steps: Step[], start: OfficeState = initialState()): OfficeState {
  let state = start
  for (const [at, name, overrides] of steps) {
    state =
      name === 'tick'
        ? tick(state, T0 + at)
        : reduce(state, hook(name, overrides, T0 + at), T0 + at)
  }
  return state
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

const S = { session_id: 'qa-s1' }

describe('QA US-005: parallel subagents with interleaved tool events', () => {
  const A = { ...S, agent_id: 'agent-A', agent_type: 'Explore' }
  const B = { ...S, agent_id: 'agent-B', agent_type: 'code-reviewer' }
  const state = replay([
    [0, 'user-prompt-submit', S],
    [10, 'subagent-start', A],
    [11, 'subagent-start', B],
    [20, 'subagent-pre-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }],
    [21, 'subagent-pre-tool-use-read', { ...B, tool_use_id: 'toolu_B1' }],
    // B's post arrives first; then a post for A with B's id (cannot happen, must not clear A)
    [30, 'subagent-post-tool-use-read', { ...B, tool_use_id: 'toolu_B1' }],
    [31, 'subagent-post-tool-use-read', { ...A, tool_use_id: 'toolu_B1' }],
    // main runs a tool in parallel with the subagents
    [32, 'pre-tool-use-bash', { ...S, tool_use_id: 'toolu_M1' }]
  ])

  it('attributes every tool event to its own agent by agent_id and tool_use_id', () => {
    const agents = state.sessions['qa-s1'].agents
    expect(Object.keys(agents).sort()).toEqual(['agent-A', 'agent-B', 'main'])
    expect(agents['agent-A']).toMatchObject({ type: 'Explore', isMain: false })
    expect(agents['agent-A'].activities?.at(-1)).toMatchObject({
      tool: 'Read',
      toolUseId: 'toolu_A1',
      since: T0 + 20
    })
    expect(agents['agent-B'].activities).toBeUndefined()
    expect(agents['agent-B'].type).toBe('code-reviewer')
    expect(agents['main'].activities?.at(-1)).toMatchObject({ tool: 'Bash', toolUseId: 'toolu_M1' })
  })

  it('stopping one subagent leaves the other running; done is removed after the grace', () => {
    let s = replay([[40, 'subagent-stop', B]], state)
    expect(s.sessions['qa-s1'].agents['agent-B'].done).toBe(T0 + 40)
    expect(s.sessions['qa-s1'].agents['agent-A'].activities?.at(-1)?.tool).toBe('Read')
    s = tick(s, T0 + 40 + doneGraceMs - 1)
    expect(s.sessions['qa-s1'].agents['agent-B']).toBeDefined()
    s = tick(s, T0 + 40 + doneGraceMs)
    expect(s.sessions['qa-s1'].agents['agent-B']).toBeUndefined()
    expect(s.sessions['qa-s1'].agents['agent-A'].activities?.at(-1)?.toolUseId).toBe('toolu_A1')
  })

  it('a main-agent PostToolUse never clears a subagent activity with the same tool_use_id', () => {
    const s = replay([[50, 'post-tool-use-bash', { ...S, tool_use_id: 'toolu_A1' }]], state)
    expect(s.sessions['qa-s1'].agents['agent-A'].activities?.at(-1)?.toolUseId).toBe('toolu_A1')
    expect(s.sessions['qa-s1'].agents['main'].activities?.at(-1)?.toolUseId).toBe('toolu_M1')
  })
})

describe('QA US-005: approval wait vs. other agents (AC3)', () => {
  const A = { ...S, agent_id: 'agent-A', agent_type: 'Explore' }
  const waiting = replay([
    [0, 'user-prompt-submit', S],
    [10, 'subagent-start', A],
    [20, 'subagent-pre-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }],
    [30, 'pre-tool-use-bash', { ...S, tool_use_id: 'toolu_M1' }],
    [31, 'notification-permission', S]
  ])

  it('permission_prompt sets waiting=approval', () => {
    expect(waiting.sessions['qa-s1'].waiting).toBe('approval')
  })

  it('an unrelated (unmatched) PostToolUse does not clear the wait', () => {
    const s = replay(
      [[40, 'subagent-post-tool-use-read', { ...A, tool_use_id: 'toolu_other' }]],
      waiting
    )
    expect(s.sessions['qa-s1'].waiting).toBe('approval')
  })

  // QA F1 (fixed by the AC3 amendment): the prompt carries no agent_id, so the wait is tied to
  // the calls open at prompt time (main's Bash and A's Read). A's routine traffic only narrows
  // the scope; main's Bash stays blocked and the wait stays visible.
  it('another subagent finishing its tool keeps the approval wait (main still blocked)', () => {
    const s = replay(
      [[40, 'subagent-post-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }]],
      waiting
    )
    expect(s.sessions['qa-s1'].waiting).toBe('approval')
    expect(s.sessions['qa-s1'].approval).toEqual({
      agentIds: ['main'],
      tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_M1' }]
    })
    // The main agent is still blocked on the tool needing approval.
    expect(s.sessions['qa-s1'].agents['main'].activities?.at(-1)?.toolUseId).toBe('toolu_M1')
  })

  it('another subagent starting a tool keeps the approval wait', () => {
    const s = replay(
      [[40, 'subagent-pre-tool-use-read', { ...A, tool_use_id: 'toolu_A2' }]],
      waiting
    )
    expect(s.sessions['qa-s1'].waiting).toBe('approval')
    expect(s.sessions['qa-s1'].approval?.agentIds).toEqual(['main'])
  })

  it('the PostToolUse of the approved tool unblocks main; the wait ends with the last call', () => {
    let s = replay([[40, 'post-tool-use-bash', { ...S, tool_use_id: 'toolu_M1' }]], waiting)
    expect(s.sessions['qa-s1'].agents['main'].activities).toBeUndefined()
    // Without agent_id we cannot tell which open call was blocked: A's stays in scope.
    expect(s.sessions['qa-s1'].approval?.agentIds).toEqual(['agent-A'])
    s = replay([[41, 'subagent-post-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }]], s)
    expect(s.sessions['qa-s1'].waiting).toBeUndefined()
    expect('approval' in s.sessions['qa-s1']).toBe(false)
  })

  it('with agent_id on the prompt only that agent is blocked; others never clear it', () => {
    let s = replay([
      [0, 'user-prompt-submit', S],
      [10, 'subagent-start', A],
      [20, 'subagent-pre-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }],
      [30, 'pre-tool-use-bash', { ...S, tool_use_id: 'toolu_M1' }],
      [31, 'notification-permission', { ...S, agent_id: 'agent-A' }]
    ])
    expect(s.sessions['qa-s1'].approval).toEqual({
      agentIds: ['agent-A'],
      tools: [{ agentId: 'agent-A', tool: 'Read', toolUseId: 'toolu_A1' }]
    })
    s = replay(
      [
        [40, 'post-tool-use-bash', { ...S, tool_use_id: 'toolu_M1' }],
        [41, 'pre-tool-use-bash', { ...S, tool_use_id: 'toolu_M2' }]
      ],
      s
    )
    expect(s.sessions['qa-s1'].waiting).toBe('approval')
    s = replay([[50, 'subagent-post-tool-use-read', { ...A, tool_use_id: 'toolu_A1' }]], s)
    expect(s.sessions['qa-s1'].waiting).toBeUndefined()
  })

  it('a stale session keeps its approval wait until removed', () => {
    let s = tick(waiting, T0 + 31 + staleAfterMs)
    expect(s.sessions['qa-s1']).toMatchObject({ status: 'stale', waiting: 'approval' })
    s = tick(s, T0 + 31 + removeAfterMs)
    expect(s.sessions['qa-s1']).toBeUndefined()
  })

  it('idle_prompt → input, cleared by UserPromptSubmit; Stop → idle', () => {
    let s = replay([[100, 'stop', S]], waiting)
    expect(s.sessions['qa-s1']).toMatchObject({ status: 'idle' })
    expect(s.sessions['qa-s1'].waiting).toBeUndefined()
    s = replay([[200, 'notification-idle', S]], s)
    expect(s.sessions['qa-s1'].waiting).toBe('input')
    s = replay([[300, 'user-prompt-submit', S]], s)
    expect(s.sessions['qa-s1'].waiting).toBeUndefined()
    expect(s.sessions['qa-s1'].status).toBe('working')
  })
})

describe('QA US-005: SessionEnd and time boundaries (AC4)', () => {
  it('SessionEnd for an unknown session returns the same state object', () => {
    const state = replay([[0, 'user-prompt-submit', S]])
    expect(reduce(state, hook('session-end', { session_id: 'nope' }), T0 + 1)).toBe(state)
    const empty = initialState()
    expect(reduce(empty, hook('session-end', { session_id: 'toString' }), T0)).toBe(empty)
  })

  it('SessionEnd removes a stale session too, and a removed session can come back', () => {
    let s = tick(replay([[0, 'user-prompt-submit', S]]), T0 + staleAfterMs)
    expect(s.sessions['qa-s1'].status).toBe('stale')
    s = replay([[staleAfterMs + 1, 'session-end', S]], s)
    expect(s.sessions['qa-s1']).toBeUndefined()
    s = replay([[staleAfterMs + 2, 'pre-tool-use-bash', S]], s)
    expect(s.sessions['qa-s1'].status).toBe('working')
  })

  it('stale exactly at 30 min (not 1 ms before), removed exactly at 2 h (not 1 ms before)', () => {
    const s = replay([[0, 'session-start', S]])
    expect(tick(s, T0 + staleAfterMs - 1)).toBe(s)
    const stale = tick(s, T0 + staleAfterMs)
    expect(stale.sessions['qa-s1'].status).toBe('stale')
    expect(tick(stale, T0 + staleAfterMs + 1)).toBe(stale)
    expect(tick(stale, T0 + removeAfterMs - 1).sessions['qa-s1']).toBeDefined()
    expect(tick(stale, T0 + removeAfterMs).sessions['qa-s1']).toBeUndefined()
    // a single late tick (app asleep) removes directly, without passing through stale
    expect(tick(s, T0 + removeAfterMs).sessions).toEqual({})
  })

  it('any event (even an unmatched PostToolUse) resets the staleness clock', () => {
    let s = replay([[0, 'pre-tool-use-bash', S]])
    s = replay([[staleAfterMs - 1, 'post-tool-use-bash', { ...S, tool_use_id: 'x' }]], s)
    expect(tick(s, T0 + staleAfterMs).sessions['qa-s1'].status).toBe('working')
    expect(tick(s, T0 + 2 * staleAfterMs - 1).sessions['qa-s1'].status).toBe('stale')
  })
})

describe('QA US-005: caps under churn (AC5)', () => {
  it('200 sessions churned: never more than 64; the 64 most recent survive, in order', () => {
    let s = initialState()
    for (let i = 0; i < 200; i++) {
      s = reduce(s, hook('user-prompt-submit', { session_id: `sess-${i}` }), T0 + i)
      expect(Object.keys(s.sessions).length).toBeLessThanOrEqual(STATE_LIMITS.sessions)
    }
    const kept = Object.keys(s.sessions).sort((a, b) => +a.slice(5) - +b.slice(5))
    expect(kept).toEqual(Array.from({ length: 64 }, (_, i) => `sess-${136 + i}`))
  })

  it('evicts stale sessions (least recent first) before any active one', () => {
    let s = initialState()
    for (let i = 0; i < 64; i++) {
      s = reduce(s, hook('user-prompt-submit', { session_id: `sess-${i}` }), T0 + i)
    }
    // sessions 0..9 go stale; 10..63 are refreshed afterwards… except 10, kept least recent
    s = tick(s, T0 + staleAfterMs + 9)
    s = reduce(s, hook('user-prompt-submit', { session_id: 'sess-5' }), T0 + staleAfterMs + 20)
    const staleIds = Object.values(s.sessions)
      .filter((x) => x.status === 'stale')
      .map((x) => x.id)
    expect(staleIds.sort()).toEqual(
      [
        'sess-0',
        'sess-1',
        'sess-2',
        'sess-3',
        'sess-4',
        'sess-6',
        'sess-7',
        'sess-8',
        'sess-9'
      ].sort()
    )
    s = reduce(s, hook('session-start', { session_id: 'new-1' }), T0 + staleAfterMs + 30)
    expect(s.sessions['sess-0']).toBeUndefined()
    expect(s.sessions['sess-10']).toBeDefined()
    s = reduce(s, hook('session-start', { session_id: 'new-2' }), T0 + staleAfterMs + 31)
    expect(s.sessions['sess-1']).toBeUndefined()
    expect(Object.keys(s.sessions)).toHaveLength(64)
  })

  it('40 subagents churned in one session: ≤ 32, finished evicted oldest-done first', () => {
    let s = replay([[0, 'user-prompt-submit', S]])
    for (let i = 0; i < 32; i++) {
      s = replay([[1 + i, 'subagent-start', { ...S, agent_id: `a${i}` }]], s)
    }
    // a5 finishes first, then a2, then a9
    s = replay(
      [
        [100, 'subagent-stop', { ...S, agent_id: 'a5' }],
        [101, 'subagent-stop', { ...S, agent_id: 'a2' }],
        [102, 'subagent-stop', { ...S, agent_id: 'a9' }]
      ],
      s
    )
    const ids = (): string[] => Object.keys(s.sessions['qa-s1'].agents)
    s = replay([[200, 'subagent-start', { ...S, agent_id: 'n0' }]], s)
    expect(ids()).not.toContain('a5')
    s = replay([[201, 'subagent-start', { ...S, agent_id: 'n1' }]], s)
    expect(ids()).not.toContain('a2')
    s = replay([[202, 'subagent-pre-tool-use-read', { ...S, agent_id: 'n2' }]], s)
    expect(ids()).not.toContain('a9')
    // no finished left: oldest started (a0) goes next, main never
    s = replay([[203, 'subagent-start', { ...S, agent_id: 'n3' }]], s)
    expect(ids()).not.toContain('a0')
    for (let i = 4; i < 40; i++) {
      s = replay([[300 + i, 'subagent-start', { ...S, agent_id: `n${i}` }]], s)
      expect(ids().length).toBe(STATE_LIMITS.subagents + 1)
      expect(ids()).toContain('main')
    }
  })

  it('subagent ids that look like integers still evict by start time, not key order', () => {
    let s = replay([[0, 'user-prompt-submit', S]])
    for (let i = 0; i < 32; i++) {
      s = replay([[1 + i, 'subagent-start', { ...S, agent_id: String(1000 - i) }]], s)
    }
    s = replay([[100, 'subagent-start', { ...S, agent_id: 'late' }]], s)
    expect(s.sessions['qa-s1'].agents['1000']).toBeUndefined()
    expect(s.sessions['qa-s1'].agents['969']).toBeDefined()
  })
})

describe('QA US-005: prototype-like ids', () => {
  const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']

  it('empty state does not report inherited sessions', () => {
    const s = initialState()
    for (const id of ids) expect(s.sessions[id]).toBeUndefined()
    // PostToolUse for "toString" on empty state must create a session, not crash
    const after = reduce(s, hook('post-tool-use-bash', { session_id: 'toString' }), T0)
    expect(Object.keys(after.sessions)).toEqual(['toString'])
  })

  it('works as session ids and agent ids through the full pipeline', () => {
    let s = initialState()
    for (const id of ids) {
      s = replay(
        [
          [0, 'session-start', { session_id: id }],
          [1, 'subagent-start', { session_id: id, agent_id: id, agent_type: id }],
          [2, 'subagent-pre-tool-use-read', { session_id: id, agent_id: id, tool_use_id: id }]
        ],
        s
      )
    }
    expect(Object.keys(s.sessions).sort()).toEqual([...ids].sort())
    expect(Object.getPrototypeOf(s.sessions)).toBeNull()
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    for (const id of ids) {
      const session = s.sessions[id]
      expect(Object.hasOwn(s.sessions, id)).toBe(true)
      expect(session.id).toBe(id)
      expect(Object.hasOwn(session.agents, id)).toBe(true)
      expect(session.agents[id]).toMatchObject({ id, type: id, isMain: false })
      expect(session.agents[id].activities?.at(-1)?.toolUseId).toBe(id)
    }
    // ending them removes them, one at a time
    for (const id of ids) s = replay([[3, 'session-end', { session_id: id }]], s)
    expect(Object.keys(s.sessions)).toEqual([])
    expect(Object.prototype.toString).toBeTypeOf('function')
  })

  it('the hostile-proto fixture does not pollute Object.prototype', () => {
    const s = reduce(initialState(), hook('hostile-proto'), T0)
    expect(Object.keys(s.sessions)).toHaveLength(1)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(({} as Record<string, unknown>)['isAdmin']).toBeUndefined()
  })
})

describe('QA US-005: purity, immutability and invariants under a random stream', () => {
  // Deterministic PRNG (mulberry32).
  function rng(seed: number): () => number {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const NAMES = [
    'session-start',
    'user-prompt-submit',
    'pre-tool-use-bash',
    'post-tool-use-bash',
    'post-tool-use-failure-read',
    'subagent-start',
    'subagent-stop',
    'subagent-pre-tool-use-read',
    'subagent-post-tool-use-read',
    'notification-permission',
    'notification-idle',
    'stop',
    'session-end',
    'hostile-unknown-event'
  ]

  // Invariants are checked in plain JS and asserted once per event: ~1.4M individual
  // `expect()` calls made this test take ~4.7 s (the reducer itself needs ~25 ms here).
  function violations(next: OfficeState): string[] {
    const out: string[] = []
    const sessions = Object.values(next.sessions)
    if (sessions.length > STATE_LIMITS.sessions) out.push(`${sessions.length} sessions`)
    for (const s of sessions) {
      if (s.agents['main']?.isMain !== true) out.push(`${s.id}: no main agent`)
      const subs = Object.values(s.agents).filter((a) => !a.isMain)
      if (subs.length > STATE_LIMITS.subagents) out.push(`${s.id}: ${subs.length} subagents`)
      for (const a of Object.values(s.agents)) {
        if (a.done !== undefined && a.activities !== undefined)
          out.push(`${s.id}/${a.id}: done + busy`)
        // activities: omitted when empty, never above the per-agent cap
        if (
          a.activities !== undefined &&
          (a.activities.length === 0 || a.activities.length > STATE_LIMITS.activities)
        ) {
          out.push(`${s.id}/${a.id}: ${a.activities.length} activities`)
        }
      }
      if (![undefined, 'approval', 'input'].includes(s.waiting)) out.push(`${s.id}: waiting`)
      if (!['working', 'idle', 'stale'].includes(s.status)) out.push(`${s.id}: status`)
      // the approval scope exists exactly while waiting for approval and is never empty
      if ((s.approval !== undefined) !== (s.waiting === 'approval')) out.push(`${s.id}: approval`)
      if (s.approval && s.approval.agentIds.length === 0) out.push(`${s.id}: empty scope`)
      for (const ref of s.approval?.tools ?? []) {
        if (!s.approval!.agentIds.includes(ref.agentId)) out.push(`${s.id}: orphan tool ref`)
      }
    }
    return out
  }

  it('never mutates frozen input; caps and invariants hold over 5000 events', () => {
    const random = rng(1234)
    const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)]
    let state = deepFreeze(initialState())
    let now = T0
    for (let i = 0; i < 5000; i++) {
      now += Math.floor(random() * 120_000)
      const before = JSON.stringify(state)
      let next: OfficeState
      if (random() < 0.1) {
        next = tick(state, now)
      } else {
        const session = `s${Math.floor(random() * 80)}`
        const agent = `a${Math.floor(random() * 40)}`
        const name = pick(NAMES)
        const overrides: Record<string, unknown> = {
          session_id: session,
          tool_use_id: `t${Math.floor(random() * 5)}`
        }
        if (name.startsWith('subagent')) overrides['agent_id'] = agent
        // some prompts name their agent (precise scope path), some do not (fallback)
        if (name === 'notification-permission' && random() < 0.5) overrides['agent_id'] = agent
        next = reduce(state, hook(name, overrides, now), now)
      }
      if (JSON.stringify(state) !== before) expect.fail(`input mutated at event ${i}`)
      const broken = violations(next)
      if (broken.length > 0) expect.fail(`event ${i}: ${broken.join('; ')}`)
      state = deepFreeze(next)
    }
    // ~0.7 s alone; JSON.stringify + deepFreeze of the whole state per event make it CPU-bound, and
    // under parallel load it passed vitest's 5 s default (US-007 M2). The work is fixed (seeded), so
    // a generous timeout changes no assertion.
  }, 30_000)
})

describe('QA US-005: store under a steady 1 kHz stream', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('emits at most once per 50 ms, each emit carries the then-latest state, last state wins', () => {
    const store = createStateStore({ now: () => Date.now() })
    const emits: { at: number; state: OfficeState; latest: boolean }[] = []
    store.subscribe((state) =>
      emits.push({ at: Date.now(), state, latest: state === store.getState() })
    )
    store.start()
    const ms = 2000
    for (let t = 0; t < ms; t++) {
      store.apply(
        hook('pre-tool-use-bash', { session_id: `s${t % 3}`, tool_use_id: `t${t}` }, Date.now())
      )
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(STATE_EMIT_DELAY_MS)
    expect(emits.length).toBeGreaterThan(0)
    expect(emits.length).toBeLessThanOrEqual(Math.ceil(ms / STATE_EMIT_DELAY_MS) + 1)
    for (let i = 1; i < emits.length; i++) {
      expect(emits[i].at - emits[i - 1].at).toBeGreaterThanOrEqual(STATE_EMIT_DELAY_MS)
    }
    for (const e of emits) expect(e.latest).toBe(true)
    const last = emits[emits.length - 1].state
    expect(last).toBe(store.getState())
    expect(last.sessions['s1'].agents['main'].activities?.at(-1)?.toolUseId).toBe(`t${ms - 1}`)
    // quiet afterwards: the 1 s expiry tick changes nothing → no more emits
    const count = emits.length
    vi.advanceTimersByTime(10_000)
    expect(emits.length).toBe(count)
    store.stop()
  })

  it('no emit for no-op events (unknown kind, SessionEnd for unknown session)', () => {
    const store = createStateStore({ now: () => Date.now() })
    const listener = vi.fn()
    store.subscribe(listener)
    for (let i = 0; i < 1000; i++) {
      store.apply(hook('hostile-unknown-event', {}, Date.now()))
      store.apply(hook('session-end', { session_id: 'ghost' }, Date.now()))
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(1000)
    expect(listener).not.toHaveBeenCalled()
    expect(store.getState().updatedAt).toBe(0)
  })

  it('the expiry tick emits stale and removal changes through the same coalescing', () => {
    const store = createStateStore({ now: () => Date.now() })
    const seen: OfficeState[] = []
    store.subscribe((s) => seen.push(s))
    store.start()
    store.apply(hook('user-prompt-submit', S, Date.now()))
    vi.advanceTimersByTime(STATE_EMIT_DELAY_MS)
    expect(seen).toHaveLength(1)
    vi.advanceTimersByTime(staleAfterMs)
    expect(seen.at(-1)!.sessions['qa-s1'].status).toBe('stale')
    vi.advanceTimersByTime(removeAfterMs - staleAfterMs)
    expect(seen.at(-1)!.sessions['qa-s1']).toBeUndefined()
    expect(seen).toHaveLength(3)
    store.stop()
  })
})

// Re-verification after fix round 1 (amended AC2/AC3/AC5, QA F1–F3).
describe('QA US-005 re-verify: scoped approval waits (amended AC3)', () => {
  function rng(seed: number): () => number {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const SID = 'qa-rv'
  const A = 'agent-A'
  /** Subagent event (agent_id set) or main event (agent_id removed). */
  const as = (agent: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    session_id: SID,
    agent_id: agent === 'main' ? undefined : agent,
    agent_type: agent === 'main' ? undefined : 'Explore',
    ...extra
  })
  const pre = (agent: string, id: string, fixtureName = 'subagent-pre-tool-use-read'): Step => [
    0,
    fixtureName,
    as(agent, { tool_use_id: id })
  ]

  /**
   * main has a Task (spawner) and a Bash open, A a Read, B nothing; C started. `named`: the
   * prompt carries agent_id A. Otherwise the fallback: main's Bash is ended first so the open
   * calls at prompt time are Task (excluded) and A's Read → scope {A}.
   */
  function blocked(named: boolean): OfficeState {
    const steps: Step[] = [
      [0, 'user-prompt-submit', as('main')],
      pre('main', 'tT', 'pre-tool-use-task'),
      [0, 'subagent-start', as(A)],
      [0, 'subagent-start', as('agent-B')],
      [0, 'subagent-start', as('agent-C')],
      pre(A, 'tA1'),
      pre('main', 'tM1', 'pre-tool-use-bash')
    ]
    if (!named) steps.push([0, 'post-tool-use-bash', as('main', { tool_use_id: 'tM1' })])
    steps.push([0, 'notification-permission', named ? as(A) : as('main')])
    const s = replay(steps.map(([, n, o]) => [1, n, o] as Step))
    expect(s.sessions[SID].approval).toEqual({
      agentIds: [A],
      tools: [{ agentId: A, tool: 'Read', toolUseId: 'tA1' }]
    })
    return s
  }

  const OTHERS = ['main', 'agent-B', 'agent-C', 'agent-D', 'agent-E', '__proto__', 'constructor']
  const IDS = ['tA1', 'tM1', 'tT', 'tB1', 'tX', '__proto__']

  /** One random event from an agent that is not A (no UPS / Stop / SessionEnd / idle_prompt). */
  function otherEvent(random: () => number): Step {
    const agent = OTHERS[Math.floor(random() * OTHERS.length)]
    const id = IDS[Math.floor(random() * IDS.length)]
    const main = agent === 'main'
    const options: Step[] = [
      [
        0,
        main ? 'pre-tool-use-bash' : 'subagent-pre-tool-use-read',
        as(agent, { tool_use_id: id })
      ],
      [
        0,
        main ? 'post-tool-use-bash' : 'subagent-post-tool-use-read',
        as(agent, { tool_use_id: id })
      ],
      [0, 'post-tool-use-failure-read', as(agent, { tool_use_id: id })],
      [0, 'pre-tool-use-task', as(agent, { tool_use_id: id })],
      [0, 'hostile-unknown-event', as(agent)]
    ]
    if (!main) {
      options.push([0, 'subagent-start', as(agent)], [0, 'subagent-stop', as(agent)])
    }
    // another agent's own prompt merges into the scope (never replaces A)
    if (random() < 0.05) options.push([0, 'notification-permission', as(agent)])
    return options[Math.floor(random() * options.length)]
  }

  for (const named of [true, false]) {
    const path = named ? 'agent_id path' : 'fallback path (Task excluded)'

    it(`${path}: 300 random interleavings of other agents' events never clear A's wait`, () => {
      const problems: string[] = []
      for (let seed = 1; seed <= 300; seed++) {
        const random = rng(seed)
        let s = blocked(named)
        let now = T0 + 10
        for (let i = 0; i < 60; i++) {
          now += Math.floor(random() * 3000)
          if (random() < 0.1) {
            s = tick(s, now)
          } else {
            const [, name, overrides] = otherEvent(random) as [
              number,
              string,
              Record<string, unknown>
            ]
            s = reduce(s, hook(name, overrides, now), now)
          }
          const session = s.sessions[SID]
          const scope = session?.approval
          if (
            session?.waiting !== 'approval' ||
            !scope?.agentIds.includes(A) ||
            !scope.tools.some((ref) => ref.agentId === A && ref.toolUseId === 'tA1') ||
            session.agents[A]?.activities?.at(-1)?.toolUseId !== 'tA1'
          ) {
            problems.push(
              `seed ${seed} step ${i}: ${JSON.stringify(scope)} ${session?.waiting} agents=${Object.keys(session?.agents ?? {}).join(',')}`
            )
            break
          }
        }
        // (tick prunes removed agents from the scope — see the "prompt naming a finished
        // subagent" test.)
        // A's own end of the blocked call removes A; UPS then clears anything merged in
        s = replay([[20_000, 'subagent-post-tool-use-read', as(A, { tool_use_id: 'tA1' })]], s)
        if (s.sessions[SID].approval?.agentIds.includes(A)) problems.push(`seed ${seed}: A kept`)
        s = replay([[20_001, 'user-prompt-submit', as('main')]], s)
        if (s.sessions[SID].waiting !== undefined) problems.push(`seed ${seed}: UPS kept wait`)
      }
      expect(problems).toEqual([])
    })

    const clearing: [string, Step][] = [
      [
        'A PostToolUse of the blocked call',
        [5, 'subagent-post-tool-use-read', as(A, { tool_use_id: 'tA1' })]
      ],
      [
        'A PostToolUseFailure of the blocked call',
        [5, 'post-tool-use-failure-read', as(A, { tool_use_id: 'tA1' })]
      ],
      ['A starts a new tool', [5, 'subagent-pre-tool-use-read', as(A, { tool_use_id: 'tA2' })]],
      ['SubagentStop of A', [5, 'subagent-stop', as(A)]],
      ['UserPromptSubmit', [5, 'user-prompt-submit', as('main')]],
      ['Stop', [5, 'stop', as('main')]]
    ]
    for (const [label, step] of clearing) {
      it(`${path}: ${label} clears the wait`, () => {
        const s = replay([step], blocked(named)).sessions[SID]
        expect(s.waiting).toBeUndefined()
        expect('approval' in s).toBe(false)
      })
    }

    it(`${path}: SessionEnd removes the waiting session`, () => {
      const s = replay([[5, 'session-end', as('main')]], blocked(named))
      expect(s.sessions[SID]).toBeUndefined()
    })

    it(`${path}: idle_prompt while approval is pending (documents current behaviour)`, () => {
      // Amended AC3 lists no idle_prompt among the approval-clearing events; the reducer
      // replaces the approval wait with an input wait, which any agent's PreToolUse then clears.
      let s = replay([[5, 'notification-idle', as('main')]], blocked(named))
      expect(s.sessions[SID].waiting).toBe('input')
      s = replay([[6, 'pre-tool-use-bash', as('agent-B', { tool_use_id: 'tB9' })]], s)
      expect(s.sessions[SID].waiting).toBeUndefined()
    })
  }

  it('a second prompt merges: A and B both blocked; ending one keeps the other', () => {
    let s = blocked(true)
    s = replay(
      [
        [5, 'subagent-pre-tool-use-read', as('agent-B', { tool_use_id: 'tB1' })],
        [6, 'notification-permission', as('agent-B')]
      ],
      s
    )
    expect(s.sessions[SID].approval?.agentIds).toEqual([A, 'agent-B'])
    s = replay([[7, 'subagent-post-tool-use-read', as(A, { tool_use_id: 'tA1' })]], s)
    expect(s.sessions[SID]).toMatchObject({
      waiting: 'approval',
      approval: { agentIds: ['agent-B'] }
    })
    // the same prompt repeated does not duplicate entries
    s = replay([[8, 'notification-permission', as('agent-B')]], s)
    expect(s.sessions[SID].approval?.tools).toHaveLength(1)
    s = replay([[9, 'subagent-post-tool-use-read', as('agent-B', { tool_use_id: 'tB1' })]], s)
    expect(s.sessions[SID].waiting).toBeUndefined()
  })

  it('fallback narrowing: main Bash + A Read open; Bash ends → A still shown blocked', () => {
    let s = replay([
      [0, 'user-prompt-submit', as('main')],
      [1, 'subagent-start', as(A)],
      [2, 'subagent-pre-tool-use-read', as(A, { tool_use_id: 'tA1' })],
      [3, 'pre-tool-use-bash', as('main', { tool_use_id: 'tM1' })],
      [4, 'notification-permission', as('main')]
    ])
    expect(s.sessions[SID].approval?.agentIds.sort()).toEqual([A, 'main'].sort())
    s = replay([[5, 'post-tool-use-bash', as('main', { tool_use_id: 'tM1' })]], s)
    expect(s.sessions[SID].approval?.agentIds).toEqual([A])
    // a third, unscoped agent cannot clear it
    s = replay(
      [
        [6, 'subagent-start', as('agent-Z')],
        [7, 'subagent-pre-tool-use-read', as('agent-Z', { tool_use_id: 'tA1' })],
        [8, 'subagent-post-tool-use-read', as('agent-Z', { tool_use_id: 'tA1' })],
        [9, 'subagent-stop', as('agent-Z')]
      ],
      s
    )
    expect(s.sessions[SID].approval?.agentIds).toEqual([A])
  })

  it('prototype-like agent and tool_use ids work inside a scope', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      let s = replay([
        [0, 'user-prompt-submit', as('main')],
        [1, 'subagent-start', as(id)],
        [2, 'subagent-pre-tool-use-read', as(id, { tool_use_id: id })],
        [3, 'notification-permission', as(id)]
      ])
      expect(s.sessions[SID].approval).toEqual({
        agentIds: [id],
        tools: [{ agentId: id, tool: 'Read', toolUseId: id }]
      })
      s = replay([[4, 'pre-tool-use-bash', as('main', { tool_use_id: id })]], s)
      s = replay([[5, 'post-tool-use-bash', as('main', { tool_use_id: id })]], s)
      expect(s.sessions[SID].waiting).toBe('approval')
      s = replay([[6, 'subagent-post-tool-use-read', as(id, { tool_use_id: id })]], s)
      expect(s.sessions[SID].waiting).toBeUndefined()
      expect(({} as Record<string, unknown>)[id === '__proto__' ? 'polluted' : 'x']).toBeUndefined()
    }
  })

  it('a scoped subagent is never evicted by the cap (33rd subagent started by another agent) — R2', () => {
    // A is the oldest-started live subagent; 31 more start, then one more from elsewhere.
    let s = blocked(true)
    for (let i = 0; i < 29; i++) s = replay([[10 + i, 'subagent-start', as(`x${i}`)]], s)
    expect(Object.keys(s.sessions[SID].agents)).toHaveLength(33)
    s = replay([[100, 'subagent-start', as('x-new')]], s)
    // Cap eviction skips the approval scope (R2): an unscoped subagent goes, A stays blocked.
    expect(s.sessions[SID].agents[A]?.activities?.at(-1)?.toolUseId).toBe('tA1')
    expect(s.sessions[SID].agents['x-new']).toBeDefined()
    expect(Object.keys(s.sessions[SID].agents)).toHaveLength(33)
    expect(s.sessions[SID].waiting).toBe('approval')
    expect(s.sessions[SID].approval?.agentIds).toContain(A)
  })

  it('a prompt naming a finished subagent: tick prunes it, the wait stays until UPS/Stop — R3', () => {
    let s = blocked(true)
    s = replay(
      [
        [5, 'subagent-start', as('agent-F')],
        [6, 'subagent-stop', as('agent-F')],
        [7, 'notification-permission', as('agent-F')]
      ],
      replay([[4, 'subagent-post-tool-use-read', as(A, { tool_use_id: 'tA1' })]], s)
    )
    expect(s.sessions[SID].approval?.agentIds).toEqual(['agent-F'])
    s = tick(s, T0 + 7 + STATE_TIMING.doneGraceMs)
    // tick prunes the removed agent from the scope (R3); the wait stays, shown on main
    expect(s.sessions[SID].agents['agent-F']).toBeUndefined()
    expect(s.sessions[SID].approval).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
    s = replay([[8000, 'subagent-pre-tool-use-read', as('agent-B', { tool_use_id: 'tB1' })]], s)
    expect(s.sessions[SID].waiting).toBe('approval')
    s = replay([[8001, 'user-prompt-submit', as('main')]], s)
    expect(s.sessions[SID].waiting).toBeUndefined()
  })
})

describe('QA US-005 re-verify: parallel activities and waiting-last eviction (amended AC2, AC5)', () => {
  const SID = 'qa-act'
  it('20 parallel calls: 16 newest kept; matched Post removes exactly one; dropped id is a no-op', () => {
    let s = initialState()
    for (let i = 0; i < 20; i++) {
      s = reduce(s, hook('pre-tool-use-bash', { session_id: SID, tool_use_id: `c${i}` }), T0 + i)
    }
    const ids = (): (string | undefined)[] =>
      (s.sessions[SID].agents['main'].activities ?? []).map((a) => a.toolUseId)
    expect(ids()).toEqual(Array.from({ length: 16 }, (_, i) => `c${i + 4}`))
    s = reduce(s, hook('post-tool-use-bash', { session_id: SID, tool_use_id: 'c10' }), T0 + 30)
    expect(ids()).toHaveLength(15)
    expect(ids()).not.toContain('c10')
    expect(ids().at(-1)).toBe('c19')
    const before = ids()
    s = reduce(s, hook('post-tool-use-bash', { session_id: SID, tool_use_id: 'c0' }), T0 + 31)
    expect(ids()).toEqual(before)
    // newest ends → current activity falls back to the previous newest
    s = reduce(s, hook('post-tool-use-bash', { session_id: SID, tool_use_id: 'c19' }), T0 + 32)
    expect(ids().at(-1)).toBe('c18')
    expect(s.sessions[SID].agents['main'].activities?.at(-1)?.since).toBe(T0 + 18)
  })

  it('63 waiting sessions + 1 idle newest: a new session evicts the non-waiting one', () => {
    let s = initialState()
    for (let i = 0; i < 63; i++) {
      s = reduce(s, hook('notification-permission', { session_id: `w${i}` }), T0 + i)
    }
    s = reduce(s, hook('user-prompt-submit', { session_id: 'busy' }), T0 + 100)
    s = reduce(s, hook('session-start', { session_id: 'new' }), T0 + 101)
    expect(s.sessions['busy']).toBeUndefined()
    expect(Object.values(s.sessions).filter((x) => x.waiting === 'approval')).toHaveLength(63)
    // input waits also count as waiting
    s = reduce(s, hook('notification-idle', { session_id: 'new' }), T0 + 102)
    s = reduce(s, hook('session-start', { session_id: 'new2' }), T0 + 103)
    expect(s.sessions['w0']).toBeUndefined()
    expect(s.sessions['new']).toBeDefined()
  })
})
