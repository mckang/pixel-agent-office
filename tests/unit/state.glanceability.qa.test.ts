// QA (glanceability US-002): independent checks of the denied-approval clear rules with payloads
// shaped like the real Claude Code captures (event-ingest US-008: permission_prompt without
// agent_id, spawner tool `Agent`, subagent events with agent_id), pushed through the real
// schema and reducer. Covers every clear path of AC1, the scope limits of AC3 (UPS / idle_prompt
// never touch subagent calls or main calls outside the scope), waitingSince across merges,
// orphaning and the 30-min stale status (AC2), and AC5 (no new state beyond waitingSince).
import { describe, expect, it } from 'vitest'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce, STATE_TIMING, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { attentionOf } from '../../src/shared/attention'
import type { OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000
const SID = '7d2c9e4a-1b3f-4a6e-8c5d-0f9e2a7b4c61'
const SUB = 'a1b2c3d4e5f60718'

type Body = Record<string, unknown>
type Step = [Body, number] | ['tick', number]

function raw(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: SID,
    transcript_path: `/Users/dev/.claude/projects/-Users-dev-demo/${SID}.jsonl`,
    cwd: '/Users/dev/demo',
    permission_mode: 'default',
    hook_event_name: name,
    ...extra
  }
}
const preR = (tool: string, id: string, extra: Record<string, unknown> = {}): Body =>
  raw('PreToolUse', {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'SECRET-CMD', description: 'SECRET-DESC' },
    ...extra
  })
const postR = (tool: string, id: string, extra: Record<string, unknown> = {}): Body =>
  raw('PostToolUse', {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'SECRET-CMD' },
    tool_response: { stdout: 'SECRET-OUT', stderr: '', interrupted: false },
    ...extra
  })
const permR = (extra: Record<string, unknown> = {}): Body =>
  raw('Notification', {
    message: 'SECRET-MSG Claude needs your permission to use Bash',
    notification_type: 'permission_prompt',
    ...extra
  })
const idleR = (): Body =>
  raw('Notification', {
    message: 'Claude is waiting for your input',
    notification_type: 'idle_prompt'
  })
const upsR = (): Body => raw('UserPromptSubmit', { prompt: 'SECRET-PROMPT do something else' })
const stopR = (): Body => raw('Stop', { stop_hook_active: false })
const endR = (): Body => raw('SessionEnd', { reason: 'prompt_input_exit' })
const subStartR = (): Body => raw('SubagentStart', { agent_id: SUB, agent_type: 'general-purpose' })
const subR = { agent_id: SUB, agent_type: 'general-purpose' }

function play(steps: Step[], state: OfficeState = initialState()): OfficeState {
  for (const [body, at] of steps) {
    if (body === 'tick') {
      state = tick(state, T0 + at)
      continue
    }
    const result = toIngestEvent(body, T0 + at)
    if (!result.ok) throw new Error(`rejected: ${result.error}`)
    state = reduce(state, result.event, T0 + at)
  }
  return state
}

const sess = (state: OfficeState): SessionState => {
  const s = state.sessions[SID]
  if (!s) throw new Error('no session')
  return s
}
const calls = (state: OfficeState, agent = 'main'): string[] =>
  (sess(state).agents[agent]?.activities ?? []).map((a) => a.toolUseId ?? `~${a.tool}`)

/** Main runs Bash, the prompt appears, the user presses Esc, 30 s pass with ticks only. */
const DENIED: Step[] = [
  [preR('Bash', 'toolu_qaDenied'), 0],
  [permR(), 6000],
  ['tick', 20_000],
  ['tick', 36_000]
]

describe('QA AC1: every proof that the prompt is over clears a denied wait (real shapes)', () => {
  it('baseline: after the Esc the wait persists with its start time', () => {
    const s = sess(play(DENIED))
    expect(s).toMatchObject({ waiting: 'approval', waitingSince: T0 + 6000 })
    expect(calls(play(DENIED))).toEqual(['toolu_qaDenied'])
  })

  const cases: Array<[string, Record<string, unknown>, string[], string | undefined]> = [
    // [name, event, main calls afterwards, waiting afterwards]
    ['UserPromptSubmit', upsR(), [], undefined],
    ['idle_prompt', idleR(), [], 'input'],
    [
      'main PreToolUse (Claude moved on)',
      preR('Read', 'toolu_qaNext'),
      ['toolu_qaDenied', 'toolu_qaNext'],
      undefined
    ],
    ['matched PostToolUse', postR('Bash', 'toolu_qaDenied'), [], undefined],
    [
      'matched PostToolUseFailure',
      raw('PostToolUseFailure', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_qaDenied',
        tool_input: { command: 'SECRET-CMD' },
        error: 'SECRET-ERR'
      }),
      [],
      undefined
    ],
    ['Stop', stopR(), [], undefined]
  ]
  for (const [name, body, mainCalls, waiting] of cases) {
    it(`${name} clears the approval and waitingSince`, () => {
      const state = play([...DENIED, [body, 40_000]])
      const s = sess(state)
      expect(s.waiting).toBe(waiting)
      expect(s).not.toHaveProperty('approval')
      expect(s).not.toHaveProperty('waitingSince')
      expect(calls(state)).toEqual(mainCalls)
      expect(toSnapshot(state).sessions[SID]).not.toHaveProperty('waitingSince')
    })
  }

  it('SessionEnd removes the session and its wait', () => {
    expect(play([...DENIED, [endR(), 40_000]]).sessions).toEqual({})
  })

  it('a late PostToolUse for the denied call after UPS is a harmless no-op', () => {
    const state = play([...DENIED, [upsR(), 40_000], [postR('Bash', 'toolu_qaDenied'), 41_000]])
    expect(sess(state)).not.toHaveProperty('waiting')
    expect(calls(state)).toEqual([])
  })

  it('a second idle_prompt after the clear changes nothing more', () => {
    const once = play([...DENIED, [idleR(), 66_000]])
    const twice = play([[idleR(), 126_000]], once)
    expect(sess(twice)).toMatchObject({ waiting: 'input', status: 'idle' })
    expect(sess(twice)).not.toHaveProperty('waitingSince')
  })
})

describe('QA AC1/AC3: events outside the scope never clear it', () => {
  const SUB_SCOPE: Step[] = [
    [preR('Agent', 'toolu_qaSpawn'), 0],
    [subStartR(), 100],
    [preR('Bash', 'toolu_qaSubBash', subR), 200],
    // Real prompts carry no agent_id: the fallback scope takes every open non-spawner call.
    [permR(), 1000]
  ]

  it('the fallback scope holds only the subagent call (spawner left out)', () => {
    expect(sess(play(SUB_SCOPE)).approval).toEqual({
      agentIds: [SUB],
      tools: [{ agentId: SUB, tool: 'Bash', toolUseId: 'toolu_qaSubBash' }]
    })
  })

  it('UPS clears it but leaves the open Agent spawner and the subagent call alone', () => {
    const state = play([...SUB_SCOPE, [upsR(), 30_000]])
    expect(sess(state)).not.toHaveProperty('waiting')
    expect(calls(state)).toEqual(['toolu_qaSpawn'])
    expect(calls(state, SUB)).toEqual(['toolu_qaSubBash'])
  })

  it('idle_prompt clears it and leaves the spawner and the subagent call alone', () => {
    const state = play([...SUB_SCOPE, [idleR(), 61_000]])
    expect(sess(state)).toMatchObject({ waiting: 'input' })
    expect(calls(state)).toEqual(['toolu_qaSpawn'])
    expect(calls(state, SUB)).toEqual(['toolu_qaSubBash'])
  })

  it('a main PostToolUse for a call outside a main-only scope keeps the wait and its start', () => {
    const state = play([
      [preR('Glob', 'toolu_qaGlob'), 0],
      [preR('Bash', 'toolu_qaBash'), 10],
      [permR(), 1000],
      // Glob was open too, so it is in the fallback scope; ending it narrows the scope.
      [postR('Glob', 'toolu_qaGlob'), 2000]
    ])
    expect(sess(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 1000 })
    expect(sess(state).approval?.tools).toEqual([
      { agentId: 'main', tool: 'Bash', toolUseId: 'toolu_qaBash' }
    ])
  })

  it('a subagent PreToolUse does not clear a main-only wait', () => {
    const state = play([
      [subStartR(), 0],
      [preR('Bash', 'toolu_qaMainBash'), 100],
      [permR(), 1000],
      [preR('Read', 'toolu_qaSubRead', subR), 2000]
    ])
    expect(sess(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 1000 })
  })

  it('characterization: a spawner-only scope (prompt for Agent itself) — UPS ends the Agent call', () => {
    // No other call is open, so the spawner is the scoped call. Esc on that prompt means the
    // Agent call never runs; UPS closing it is consistent with m11.
    const state = play([
      [preR('Agent', 'toolu_qaSpawnOnly'), 0],
      [permR(), 1000],
      [upsR(), 5000]
    ])
    expect(calls(state)).toEqual([])
  })
})

describe('QA AC2: waitingSince is kept while the wait stays, never silently dropped', () => {
  it('a second prompt (subagent named) merges and keeps the first start; UPS ends main only', () => {
    let state = play([
      [preR('Agent', 'toolu_qaSpawn'), 0],
      [subStartR(), 100],
      [preR('Bash', 'toolu_qaMain'), 200],
      [permR(), 1000],
      [preR('Write', 'toolu_qaSubW', subR), 3000],
      [permR(subR), 4000]
    ])
    expect(sess(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 1000 })
    expect(sess(state).approval?.agentIds.sort()).toEqual(['main', SUB].sort())
    state = play([[upsR(), 60_000]], state)
    expect(calls(state)).toEqual(['toolu_qaSpawn'])
    expect(calls(state, SUB)).toEqual(['toolu_qaSubW'])
  })

  it('the scope turning orphaned keeps the original start', () => {
    let state = play([
      [subStartR(), 0],
      [preR('Bash', 'toolu_qaSub2', subR), 100],
      [permR(subR), 1000],
      ['tick', 1500]
    ])
    expect(sess(state)).toMatchObject({ waitingSince: T0 + 1000 })
    // The subagent finishes without its scope changing (e.g. evicted by the cap / grace period).
    const s = sess(state)
    const done: OfficeState = {
      ...state,
      sessions: {
        [SID]: { ...s, agents: { ...s.agents, [SUB]: { ...s.agents[SUB]!, done: T0 + 1600 } } }
      }
    }
    state = tick(done, T0 + 1600 + STATE_TIMING.doneGraceMs)
    expect(sess(state).approval).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
    expect(sess(state)).toMatchObject({ waiting: 'approval', waitingSince: T0 + 1000 })
  })

  it('the session turning stale (30 min) keeps the wait, its start and the stale-wait flag', () => {
    const at = 6000 + STATE_TIMING.staleAfterMs + 1000
    const state = play([...DENIED, ['tick', at]])
    expect(sess(state)).toMatchObject({
      status: 'stale',
      waiting: 'approval',
      waitingSince: T0 + 6000
    })
    expect(attentionOf(state, T0 + at).sessions[SID]).toMatchObject({
      waitingApproval: true,
      staleWait: true,
      quiet: false
    })
  })

  it('pre-existing store rule (unchanged by AC5): a waiting session is removed after 2 h of silence', () => {
    const state = play([...DENIED, ['tick', 6000 + STATE_TIMING.removeAfterMs]])
    expect(state.sessions).toEqual({})
  })
})

describe('QA AC5: only waitingSince is new in state', () => {
  it('a full denied cycle never adds any other session or agent key', () => {
    const allowedSession = new Set([
      'id',
      'project',
      'status',
      'waiting',
      'approval',
      'waitingSince',
      'agents',
      'lastEventAt'
    ])
    const steps: Step[] = [...DENIED, [idleR(), 66_000], [upsR(), 90_000], [stopR(), 95_000]]
    let state = initialState()
    for (const step of steps) {
      state = play([step], state)
      const s = state.sessions[SID]
      if (!s) continue
      for (const key of Object.keys(s)) expect(allowedSession.has(key), key).toBe(true)
      const json = JSON.stringify(toSnapshot(state))
      // Targets (tool_input) are stored by design (bubbles); free text never is.
      for (const secret of ['SECRET-PROMPT', 'SECRET-MSG', 'SECRET-OUT', 'SECRET-DESC']) {
        expect(json).not.toContain(secret)
      }
    }
  })
})
