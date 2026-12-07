// glanceability US-006: Sessions list order (shared sessionOrder: waiting oldest first → active →
// quiet), row fields (agent count, attention label with wait age / `stale?` / `quiet 23m`, muted,
// lead character) and the US-007 M1 input-wait rule kept inside the active group.
import { describe, expect, it } from 'vitest'
import { initialState, reduce } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { QUIET_MS, STALE_WAIT_MS, sessionOrder, attentionOf } from '../../src/shared/attention'
import {
  agentCountLabel,
  attentionLabel,
  QUIET_WORKING_LABEL,
  sessionCounts,
  sessionRows
} from '../../src/renderer/ui/sessionsModel'
import type { IngestEvent, OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function ev(
  kind: IngestEvent['kind'],
  sessionId: string,
  extra: Partial<IngestEvent> = {}
): IngestEvent {
  return { kind, name: kind, sessionId, project: sessionId, receivedAt: T0, ...extra }
}
const prompt = (sessionId: string): IngestEvent =>
  ev('Notification', sessionId, { notificationType: 'permission_prompt' })

function run(steps: Array<[number, IngestEvent]>, isMuted?: (id: string) => boolean): OfficeState {
  let state = initialState()
  for (const [at, event] of steps) state = reduce(state, event, T0 + at)
  return toSnapshot(state, isMuted)
}

const keys = (state: OfficeState, now: number): string[] =>
  sessionRows(state, now).map((row) => row.key)

describe('Sessions list order (AC1)', () => {
  it('waiting (oldest wait first) → active (input waits first, then most recent) → quiet', () => {
    const min = 60_000
    const state = run([
      [0, ev('UserPromptSubmit', 'quiet-old')],
      [1 * min, ev('UserPromptSubmit', 'quiet-newer')],
      [20 * min, prompt('wait-old')],
      [21 * min, ev('UserPromptSubmit', 'active-old')],
      [22 * min, ev('Notification', 'input', { notificationType: 'idle_prompt' })],
      [23 * min, prompt('wait-new')],
      [24 * min, ev('UserPromptSubmit', 'active-new')],
      // An event of an already-waiting session does not move its wait start.
      [25 * min, ev('SubagentStart', 'wait-old', { agentId: 'x', agentType: 'Explore' })]
    ])
    const now = T0 + 26 * min
    expect(keys(state, now)).toEqual([
      'wait-old',
      'wait-new',
      'input',
      'active-new',
      'active-old',
      'quiet-newer',
      'quiet-old'
    ])
    // Same order as the tray's shared helper apart from the input rule inside the active group.
    const shared = sessionOrder(attentionOf(state, now))
    expect(shared.filter((id) => id !== 'input')).toEqual(
      keys(state, now).filter((id) => id !== 'input')
    )
    expect(sessionRows(state, now).map((row) => row.attention)).toEqual([
      'waiting',
      'waiting',
      'active',
      'active',
      'active',
      'quiet',
      'quiet'
    ])
  })

  it('a quiet input wait sorts with the quiet sessions; a stale approval wait stays first', () => {
    const state = run([
      [0, prompt('stale-wait')],
      [1, ev('Notification', 'old-input', { notificationType: 'idle_prompt' })],
      [QUIET_MS, ev('UserPromptSubmit', 'busy')]
    ])
    const now = T0 + QUIET_MS + 5
    expect(keys(state, now)).toEqual(['stale-wait', 'busy', 'old-input'])
    // The header counts are unchanged by the new order.
    expect(sessionCounts(sessionRows(state, now))).toBe('3 · 1 needs approval · 1 waiting input')
  })

  it('ties fall back to the session id; hostile ids keep their own rows', () => {
    const state = run([
      [0, ev('UserPromptSubmit', 'b')],
      [0, ev('UserPromptSubmit', '__proto__')],
      [0, ev('UserPromptSubmit', 'constructor')]
    ])
    expect(keys(state, T0 + 1)).toEqual(['__proto__', 'b', 'constructor'])
  })
})

describe('Sessions list row fields (AC1)', () => {
  it('waiting rows show the wait age, `stale?` from 10 min; active and quiet labels', () => {
    const state = run([
      [0, ev('UserPromptSubmit', 'w')],
      [1_000, prompt('w')],
      [0, ev('UserPromptSubmit', 'q')]
    ])
    const row = (now: number, id: string): ReturnType<typeof sessionRows>[number] =>
      sessionRows(state, T0 + now).find((r) => r.key === id)!
    expect(row(43_000, 'w').attentionLabel).toBe('waiting 0:42')
    expect(row(43_000, 'q').attentionLabel).toBe('active')
    expect(row(1_000 + STALE_WAIT_MS - 1, 'w').attentionLabel).toBe('waiting 9m')
    expect(row(1_000 + STALE_WAIT_MS, 'w').attentionLabel).toBe('waiting 10m · stale?')
    expect(row(23 * 60_000, 'q')).toMatchObject({
      attention: 'quiet',
      attentionLabel: 'quiet 23m',
      lastEvent: '23m ago',
      // Integration e2e-m2: was 'working' (green) next to 'quiet 23m'.
      statusLabel: 'was working'
    })
    // A waiting session is never quiet.
    expect(row(30 * 60_000, 'w').attention).toBe('waiting')
  })

  it('quiet rows never say "working" (e2e-m2); other statuses and active rows keep their label', () => {
    const state = run([
      [0, ev('UserPromptSubmit', 'work')],
      [0, ev('Stop', 'done')],
      [0, ev('Notification', 'inp', { notificationType: 'idle_prompt' })]
    ])
    const labels = (now: number): Record<string, [string, string, string]> =>
      Object.fromEntries(
        sessionRows(state, now).map((r) => [r.key, [r.attention, r.status, r.statusLabel]])
      )
    expect(labels(T0 + QUIET_MS - 1)).toEqual({
      work: ['active', 'working', 'working'],
      done: ['active', 'idle', 'idle'],
      inp: ['active', 'input', 'waiting input']
    })
    expect(labels(T0 + QUIET_MS)).toEqual({
      work: ['quiet', 'working', QUIET_WORKING_LABEL],
      done: ['quiet', 'idle', 'idle'],
      inp: ['quiet', 'input', 'waiting input']
    })
    // The header counts still read the status, not the label.
    expect(sessionCounts(sessionRows(state, T0 + QUIET_MS))).toBe('3 · 1 waiting input')
  })

  it('attentionLabel: hours and missing wait age', () => {
    const base = { staleWait: false, quiet: false, quietForMs: 0, blockedTools: [] }
    expect(attentionLabel({ ...base, waitingApproval: true })).toBe('waiting 0:00')
    expect(
      attentionLabel({ ...base, waitingApproval: true, waitAgeMs: 65 * 60_000, staleWait: true })
    ).toBe('waiting 1h 5m · stale?')
    expect(
      attentionLabel({ ...base, waitingApproval: false, quiet: true, quietForMs: 2 * 3_600_000 })
    ).toBe('quiet 2h 0m')
  })

  it('agent count, muted flag and the lead character', () => {
    const state = run(
      [
        [0, ev('UserPromptSubmit', 'm')],
        [1, ev('SubagentStart', 'm', { agentId: 'a', agentType: 'Explore' })],
        [2, ev('SubagentStart', 'm', { agentId: 'b', agentType: 'Plan' })],
        [3, ev('UserPromptSubmit', 'solo')]
      ],
      (id) => id === 'm'
    )
    const rows = sessionRows(state, T0 + 10)
    expect(rows.find((r) => r.key === 'm')).toMatchObject({
      agentCount: '3 agents',
      muted: true,
      leadAgentId: 'main'
    })
    expect(rows.find((r) => r.key === 'solo')).toMatchObject({
      agentCount: '1 agent',
      muted: false,
      leadAgentId: 'main'
    })
    expect(agentCountLabel(0)).toBe('0 agents')
  })

  it('without a main agent the first listed agent leads; with no agents main is the fallback', () => {
    const session = (agents: SessionState['agents']): OfficeState => ({
      sessions: {
        s: { id: 's', project: 'p', status: 'working', agents, lastEventAt: T0 }
      },
      updatedAt: T0
    })
    const sub = { id: 'z', type: 'Explore', isMain: false, startedAt: T0 }
    expect(sessionRows(session({ z: sub }), T0)[0].leadAgentId).toBe('z')
    expect(sessionRows(session({}), T0)[0]).toMatchObject({
      leadAgentId: 'main',
      agentCount: '0 agents'
    })
  })
})
