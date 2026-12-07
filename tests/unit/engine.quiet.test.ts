// glanceability US-002 AC4: quiet sessions' characters and nameplates are marked for dimmed
// drawing (sim) and the overlay draws quiet nameplates at reduced alpha.
import { describe, expect, it } from 'vitest'
import { attentionOf, QUIET_MS } from '../../src/shared/attention'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  QUIET_ALPHA,
  drawOverlay,
  layoutLabels,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { createWorld, reconcile, setQuietSessions, type World } from '../../src/renderer/engine/sim'
import { settle } from './simSettle'

const T0 = 1_764_806_400_000
const VIEW: OverlayView = { scale: 2, left: 0, top: 0, dpr: 1, width: 960, height: 544 }

function session(id: string, lastEventAt: number, subagents = 0): SessionState {
  const agents: Record<string, AgentState> = {
    main: { id: 'main', type: 'main', isMain: true, startedAt: T0 }
  }
  for (let i = 1; i <= subagents; i++) {
    agents[`sub-${i}`] = { id: `sub-${i}`, type: 'helper', isMain: false, startedAt: T0 + i }
  }
  return { id, project: `proj-${id}`, status: 'working', agents, lastEventAt }
}

function office(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: T0 }
}

const quietOf = (state: OfficeState, now: number): Set<string> => {
  const a = attentionOf(state, now)
  return new Set(Object.keys(a.sessions).filter((id) => a.sessions[id]!.quiet))
}

const attention = (world: World): Record<string, string | null> =>
  Object.fromEntries([...world.characters.values()].map((c) => [c.key, c.attention]))

describe('setQuietSessions', () => {
  it('marks every character and the nameplate of quiet sessions; bumps versions once', () => {
    const world = createWorld()
    const state = office(session('a', T0, 1), session('b', T0 + QUIET_MS))
    reconcile(world, state)
    const version = world.version
    const labels = world.labelsVersion
    expect(setQuietSessions(world, quietOf(state, T0 + QUIET_MS))).toBe(true)
    expect(attention(world)).toEqual({ 'a/main': 'quiet', 'a/sub-1': 'quiet', 'b/main': null })
    expect(world.nameplates.map((p) => [p.sessionId, p.quiet])).toEqual([
      ['a', true],
      ['b', false]
    ])
    expect(world.version).toBe(version + 1)
    expect(world.labelsVersion).toBe(labels + 1)
    // Same set again: nothing changes, no redraw.
    expect(setQuietSessions(world, quietOf(state, T0 + QUIET_MS))).toBe(false)
    expect(world.version).toBe(version + 1)
  })

  it('a new event undims at once (fresh snapshot → not quiet)', () => {
    const world = createWorld()
    const quiet = office(session('a', T0))
    reconcile(world, quiet)
    setQuietSessions(world, quietOf(quiet, T0 + QUIET_MS))
    const fresh = office(session('a', T0 + QUIET_MS + 5))
    reconcile(world, fresh)
    expect(setQuietSessions(world, quietOf(fresh, T0 + QUIET_MS + 5))).toBe(true)
    expect(attention(world)).toEqual({ 'a/main': null })
    expect(world.nameplates[0]?.quiet).toBe(false)
  })

  it('characters reconciled while their session is quiet get the cue too', () => {
    const world = createWorld()
    const first = office(session('a', T0))
    reconcile(world, first)
    setQuietSessions(world, new Set(['a']))
    reconcile(world, office(session('a', T0, 1)))
    settle(world)
    expect(attention(world)).toEqual({ 'a/main': 'quiet', 'a/sub-1': 'quiet' })
    expect(world.nameplates[0]?.quiet).toBe(true)
  })

  it('a character walking out is never dimmed', () => {
    const world = createWorld()
    reconcile(world, office(session('a', T0, 1)))
    setQuietSessions(world, new Set(['a']))
    reconcile(world, office(session('a', T0)))
    expect(world.characters.get('a/sub-1')?.present).toBe(false)
    expect(world.characters.get('a/sub-1')?.attention).toBeNull()
    setQuietSessions(world, new Set(['a']))
    expect(world.characters.get('a/sub-1')?.attention).toBeNull()
  })
})

describe('overlay: quiet nameplates', () => {
  const measure = (text: string): number => text.length * 8

  it('layoutLabels carries the quiet flag of a nameplate', () => {
    const labels = layoutLabels(
      [
        { cluster: 0, sessionId: 'a', text: 'a', x: 60, y: 100, quiet: true },
        { cluster: 1, sessionId: 'b', text: 'b', x: 200, y: 100, quiet: false }
      ],
      0,
      VIEW,
      measure
    )
    expect(labels.map((l) => [l.sessionId, l.quiet])).toEqual([
      ['a', true],
      ['b', undefined]
    ])
  })

  it('drawOverlay draws quiet nameplates at QUIET_ALPHA and restores full alpha', () => {
    const alphas: number[] = []
    const ctx = {
      canvas: { width: 960, height: 544 },
      font: '',
      fillStyle: '' as string | CanvasGradient | CanvasPattern,
      textBaseline: 'alphabetic' as CanvasTextBaseline,
      globalAlpha: 1,
      clearRect: () => undefined,
      fillRect: () => undefined,
      fillText: () => alphas.push(ctx.globalAlpha),
      measureText: (text: string) => ({ width: measure(text) }) as TextMetrics
    } satisfies OverlayContext
    drawOverlay(
      ctx,
      [
        { cluster: 0, sessionId: 'a', text: 'a', x: 60, y: 100, quiet: true },
        { cluster: 1, sessionId: 'b', text: 'b', x: 200, y: 100 }
      ],
      1,
      VIEW
    )
    expect(QUIET_ALPHA).toBe(0.5)
    expect(alphas).toEqual([QUIET_ALPHA, 1, 1])
    expect(ctx.globalAlpha).toBe(1)
  })
})
