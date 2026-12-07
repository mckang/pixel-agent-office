// event-ingest US-006 AC2: Sessions panel view model.
import { describe, expect, it } from 'vitest'
import { initialState, reduce, STATE_TIMING, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { activityOf, formatAge, sessionRows, statusOf } from '../../src/renderer/ui/sessionsModel'
import type { AgentState, IngestEvent, OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: 's1', project: 'acme', receivedAt: T0, ...extra }
}

function run(events: IngestEvent[], state: OfficeState = initialState()): OfficeState {
  events.forEach((event, i) => (state = reduce(state, event, T0 + i)))
  return toSnapshot(state)
}

const agent = (extra: Partial<AgentState> = {}): AgentState => ({
  id: 'a',
  type: 'Explore',
  isMain: false,
  startedAt: T0,
  ...extra
})

describe('sessionsModel', () => {
  it('formatAge', () => {
    expect(formatAge(T0, T0 - 5000)).toBe('0s ago')
    expect(formatAge(T0, T0 + 59_999)).toBe('59s ago')
    expect(formatAge(T0, T0 + 60_000)).toBe('1m ago')
    expect(formatAge(T0, T0 + 3_599_999)).toBe('59m ago')
    expect(formatAge(T0, T0 + 7_200_000)).toBe('2h ago')
  })

  it('activityOf: current call, +N, done, none', () => {
    expect(activityOf(agent())).toBe('—')
    expect(activityOf(agent({ activities: [{ tool: 'Read', since: T0 }] }))).toBe('Read')
    expect(
      activityOf(
        agent({
          activities: [
            { tool: 'Read', target: 'a.ts', since: T0 },
            { tool: 'Grep', target: 'src', since: T0 + 1 },
            { tool: 'Bash', target: 'npm test', since: T0 + 2 }
          ]
        })
      )
    ).toBe('Bash · npm test +2')
    expect(activityOf(agent({ done: T0 }))).toBe('done')
  })

  it('hideTargets (US-008): `tool · hidden` in activityOf and every session row', () => {
    const busy = agent({
      activities: [
        { tool: 'Read', target: 'secret/a.ts', since: T0 },
        { tool: 'Bash', target: 'npm test', since: T0 + 1 }
      ]
    })
    expect(activityOf(busy, true)).toBe('Bash · hidden +1')
    expect(activityOf(agent({ activities: [{ tool: 'Read', since: T0 }] }), true)).toBe('Read')
    // QA US-008 m2: an empty target never leaves a trailing `tool · `.
    const empty = agent({ activities: [{ tool: 'Edit', target: '', since: T0 }] })
    expect(activityOf(empty)).toBe('Edit')
    expect(activityOf(empty, true)).toBe('Edit · hidden')
    expect(activityOf(agent({ done: T0 }), true)).toBe('done')
    const state = run([
      ev('SessionStart'),
      ev('PreToolUse', { tool: 'Edit', target: 'private/plan.md', toolUseId: 't1' }),
      ev('SubagentStart', { agentId: 'sub-1', agentType: 'Explore' }),
      ev('PreToolUse', { agentId: 'sub-1', tool: 'Grep', target: 'needle', toolUseId: 't2' })
    ])
    const shown = JSON.stringify(sessionRows(state, T0 + 10))
    expect(shown).toContain('private/plan.md')
    const hidden = sessionRows(state, T0 + 10, { hideTargets: true })
    const text = JSON.stringify(hidden)
    expect(text).not.toContain('private/plan.md')
    expect(text).not.toContain('needle')
    expect(hidden[0].agents.map((a) => a.activity)).toEqual(['Edit · hidden', 'Grep · hidden'])
  })

  it('statusOf: waits first, then status', () => {
    const base: SessionState = {
      id: 's',
      project: 'p',
      status: 'working',
      agents: {},
      lastEventAt: T0
    }
    expect(statusOf(base)).toBe('working')
    expect(statusOf({ ...base, status: 'idle' })).toBe('idle')
    expect(statusOf({ ...base, status: 'stale' })).toBe('stale')
    expect(statusOf({ ...base, waiting: 'input', status: 'idle' })).toBe('input')
    expect(
      statusOf({ ...base, waiting: 'approval', approval: { agentIds: ['main'], tools: [] } })
    ).toBe('approval')
  })

  it('rows: sessions newest first; main first then subagents by start; blocked agents marked', () => {
    let state = run([
      ev('UserPromptSubmit', { sessionId: 'old', project: 'old-proj' }),
      ev('UserPromptSubmit'),
      ev('SubagentStart', { agentId: 'b', agentType: 'code-reviewer' }),
      ev('SubagentStart', { agentId: 'a', agentType: 'Explore' }),
      ev('PreToolUse', { agentId: 'a', tool: 'Read', toolUseId: 't1', target: 'x.ts' }),
      ev('Notification', { notificationType: 'permission_prompt', agentId: 'a' })
    ])
    const rows = sessionRows(state, T0 + 12_000)
    expect(rows.map((row) => row.key)).toEqual(['s1', 'old'])
    expect(rows[0]).toMatchObject({
      project: 'acme',
      status: 'approval',
      statusLabel: 'waiting approval',
      stale: false,
      lastEvent: '11s ago'
    })
    expect(rows[0].agents).toEqual([
      { key: 'main', type: 'main', isMain: true, activity: '—', blocked: false, done: false },
      {
        key: 'b',
        type: 'code-reviewer',
        isMain: false,
        activity: '—',
        blocked: false,
        done: false
      },
      {
        key: 'a',
        type: 'Explore',
        isMain: false,
        activity: 'Read · x.ts',
        blocked: true,
        badge: 'needs approval',
        done: false
      }
    ])
    expect(rows[1]).toMatchObject({ project: 'old-proj', statusLabel: 'working' })
    state = run([ev('Notification', { notificationType: 'idle_prompt' })], state)
    expect(sessionRows(state, T0).find((row) => row.key === 's1')?.statusLabel).toBe(
      'waiting input'
    )
  })

  it('stale sessions are flagged (dimmed) and keep a waiting label', () => {
    let state = run([
      ev('PreToolUse', { tool: 'Bash', toolUseId: 'm' }),
      ev('Notification', { notificationType: 'permission_prompt' }),
      ev('Stop', { sessionId: 's2', project: '' })
    ])
    state = toSnapshot(tick(state, T0 + STATE_TIMING.staleAfterMs + 10))
    const rows = sessionRows(state, T0 + STATE_TIMING.staleAfterMs + 10)
    const s1 = rows.find((row) => row.key === 's1')!
    const s2 = rows.find((row) => row.key === 's2')!
    expect(s1).toMatchObject({ stale: true, statusLabel: 'waiting approval', lastEvent: '30m ago' })
    expect(s1.agents[0].blocked).toBe(true)
    expect(s2).toMatchObject({ stale: true, statusLabel: 'stale', project: '—' })
  })

  it('empty state → no rows', () => {
    expect(sessionRows(initialState(), T0)).toEqual([])
  })
})
