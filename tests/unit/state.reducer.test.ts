// event-ingest US-005 AC1–AC5: the pure session/agent reducer and the expiry tick.
import { describe, expect, it } from 'vitest'
import {
  initialState,
  reduce,
  STATE_LIMITS,
  STATE_TIMING,
  tick
} from '../../src/main/state/reducer'
import {
  currentActivity,
  type IngestEvent,
  type OfficeState,
  type SessionState
} from '../../src/shared/types'

const T0 = 1_764_806_400_000
const S = 'sess-1'

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: S, project: 'acme', receivedAt: T0, ...extra }
}

/** Applies `[event, at]` pairs in order, starting from `state`. */
function run(events: Array<[IngestEvent, number]>, state = initialState()): OfficeState {
  return events.reduce((acc, [event, at]) => reduce(acc, event, at), state)
}

function session(state: OfficeState, id = S): SessionState {
  const found = state.sessions[id]
  if (!found) throw new Error(`no session ${id}`)
  return found
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
    Object.freeze(value)
  }
  return value
}

const pre = (tool: string, toolUseId: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PreToolUse', { tool, toolUseId, ...extra })
const post = (tool: string, toolUseId?: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PostToolUse', { tool, ...(toolUseId && { toolUseId }), ...extra })

describe('reduce: sessions and agents (AC1)', () => {
  it('keys sessions by session id with the project from the event and a main agent', () => {
    const state = reduce(initialState(), ev('SessionStart'), T0)
    expect(state).toEqual({
      sessions: {
        [S]: {
          id: S,
          project: 'acme',
          status: 'idle',
          agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: T0 } },
          lastEventAt: T0
        }
      },
      updatedAt: T0
    })
  })

  it('keeps separate sessions apart', () => {
    const state = run([
      [ev('SessionStart'), T0],
      [ev('SessionStart', { sessionId: 'sess-2', project: 'web' }), T0 + 1]
    ])
    expect(Object.keys(state.sessions)).toEqual([S, 'sess-2'])
    expect(session(state, 'sess-2').project).toBe('web')
  })

  it('fills an empty project from a later event', () => {
    const state = run([
      [ev('SessionStart', { project: '' }), T0],
      [ev('UserPromptSubmit'), T0 + 1],
      [ev('Stop', { project: '' }), T0 + 2]
    ])
    expect(session(state).project).toBe('acme')
  })

  it('adds subagents keyed by agent id with their type', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1', agentType: 'Explore' }), T0],
      [ev('SubagentStart', { agentId: 'a2' }), T0 + 1]
    ])
    expect(session(state).agents['a1']).toEqual({
      id: 'a1',
      type: 'Explore',
      isMain: false,
      startedAt: T0
    })
    expect(session(state).agents['a2'].type).toBe('unknown')
  })

  it('learns an unknown subagent type from a later event', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1' }), T0],
      [pre('Read', 't1', { agentId: 'a1', agentType: 'Plan' }), T0 + 1]
    ])
    expect(session(state).agents['a1'].type).toBe('Plan')
  })

  it('treats prototype-like ids as plain keys', () => {
    let state = reduce(initialState(), ev('SessionStart', { sessionId: '__proto__' }), T0)
    state = reduce(state, ev('SessionStart', { sessionId: 'constructor' }), T0)
    state = reduce(state, ev('SubagentStart', { sessionId: '__proto__', agentId: '__proto__' }), T0)
    state = reduce(state, ev('SubagentStart', { sessionId: '__proto__', agentId: 'toString' }), T0)
    expect(Object.keys(state.sessions)).toEqual(['__proto__', 'constructor'])
    expect(Object.keys(session(state, '__proto__').agents)).toEqual([
      'main',
      '__proto__',
      'toString'
    ])
    expect(({} as Record<string, unknown>)['main']).toBeUndefined()
    // A PostToolUse for an inherited-looking agent id is not found on a prototype.
    const after = reduce(
      state,
      post('Read', 'x', { sessionId: 'constructor', agentId: 'valueOf' }),
      T0
    )
    expect(Object.keys(session(after, 'constructor').agents)).toEqual(['main'])
  })

  it('never mutates the input state', () => {
    const start = deepFreeze(
      run([
        [ev('SessionStart'), T0],
        [ev('SubagentStart', { agentId: 'a1', agentType: 'Explore' }), T0],
        [pre('Read', 't1'), T0]
      ])
    )
    const events = [
      pre('Grep', 't2', { agentId: 'a1' }),
      post('Read', 't1'),
      ev('SubagentStop', { agentId: 'a1' }),
      ev('Notification', { notificationType: 'permission_prompt' }),
      ev('Stop'),
      ev('SessionEnd'),
      ev('UserPromptSubmit', { sessionId: 'new' })
    ]
    for (const event of events) expect(() => reduce(start, event, T0 + 1)).not.toThrow()
    expect(() => tick(start, T0 + STATE_TIMING.removeAfterMs)).not.toThrow()
  })
})

describe('reduce: tool activity and subagent lifecycle (AC2)', () => {
  it('PreToolUse without agent id goes to the main agent', () => {
    const state = run([[pre('Bash', 't1', { target: 'npm test' }), T0 + 5]])
    expect(session(state).agents['main'].activities?.at(-1)).toEqual({
      tool: 'Bash',
      target: 'npm test',
      toolUseId: 't1',
      since: T0 + 5
    })
  })

  it('PreToolUse with an agent id goes to that subagent, created if unknown', () => {
    const state = run([[pre('Read', 't1', { agentId: 'a9', agentType: 'Explore' }), T0]])
    const agents = session(state).agents
    expect(agents['main'].activities).toBeUndefined()
    expect(agents['a9']).toEqual({
      id: 'a9',
      type: 'Explore',
      isMain: false,
      startedAt: T0,
      activities: [{ tool: 'Read', toolUseId: 't1', since: T0 }]
    })
  })

  it('an agent id equal to the main key is the main agent', () => {
    const state = run([[pre('Read', 't1', { agentId: 'main' }), T0]])
    expect(session(state).agents['main']).toMatchObject({ isMain: true, type: 'main' })
    expect(session(state).agents['main'].activities?.at(-1)?.tool).toBe('Read')
  })

  it('a PreToolUse without a tool name changes no activity', () => {
    const state = run([[ev('PreToolUse', { toolUseId: 't1' }), T0]])
    expect(session(state).agents['main'].activities).toBeUndefined()
  })

  it('PostToolUse and PostToolUseFailure with the matching tool use id clear it', () => {
    for (const kind of ['PostToolUse', 'PostToolUseFailure'] as const) {
      const state = run([
        [pre('Read', 't1', { agentId: 'a1' }), T0],
        [ev(kind, { tool: 'Read', toolUseId: 't1', agentId: 'a1' }), T0 + 1]
      ])
      expect(session(state).agents['a1'].activities).toBeUndefined()
    }
  })

  it('a PostToolUse with another tool use id or from another agent is a no-op', () => {
    const start = run([[pre('Read', 't1'), T0]])
    const other = reduce(start, post('Read', 't2'), T0 + 1)
    expect(session(other).agents['main'].activities?.at(-1)?.toolUseId).toBe('t1')
    const wrongAgent = reduce(start, post('Read', 't1', { agentId: 'a1' }), T0 + 1)
    expect(session(wrongAgent).agents['main'].activities?.at(-1)?.toolUseId).toBe('t1')
    expect(session(wrongAgent).agents['a1']).toBeUndefined()
  })

  it('without tool use ids, a PostToolUse for the same tool clears it', () => {
    const state = run([
      [ev('PreToolUse', { tool: 'Read' }), T0],
      [post('Grep'), T0 + 1]
    ])
    expect(session(state).agents['main'].activities?.at(-1)?.tool).toBe('Read')
    expect(session(run([[post('Read'), T0 + 2]], state)).agents['main'].activities).toBeUndefined()
  })

  it('keeps parallel tool calls of one agent; the newest is the current activity', () => {
    const state = run([
      [pre('Read', 't1'), T0],
      [pre('Grep', 't2'), T0 + 1],
      [post('Grep', 't2'), T0 + 2]
    ])
    const main = session(state).agents['main']
    expect(main.activities).toEqual([{ tool: 'Read', toolUseId: 't1', since: T0 }])
    expect(currentActivity(main)?.toolUseId).toBe('t1')
    const both = run([[pre('Glob', 't3'), T0 + 3]], state)
    expect(currentActivity(session(both).agents['main'])?.toolUseId).toBe('t3')
    const done = run(
      [
        [post('Read', 't1'), T0 + 4],
        [post('Glob', 't3'), T0 + 5]
      ],
      both
    )
    expect('activities' in session(done).agents['main']).toBe(false)
    expect(currentActivity(session(done).agents['main'])).toBeUndefined()
  })

  it('a repeated PreToolUse for a running call keeps it once, with its start time', () => {
    const state = run([
      [pre('Read', 't1'), T0],
      [pre('Grep', 't2'), T0 + 1],
      [pre('Read', 't1'), T0 + 2]
    ])
    expect(session(state).agents['main'].activities?.map((a) => [a.toolUseId, a.since])).toEqual([
      ['t1', T0],
      ['t2', T0 + 1]
    ])
  })

  it('calls without tool_use_id take one slot per tool name', () => {
    const state = run([
      [ev('PreToolUse', { tool: 'Read', target: 'a.ts' }), T0],
      [ev('PreToolUse', { tool: 'Grep' }), T0 + 1],
      [ev('PreToolUse', { tool: 'Read', target: 'b.ts' }), T0 + 2]
    ])
    expect(session(state).agents['main'].activities).toEqual([
      { tool: 'Grep', since: T0 + 1 },
      { tool: 'Read', target: 'b.ts', since: T0 + 2 }
    ])
  })

  it(`keeps at most ${STATE_LIMITS.activities} parallel calls per agent, dropping the oldest`, () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.activities + 4; i++) {
      state = reduce(state, pre('Read', `t${i}`, { agentId: 'a1' }), T0 + i)
    }
    const activities = session(state).agents['a1'].activities ?? []
    expect(activities).toHaveLength(STATE_LIMITS.activities)
    expect(activities[0].toolUseId).toBe('t4')
    expect(activities.at(-1)?.toolUseId).toBe(`t${STATE_LIMITS.activities + 3}`)
    // A PostToolUse for a dropped call is a no-op.
    const after = reduce(state, post('Read', 't0', { agentId: 'a1' }), T0 + 100)
    expect(session(after).agents['a1'].activities).toHaveLength(STATE_LIMITS.activities)
    expect(STATE_LIMITS.activities).toBe(16)
  })

  it('SubagentStop marks the subagent done and clears its activity', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1', agentType: 'Explore' }), T0],
      [pre('Read', 't1', { agentId: 'a1' }), T0 + 1],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 2]
    ])
    expect(session(state).agents['a1']).toEqual({
      id: 'a1',
      type: 'Explore',
      isMain: false,
      startedAt: T0,
      done: T0 + 2
    })
    // A second stop keeps the first time.
    const again = reduce(state, ev('SubagentStop', { agentId: 'a1' }), T0 + 3)
    expect(session(again).agents['a1'].done).toBe(T0 + 2)
  })

  it('ignores a late PreToolUse from a finished subagent', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1' }), T0],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 1],
      [pre('Read', 't9', { agentId: 'a1' }), T0 + 2]
    ])
    expect(session(state).agents['a1']).toMatchObject({ done: T0 + 1 })
    expect(session(state).agents['a1'].activities).toBeUndefined()
  })

  it('SubagentStart for a finished subagent brings it back', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1' }), T0],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 1],
      [ev('SubagentStart', { agentId: 'a1' }), T0 + 2]
    ])
    expect(session(state).agents['a1'].done).toBeUndefined()
  })

  it('SubagentStart/Stop without an agent id do not touch agents', () => {
    const state = run([
      [ev('SubagentStart'), T0],
      [ev('SubagentStop'), T0 + 1],
      [ev('SubagentStop', { agentId: 'main' }), T0 + 2]
    ])
    expect(Object.keys(session(state).agents)).toEqual(['main'])
    expect(session(state).agents['main'].done).toBeUndefined()
  })

  it('tick removes a finished subagent only after the grace period', () => {
    const state = run([
      [ev('SubagentStart', { agentId: 'a1' }), T0],
      [ev('SubagentStart', { agentId: 'a2' }), T0],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 10]
    ])
    expect(tick(state, T0 + 10 + STATE_TIMING.doneGraceMs - 1)).toBe(state)
    const later = tick(state, T0 + 10 + STATE_TIMING.doneGraceMs)
    expect(Object.keys(session(later).agents)).toEqual(['main', 'a2'])
    expect(later.updatedAt).toBe(T0 + 10 + STATE_TIMING.doneGraceMs)
    expect(STATE_TIMING.doneGraceMs).toBe(5_000)
  })
})

describe('reduce: waiting and idle (AC3)', () => {
  const approval = ev('Notification', { notificationType: 'permission_prompt' })
  const input = ev('Notification', { notificationType: 'idle_prompt' })

  it('permission_prompt waits for approval, idle_prompt for input', () => {
    const a = run([
      [ev('UserPromptSubmit'), T0],
      [approval, T0 + 1]
    ])
    expect(session(a)).toMatchObject({ status: 'working', waiting: 'approval' })
    const b = run([
      [ev('Stop'), T0],
      [input, T0 + 1]
    ])
    expect(session(b)).toMatchObject({ status: 'idle', waiting: 'input' })
  })

  it('other notification types do not change waiting or status', () => {
    const start = run([
      [ev('Stop'), T0],
      [input, T0 + 1]
    ])
    const next = reduce(start, ev('Notification', { notificationType: 'auth_success' }), T0 + 2)
    expect(session(next)).toMatchObject({ status: 'idle', waiting: 'input', lastEventAt: T0 + 2 })
  })

  /** Main runs Bash t1 and needs approval (prompt without agent_id). */
  const mainBlocked = (): OfficeState =>
    run([
      [pre('Bash', 't1'), T0],
      [approval, T0 + 1]
    ])

  it('records the open calls as the approval scope when the prompt has no agent_id', () => {
    expect(session(mainBlocked())).toMatchObject({
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 't1' }] }
    })
  })

  it.each([
    ['UserPromptSubmit', ev('UserPromptSubmit')],
    ['a new tool of the scoped agent', pre('Bash', 't2')],
    ['PostToolUse of the scoped call', post('Bash', 't1')],
    [
      'PostToolUseFailure of the scoped call (denied)',
      ev('PostToolUseFailure', { tool: 'Bash', toolUseId: 't1' })
    ],
    ['Stop', ev('Stop')]
  ])('%s clears the approval wait', (_name, event) => {
    const next = reduce(mainBlocked(), event, T0 + 2)
    expect(session(next).waiting).toBeUndefined()
    expect('waiting' in session(next)).toBe(false)
    expect('approval' in session(next)).toBe(false)
  })

  it('SessionEnd removes a session waiting for approval', () => {
    expect(reduce(mainBlocked(), ev('SessionEnd'), T0 + 2).sessions).toEqual({})
  })

  it.each([
    ['UserPromptSubmit', ev('UserPromptSubmit')],
    ['PreToolUse (main)', pre('Bash', 't2')],
    ['PreToolUse (subagent)', pre('Read', 't3', { agentId: 'a1' })]
  ])('%s clears the input wait', (_name, event) => {
    const waiting = run([
      [ev('Stop'), T0],
      [input, T0 + 1]
    ])
    expect('waiting' in session(reduce(waiting, event, T0 + 2))).toBe(false)
  })

  it.each([
    ['Stop', ev('Stop')],
    ['SubagentStart', ev('SubagentStart', { agentId: 'a1' })],
    ['PostToolUse', post('Bash', 't1')]
  ])('%s keeps the input wait', (_name, event) => {
    const waiting = run([
      [pre('Bash', 't1'), T0],
      [input, T0 + 1]
    ])
    expect(session(reduce(waiting, event, T0 + 2)).waiting).toBe('input')
  })

  it('nothing open at prompt time: the main agent is blocked; subagent tools keep the wait', () => {
    let state = run([
      [ev('SubagentStart', { agentId: 'a1' }), T0],
      [approval, T0 + 1],
      [pre('Read', 't1', { agentId: 'a1' }), T0 + 2],
      [ev('PostToolUse', { tool: 'Read', toolUseId: 't1', agentId: 'a1' }), T0 + 3],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 4]
    ])
    expect(session(state)).toMatchObject({
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [] }
    })
    state = reduce(state, pre('Bash', 't2'), T0 + 5)
    expect('waiting' in session(state)).toBe(false)
  })

  it('without agent_id, every open call is in scope; the wait ends with the last one', () => {
    let state = run([
      [pre('Read', 'r1', { agentId: 'a1' }), T0],
      [pre('Grep', 'g1', { agentId: 'a2' }), T0],
      [pre('Bash', 'b1'), T0],
      [approval, T0 + 1]
    ])
    expect(session(state).approval).toEqual({
      agentIds: ['main', 'a1', 'a2'],
      tools: [
        { agentId: 'main', tool: 'Bash', toolUseId: 'b1' },
        { agentId: 'a1', tool: 'Read', toolUseId: 'r1' },
        { agentId: 'a2', tool: 'Grep', toolUseId: 'g1' }
      ]
    })
    // a1's call ends, a2 moves on to a new tool: both are no longer blocked
    state = run(
      [
        [ev('PostToolUse', { tool: 'Read', toolUseId: 'r1', agentId: 'a1' }), T0 + 2],
        [pre('Glob', 'g2', { agentId: 'a2' }), T0 + 3]
      ],
      state
    )
    expect(session(state).approval).toEqual({
      agentIds: ['main'],
      tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'b1' }]
    })
    state = reduce(state, post('Bash', 'b1'), T0 + 4)
    expect('waiting' in session(state)).toBe(false)
  })

  it('SubagentStop of a scoped subagent removes it from the scope', () => {
    let state = run([
      [pre('Bash', 'b1', { agentId: 'a1' }), T0],
      [pre('Read', 'r1', { agentId: 'a2' }), T0],
      [approval, T0 + 1],
      [ev('SubagentStop', { agentId: 'a1' }), T0 + 2]
    ])
    expect(session(state).approval).toEqual({
      agentIds: ['a2'],
      tools: [{ agentId: 'a2', tool: 'Read', toolUseId: 'r1' }]
    })
    state = reduce(state, ev('SubagentStop', { agentId: 'a2' }), T0 + 3)
    expect('waiting' in session(state)).toBe(false)
  })

  it('leaves an open Task/Agent spawner out of the scope when other calls are open', () => {
    const state = run([
      [pre('Task', 'task1'), T0],
      [pre('Agent', 'agent1'), T0],
      [pre('Bash', 'b1', { agentId: 'a1' }), T0 + 1],
      [approval, T0 + 2]
    ])
    expect(session(state).approval).toEqual({
      agentIds: ['a1'],
      tools: [{ agentId: 'a1', tool: 'Bash', toolUseId: 'b1' }]
    })
    // The subagent's approved call ends → the wait is over although Task is still open.
    const after = reduce(
      state,
      ev('PostToolUse', { tool: 'Bash', toolUseId: 'b1', agentId: 'a1' }),
      T0 + 3
    )
    expect('waiting' in session(after)).toBe(false)
    expect(session(after).agents['main'].activities).toHaveLength(2)
  })

  it('keeps a lone spawner call in scope', () => {
    const state = run([
      [pre('Task', 'task1'), T0],
      [approval, T0 + 1]
    ])
    expect(session(state).approval?.tools).toEqual([
      { agentId: 'main', tool: 'Task', toolUseId: 'task1' }
    ])
  })

  it('an anonymous call (no tool_use_id) in scope is ended by a PostToolUse of that tool', () => {
    let state = run([
      [ev('PreToolUse', { tool: 'Bash' }), T0],
      [approval, T0 + 1]
    ])
    expect(session(state).approval?.tools).toEqual([{ agentId: 'main', tool: 'Bash' }])
    state = reduce(state, post('Read'), T0 + 2)
    expect(session(state).waiting).toBe('approval')
    state = reduce(state, post('Bash'), T0 + 3)
    expect('waiting' in session(state)).toBe(false)
  })

  it('with agent_id only that agent is blocked; other agents never clear the wait', () => {
    const named = ev('Notification', { notificationType: 'permission_prompt', agentId: 'a1' })
    let state = run([
      [pre('Bash', 'b1'), T0],
      [pre('Read', 'r1', { agentId: 'a1' }), T0],
      [pre('Read', 'r2', { agentId: 'a2' }), T0],
      [named, T0 + 1]
    ])
    expect(session(state).approval).toEqual({
      agentIds: ['a1'],
      tools: [{ agentId: 'a1', tool: 'Read', toolUseId: 'r1' }]
    })
    state = run(
      [
        [post('Bash', 'b1'), T0 + 2],
        [pre('Bash', 'b2'), T0 + 3],
        [ev('PostToolUse', { tool: 'Read', toolUseId: 'r2', agentId: 'a2' }), T0 + 4],
        [ev('SubagentStop', { agentId: 'a2' }), T0 + 5]
      ],
      state
    )
    expect(session(state).waiting).toBe('approval')
    expect(session(state).approval?.agentIds).toEqual(['a1'])
  })

  it.each([
    ['its new tool', pre('Grep', 'g1', { agentId: 'a1' })],
    ['its SubagentStop', ev('SubagentStop', { agentId: 'a1' })],
    [
      'the end of its open call',
      ev('PostToolUse', { tool: 'Read', toolUseId: 'r1', agentId: 'a1' })
    ]
  ])('the named agent is unblocked by %s', (_name, event) => {
    const state = run([
      [pre('Read', 'r1', { agentId: 'a1' }), T0],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a1' }), T0 + 1]
    ])
    expect('waiting' in session(reduce(state, event, T0 + 2))).toBe(false)
  })

  it('a prompt naming an unknown agent creates it; agent_id "main" is the main agent', () => {
    const state = run([
      [
        ev('Notification', {
          notificationType: 'permission_prompt',
          agentId: 'a7',
          agentType: 'Plan'
        }),
        T0
      ]
    ])
    expect(session(state).agents['a7']).toMatchObject({ type: 'Plan', isMain: false })
    expect(session(state).approval).toEqual({ agentIds: ['a7'], tools: [] })
    const main = run([
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'main' }), T0]
    ])
    expect(session(main).approval).toEqual({ agentIds: ['main'], tools: [] })
    expect(Object.keys(session(main).agents)).toEqual(['main'])
  })

  it('a second prompt adds to the pending scope instead of replacing it', () => {
    const state = run([
      [pre('Bash', 'b1'), T0],
      [approval, T0 + 1],
      [pre('Read', 'r1', { agentId: 'a1' }), T0 + 2],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a1' }), T0 + 3]
    ])
    expect(session(state).approval).toEqual({
      agentIds: ['main', 'a1'],
      tools: [
        { agentId: 'main', tool: 'Bash', toolUseId: 'b1' },
        { agentId: 'a1', tool: 'Read', toolUseId: 'r1' }
      ]
    })
  })

  it('idle_prompt replaces an approval wait with an input wait', () => {
    const state = reduce(mainBlocked(), input, T0 + 2)
    expect(session(state).waiting).toBe('input')
    expect('approval' in session(state)).toBe(false)
  })

  it('the subagent cap never evicts a scoped subagent while another one can go (QA R2)', () => {
    let state = run([
      [pre('Read', 'r0', { agentId: 'a0' }), T0],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a0' }), T0 + 1]
    ])
    for (let i = 1; i < STATE_LIMITS.subagents; i++) {
      state = reduce(state, ev('SubagentStart', { agentId: `a${i}` }), T0 + 1 + i)
    }
    expect(session(state).waiting).toBe('approval')
    state = reduce(state, ev('SubagentStart', { agentId: 'late' }), T0 + 100)
    // a0 is the oldest, but it is blocked: the oldest unscoped one (a1) goes instead.
    expect(session(state).agents['a0']).toBeDefined()
    expect(session(state).agents['a1']).toBeUndefined()
    expect(session(state).agents['late']).toBeDefined()
    expect(session(state).approval).toEqual({
      agentIds: ['a0'],
      tools: [{ agentId: 'a0', tool: 'Read', toolUseId: 'r0' }]
    })
  })

  it('the subagent cap prefers an unscoped finished subagent over unscoped live ones', () => {
    let state = run([
      [pre('Read', 'r0', { agentId: 'a0' }), T0],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a0' }), T0 + 1]
    ])
    for (let i = 1; i < STATE_LIMITS.subagents; i++) {
      state = reduce(state, ev('SubagentStart', { agentId: `a${i}` }), T0 + 1 + i)
    }
    state = reduce(state, ev('SubagentStop', { agentId: 'a7' }), T0 + 50)
    state = reduce(state, ev('SubagentStart', { agentId: 'late' }), T0 + 100)
    expect(session(state).agents['a7']).toBeUndefined()
    expect(session(state).agents['a1']).toBeDefined()
    expect(session(state).waiting).toBe('approval')
  })

  it('when every subagent is scoped, the cap evicts one and the wait stays on main', () => {
    // Fallback prompt (no agent_id): every running subagent's open call is in the scope.
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.subagents; i++) {
      state = reduce(state, pre('Read', `r${i}`, { agentId: `a${i}` }), T0 + i)
    }
    state = reduce(state, ev('Notification', { notificationType: 'permission_prompt' }), T0 + 50)
    expect(session(state).approval?.agentIds).toHaveLength(STATE_LIMITS.subagents)
    state = reduce(state, ev('SubagentStart', { agentId: 'late' }), T0 + 100)
    expect(session(state).agents['a0']).toBeUndefined()
    expect(session(state).waiting).toBe('approval')
    expect(session(state).approval?.agentIds).not.toContain('a0')
    expect(session(state).approval?.agentIds).toHaveLength(STATE_LIMITS.subagents - 1)
  })

  it('tick prunes removed agents from the scope; an emptied scope keeps the wait (QA R3)', () => {
    let state = run([
      [ev('SubagentStart', { agentId: 'f' }), T0],
      [ev('SubagentStop', { agentId: 'f' }), T0 + 1],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'f' }), T0 + 2]
    ])
    expect(session(state).approval?.agentIds).toEqual(['f'])
    state = tick(state, T0 + 1 + STATE_TIMING.doneGraceMs)
    expect(session(state).agents['f']).toBeUndefined()
    expect(session(state).approval).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
    expect(session(state).waiting).toBe('approval')
    state = reduce(state, pre('Read', 'x', { agentId: 'other' }), T0 + 10_000)
    state = reduce(state, pre('Bash', 'm'), T0 + 10_001)
    expect(session(state).waiting).toBe('approval')
    state = reduce(state, ev('Stop'), T0 + 10_002)
    expect('waiting' in session(state)).toBe(false)
  })

  it('tick keeps the remaining scoped agents when only some were removed', () => {
    let state = run([
      [pre('Read', 'ra', { agentId: 'a' }), T0],
      [ev('SubagentStart', { agentId: 'f' }), T0 + 1],
      [ev('SubagentStop', { agentId: 'f' }), T0 + 2],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a' }), T0 + 3],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'f' }), T0 + 4]
    ])
    expect(session(state).approval?.agentIds).toEqual(['a', 'f'])
    state = tick(state, T0 + 2 + STATE_TIMING.doneGraceMs)
    expect(session(state).approval).toEqual({
      agentIds: ['a'],
      tools: [{ agentId: 'a', tool: 'Read', toolUseId: 'ra' }]
    })
    state = reduce(state, post('Read', 'ra', { agentId: 'a' }), T0 + 10_000)
    expect('waiting' in session(state)).toBe(false)
  })

  it('a new prompt replaces an orphaned wait and narrows normally', () => {
    let state = run([
      [ev('SubagentStart', { agentId: 'f' }), T0],
      [ev('SubagentStop', { agentId: 'f' }), T0 + 1],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'f' }), T0 + 2]
    ])
    state = tick(state, T0 + 1 + STATE_TIMING.doneGraceMs)
    state = reduce(state, pre('Read', 'rb', { agentId: 'b' }), T0 + 6_000)
    state = reduce(
      state,
      ev('Notification', { notificationType: 'permission_prompt', agentId: 'b' }),
      T0 + 6_001
    )
    expect(session(state).approval).toEqual({
      agentIds: ['b'],
      tools: [{ agentId: 'b', tool: 'Read', toolUseId: 'rb' }]
    })
    state = reduce(state, post('Read', 'rb', { agentId: 'b' }), T0 + 6_002)
    expect('waiting' in session(state)).toBe(false)
  })

  it('tick returns the same object when nothing expired, even with a pending scope', () => {
    const state = run([
      [pre('Read', 'r0', { agentId: 'a0' }), T0],
      [ev('Notification', { notificationType: 'permission_prompt', agentId: 'a0' }), T0 + 1]
    ])
    expect(tick(state, T0 + 2)).toBe(state)
  })

  it.each([
    ['SubagentStart', ev('SubagentStart', { agentId: 'a1' })],
    ['SubagentStop of an unscoped agent', ev('SubagentStop', { agentId: 'a0' })],
    ['SessionStart', ev('SessionStart')],
    ['unmatched PostToolUse', post('Bash', 'nope')],
    ['PreToolUse of an unscoped agent', pre('Read', 'r9', { agentId: 'a0' })],
    ['other notification', ev('Notification', { notificationType: 'auth_success' })]
  ])('%s keeps the wait', (_name, event) => {
    const waiting = run([
      [ev('SubagentStart', { agentId: 'a0' }), T0],
      [pre('Bash', 't1'), T0],
      [approval, T0 + 1]
    ])
    expect(session(reduce(waiting, event, T0 + 2)).waiting).toBe('approval')
  })

  it('Stop makes the session idle and ends the main tool, not running subagents', () => {
    const state = run([
      [pre('Task', 't1'), T0],
      [pre('Read', 't2', { agentId: 'a1' }), T0 + 1],
      [ev('Stop'), T0 + 2]
    ])
    expect(session(state).status).toBe('idle')
    expect(session(state).agents['main'].activities).toBeUndefined()
    expect(session(state).agents['a1'].activities?.at(-1)?.tool).toBe('Read')
  })

  it.each(['UserPromptSubmit', 'PreToolUse', 'SubagentStart'] as const)(
    '%s makes an idle session working',
    (kind) => {
      const idle = run([[ev('Stop'), T0]])
      const next = reduce(idle, ev(kind, { tool: 'Read', toolUseId: 't', agentId: 'a1' }), T0 + 1)
      expect(session(next).status).toBe('working')
    }
  )
})

describe('reduce/tick: end, stale and removal (AC4)', () => {
  it('SessionEnd removes the session; for an unknown session it is a no-op', () => {
    const state = run([
      [ev('SessionStart'), T0],
      [ev('SessionStart', { sessionId: 'other' }), T0]
    ])
    const ended = reduce(state, ev('SessionEnd'), T0 + 1)
    expect(Object.keys(ended.sessions)).toEqual(['other'])
    expect(ended.updatedAt).toBe(T0 + 1)
    expect(reduce(ended, ev('SessionEnd'), T0 + 2)).toBe(ended)
  })

  it('events for an unknown session create it (hooks installed mid-session)', () => {
    const state = run([[ev('Stop'), T0]])
    expect(session(state)).toMatchObject({ status: 'idle', lastEventAt: T0 })
    const viaNotification = run([[ev('Notification', { notificationType: 'other' }), T0]])
    expect(session(viaNotification).status).toBe('working')
  })

  it('unknown event kinds are ignored entirely', () => {
    const state = run([[ev('SessionStart'), T0]])
    expect(reduce(state, ev('unknown', { name: 'PreCompact' }), T0 + 1)).toBe(state)
    expect(reduce(initialState(), ev('unknown'), T0).sessions).toEqual({})
  })

  it('marks a session stale at exactly 30 min and removes it at exactly 2 h', () => {
    const state = run([[ev('UserPromptSubmit'), T0]])
    expect(tick(state, T0 + STATE_TIMING.staleAfterMs - 1)).toBe(state)
    const stale = tick(state, T0 + STATE_TIMING.staleAfterMs)
    expect(session(stale).status).toBe('stale')
    expect(tick(stale, T0 + STATE_TIMING.staleAfterMs + 1000)).toBe(stale)
    expect(tick(stale, T0 + STATE_TIMING.removeAfterMs - 1)).toBe(stale)
    expect(tick(stale, T0 + STATE_TIMING.removeAfterMs).sessions).toEqual({})
    expect(STATE_TIMING.staleAfterMs).toBe(30 * 60_000)
    expect(STATE_TIMING.removeAfterMs).toBe(2 * 60 * 60_000)
  })

  it('an event revives a stale session', () => {
    const stale = tick(run([[ev('UserPromptSubmit'), T0]]), T0 + STATE_TIMING.staleAfterMs)
    const at = T0 + STATE_TIMING.staleAfterMs + 1
    expect(session(reduce(stale, ev('SubagentStop', { agentId: 'x' }), at))).toMatchObject({
      status: 'working',
      lastEventAt: at
    })
    expect(session(reduce(stale, ev('SessionStart'), at)).status).toBe('idle')
    expect(session(reduce(stale, post('Read', 'nope'), at)).status).toBe('working')
    // The revived session is not removed at the old 2 h mark.
    const revived = reduce(stale, ev('UserPromptSubmit'), at)
    expect(session(tick(revived, T0 + STATE_TIMING.removeAfterMs)).lastEventAt).toBe(at)
  })

  it('a clock that goes backwards expires nothing', () => {
    const state = run([[ev('UserPromptSubmit'), T0]])
    expect(tick(state, T0 - 10_000_000)).toBe(state)
  })
})

describe('reduce: caps (AC5)', () => {
  it(`keeps at most ${STATE_LIMITS.sessions} sessions, evicting the least recently active`, () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), T0 + i)
    }
    // s0 becomes the most recent; s1 is now the least recently active.
    state = reduce(state, ev('Stop', { sessionId: 's0' }), T0 + 1000)
    state = reduce(state, ev('UserPromptSubmit', { sessionId: 'new' }), T0 + 1001)
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
    expect(state.sessions['s1']).toBeUndefined()
    expect(state.sessions['s0']).toBeDefined()
    expect(state.sessions['new']).toBeDefined()
    expect(STATE_LIMITS.sessions).toBe(64)
  })

  it('prefers evicting a stale session over a more idle-looking active one', () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), T0 + i)
    }
    // Make s40 stale, then refresh everything else so s40 is not the oldest by lastEventAt.
    const staleAt = T0 + 40 + STATE_TIMING.staleAfterMs
    state = {
      ...state,
      sessions: Object.assign(Object.create(null), state.sessions, {
        s40: { ...session(state, 's40'), status: 'stale', lastEventAt: T0 + 5_000 }
      })
    }
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      if (i === 40 || i === 3) continue
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), staleAt + i)
    }
    // s3 (lastEventAt T0+3) is older than stale s40 (T0+5000), but s40 goes first.
    state = reduce(state, ev('UserPromptSubmit', { sessionId: 'new' }), staleAt + 100)
    expect(state.sessions['s40']).toBeUndefined()
    expect(state.sessions['s3']).toBeDefined()
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
  })

  it.each([
    ['approval', ev('Notification', { notificationType: 'permission_prompt' })],
    ['input', ev('Notification', { notificationType: 'idle_prompt' })]
  ])('evicts a session waiting for %s last', (_name, notification) => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), T0 + i)
    }
    // s0 (least recent) waits; s1 goes stale; the rest are live.
    state = reduce(state, { ...notification, sessionId: 's0' }, T0 + 0.5)
    state = {
      ...state,
      sessions: Object.assign(Object.create(null), state.sessions, {
        s1: { ...session(state, 's1'), status: 'stale' }
      })
    }
    state = reduce(state, ev('UserPromptSubmit', { sessionId: 'n1' }), T0 + 100)
    expect(state.sessions['s1']).toBeUndefined() // stale non-waiting first
    state = reduce(state, ev('UserPromptSubmit', { sessionId: 'n2' }), T0 + 101)
    expect(state.sessions['s2']).toBeUndefined() // then the oldest non-waiting
    expect(state.sessions['s0']).toBeDefined()
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
  })

  it('a stale waiting session outlives live non-waiting ones', () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), T0 + i)
    }
    state = reduce(
      state,
      ev('Notification', { sessionId: 's5', notificationType: 'permission_prompt' }),
      T0 + 5
    )
    state = tick(state, T0 + 5 + STATE_TIMING.staleAfterMs) // s0..s5 stale
    state = reduce(
      state,
      ev('UserPromptSubmit', { sessionId: 'n' }),
      T0 + 5 + STATE_TIMING.staleAfterMs
    )
    expect(state.sessions['s0']).toBeUndefined()
    for (let i = 0; i < 4; i++) {
      state = reduce(
        state,
        ev('UserPromptSubmit', { sessionId: `m${i}` }),
        T0 + 10 + STATE_TIMING.staleAfterMs
      )
    }
    // s1..s4 (stale, not waiting) are gone; next go live non-waiting sessions, not s5
    state = reduce(
      state,
      ev('UserPromptSubmit', { sessionId: 'x' }),
      T0 + 20 + STATE_TIMING.staleAfterMs
    )
    expect(state.sessions['s5']).toMatchObject({ status: 'stale', waiting: 'approval' })
    expect(state.sessions['s6']).toBeUndefined()
  })

  it('evicts a waiting session only when every session waits (least recent first)', () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(
        state,
        ev('Notification', { sessionId: `s${i}`, notificationType: 'permission_prompt' }),
        T0 + i
      )
    }
    state = reduce(state, ev('UserPromptSubmit', { sessionId: 'new' }), T0 + 100)
    expect(state.sessions['s0']).toBeUndefined()
    expect(state.sessions['s1']).toBeDefined()
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
  })

  it('an event for a known session never evicts', () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.sessions; i++) {
      state = reduce(state, ev('UserPromptSubmit', { sessionId: `s${i}` }), T0 + i)
    }
    state = reduce(state, ev('Stop', { sessionId: 's63' }), T0 + 100)
    expect(Object.keys(state.sessions)).toHaveLength(STATE_LIMITS.sessions)
  })

  it(`keeps at most ${STATE_LIMITS.subagents} subagents, evicting the oldest finished first`, () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.subagents; i++) {
      state = reduce(state, ev('SubagentStart', { agentId: `a${i}` }), T0 + i)
    }
    state = reduce(state, ev('SubagentStop', { agentId: 'a20' }), T0 + 100)
    state = reduce(state, ev('SubagentStop', { agentId: 'a10' }), T0 + 101)
    state = reduce(state, ev('SubagentStart', { agentId: 'b1' }), T0 + 200)
    let agents = session(state).agents
    expect(agents['a20']).toBeUndefined() // finished first, although a10 started earlier
    expect(agents['a0']).toBeDefined()
    expect(agents['main']).toBeDefined()
    expect(Object.keys(agents)).toHaveLength(STATE_LIMITS.subagents + 1)
    state = reduce(state, pre('Read', 't', { agentId: 'b2' }), T0 + 201)
    agents = session(state).agents
    expect(agents['a10']).toBeUndefined()
    expect(STATE_LIMITS.subagents).toBe(32)
  })

  it('without finished subagents, evicts the oldest started; the main agent stays', () => {
    let state = initialState()
    for (let i = 0; i < STATE_LIMITS.subagents + 3; i++) {
      state = reduce(state, ev('SubagentStart', { agentId: `a${i}` }), T0 + i)
    }
    const agents = session(state).agents
    expect(Object.keys(agents)).toHaveLength(STATE_LIMITS.subagents + 1)
    expect(agents['main']).toBeDefined()
    expect(agents['a0'] ?? agents['a1'] ?? agents['a2']).toBeUndefined()
    expect(agents['a3']).toBeDefined()
  })
})

describe('reduce: performance', () => {
  it('replays 10k events across many sessions and subagents quickly', () => {
    const kinds: Array<(i: number) => IngestEvent> = [
      (i) => ev('UserPromptSubmit', { sessionId: `s${i % 80}` }),
      (i) => ev('SubagentStart', { sessionId: `s${i % 80}`, agentId: `a${i % 50}` }),
      (i) => pre('Read', `t${i}`, { sessionId: `s${i % 80}`, agentId: `a${i % 50}` }),
      (i) =>
        post('Read', `t${i - 1}`, { sessionId: `s${(i - 1) % 80}`, agentId: `a${(i - 1) % 50}` }),
      (i) => ev('Notification', { sessionId: `s${i % 80}`, notificationType: 'permission_prompt' }),
      (i) => ev('SubagentStop', { sessionId: `s${i % 80}`, agentId: `a${i % 50}` }),
      (i) => ev('Stop', { sessionId: `s${i % 80}` })
    ]
    const events = Array.from({ length: 10_000 }, (_, i) => kinds[i % kinds.length](i))
    const started = performance.now()
    let state = initialState()
    events.forEach((event, i) => {
      state = reduce(state, event, T0 + i)
      if (i % 1000 === 0) state = tick(state, T0 + i)
    })
    const elapsed = performance.now() - started
    expect(Object.keys(state.sessions).length).toBeLessThanOrEqual(STATE_LIMITS.sessions)
    for (const id of Object.keys(state.sessions)) {
      const count = Object.keys(session(state, id).agents).length
      expect(count).toBeLessThanOrEqual(STATE_LIMITS.subagents + 1)
    }
    // Generous bound for slow CI; typical runs take a few tens of ms.
    expect(elapsed).toBeLessThan(1_500)
  })
})
