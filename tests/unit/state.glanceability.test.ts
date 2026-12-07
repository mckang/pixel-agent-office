// glanceability US-002: denied approvals (Esc sends no hook event), `waitingSince`, and the
// m11 rule (UserPromptSubmit / idle_prompt close the main agent's blocked call). Reducer rules
// directly and the `denied-approval` fixture (shaped like the real US-008 captures) through the
// real parser, schema and reducer. AC5: eviction and the snapshot allowlist are unchanged.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import {
  initialState,
  reduce,
  STATE_LIMITS,
  STATE_TIMING,
  tick
} from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { attentionOf } from '../../src/shared/attention'
import type { IngestEvent, OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000
const S = 'sess-1'
const SUB = 'agent-a'

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: S, project: 'acme', receivedAt: T0, ...extra }
}
const pre = (tool: string, toolUseId?: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PreToolUse', { tool, ...(toolUseId && { toolUseId }), ...extra })
const post = (tool: string, toolUseId?: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PostToolUse', { tool, ...(toolUseId && { toolUseId }), ...extra })
const prompt = (extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('Notification', { notificationType: 'permission_prompt', ...extra })
const idle = (): IngestEvent => ev('Notification', { notificationType: 'idle_prompt' })
const sub = { agentId: SUB, agentType: 'helper' }

function run(events: Array<[IngestEvent, number]>, state = initialState()): OfficeState {
  return events.reduce((acc, [event, at]) => reduce(acc, event, at), state)
}

function session(state: OfficeState, id = S): SessionState {
  const found = state.sessions[id]
  if (!found) throw new Error(`no session ${id}`)
  return found
}

const tools = (state: OfficeState, agent = 'main'): string[] =>
  (session(state).agents[agent]?.activities ?? []).map((a) => a.toolUseId ?? `~${a.tool}`)

describe('waitingSince', () => {
  it('is set when the wait becomes an approval', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [prompt(), T0 + 6000]
    ])
    expect(session(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 6000 })
  })

  it('is kept while the wait stays: unrelated events, a second prompt, a tick', () => {
    let state = run([
      [pre('Agent', 'spawn'), T0],
      [ev('SubagentStart', sub), T0 + 10],
      [pre('Read', 'r1', sub), T0 + 20],
      [pre('Bash', 'b1'), T0 + 30],
      [prompt(), T0 + 1000],
      // The subagent's read ends: the scope narrows to main, the wait stays.
      [post('Read', 'r1', sub), T0 + 2000],
      [prompt(), T0 + 3000]
    ])
    state = tick(state, T0 + 20 * 60_000)
    expect(session(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 1000 })
  })

  it('a prompt after an input wait starts a new approval wait', () => {
    const state = run([
      [idle(), T0],
      [prompt(), T0 + 500]
    ])
    expect(session(state).waitingSince).toBe(T0 + 500)
  })

  const clears: Array<[string, IngestEvent]> = [
    ['UserPromptSubmit', ev('UserPromptSubmit')],
    ['idle_prompt', idle()],
    ['main PreToolUse', pre('Read', 'r9')],
    ['matched PostToolUse', post('Bash', 'b1')],
    ['PostToolUseFailure', ev('PostToolUseFailure', { tool: 'Bash', toolUseId: 'b1' })],
    ['Stop', ev('Stop')]
  ]
  for (const [name, event] of clears) {
    it(`is removed together with the wait on ${name} (AC1)`, () => {
      const state = run([
        [pre('Bash', 'b1'), T0],
        [prompt(), T0 + 1000],
        [event, T0 + 2000]
      ])
      expect(session(state).waiting).not.toBe('approval')
      expect(session(state)).not.toHaveProperty('approval')
      expect(session(state)).not.toHaveProperty('waitingSince')
    })
  }

  it('SessionEnd removes the session together with its wait (AC1)', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [prompt(), T0 + 1000],
      [ev('SessionEnd'), T0 + 2000]
    ])
    expect(state.sessions).toEqual({})
  })

  it('is in the snapshot exactly while waiting for approval', () => {
    const waiting = run([[prompt(), T0 + 5]])
    expect(toSnapshot(waiting).sessions[S]?.waitingSince).toBe(T0 + 5)
    const cleared = reduce(waiting, ev('UserPromptSubmit'), T0 + 10)
    expect(toSnapshot(cleared).sessions[S]).not.toHaveProperty('waitingSince')
  })
})

describe('a denied approval (Esc: no event) — the wait is never silently dropped (AC2)', () => {
  it('stays through ticks without events and is marked stale after 10 min', () => {
    const waiting = run([
      [pre('Bash', 'b1'), T0],
      [prompt(), T0 + 1000]
    ])
    const later = tick(waiting, T0 + 1000 + 11 * 60_000)
    expect(later).toBe(waiting)
    const attention = attentionOf(later, T0 + 1000 + 11 * 60_000).sessions[S]
    expect(attention).toMatchObject({ waitingApproval: true, staleWait: true, quiet: false })
    expect(attention?.waitAgeMs).toBe(11 * 60_000)
  })
})

describe('m11: the main agent’s blocked call ends with the wait (AC3)', () => {
  it('UserPromptSubmit closes the scoped main call only; other main calls keep running', () => {
    const state = run([
      [pre('Agent', 'spawn'), T0],
      [pre('Bash', 'b1'), T0 + 10],
      [prompt(), T0 + 1000],
      [ev('UserPromptSubmit'), T0 + 2000]
    ])
    // The spawner is left out of the scope (another call is open), so it stays.
    expect(tools(state)).toEqual(['spawn'])
    expect(session(state).status).toBe('working')
  })

  it('closes an anonymous scoped call (no tool_use_id) by tool name', () => {
    const state = run([
      [pre('Bash'), T0],
      [prompt(), T0 + 1000],
      [ev('UserPromptSubmit'), T0 + 2000]
    ])
    expect(tools(state)).toEqual([])
  })

  it('never closes a subagent’s calls, even when they were in the fallback scope', () => {
    const state = run([
      [pre('Agent', 'spawn'), T0],
      [ev('SubagentStart', sub), T0 + 10],
      [pre('Read', 'r1', sub), T0 + 20],
      [pre('Bash', 'b1'), T0 + 30],
      [prompt(), T0 + 1000],
      [ev('UserPromptSubmit'), T0 + 2000]
    ])
    expect(tools(state)).toEqual(['spawn'])
    expect(tools(state, SUB)).toEqual(['r1'])
  })

  it('leaves main calls alone when the prompt named a subagent', () => {
    const state = run([
      [pre('Agent', 'spawn'), T0],
      [ev('SubagentStart', sub), T0 + 10],
      [pre('Bash', 'b2', sub), T0 + 20],
      [pre('Glob', 'g1'), T0 + 30],
      [prompt(sub), T0 + 1000],
      [ev('UserPromptSubmit'), T0 + 2000]
    ])
    expect(tools(state)).toEqual(['spawn', 'g1'])
    expect(tools(state, SUB)).toEqual(['b2'])
  })

  it('an orphaned wait (scope is a placeholder) closes nothing', () => {
    // The prompt names a subagent that has finished; once the store removes it the wait stays
    // on main as an orphaned placeholder without tool refs.
    let state = run([
      [pre('Bash', 'b1'), T0],
      [ev('SubagentStart', sub), T0 + 10],
      [ev('SubagentStop', sub), T0 + 20],
      [prompt(sub), T0 + 30]
    ])
    state = tick(state, T0 + 30 + STATE_TIMING.doneGraceMs)
    expect(session(state).approval).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
    state = reduce(state, ev('UserPromptSubmit'), T0 + 10_000)
    expect(session(state)).not.toHaveProperty('waiting')
    expect(tools(state)).toEqual(['b1'])
  })

  it('UserPromptSubmit without an approval wait closes nothing', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [ev('UserPromptSubmit'), T0 + 2000]
    ])
    expect(tools(state)).toEqual(['b1'])
  })

  it('idle_prompt ends an approval wait and the scoped main call as well', () => {
    const state = run([
      [pre('Agent', 'spawn'), T0],
      [pre('Bash', 'b1'), T0 + 10],
      [prompt(), T0 + 1000],
      [idle(), T0 + 61_000]
    ])
    expect(session(state)).toMatchObject({ waiting: 'input', status: 'idle' })
    expect(tools(state)).toEqual(['spawn'])
  })

  it('idle_prompt without an approval wait closes nothing', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [idle(), T0 + 61_000]
    ])
    expect(tools(state)).toEqual(['b1'])
  })

  it('a main PreToolUse after the prompt clears a main-only scope; the old call stays', () => {
    // Approved (or denied) and Claude moved on: the new call's Pre ends the wait. Whether the
    // earlier call ran is unknown until its Post / Stop, so it is not closed here.
    const state = run([
      [pre('Bash', 'b1'), T0],
      [prompt(), T0 + 1000],
      [pre('Read', 'r1'), T0 + 2000]
    ])
    expect(session(state)).not.toHaveProperty('waiting')
    expect(tools(state)).toEqual(['b1', 'r1'])
  })
})

describe('AC5: eviction and ingest invariants unchanged', () => {
  it('a waiting session (with waitingSince) is still evicted last', () => {
    let state = run([[prompt({ sessionId: 'waiter' }), T0]])
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('SessionStart', { sessionId: `s${i}` }), T0 + 1 + i)
    }
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
    expect(state.sessions['waiter']).toMatchObject({ waiting: 'approval', waitingSince: T0 })
    expect(state.sessions['s0']).toBeUndefined()
  })

  it('the snapshot holds only the known session fields', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [prompt(), T0 + 1000]
    ])
    expect(Object.keys(toSnapshot(state).sessions[S]!).sort()).toEqual([
      'agents',
      'approval',
      'id',
      'lastEventAt',
      'project',
      'status',
      'waiting',
      'waitingSince'
    ])
  })
})

// --- The denied-approval fixture -----------------------------------------------------------

const SEQUENCES = join(import.meta.dirname, '..', 'fixtures', 'sequences')
type Step = { at: number; event: unknown } | { at: number; tick: true } | { checkpoint: string }

function replay(name: string): Record<string, OfficeState> {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(`sequence ${name}: ${parsed.error}`)
  const checkpoints: Record<string, OfficeState> = {}
  let state = initialState()
  let last = -Infinity
  for (const step of parsed.value['steps'] as Step[]) {
    if ('checkpoint' in step) {
      checkpoints[step.checkpoint] = state
      continue
    }
    expect(step.at, 'steps in time order').toBeGreaterThanOrEqual(last)
    last = step.at
    if ('tick' in step) {
      state = tick(state, T0 + step.at)
    } else {
      const result = toIngestEvent(step.event, T0 + step.at)
      if (!result.ok) throw new Error(`sequence ${name}: event rejected: ${result.error}`)
      state = reduce(state, result.event, T0 + step.at)
    }
  }
  checkpoints['final'] = state
  return checkpoints
}

describe('fixture: denied-approval (real-data shapes)', () => {
  const at = replay('denied-approval')
  const A = '0c6e2b7d-4f19-4a8e-b3d5-7e1a9c2f6b40'
  const B = '9a3d5f1c-6e8b-4c27-a0f4-2b7e8d1c5a93'
  const C = '4e7b1a9d-2c5f-4d83-b6e0-8f3a1c7d2e59'
  const SUBC = 'b5e9c1d7a3f20846'
  const main = (state: OfficeState, id: string): string[] =>
    (state.sessions[id]?.agents['main']?.activities ?? []).map((a) => a.toolUseId ?? a.tool)

  it('A: the prompt (no agent_id) blocks main and its Bash call, with waitingSince', () => {
    expect(at['a-waiting']!.sessions[A]).toMatchObject({
      waiting: 'approval',
      waitingSince: T0 + 5000,
      approval: {
        agentIds: ['main'],
        tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_01DenyA' }]
      }
    })
  })

  it('A: after the Esc nothing arrives for 11 min — still waiting, stale, same start', () => {
    const s = at['a-denied-stale']!.sessions[A]
    expect(s).toMatchObject({ waiting: 'approval', waitingSince: T0 + 5000 })
    const now = T0 + 5000 + 11 * 60_000
    expect(attentionOf(at['a-denied-stale']!, now).sessions[A]).toMatchObject({
      waitingApproval: true,
      staleWait: true,
      blockedTools: ['Bash']
    })
  })

  it('A: UserPromptSubmit clears the wait and closes the denied Bash call', () => {
    const s = at['a-prompted']!.sessions[A]!
    expect(s.status).toBe('working')
    expect(s).not.toHaveProperty('waiting')
    expect(s).not.toHaveProperty('waitingSince')
    expect(main(at['a-prompted']!, A)).toEqual([])
  })

  it('B: idle_prompt after the Esc ends the approval wait and the denied call', () => {
    expect(at['b-waiting']!.sessions[B]).toMatchObject({ waiting: 'approval' })
    expect(main(at['b-waiting']!, B)).toEqual(['toolu_01DenyB'])
    const s = at['b-idle']!.sessions[B]!
    expect(s).toMatchObject({ waiting: 'input', status: 'idle' })
    expect(s).not.toHaveProperty('approval')
    expect(s).not.toHaveProperty('waitingSince')
    expect(main(at['b-idle']!, B)).toEqual([])
  })

  it('B: the next UserPromptSubmit starts a working turn without leftovers', () => {
    const s = at['b-prompted']!.sessions[B]!
    expect(s).toMatchObject({ status: 'working' })
    expect(s).not.toHaveProperty('waiting')
    expect(main(at['b-prompted']!, B)).toEqual([])
  })

  it('C: the fallback scope holds main’s Bash and the subagent’s Read (not the Agent spawner)', () => {
    expect(at['c-waiting']!.sessions[C]?.approval).toEqual({
      agentIds: ['main', SUBC],
      tools: [
        { agentId: 'main', tool: 'Bash', toolUseId: 'toolu_01DenyC' },
        { agentId: SUBC, tool: 'Read', toolUseId: 'toolu_01ReadC' }
      ]
    })
  })

  it('C: UserPromptSubmit closes only main’s denied Bash; the Agent call and the Read stay', () => {
    const state = at['c-prompted']!
    expect(state.sessions[C]).not.toHaveProperty('waiting')
    expect(main(state, C)).toEqual(['toolu_01AgentC'])
    expect(state.sessions[C]?.agents[SUBC]?.activities?.map((a) => a.toolUseId)).toEqual([
      'toolu_01ReadC'
    ])
  })
})
