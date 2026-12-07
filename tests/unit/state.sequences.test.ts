// event-ingest US-005 AC6: recorded hook sequences replayed through the real parser, schema and
// reducer, with explicit expected states at named checkpoints.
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

describe('sequence: main-only session', () => {
  const at = replay('main-only')
  const id = 'sess-main-only'

  it('SessionStart creates an idle session with the main agent', () => {
    expect(at['started']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'acme-api',
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0
        }
      },
      updatedAt: T0
    })
  })

  it('PreToolUse puts the tool on the main agent', () => {
    expect(at['reading']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'acme-api',
          status: 'working',
          agents: {
            main: main(T0, {
              activities: [
                {
                  tool: 'Read',
                  target: 'invoice.ts',
                  toolUseId: 'toolu_main_read',
                  since: T0 + 3000
                }
              ]
            })
          },
          lastEventAt: T0 + 3000
        }
      },
      updatedAt: T0 + 3000
    })
  })

  it('the matching PostToolUse clears it', () => {
    expect(at['read-done']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'acme-api',
          status: 'working',
          agents: { main: main(T0) },
          lastEventAt: T0 + 3200
        }
      },
      updatedAt: T0 + 3200
    })
  })

  it('Stop makes the session idle', () => {
    expect(at['stopped']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'acme-api',
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 9500
        }
      },
      updatedAt: T0 + 9500
    })
  })

  it('SessionEnd removes the session', () => {
    expect(at['ended']).toEqual({ sessions: {}, updatedAt: T0 + 20000 })
  })
})

describe('sequence: parallel subagents', () => {
  const at = replay('parallel-subagents')
  const id = 'sess-parallel'
  const taskActivity = {
    activities: [
      {
        tool: 'Task',
        target: 'Explore',
        toolUseId: 'toolu_task_explore',
        since: T0 + 2000
      }
    ]
  }
  const explore = {
    id: 'agent-explore-1',
    type: 'Explore',
    isMain: false,
    startedAt: T0 + 2010
  }
  const review = {
    id: 'agent-review-2',
    type: 'code-reviewer',
    isMain: false,
    startedAt: T0 + 2020
  }
  const reviewReading = {
    ...review,
    activities: [
      { tool: 'Read', target: 'cart.ts', toolUseId: 'toolu_sub2_read', since: T0 + 2600 }
    ]
  }

  it('attributes each tool to its subagent while the main agent runs Task', () => {
    expect(at['parallel']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'web-shop',
          status: 'working',
          agents: {
            main: main(T0, taskActivity),
            'agent-explore-1': {
              ...explore,
              activities: [
                {
                  tool: 'Grep',
                  target: 'src',
                  toolUseId: 'toolu_sub1_grep',
                  since: T0 + 2500
                }
              ]
            },
            'agent-review-2': reviewReading
          },
          lastEventAt: T0 + 2600
        }
      },
      updatedAt: T0 + 2600
    })
  })

  it('SubagentStop marks only that subagent done', () => {
    const expected = {
      sessions: {
        [id]: {
          id,
          project: 'web-shop',
          status: 'working',
          agents: {
            main: main(T0, taskActivity),
            'agent-explore-1': { ...explore, done: T0 + 3100 },
            'agent-review-2': reviewReading
          },
          lastEventAt: T0 + 3100
        }
      },
      updatedAt: T0 + 3100
    }
    expect(at['explore-done']).toEqual(expected)
    // Still inside the 5 s grace: the tick changes nothing (same object).
    expect(at['grace-not-over']).toBe(at['explore-done'])
  })

  it('removes the finished subagent after the grace period', () => {
    expect(at['explore-removed']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'web-shop',
          status: 'working',
          agents: { main: main(T0, taskActivity), 'agent-review-2': reviewReading },
          lastEventAt: T0 + 3100
        }
      },
      updatedAt: T0 + 8100
    })
  })

  it('ends with only the idle main agent', () => {
    expect(at['all-done']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'web-shop',
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 9300
        }
      },
      updatedAt: T0 + 14100
    })
  })
})

describe('sequence: approval wait', () => {
  const at = replay('approval-wait')
  const id = 'sess-approval'
  const session = (extra: object): object => ({
    sessions: {
      [id]: { id, project: 'infra', agents: { main: main(T0) }, ...extra }
    }
  })

  it('a permission prompt marks the session as waiting for approval', () => {
    expect(at['waiting-approval']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'infra',
          status: 'working',
          waiting: 'approval',
          approval: {
            agentIds: ['main'],
            tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'toolu_bash_apply' }]
          },
          waitingSince: T0 + 1100,
          agents: {
            main: main(T0, {
              activities: [
                {
                  tool: 'Bash',
                  target: 'terraform apply',
                  toolUseId: 'toolu_bash_apply',
                  since: T0 + 1000
                }
              ]
            })
          },
          lastEventAt: T0 + 1100
        }
      },
      updatedAt: T0 + 1100
    })
  })

  it('the PostToolUse after approval clears the wait', () => {
    expect(at['approved']).toEqual({
      ...session({ status: 'working', lastEventAt: T0 + 40000 }),
      updatedAt: T0 + 40000
    })
  })

  it('an idle prompt marks the session idle and waiting for input', () => {
    expect(at['waiting-input']).toEqual({
      ...session({ status: 'idle', waiting: 'input', lastEventAt: T0 + 101000 }),
      updatedAt: T0 + 101000
    })
  })

  it('the next prompt clears the wait', () => {
    expect(at['prompted']).toEqual({
      ...session({ status: 'working', lastEventAt: T0 + 120000 }),
      updatedAt: T0 + 120000
    })
  })
})

describe('sequence: abrupt end (no SessionEnd)', () => {
  const at = replay('abrupt-end')
  const id = 'sess-abrupt'
  const joined = {
    id,
    project: 'notes',
    status: 'working',
    agents: {
      main: main(T0, {
        activities: [{ tool: 'Edit', target: 'todo.md', toolUseId: 'toolu_edit', since: T0 }]
      })
    },
    lastEventAt: T0
  }

  it('creates the session from a mid-session event', () => {
    expect(at['joined-mid-session']).toEqual({ sessions: { [id]: joined }, updatedAt: T0 })
  })

  it('marks it stale after exactly 30 min without events', () => {
    expect(at['almost-stale']).toBe(at['joined-mid-session'])
    expect(at['stale']).toEqual({
      sessions: { [id]: { ...joined, status: 'stale' } },
      updatedAt: T0 + 1_800_000
    })
  })

  it('removes it after exactly 2 h without events', () => {
    expect(at['almost-removed']).toBe(at['stale'])
    expect(at['removed']).toEqual({ sessions: {}, updatedAt: T0 + 7_200_000 })
  })
})

describe('sequence: duplicate and out-of-order events', () => {
  const at = replay('duplicate-out-of-order')
  const id = 'sess-dup'

  it('a PostToolUse without a matching PreToolUse changes nothing but liveness', () => {
    expect(at['post-before-pre']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'api',
          status: 'idle',
          agents: { main: main(T0) },
          lastEventAt: T0 + 1000
        }
      },
      updatedAt: T0 + 1000
    })
  })

  it('a PostToolUse for another tool use keeps the current activity', () => {
    expect(at['other-post-ignored']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'api',
          status: 'working',
          agents: {
            main: main(T0, {
              activities: [{ tool: 'Read', target: 'b.ts', toolUseId: 'toolu_b', since: T0 + 2000 }]
            })
          },
          lastEventAt: T0 + 2500
        }
      },
      updatedAt: T0 + 2500
    })
  })

  it('duplicates, a stray SubagentStop, unknown events and unknown SessionEnds are no-ops', () => {
    expect(at['after-duplicates']).toEqual({
      sessions: {
        [id]: {
          id,
          project: 'api',
          status: 'working',
          agents: { main: main(T0) },
          lastEventAt: T0 + 3500
        }
      },
      updatedAt: T0 + 3500
    })
  })
})

describe('sequence: approval wait with parallel subagents', () => {
  const at = replay('parallel-approval')
  const id = 'sess-parallel-approval'

  it('a prompt without agent_id is tied to the open calls, not the open Task spawner', () => {
    const s = at['waiting-approval'].sessions[id]
    expect(s).toMatchObject({ status: 'working', waiting: 'approval' })
    expect(s.approval).toEqual({
      agentIds: ['agent-build', 'agent-read'],
      tools: [
        { agentId: 'agent-build', tool: 'Bash', toolUseId: 'toolu_bash_test' },
        { agentId: 'agent-read', tool: 'Read', toolUseId: 'toolu_read_a' }
      ]
    })
    expect(s.agents['main'].activities?.map((a) => a.toolUseId)).toEqual(['toolu_task_1'])
  })

  it("the other subagent's traffic and stop narrow the scope but keep the wait", () => {
    const s = at['others-busy'].sessions[id]
    expect(s.waiting).toBe('approval')
    expect(s.approval).toEqual({
      agentIds: ['agent-build'],
      tools: [{ agentId: 'agent-build', tool: 'Bash', toolUseId: 'toolu_bash_test' }]
    })
    expect(s.agents['agent-read'].done).toBe(T0 + 2000)
  })

  it('the approved call ending clears the wait while the Task is still open', () => {
    const s = at['approved'].sessions[id]
    expect('waiting' in s).toBe(false)
    expect('approval' in s).toBe(false)
    expect(s.agents['agent-build'].activities).toBeUndefined()
    expect(s.agents['main'].activities?.map((a) => a.toolUseId)).toEqual(['toolu_task_1'])
  })
})
