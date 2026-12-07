// event-ingest US-008 AC3: sequences that mirror real Claude Code 2.1.336 sessions captured in
// US-008 T1 (event order and relative timing as recorded, payloads synthetic), replayed through
// the real parser, schema and reducer with explicit expected states at named checkpoints.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import type { OfficeState } from '../../src/shared/types'

const SEQUENCES = join(import.meta.dirname, '..', 'fixtures', 'sequences')
const T0 = 1_764_806_400_000

type Step = { at: number; event: unknown } | { at: number; tick: true } | { checkpoint: string }

/** Replays a sequence file; returns the state at every checkpoint (and the final state). */
function replay(name: string): Record<string, OfficeState> {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(`sequence ${name}: ${parsed.error}`)
  const steps = parsed.value['steps'] as Step[]
  const checkpoints: Record<string, OfficeState> = {}
  let state = initialState()
  for (const step of steps) {
    if ('checkpoint' in step) {
      checkpoints[step.checkpoint] = state
    } else if ('tick' in step) {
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

const main = (startedAt: number, extra: object = {}): object => ({
  id: 'main',
  type: 'main',
  isMain: true,
  startedAt,
  ...extra
})

const PROJECT = 'demo-proj'

describe('real sequence: claude -p with two parallel subagents (Agent tool)', () => {
  const at = replay('real-parallel-subagents')
  const id = '3c9e1f52-7a4b-4d8e-b0c6-2f5a9d1e8b73'
  const A1 = 'a4d2c7e9b1f30586'
  const A2 = 'a91f6b03c5e8d274'
  const agentMath = {
    tool: 'Agent',
    target: 'general-purpose',
    toolUseId: 'toolu_01AgentMath',
    since: T0 + 5000
  }
  const agentGreet = {
    tool: 'Agent',
    target: 'general-purpose',
    toolUseId: 'toolu_01AgentGreet',
    since: T0 + 6000
  }
  const sub1 = { id: A1, type: 'general-purpose', isMain: false, startedAt: T0 + 5050 }
  const sub2 = { id: A2, type: 'general-purpose', isMain: false, startedAt: T0 + 6050 }
  const session = (lastEventAt: number, agents: object, status = 'working'): OfficeState =>
    ({
      sessions: { [id]: { id, project: PROJECT, status, agents, lastEventAt } },
      updatedAt: lastEventAt
    }) as unknown as OfficeState

  it('both Agent calls stay open on main; each SubagentStart adds a typed subagent', () => {
    expect(at['agents-started']).toEqual(
      session(T0 + 6050, {
        main: main(T0, { activities: [agentMath, agentGreet] }),
        [A1]: sub1,
        [A2]: sub2
      })
    )
  })

  it("a subagent's Read (agent_id/agent_type) is attributed to that subagent, not main", () => {
    expect(at['subagent-reading']).toEqual(
      session(T0 + 6200, {
        main: main(T0, { activities: [agentMath, agentGreet] }),
        [A1]: {
          ...sub1,
          activities: [
            { tool: 'Read', target: 'math.ts', toolUseId: 'toolu_01ReadMath', since: T0 + 6200 }
          ]
        },
        [A2]: sub2
      })
    )
  })

  it('main runs Glob while its two Agent calls are open: three parallel activities', () => {
    expect(at['main-parallel']).toEqual(
      session(T0 + 6400, {
        main: main(T0, {
          activities: [
            agentMath,
            agentGreet,
            { tool: 'Glob', target: '(pattern)', toolUseId: 'toolu_01GlobTs', since: T0 + 6400 }
          ]
        }),
        [A1]: sub1,
        [A2]: sub2
      })
    )
  })

  it('the first SubagentStop marks only that subagent done; the other keeps reading', () => {
    expect(at['math-agent-stopped']).toEqual(
      session(T0 + 7100, {
        main: main(T0, { activities: [agentMath, agentGreet] }),
        [A1]: { ...sub1, done: T0 + 7100 },
        [A2]: {
          ...sub2,
          activities: [
            { tool: 'Read', target: 'greet.ts', toolUseId: 'toolu_01ReadGreet', since: T0 + 7000 }
          ]
        }
      })
    )
  })

  it("the returned Agent call ends on main; the other subagent's Read ends on that subagent", () => {
    expect(at['math-agent-returned']).toEqual(
      session(T0 + 7300, {
        main: main(T0, { activities: [agentGreet] }),
        [A1]: { ...sub1, done: T0 + 7100 },
        [A2]: sub2
      })
    )
  })

  it('after both subagents return, main has no open calls', () => {
    expect(at['all-agents-returned']).toEqual(
      session(T0 + 9100, {
        main: main(T0),
        [A1]: { ...sub1, done: T0 + 7100 },
        [A2]: { ...sub2, done: T0 + 9000 }
      })
    )
  })

  it('Stop makes the session idle; SessionEnd removes it', () => {
    expect(at['stopped']).toEqual(
      session(
        T0 + 11000,
        {
          main: main(T0),
          [A1]: { ...sub1, done: T0 + 7100 },
          [A2]: { ...sub2, done: T0 + 9000 }
        },
        'idle'
      )
    )
    expect(at['ended']).toEqual({ sessions: {}, updatedAt: T0 + 11100 })
  })
})

describe('real sequence: approval granted after 34 s (prompt without agent_id)', () => {
  const at = replay('real-approval-approved')
  const id = '7b5e2d90-1c4f-4a63-9e8d-6f0a3b7c2d15'
  const bash = { tool: 'Bash', target: 'for f', toolUseId: 'toolu_01BashLoop', since: T0 }

  it('the first event of an already running session creates it with the open Bash call', () => {
    expect(at['bash-started']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'working',
          agents: { main: main(T0, { activities: [bash] }) },
          lastEventAt: T0
        }
      },
      updatedAt: T0
    })
  })

  it('the prompt falls back to the open calls: main and its Bash call are blocked', () => {
    expect(at['waiting-approval']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'working',
          waiting: 'approval',
          approval: {
            agentIds: ['main'],
            tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_01BashLoop' }]
          },
          waitingSince: T0 + 6000,
          agents: { main: main(T0, { activities: [bash] }) },
          lastEventAt: T0 + 6000
        }
      },
      updatedAt: T0 + 6000
    })
  })

  it('the matched PostToolUse after approval clears the wait', () => {
    expect(at['approved']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'working',
          agents: { main: main(T0) },
          lastEventAt: T0 + 40000
        }
      },
      updatedAt: T0 + 40000
    })
  })

  it('Stop makes the session idle', () => {
    expect(at['stopped']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 44000
        }
      },
      updatedAt: T0 + 44000
    })
  })

  it("Claude Code's internal SubagentStop (never started, no agent_type) adds no agent", () => {
    // Only liveness moves; no agent is created or marked done, status stays idle.
    expect(at['internal-agent-stopped']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 44050
        }
      },
      updatedAt: T0 + 44050
    })
  })
})

describe('real sequence: approval denied with Esc (no Post, no Stop)', () => {
  const at = replay('real-approval-denied')
  const id = 'e2a7c4b1-9d3f-4e60-8b5a-1f7d0c6e9a42'
  const waiting = {
    sessions: {
      [id]: {
        id,
        project: PROJECT,
        status: 'working',
        waiting: 'approval',
        approval: {
          agentIds: ['main'],
          tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_01BashDenied' }]
        },
        waitingSince: T0 + 6000,
        agents: {
          main: main(T0, {
            activities: [
              { tool: 'Bash', target: 'for f', toolUseId: 'toolu_01BashDenied', since: T0 }
            ]
          })
        },
        lastEventAt: T0 + 6000
      }
    },
    updatedAt: T0 + 6000
  }

  it('the prompt marks main and its Bash call as blocked', () => {
    expect(at['waiting-approval']).toEqual(waiting)
  })

  it('a denial sends nothing, so the wait persists (shown stale after 10 min, never dropped)', () => {
    // Claude Code sends no event for an Esc denial; the wait is only ended by the next
    // UserPromptSubmit / PreToolUse / Stop / idle_prompt or by SessionEnd (glanceability US-002).
    expect(at['denied-still-waiting']).toBe(at['waiting-approval'])
  })

  it('SessionEnd removes the session together with its wait', () => {
    expect(at['ended']).toEqual({ sessions: {}, updatedAt: T0 + 64000 })
  })
})

describe('real sequence: approval denied, then a new prompt', () => {
  const at = replay('real-approval-denied-then-prompt')
  const id = '5f8b0e3a-2c6d-4b71-a9e4-0d3c7f1b8e26'
  const deniedBash = {
    tool: 'Bash',
    target: 'for f',
    toolUseId: 'toolu_01BashDenied2',
    since: T0
  }

  it('the wait persists until the user acts', () => {
    expect(at['denied-still-waiting']).toBe(at['waiting-approval'])
    expect(at['waiting-approval'].sessions[id]).toMatchObject({
      waiting: 'approval',
      approval: {
        agentIds: ['main'],
        tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_01BashDenied2' }]
      }
    })
  })

  it('UserPromptSubmit clears the wait and closes the denied Bash call (m11)', () => {
    expect(at['waiting-approval'].sessions[id]?.agents['main']?.activities).toEqual([deniedBash])
    expect(at['prompted']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'working',
          agents: { main: main(T0) },
          lastEventAt: T0 + 35000
        }
      },
      updatedAt: T0 + 35000
    })
  })

  it('Stop makes the session idle', () => {
    expect(at['stopped']).toEqual({
      sessions: {
        [id]: {
          id,
          project: PROJECT,
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 41000
        }
      },
      updatedAt: T0 + 41000
    })
  })
})
