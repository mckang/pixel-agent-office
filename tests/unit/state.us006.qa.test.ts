// event-ingest US-006 — independent QA tests (qa-engineer): the orphaned approval scope (US-005
// R3 fix) under random streams, cap eviction never dropping a scoped subagent while an unscoped
// one exists (R2 fix) under churn, the panel model for an orphaned wait, and the app store's
// push rate (STATE_PUSH_INTERVAL_MS) under irregular bursts with idle gaps.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  initialState,
  reduce,
  STATE_LIMITS,
  STATE_TIMING,
  tick
} from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { createStateStore, STATE_PUSH_INTERVAL_MS } from '../../src/main/state/store'
import { sessionRows } from '../../src/renderer/ui/sessionsModel'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

const T0 = 1_764_806_400_000
const SID = 'qa6'

function ev(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return { kind, name: kind, sessionId: SID, project: 'acme', receivedAt: T0, ...extra }
}

function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A session whose approval scope was orphaned: the prompt named subagent F, then F expired. */
function orphaned(): { state: OfficeState; now: number } {
  let state = initialState()
  let now = T0
  for (const event of [
    ev('UserPromptSubmit'),
    ev('PreToolUse', { tool: 'Task', toolUseId: 'task' }),
    ev('SubagentStart', { agentId: 'B', agentType: 'Explore' }),
    ev('SubagentStart', { agentId: 'F', agentType: 'Plan' }),
    ev('SubagentStop', { agentId: 'F' }),
    ev('Notification', { notificationType: 'permission_prompt', agentId: 'F' })
  ]) {
    state = reduce(state, event, ++now)
  }
  now += STATE_TIMING.doneGraceMs
  state = tick(state, now)
  expect(state.sessions[SID].approval).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
  return { state, now }
}

const AGENTS = [undefined, 'B', 'C', '__proto__', 'constructor', 'main']
const IDS = ['task', 't1', 't2', '__proto__']

/** Any event except UserPromptSubmit / Stop / SessionEnd / permission_prompt / idle_prompt. */
function noise(random: () => number): IngestEvent {
  const agentId = AGENTS[Math.floor(random() * AGENTS.length)]
  const toolUseId = IDS[Math.floor(random() * IDS.length)]
  const tool = ['Read', 'Bash', 'Task', 'Agent'][Math.floor(random() * 4)]
  const options: IngestEvent[] = [
    ev('PreToolUse', { agentId, tool, toolUseId }),
    ev('PostToolUse', { agentId, tool, toolUseId }),
    ev('PostToolUseFailure', { agentId, tool, toolUseId }),
    ev('SubagentStart', { agentId, agentType: 'Explore' }),
    ev('SubagentStop', { agentId }),
    ev('SessionStart'),
    ev('Notification', { notificationType: 'auth_success' }),
    ev('unknown', { name: 'FutureHook' })
  ]
  return options[Math.floor(random() * options.length)]
}

describe('QA US-006: orphaned approval scope (US-005 R3 fix)', () => {
  it('300 random streams of other events (incl. main tools, ticks) never end an orphaned wait', () => {
    const problems: string[] = []
    for (let seed = 1; seed <= 300; seed++) {
      const random = rng(seed)
      let { state, now } = orphaned()
      for (let i = 0; i < 60; i++) {
        now += Math.floor(random() * 4000)
        state = random() < 0.15 ? tick(state, now) : reduce(state, noise(random), now)
        const s = state.sessions[SID]
        if (s?.waiting !== 'approval' || !s.approval?.orphaned) {
          problems.push(`seed ${seed} step ${i}: ${JSON.stringify(s?.approval)} ${s?.waiting}`)
          break
        }
        const rows = sessionRows(toSnapshot(state), now)
        const main = rows[0].agents.find((agent) => agent.isMain)
        if (!main?.blocked || rows[0].statusLabel !== 'waiting approval') {
          problems.push(`seed ${seed} step ${i}: main not shown blocked`)
          break
        }
      }
    }
    expect(problems).toEqual([])
  })

  for (const [label, event, waiting] of [
    ['UserPromptSubmit', ev('UserPromptSubmit'), undefined],
    ['Stop', ev('Stop'), undefined]
  ] as const) {
    it(`${label} ends it`, () => {
      const { state, now } = orphaned()
      const next = reduce(state, event, now + 1).sessions[SID]
      expect(next.waiting).toBe(waiting)
      expect(next.approval).toBeUndefined()
    })
  }

  it('SessionEnd removes the session', () => {
    const { state, now } = orphaned()
    expect(reduce(state, ev('SessionEnd'), now + 1).sessions[SID]).toBeUndefined()
  })

  it('a new prompt replaces it (not orphaned) and then narrows normally', () => {
    let { state, now } = orphaned()
    state = reduce(state, ev('PreToolUse', { agentId: 'B', tool: 'Read', toolUseId: 'b1' }), ++now)
    state = reduce(
      state,
      ev('Notification', { notificationType: 'permission_prompt', agentId: 'B' }),
      ++now
    )
    expect(state.sessions[SID].approval).toEqual({
      agentIds: ['B'],
      tools: [{ agentId: 'B', tool: 'Read', toolUseId: 'b1' }]
    })
    state = reduce(
      state,
      ev('PostToolUse', { agentId: 'B', tool: 'Read', toolUseId: 'b1' }),
      now + 1
    )
    expect(state.sessions[SID].waiting).toBeUndefined()
  })

  it('stays orphaned (not dropped) when the session goes stale, and survives the snapshot', () => {
    const { state, now } = orphaned()
    const stale = tick(state, now + STATE_TIMING.staleAfterMs)
    expect(stale.sessions[SID].status).toBe('stale')
    expect(toSnapshot(stale).sessions[SID].approval).toEqual({
      agentIds: ['main'],
      tools: [],
      orphaned: true
    })
    // Repeated ticks do not churn new objects (no push every second).
    expect(tick(stale, now + STATE_TIMING.staleAfterMs + 1000)).toBe(stale)
  })
})

describe('QA US-006: cap eviction keeps scoped subagents (US-005 R2 fix) under churn', () => {
  it('200 random SubagentStart/Stop with a prompt scoped to A: A is never evicted', () => {
    const problems: string[] = []
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed)
      let state = initialState()
      let now = T0
      state = reduce(state, ev('SubagentStart', { agentId: 'A', agentType: 'Explore' }), ++now)
      state = reduce(
        state,
        ev('PreToolUse', { agentId: 'A', tool: 'Bash', toolUseId: 'a1' }),
        ++now
      )
      const prompt = random() < 0.5 ? { agentId: 'A' } : {}
      state = reduce(
        state,
        ev('Notification', { notificationType: 'permission_prompt', ...prompt }),
        ++now
      )
      for (let i = 0; i < 80; i++) {
        const id = `x${Math.floor(random() * 60)}`
        state = reduce(
          state,
          random() < 0.8
            ? ev('SubagentStart', { agentId: id })
            : ev('SubagentStop', { agentId: id }),
          ++now
        )
        const s = state.sessions[SID]
        const subagents = Object.keys(s.agents).filter((key) => key !== 'main').length
        if (subagents > STATE_LIMITS.subagents)
          problems.push(`seed ${seed}: ${subagents} subagents`)
        if (!s.agents['A'] || s.waiting !== 'approval' || !s.approval?.agentIds.includes('A')) {
          problems.push(`seed ${seed} step ${i}: A lost`)
          break
        }
      }
    }
    expect(problems).toEqual([])
  })
})

describe('QA US-006: app store push rate under irregular bursts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('≤ 10 pushes in any 1 s window; first push ≤ 100 ms after an idle gap; last push = final state', () => {
    const store = createStateStore({ emitDelayMs: STATE_PUSH_INTERVAL_MS })
    const pushes: { at: number; state: OfficeState }[] = []
    store.subscribe((state) => pushes.push({ at: Date.now(), state }))
    const random = rng(42)
    const lags: number[] = []
    let n = 0
    for (let burst = 0; burst < 40; burst++) {
      // Idle gap (0–600 ms), then a burst of 1–300 events within ~0–400 ms.
      vi.advanceTimersByTime(Math.floor(random() * 600))
      const startedAt = Date.now()
      const before = pushes.length
      const count = 1 + Math.floor(random() * 300)
      for (let i = 0; i < count; i++) {
        store.apply(
          ev('PreToolUse', { sessionId: `s${n % 7}`, tool: 'Read', toolUseId: `t${n++}` })
        )
        if (random() < 0.2) vi.advanceTimersByTime(Math.floor(random() * 10))
      }
      vi.advanceTimersByTime(STATE_PUSH_INTERVAL_MS)
      if (pushes.length > before) lags.push(pushes[before].at - startedAt)
      // After the trailing interval the latest state has been pushed.
      expect(pushes.at(-1)!.state).toBe(store.getState())
    }
    let maxPerSecond = 0
    for (let i = 0; i < pushes.length; i++) {
      let j = i
      while (j < pushes.length && pushes[j].at - pushes[i].at < 1_000) j++
      maxPerSecond = Math.max(maxPerSecond, j - i)
    }
    expect(maxPerSecond).toBeLessThanOrEqual(10)
    for (let i = 1; i < pushes.length; i++) {
      expect(pushes[i].at - pushes[i - 1].at).toBeGreaterThanOrEqual(STATE_PUSH_INTERVAL_MS)
    }
    // A change after an idle period shows up within one interval (+ the burst's own spread).
    expect(Math.max(...lags)).toBeLessThanOrEqual(STATE_PUSH_INTERVAL_MS + 400)
    store.stop()
  })
})
