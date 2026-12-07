// QA (glanceability US-005): independent unit checks of the pointer → world mapping at
// fractional DPRs, the hit test's tie order against the renderer's draw order, prototype-key
// sessions in the panel model, hideTargets on the current call, and id keys that contain '/'.
import { describe, expect, it } from 'vitest'
import type { AgentState, IngestEvent, OfficeState, SessionState } from '../../src/shared/types'
import { characterBox, hitTest } from '../../src/renderer/engine/hit'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { drawOrder } from '../../src/renderer/engine/scene'
import { createWorld, reconcile, type Character } from '../../src/renderer/engine/sim'
import { cssToWorld, fitViewport } from '../../src/renderer/engine/viewport'
import { detailModel, HIDDEN_TARGET } from '../../src/renderer/ui/detailModel'
import { createRecentTools } from '../../src/renderer/ui/recentTools'
import { settle } from './simSettle'

const T0 = 1_764_806_400_000

function agent(id: string, extra: Partial<AgentState> = {}): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'Explore',
    isMain: id === 'main',
    startedAt: T0,
    ...extra
  }
}

function session(id: string, extra: Partial<SessionState> = {}): SessionState {
  return {
    id,
    project: `proj-${id}`,
    status: 'working',
    agents: { main: agent('main') },
    lastEventAt: T0,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

function pre(sessionId: string, agentId: string, tool: string, at: number): IngestEvent {
  return {
    kind: 'PreToolUse',
    name: 'PreToolUse',
    sessionId,
    agentId,
    project: 'p',
    tool,
    receivedAt: at
  }
}

describe('QA cssToWorld at fractional and odd DPRs', () => {
  for (const dpr of [1.25, 1.5, 1.75, 2.5]) {
    for (const [w, h] of [
      [497, 293],
      [733, 517],
      [1101, 701]
    ] as const) {
      it(`every world pixel centre maps back at ${w}x${h} DPR ${dpr}`, () => {
        const fit = fitViewport(w, h, dpr)
        const placement = { scale: fit.scale, left: fit.left, top: fit.top, dpr }
        const cssPerWorld = fit.scale / dpr
        for (let wy = 0; wy < WORLD_HEIGHT; wy += 7) {
          for (let wx = 0; wx < WORLD_WIDTH; wx += 7) {
            const at = cssToWorld(
              placement,
              fit.left + (wx + 0.5) * cssPerWorld,
              fit.top + (wy + 0.5) * cssPerWorld
            )
            expect(at).toEqual({ x: wx, y: wy })
          }
        }
        // The first and last world pixels sit on the edges of the drawn world.
        expect(cssToWorld(placement, fit.left, fit.top)).toEqual({ x: 0, y: 0 })
        expect(
          cssToWorld(placement, fit.left + fit.cssWidth - 0.01, fit.top + fit.cssHeight - 0.01)
        ).toEqual({ x: WORLD_WIDTH - 1, y: WORLD_HEIGHT - 1 })
      })
    }
  }
})

describe('QA hitTest agrees with the draw order', () => {
  it('for every seated character pair in a full office, the hit is the one drawn last', () => {
    const sessions = Array.from({ length: 8 }, (_, i) => {
      const s = session(`s${i}`)
      for (let j = 1; j <= 3; j++) s.agents[`sub-${j}`] = agent(`sub-${j}`, { startedAt: T0 + j })
      return s
    })
    const world = createWorld()
    reconcile(world, office(...sessions))
    settle(world)
    const chars = [...world.characters.values()]
    const order = drawOrder(chars)
      .filter((d) => d.kind === 'character')
      .map((d) => (d as { character: Character }).character.key)
    for (let y = 0; y < WORLD_HEIGHT; y += 2) {
      for (let x = 0; x < WORLD_WIDTH; x += 2) {
        const under = chars.filter((c) => {
          const b = characterBox(c)
          return x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
        })
        if (under.length === 0) continue
        const drawnLast = under.sort((a, b) => order.indexOf(b.key) - order.indexOf(a.key))[0]!
        expect(hitTest(world, x, y)).toBe(drawnLast.key)
      }
    }
  })

  // MINOR (QA US-005 m-tie): at an exact tie (same sortY and x) the renderer draws the later
  // inserted character on top, while hitTest returns the earlier one. Rare (only momentary while
  // walking; seats and place spots never coincide).
  it.fails('exact tie (same sortY, same x): the hit is the character drawn on top', () => {
    const base = createWorld()
    reconcile(base, office(session('a'), session('b')))
    settle(base)
    const [first, second] = [...base.characters.values()]
    const a = { ...first!, x: 100, y: 100, sortY: 115, pose: 'standDown' as const }
    const b = { ...second!, x: 100, y: 100, sortY: 115, pose: 'standDown' as const }
    const fake = {
      characters: new Map<string, Character>([
        [a.key, a],
        [b.key, b]
      ])
    }
    const top = drawOrder([a, b])
      .filter((d) => d.kind === 'character')
      .at(-1)!
    expect(hitTest(fake, 108, 100)).toBe((top as { character: Character }).character.key)
  })
})

describe('QA detailModel', () => {
  it('a real `__proto__` / `constructor` session (own key) is shown, not dropped', () => {
    const state = office(session('__proto__'), session('constructor'))
    expect(Object.hasOwn(state.sessions, '__proto__')).toBe(true)
    const proto = detailModel(state, { sessionId: '__proto__', agentId: 'main' }, T0 + 1_000, [])
    expect(proto?.project).toBe('proj-__proto__')
    expect(proto?.agentType).toBe('main agent')
    const ctor = detailModel(state, { sessionId: 'constructor', agentId: 'main' }, T0, [])
    expect(ctor?.project).toBe('proj-constructor')
    expect(
      detailModel(state, { sessionId: 'constructor', agentId: 'hasOwnProperty' }, T0, [])
    ).toBe(undefined)
  })

  it('hideTargets hides the current call target and keeps the tool name and +N', () => {
    const s = session('a', {
      agents: {
        main: agent('main', {
          activities: [
            { tool: 'Read', target: 'secret.ts', since: T0 },
            { tool: 'Grep', target: 'src', since: T0 + 5 }
          ]
        })
      }
    })
    const m = detailModel(
      office(s),
      { sessionId: 'a', agentId: 'main' },
      T0 + 10_000,
      [{ tool: 'Read', target: 'secret.ts', at: T0 }],
      { hideTargets: true }
    )!
    expect(JSON.stringify(m)).not.toContain('secret')
    expect(m.current).toMatch(new RegExp(`· ${HIDDEN_TARGET} \\+1$`))
    expect(m.recent[0]!.text).toBe(`Read · ${HIDDEN_TARGET}`)
  })
})

describe('QA recent tools keys', () => {
  // MINOR (QA US-005 m-key): lists are keyed `${sessionId}/${agentId}`; ids are free text and may
  // contain '/', so two different agents can share one list (same pattern as the pre-existing
  // world character key `characterKey`). Only hostile / unusual ids hit it (Claude Code ids are
  // UUID / hex).
  it.fails("agents whose ids differ but join to the same 'a/b/c' key keep separate lists", () => {
    const store = createRecentTools()
    store.add(pre('a/b', 'c', 'Read', T0))
    store.add(pre('a', 'b/c', 'Bash', T0 + 1))
    expect(store.get('a/b', 'c').map((t) => t.tool)).toEqual(['Read'])
  })
})
