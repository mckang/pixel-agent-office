// QA EPIC (glanceability integration): cross-module consistency checks that the E2E journeys
// cannot drive in real time (minutes of wall clock).
// - Tray (main) and renderer compute attention with the same `attentionOf`, but on different
//   triggers: the renderer re-evaluates on its own clock, the tray only on state pushes / prefs /
//   mutes, a 1 s tick while something waits, and a one-shot timer at the next quiet crossing
//   (QA EPIC m1 fix). The store pushes on events and on tick()
//   changes (stale at 30 min, removal at 2 h) — not when a session crosses QUIET_MS (15 min).
// - The hook-silence marker (US-009) and quiet sessions (US-002 AC4) use different signals:
//   one quiet session while another still talks over the socket must not raise the marker.
import { describe, expect, it } from 'vitest'
import { createTrayController, type TrayModel, type TrayTimers } from '../../src/main/tray'
import { createStateStore } from '../../src/main/state/store'
import { attentionOf, QUIET_MS } from '../../src/shared/attention'
import type { OfficeState, SessionState, UiPrefs } from '../../src/shared/types'
import { hookSilenceText } from '../../src/renderer/ui/hookSilenceModel'

const T0 = 50_000_000
const PREFS: UiPrefs = {
  notifications: true,
  alwaysOnTop: false,
  compact: false,
  hideTargets: false,
  ambientLife: true,
  dayNight: true,
  sound: false,
  recordSessions: true
}

function clock(): TrayTimers & { now: () => number; advance: (ms: number) => void } {
  let t = T0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>()
  return {
    now: () => t,
    setTimeout: (fn, ms) => (timers.set(++seq, { at: t + ms, fn }), seq),
    clearTimeout: (h) => void timers.delete(h as number),
    setInterval: (fn, ms) => (timers.set(++seq, { at: t + ms, fn, every: ms }), seq),
    clearInterval: (h) => void timers.delete(h as number),
    advance: (ms) => {
      const end = t + ms
      for (;;) {
        let next: [number, { at: number; fn: () => void; every?: number }] | undefined
        for (const e of timers) if (!next || e[1].at < next[1].at) next = e
        if (!next || next[1].at > end) break
        t = next[1].at
        if (next[1].every) next[1].at += next[1].every
        else timers.delete(next[0])
        next[1].fn()
      }
      t = end
    }
  }
}

const session = (
  id: string,
  lastEventAt: number,
  extra: Partial<SessionState> = {}
): SessionState =>
  ({ id, project: id, status: 'active', agents: {}, lastEventAt, ...extra }) as SessionState
const stateOf = (...s: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(s.map((x) => [x.id, x])),
  updatedAt: T0
})
const activeLabel = (m: TrayModel | undefined): string | undefined =>
  m?.items.flatMap((i) => (i.type === 'item' && / active$/.test(i.label) ? [i.label] : []))[0]

describe('QA EPIC: tray vs renderer attention over time', () => {
  it('while a session waits, the tray re-evaluates every second (ages advance) and renders ≤ 2/s', () => {
    const c = clock()
    const state = stateOf(
      session('w', T0, {
        waiting: 'approval',
        waitingSince: T0,
        approval: { agentIds: ['main'], tools: [] }
      } as Partial<SessionState>)
    )
    const at: number[] = []
    const ctl = createTrayController({
      view: { render: () => at.push(c.now()) },
      getState: () => state,
      getPrefs: () => PREFS,
      now: c.now,
      timers: c
    })
    ctl.update()
    // Burst of state pushes on top of the age tick.
    for (let i = 0; i < 100; i++) {
      c.advance(100)
      ctl.update()
    }
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(500)
    expect(ctl.current()?.title).toBe('1')
    const waitLabel = ctl
      .current()!
      .items.find((i) => i.type === 'item' && i.label.startsWith('w · '))
    expect(waitLabel && waitLabel.type === 'item' && waitLabel.label).toBe('w · 0:10')
  })

  it('the store emits nothing when a session merely crosses the quiet threshold (no event, before stale)', () => {
    const c = clock()
    const store = createStateStore({ now: c.now, timers: c })
    let pushes = 0
    store.subscribe(() => pushes++)
    store.apply({
      kind: 'SessionStart',
      name: 'SessionStart',
      sessionId: 's',
      project: 's',
      receivedAt: T0
    })
    store.start()
    c.advance(1_000)
    const afterEvent = pushes
    c.advance(QUIET_MS + 60_000)
    expect(pushes).toBe(afterEvent)
    store.stop()
  })

  // QA EPIC m1 (fixed): the store pushes nothing when a session turns quiet (15 min, no event),
  // so the tray controller arms a one-shot timer for the next attention change; `N active`
  // follows the renderer's quiet count (ADR-004 §1: counts never disagree).
  it('a session that turns quiet with no event updates the tray active count', () => {
    const c = clock()
    const state = stateOf(session('a', T0), session('b', T0))
    const ctl = createTrayController({
      view: { render: () => undefined },
      getState: () => state,
      getPrefs: () => PREFS,
      now: c.now,
      timers: c
    })
    ctl.update()
    expect(activeLabel(ctl.current())).toBe('2 active')
    c.advance(QUIET_MS + 60_000) // no state push in this window (see the store test above)
    const truth = attentionOf(state, c.now()).totals
    expect(truth).toEqual({ waiting: 0, active: 0, quiet: 2 })
    expect(activeLabel(ctl.current())).toBe(`${truth.active} active`)
  })
})

describe('QA EPIC: hook-silence marker vs quiet sessions', () => {
  const hooks = { state: 'installed-current' as const }

  it('one quiet session while another still posts over the socket: quiet cue yes, marker no', () => {
    const now = T0 + 20 * 60_000
    const state = stateOf(session('old', T0), session('busy', now - 30_000))
    const att = attentionOf(state, now)
    expect(att.sessions['old']!.quiet).toBe(true)
    expect(att.sessions['busy']!.quiet).toBe(false)
    expect(hookSilenceText({ hooks, state, lastSocketEventAt: now - 30_000 }, now)).toBe('')
  })

  it('every session quiet and the socket silent ≥ 10 min: both cues (they mean different things)', () => {
    const now = T0 + 20 * 60_000
    const state = stateOf(session('a', T0), session('b', T0))
    expect(attentionOf(state, now).totals.quiet).toBe(2)
    expect(hookSilenceText({ hooks, state, lastSocketEventAt: T0 }, now)).toBe(
      'no hook events for 20m'
    )
  })

  it('a waiting (never quiet) session with a silent socket still shows the marker', () => {
    const now = T0 + 12 * 60_000
    const state = stateOf(
      session('w', T0, {
        waiting: 'approval',
        waitingSince: T0,
        approval: { agentIds: ['main'], tools: [] }
      } as Partial<SessionState>)
    )
    const att = attentionOf(state, now)
    expect(att.sessions['w']).toMatchObject({
      waitingApproval: true,
      quiet: false,
      staleWait: true
    })
    expect(hookSilenceText({ hooks, state, lastSocketEventAt: T0 }, now)).toBe(
      'no hook events for 12m'
    )
  })
})
