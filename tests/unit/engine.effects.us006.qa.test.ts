// QA (office-life US-006, STORY): gaps beside the sde's engine.effects.us006 suite.
// - Glow follows the lit screen, whatever the attention cue: a quiet session's working agent keeps
//   its lit screen and its glow, but never sparks (documents the behaviour; the sde test titled
//   "a quiet / overflow character never glows" only exercises overflow).
// - The ±2 glow tolerance of e2e/glowReference.ts is confined to glow-pool pixels and cannot hide
//   a "glow drawn over the monitor / character" regression: at most covered pool pixels such an
//   overdraw would shift a channel by more than 2 even by day (weakest glow).
// - The e2e reference blend (applyGlow) agrees with the renderer within the tolerance.
// - > 12 typists: every draw while sparks change is a full redraw (US-001 rule; sde tech debt);
//   ≤ 12 typists stay partial. Characterises the trade-off measured by the @perf AC3 test.
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CLUSTERS, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import {
  DAY_LIGHTING,
  GLOW_LIGHT,
  glowAlpha,
  lightingAt,
  monitorGlowPool
} from '../../src/renderer/engine/lighting'
import { paintRoom } from '../../src/renderer/engine/room'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import {
  createWorld,
  reconcile,
  setAmbient,
  setQuietSessions,
  step,
  worldParticles,
  type World
} from '../../src/renderer/engine/sim'
import type { SceneSummary } from '../../src/renderer/engine/scene'
import { fakeCanvasFactory, fakeTarget, installImageData } from './fakeCanvas'
import { applyGlow, GLOW_TOLERANCE, glowTolerance } from '../../e2e/glowReference'

beforeAll(() => installImageData())

const DT = 1 / 60
const T0 = 1_764_806_400_000

function session(id: string, tools: (string | undefined)[]): SessionState {
  const agents: Record<string, AgentState> = {}
  tools.forEach((tool, i) => {
    const aid = i === 0 ? 'main' : `sub-${i}`
    agents[aid] = {
      id: aid,
      type: i === 0 ? 'main' : 'helper',
      isMain: i === 0,
      startedAt: T0 + i,
      ...(tool && { activities: [{ tool, since: T0, toolUseId: `${aid}-t` }] })
    }
  })
  return { id, project: `proj-${id}`, status: 'working', agents, lastEventAt: T0 }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

function settle(world: World, seconds: number): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) step(world, DT)
}

describe('QA: glow follows the lit screen; quiet sessions never spark', () => {
  it('a quiet session typing at its desk: screen on and glowing, no sparks', () => {
    const world = createWorld()
    reconcile(world, office(session('q', ['Edit']), session('t', ['Edit'])))
    settle(world, 8)
    setQuietSessions(world, new Set(['q']))
    settle(world, 2)
    const q = world.characters.get('q/main')!
    const t = world.characters.get('t/main')!
    expect(q.state).toBe('seated')
    expect(q.attention).toBe('quiet')
    expect(q.screenOn).toBe(true)
    expect(q.particles.live).toHaveLength(0)
    expect(t.particles.live.length).toBeGreaterThan(0)
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    renderer.draw(target, world.characters.values(), [], new Set(), worldParticles(world))
    // Both PCs are on → two glows; only the non-quiet typist's sparks are drawn.
    expect(renderer.effectCounts().glows).toBe(2)
    expect(worldParticles(world).every((p) => p.owner === 't/main')).toBe(true)
  })
})

/** Every seat of every cluster with a working agent (screen on), as the e2e summary lists them. */
function allSeatsOn(): Pick<SceneSummary, 'characters'> {
  const characters: SceneSummary['characters'] = []
  for (const c of CLUSTERS) {
    c.seats.forEach((_s, i) => {
      characters.push({
        cluster: c.index,
        seat: `seat:${i}`,
        screenOn: true
      } as SceneSummary['characters'][number])
    })
  }
  return { characters }
}

describe('QA: e2e glow tolerance (glowReference) is confined and cannot hide an overdraw', () => {
  it('tolerance is 2 on pool pixels with weight > 0 and 0 everywhere else', () => {
    const ref = paintRoom()
    applyGlow(ref, allSeatsOn())
    const pool = new Set<number>()
    for (const c of CLUSTERS) {
      c.seats.forEach((_s, i) => {
        const p = monitorGlowPool(c.index, i)!
        for (let y = 0; y < p.h; y++) {
          for (let x = 0; x < p.w; x++) {
            if (p.weights[y * p.w + x]! > 0) pool.add((p.y + y) * WORLD_WIDTH + p.x + x)
          }
        }
      })
    }
    let tolerant = 0
    for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i++) {
      const t = glowTolerance(ref, i)
      if (t > 0) tolerant++
      expect(t).toBe(pool.has(i) ? GLOW_TOLERANCE : 0)
    }
    expect(tolerant).toBe(pool.size)
    // Pools are a small share of the frame (tables only).
    expect(tolerant / (WORLD_WIDTH * WORLD_HEIGHT)).toBeLessThan(0.15)
    // A buffer without applyGlow has no tolerance at all.
    expect(glowTolerance(paintRoom(), [...pool][0]!)).toBe(0)
  })

  it('the reference blend matches the renderer within the tolerance (day and night)', () => {
    for (const light of [DAY_LIGHTING, lightingAt(23 * 60)]) {
      const world = createWorld()
      reconcile(world, office(session('a', ['Read', 'Read', 'Read', 'Read'])))
      settle(world, 8)
      const chars = [...world.characters.values()]
      expect(chars.every((c) => c.screenOn && c.state === 'seated')).toBe(true)
      const draw = (glow: boolean): Uint8ClampedArray => {
        const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
        r.setLighting(light)
        // Test-only: the same frame (screens lit) without any glow layer.
        if (!glow) (r as unknown as { glow: () => null }).glow = () => null
        const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
        r.draw(target, chars, [], new Set())
        return ctx.data
      }
      const on = draw(true)
      const bare = draw(false)
      // Where the glow is visible (not under a sprite), the reference = the glow-less canvas
      // pixel blended by applyGlow at this lighting, within ±2.
      const ref = paintRoom()
      ref.data.set(bare)
      const summary = {
        characters: chars.map((c) => ({
          cluster: c.cluster,
          seat: `${c.seat.kind}:${c.seat.index}`,
          screenOn: true
        }))
      } as Pick<SceneSummary, 'characters'>
      applyGlow(ref, summary, light === DAY_LIGHTING ? 12 * 60 : 23 * 60)
      let compared = 0
      let worst = 0
      for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i++) {
        const o = i * 4
        if ([0, 1, 2].every((k) => on[o + k] === bare[o + k])) continue
        expect(glowTolerance(ref, i), `glow outside its pool at ${i}`).toBe(GLOW_TOLERANCE)
        const d = Math.max(...[0, 1, 2].map((k) => Math.abs(ref.data[o + k]! - on[o + k]!)))
        compared++
        worst = Math.max(worst, d)
      }
      expect(compared).toBeGreaterThan(100)
      expect(worst).toBeLessThanOrEqual(GLOW_TOLERANCE)
    }
  })

  it('a glow wrongly drawn over what covers the pool would differ by > 2 on most covered pixels', () => {
    // Full office by day (weakest glow), every PC on, characters seated: pool pixels identical
    // with and without the glow are covered by a monitor, a character or a prop.
    const world = createWorld()
    reconcile(
      world,
      office(
        ...CLUSTERS.map((c) =>
          session(`s${c.index}`, ['Read', ...c.seats.slice(1).map(() => 'Read')])
        )
      )
    )
    settle(world, 10)
    const chars = [...world.characters.values()]
    expect(chars.filter((c) => c.screenOn).length).toBe(
      CLUSTERS.reduce((n, c) => n + c.seats.length, 0)
    )
    const draw = (glow: boolean): Uint8ClampedArray => {
      const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
      // Test-only: the same frame (screens lit) without any glow layer.
      if (!glow) (r as unknown as { glow: () => null }).glow = () => null
      const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
      r.draw(target, chars, [], new Set())
      return ctx.data
    }
    const on = draw(true)
    const bare = draw(false)
    const alpha = glowAlpha(DAY_LIGHTING)
    let covered = 0
    let detectable = 0
    for (const c of CLUSTERS) {
      c.seats.forEach((_s, i) => {
        const p = monitorGlowPool(c.index, i)!
        for (let y = 0; y < p.h; y++) {
          for (let x = 0; x < p.w; x++) {
            const w = p.weights[y * p.w + x]!
            if (w <= 0) continue
            const o = ((p.y + y) * WORLD_WIDTH + p.x + x) * 4
            // Covered: identical with and without the glow layer (a sprite is over it). An
            // overdraw of the glow there would shift the pixel by a·(G − px).
            if ([0, 1, 2].some((k) => on[o + k] !== bare[o + k])) continue
            const a = w * alpha
            const shift = Math.max(
              ...[0, 1, 2].map((k) => Math.abs(a * (GLOW_LIGHT[k]! - on[o + k]!)))
            )
            covered++
            if (shift > GLOW_TOLERANCE + 0.5) detectable++
          }
        }
      })
    }
    console.log('[QA US-006] covered pool px', covered, 'detectable', detectable)
    expect(covered).toBeGreaterThan(300)
    // Most pool pixels would visibly change under an overdraw; only faint pool edges or colours
    // already close to the glow colour hide in the ±2.
    expect(detectable / covered).toBeGreaterThan(0.8)
  })
})

describe('QA: > 12 typists → full redraws while sparks change (US-001 rule)', () => {
  function drawStats(sessions: SessionState[], life: boolean): { draws: number; full: number } {
    const world = createWorld()
    if (!life) setAmbient(world, { ...world.ambient, life: false })
    reconcile(world, office(...sessions))
    settle(world, 10)
    const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    r.draw(target, world.characters.values(), [], new Set(), worldParticles(world))
    let draws = 0
    let full = 0
    let version = world.version
    // Unfocused cadence: a draw every 125 ms of sim time when something changed.
    for (let i = 1; i <= 60 * 6; i++) {
      step(world, DT)
      if (i % 8 !== 0 || world.version === version) continue
      version = world.version
      r.draw(target, world.characters.values(), [], new Set(), worldParticles(world))
      draws++
      if (r.drawStats().last!.full) full++
    }
    return { draws, full }
  }

  const typists = (n: number): SessionState[] =>
    Array.from({ length: n / 4 }, (_v, i) => session(`t${i}`, ['Edit', 'Edit', 'Edit', 'Edit']))

  it('20 typists: (almost) every draw is full; 8 typists: partial draws', () => {
    const twenty = drawStats(typists(20), true)
    const eight = drawStats(typists(8), true)
    console.log('[QA US-006] 20 typists', twenty, '8 typists', eight)
    expect(twenty.draws).toBeGreaterThan(20)
    expect(twenty.full / twenty.draws).toBeGreaterThan(0.5)
    expect(eight.full / eight.draws).toBeLessThan(0.2)
  })
})
