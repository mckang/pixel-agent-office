// office-life US-001: damage-rect partial redraws of the world renderer — merge / threshold rules,
// the item diff, the 2 s safety net (AC7), the approval pulse redrawn partially (AC5), only dirty
// regions redrawn (AC1) and, mandatory (staff-engineer guardrail), a partial redraw that is pixel
// for pixel equal to a full one over randomized scenes.
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { ALL_ANIMS, ALL_POSES, type Pose } from '../../src/renderer/engine/characters'
import { MARKER_HEIGHT, MARKER_WIDTH, markerPosition } from '../../src/renderer/engine/cues'
import {
  CLUSTERS,
  LOUNGE_SOFA,
  LOUNGE_SPOTS,
  SOFA_SIT_DY,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type Rect
} from '../../src/renderer/engine/layout'
import { hexToRgb, loungeSpriteAt } from '../../src/renderer/engine/room'
import { PALETTE, SOFA, SOFA_BACK, SOFA_BACK_ROW } from '../../src/renderer/engine/sprites'
import {
  DAMAGE_PAD,
  MAX_DAMAGE_RATIO,
  MAX_DAMAGE_RECTS,
  SAFETY_NET_MS,
  SafetyNet,
  diffItems,
  intersects,
  mergeRects,
  padRect,
  planDamage,
  redrawRatios,
  type DrawItem
} from '../../src/renderer/engine/render/damage'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import {
  createWorld,
  reconcile,
  setSessionAttention,
  step,
  waitingClusters,
  type Character
} from '../../src/renderer/engine/sim'
import { sessionCues } from '../../src/renderer/engine/cues'
import {
  fakeCanvasFactory,
  fakeTarget,
  firstDifference,
  installImageData,
  type FakeContext
} from './fakeCanvas'

beforeAll(installImageData)

const FRAME = WORLD_WIDTH * WORLD_HEIGHT

const rect = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h })

describe('padRect', () => {
  it('pads by whole px and clips to the frame', () => {
    expect(padRect(rect(10, 20, 4, 5), 1, 100, 100)).toEqual(rect(9, 19, 6, 7))
    expect(padRect(rect(0, 0, 4, 4), 1, 100, 100)).toEqual(rect(0, 0, 5, 5))
    expect(padRect(rect(98, 98, 10, 10), 1, 100, 100)).toEqual(rect(97, 97, 3, 3))
    expect(padRect(rect(10.5, 3.2, 1, 1), 0, 100, 100)).toEqual(rect(10, 3, 2, 2))
  })

  it('drops rects entirely outside the frame', () => {
    expect(padRect(rect(-30, 5, 10, 10), 1, 100, 100)).toBeUndefined()
    expect(padRect(rect(5, 200, 10, 10), 1, 100, 100)).toBeUndefined()
  })
})

describe('mergeRects', () => {
  it('merges overlapping rects', () => {
    expect(mergeRects([rect(0, 0, 10, 10), rect(5, 5, 10, 10)])).toEqual([rect(0, 0, 15, 15)])
  })

  it('merges touching rects whose union saves area (no larger than both)', () => {
    expect(mergeRects([rect(0, 0, 10, 10), rect(10, 0, 10, 10)])).toEqual([rect(0, 0, 20, 10)])
  })

  it('keeps rects apart when their union would redraw more', () => {
    const apart = [rect(0, 0, 10, 10), rect(100, 100, 10, 10)]
    expect(mergeRects(apart)).toEqual(apart)
  })

  it('re-checks a grown rect against the ones already passed', () => {
    // a and c are apart; b joins c, and the grown rect now overlaps a.
    const merged = mergeRects([rect(0, 0, 10, 10), rect(30, 0, 10, 10), rect(8, 0, 23, 10)])
    expect(merged).toEqual([rect(0, 0, 40, 10)])
  })

  it('never leaves two overlapping rects', () => {
    const rng = mulberry32(7)
    for (let n = 0; n < 50; n++) {
      const rects = Array.from({ length: 20 }, () =>
        rect(int(rng, 0, 460), int(rng, 0, 260), int(rng, 1, 30), int(rng, 1, 30))
      )
      const merged = mergeRects(rects)
      for (let i = 0; i < merged.length; i++) {
        for (let j = i + 1; j < merged.length; j++) {
          expect(intersects(merged[i], merged[j])).toBe(false)
        }
      }
      // Every input pixel is still covered.
      for (const r of rects) {
        expect(
          merged.some(
            (m) => m.x <= r.x && m.y <= r.y && m.x + m.w >= r.x + r.w && m.y + m.h >= r.y + r.h
          )
        ).toBe(true)
      }
    }
  })
})

describe('planDamage', () => {
  it('nothing damaged → no rects, ratio 0', () => {
    expect(planDamage([], WORLD_WIDTH, WORLD_HEIGHT)).toEqual({ full: false, rects: [], ratio: 0 })
  })

  it('pads, merges and reports the redrawn ratio', () => {
    const plan = planDamage([rect(10, 10, 16, 24), rect(12, 10, 16, 24)], WORLD_WIDTH, WORLD_HEIGHT)
    expect(plan.full).toBe(false)
    expect(plan.rects).toEqual([
      rect(10 - DAMAGE_PAD, 10 - DAMAGE_PAD, 18 + 2 * DAMAGE_PAD, 24 + 2 * DAMAGE_PAD)
    ])
    expect(plan.ratio).toBeCloseTo((20 * 26) / FRAME)
  })

  it(`more than ${MAX_DAMAGE_RECTS} rects after merging → full`, () => {
    const spread = (n: number): Rect[] =>
      Array.from({ length: n }, (_, i) => rect((i % 10) * 45, Math.floor(i / 10) * 60, 4, 4))
    expect(planDamage(spread(MAX_DAMAGE_RECTS), WORLD_WIDTH, WORLD_HEIGHT).full).toBe(false)
    expect(planDamage(spread(MAX_DAMAGE_RECTS + 1), WORLD_WIDTH, WORLD_HEIGHT)).toEqual({
      full: true,
      rects: [],
      ratio: 1
    })
  })

  it(`more than ${MAX_DAMAGE_RATIO * 100} % of the frame → full`, () => {
    const w = WORLD_WIDTH - 2 * DAMAGE_PAD
    const under = Math.floor((MAX_DAMAGE_RATIO * FRAME) / WORLD_WIDTH) - 2 * DAMAGE_PAD
    expect(
      planDamage([rect(DAMAGE_PAD, DAMAGE_PAD, w, under)], WORLD_WIDTH, WORLD_HEIGHT).full
    ).toBe(false)
    expect(
      planDamage([rect(DAMAGE_PAD, DAMAGE_PAD, w, under + 2)], WORLD_WIDTH, WORLD_HEIGHT).full
    ).toBe(true)
  })
})

describe('diffItems', () => {
  const imgA = { name: 'a' }
  const imgB = { name: 'b' }
  const item = (over: Partial<DrawItem> = {}): DrawItem => ({
    id: 'c1',
    image: imgA,
    x: 10,
    y: 20,
    w: 16,
    h: 24,
    alpha: 1,
    z: 30,
    ...over
  })
  const diff = (before: DrawItem[], after: DrawItem[]): Rect[] => {
    const damage: Rect[] = []
    diffItems(new Map(before.map((i) => [i.id, i])), after, damage)
    return damage
  }

  it('an unchanged item is not damaged (a new item object with the same content too)', () => {
    expect(diff([item()], [item()])).toEqual([])
  })

  it('a moved item damages its old and its new box', () => {
    expect(diff([item()], [item({ x: 12 })])).toEqual([rect(10, 20, 16, 24), rect(12, 20, 16, 24)])
  })

  it('an image, alpha or sort key change damages the box', () => {
    expect(diff([item()], [item({ image: imgB })])).toHaveLength(2)
    expect(diff([item()], [item({ alpha: 0.5 })])).toHaveLength(2)
    expect(diff([item()], [item({ z: 31 })])).toHaveLength(2)
  })

  it('a new item and a removed item damage their boxes', () => {
    expect(diff([], [item()])).toEqual([rect(10, 20, 16, 24)])
    expect(diff([item()], [])).toEqual([rect(10, 20, 16, 24)])
  })

  it('returns the next items by id', () => {
    const next = diffItems(new Map(), [item(), item({ id: 'c2' })], [])
    expect([...next.keys()]).toEqual(['c1', 'c2'])
  })
})

describe('SafetyNet (AC7 scheduler)', () => {
  it('is due before the first full redraw', () => {
    expect(new SafetyNet().due(0)).toBe(true)
  })

  it(`is due again ${SAFETY_NET_MS} ms after the last full redraw, not before`, () => {
    const net = new SafetyNet()
    net.reset(1000)
    expect(net.due(1000)).toBe(false)
    expect(net.due(1000 + SAFETY_NET_MS - 1)).toBe(false)
    expect(net.due(1000 + SAFETY_NET_MS)).toBe(true)
    net.reset(1000 + SAFETY_NET_MS)
    expect(net.due(1000 + SAFETY_NET_MS + 1)).toBe(false)
  })
})

// --- Renderer ------------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const int = (rng: () => number, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1))
const pick = <T>(rng: () => number, list: readonly T[]): T => list[Math.floor(rng() * list.length)]

const sortYFor = (pose: Pose, y: number): number =>
  pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15

/** A character with only the fields the renderer reads. */
function character(key: string, over: Partial<Character> = {}): Character {
  const pose: Pose = over.pose ?? 'sitDown'
  const y = over.y ?? 100
  return {
    key,
    palette: 0,
    pose,
    anim: 'idle',
    frame: 0,
    flip: false,
    x: 100,
    y,
    sortY: sortYFor(pose, y),
    attention: null,
    marker: -1,
    screenOn: false,
    cluster: 0,
    seat: { kind: 'seat', index: 0 },
    ...over
  } as Character
}

/** A renderer drawing to a fake target at `scale`, with a controllable clock. */
interface Setup {
  renderer: WorldRenderer
  ctx: FakeContext
  target: CanvasRenderingContext2D
  advance: (ms: number) => void
}

function setup(scale = 1): Setup {
  let clock = 0
  const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => clock })
  const { ctx, target } = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
  return {
    renderer,
    ctx,
    target,
    advance: (ms: number) => {
      clock += ms
    }
  }
}

describe('redrawRatios (perf probe, T3)', () => {
  it('is 0 / 0 before any draw and for a window without partial draws', () => {
    expect(redrawRatios({ draws: 0, fullDraws: 0, ratioSum: 0 })).toEqual({
      redrawnRatio: 0,
      partialRatio: 0
    })
    expect(redrawRatios({ draws: 3, fullDraws: 3, ratioSum: 3 })).toEqual({
      redrawnRatio: 1,
      partialRatio: 0
    })
  })

  it('separates the safety-net full draws from the partial ones', () => {
    // 8 draws: 1 full + 7 partial redrawing 0.01 each.
    const r = redrawRatios({ draws: 8, fullDraws: 1, ratioSum: 1 + 7 * 0.01 })
    expect(r.redrawnRatio).toBeCloseTo(1.07 / 8)
    expect(r.partialRatio).toBeCloseTo(0.01)
  })

  it('matches a renderer: unchanged draws count as partial draws of 0 px', () => {
    const { renderer, target } = setup()
    renderer.draw(target, [character('a', { pose: 'standDown', y: 150, x: 200 })])
    renderer.draw(target, [character('a', { pose: 'standDown', y: 150, x: 201 })])
    renderer.draw(target, [character('a', { pose: 'standDown', y: 150, x: 201 })])
    const stats = renderer.drawStats()
    const moved = (19 * 26) / FRAME
    expect(stats).toMatchObject({ draws: 3, fullDraws: 1 })
    const r = redrawRatios(stats)
    expect(r.partialRatio).toBeCloseTo(moved / 2)
    expect(r.redrawnRatio).toBeCloseTo((1 + moved) / 3)
  })
})

describe('WorldRenderer partial redraws', () => {
  it('the first draw is full; an unchanged scene redraws and uploads nothing', () => {
    const { renderer, ctx, target } = setup()
    const chars = [character('a')]
    renderer.draw(target, chars)
    expect(renderer.drawStats().last).toEqual({ full: true, rects: 1 - 1, redrawnRatio: 1 })
    ctx.drawCalls = []
    renderer.draw(target, [character('a')])
    expect(renderer.drawStats().last).toEqual({ full: false, rects: 0, redrawnRatio: 0 })
    expect(ctx.drawCalls).toEqual([])
  })

  it('a moving character redraws only around its old and new box (AC1)', () => {
    const { renderer, ctx, target } = setup(2)
    renderer.draw(target, [character('a', { pose: 'standDown', y: 150, x: 200 })])
    ctx.drawCalls = []
    renderer.draw(target, [character('a', { pose: 'standDown', y: 150, x: 201 })])
    const last = renderer.drawStats().last!
    expect(last.full).toBe(false)
    expect(last.rects).toBe(1)
    // 16 × 24 frame at (200|201, 150 - 8), merged and padded by 1 px.
    expect(last.redrawnRatio).toBeCloseTo((19 * 26) / FRAME)
    // One upload of that rect at scale 2.
    expect(ctx.drawCalls).toEqual([[199, 141, 19, 26, 398, 282, 38, 52]])
  })

  it('the approval pulse redraws only the marker regions (AC5)', () => {
    const { renderer, ctx, target } = setup(2)
    const waiting = (key: string, x: number, marker: number): Character =>
      character(key, { x, attention: 'waiting', marker, anim: 'raise' })
    renderer.draw(target, [waiting('a', 100, 0), waiting('b', 300, 0)], [0])
    ctx.drawCalls = []
    renderer.draw(target, [waiting('a', 100, 1), waiting('b', 300, 1)], [0])
    const last = renderer.drawStats().last!
    expect(last.full).toBe(false)
    expect(last.rects).toBe(2)
    expect(last.redrawnRatio).toBeLessThan(0.01)
    expect(ctx.drawCalls).toHaveLength(2)
    for (const [, c] of [
      ['a', 100],
      ['b', 300]
    ] as const) {
      const box0 = {
        ...markerPosition({ x: c, y: 100, pose: 'sitDown' }, 0),
        w: MARKER_WIDTH,
        h: MARKER_HEIGHT
      }
      const box1 = {
        ...markerPosition({ x: c, y: 100, pose: 'sitDown' }, 1),
        w: MARKER_WIDTH,
        h: MARKER_HEIGHT
      }
      const expected = padRect(
        { x: box1.x, y: box1.y, w: box0.w, h: box0.y + box0.h - box1.y },
        DAMAGE_PAD,
        WORLD_WIDTH,
        WORLD_HEIGHT
      )!
      expect(ctx.drawCalls).toContainEqual([
        expected.x,
        expected.y,
        expected.w,
        expected.h,
        expected.x * 2,
        expected.y * 2,
        expected.w * 2,
        expected.h * 2
      ])
    }
  })

  it(`a full redraw at least every ${SAFETY_NET_MS} ms while something animates (AC7)`, () => {
    const { renderer, target, advance } = setup()
    const fullAt: number[] = []
    let t = 0
    renderer.draw(target, [character('a', { x: 10, pose: 'standDown' })])
    for (let i = 1; i <= 60; i++) {
      advance(125)
      t += 125
      renderer.draw(target, [character('a', { x: 10 + i, pose: 'standDown' })])
      if (renderer.drawStats().last!.full) fullAt.push(t)
    }
    expect(fullAt).toEqual([2000, 4000, 6000])
    expect(renderer.drawStats()).toMatchObject({ draws: 61, fullDraws: 4 })
  })

  it('fullRedraw(), a target size change and a new target force a full redraw', () => {
    const { renderer, target } = setup()
    const chars = [character('a')]
    renderer.draw(target, chars)
    renderer.fullRedraw()
    renderer.draw(target, chars)
    expect(renderer.drawStats().last!.full).toBe(true)
    renderer.draw(target, chars)
    expect(renderer.drawStats().last!.full).toBe(false)
    const bigger = fakeTarget(WORLD_WIDTH * 2, WORLD_HEIGHT * 2)
    renderer.draw(bigger.target, chars)
    expect(renderer.drawStats().last!.full).toBe(true)
    renderer.draw(bigger.target, chars)
    expect(renderer.drawStats().last!.full).toBe(false)
  })

  it('addDamage() redraws that rect on the next draw', () => {
    const { renderer, ctx, target } = setup()
    renderer.draw(target, [])
    ctx.drawCalls = []
    renderer.addDamage(rect(40, 50, 10, 10))
    renderer.draw(target, [])
    expect(renderer.drawStats().last).toEqual({
      full: false,
      rects: 1,
      redrawnRatio: (12 * 12) / FRAME
    })
    expect(ctx.drawCalls).toEqual([[39, 49, 12, 12, 39, 49, 12, 12]])
    renderer.draw(target, [])
    expect(renderer.drawStats().last!.rects).toBe(0)
  })

  it('selection outline, quiet alpha, tint and lit screen changes are redrawn partially', () => {
    const { renderer, target } = setup()
    const base = character('a', { cluster: 0, seat: { kind: 'seat', index: 0 } })
    renderer.draw(target, [base])
    const partial = (
      chars: Character[],
      tinted: number[] = [],
      outlined = new Set<string>()
    ): NonNullable<ReturnType<WorldRenderer['drawStats']>['last']> => {
      renderer.draw(target, chars, tinted, outlined)
      return renderer.drawStats().last!
    }
    expect(partial([base], [], new Set(['a']))).toMatchObject({ full: false, rects: 1 })
    expect(partial([base])).toMatchObject({ full: false, rects: 1 })
    expect(partial([{ ...base, attention: 'quiet' }])).toMatchObject({ full: false, rects: 1 })
    expect(partial([base], [0]).rects).toBeGreaterThan(0)
    expect(partial([base], []).rects).toBeGreaterThan(0)
    expect(partial([{ ...base, screenOn: true }]).rects).toBeGreaterThan(0)
    expect(partial([{ ...base, screenOn: true }]).rects).toBe(0)
  })
})

// --- Pixel equivalence (mandatory) -----------------------------------------------------------

/** Draws the same scenes with a partial renderer and one forced to redraw fully every time. */
interface Twins {
  draw(chars: Character[], tinted: number[], outlined: ReadonlySet<string>): void
  partialDraws(): number
}

function twins(scale: number): Twins {
  const partial = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  const full = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  const a = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
  const b = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
  let partialDraws = 0
  return {
    draw(chars: Character[], tinted: number[], outlined: ReadonlySet<string>): void {
      partial.draw(a.target, chars, tinted, outlined)
      full.fullRedraw()
      full.draw(b.target, chars, tinted, outlined)
      if (!partial.drawStats().last!.full) partialDraws++
      expectSame(a.ctx, b.ctx, scale)
    },
    partialDraws: () => partialDraws
  }
}

function expectSame(a: FakeContext, b: FakeContext, scale: number): void {
  const at = firstDifference(a, b)
  if (at < 0) return
  const width = WORLD_WIDTH * scale
  const x = Math.floor((at % width) / scale)
  const y = Math.floor(Math.floor(at / width) / scale)
  expect.fail(`partial redraw differs from a full redraw at world px (${x}, ${y})`)
}

/** Randomly mutates `chars` in place (moves, poses, frames, cues, screens, arrivals, leavers). */
function mutate(rng: () => number, chars: Map<string, Character>, next: { id: number }): void {
  if (rng() < 0.08 || chars.size === 0) {
    const key = `k${next.id++}`
    chars.set(key, randomCharacter(rng, key))
  }
  if (rng() < 0.05 && chars.size > 1) chars.delete(pick(rng, [...chars.keys()]))
  for (const [key, c] of chars) {
    const r = rng()
    if (r < 0.35) continue
    let { x, y, pose } = c
    const changes: Partial<Character> = {}
    if (r < 0.55) {
      x = Math.max(-6, Math.min(WORLD_WIDTH - 10, x + int(rng, -2, 2)))
      y = Math.max(-4, Math.min(WORLD_HEIGHT - 4, y + int(rng, -2, 2)))
    } else if (r < 0.6) {
      x = int(rng, -6, WORLD_WIDTH - 10)
      y = int(rng, -4, WORLD_HEIGHT - 4)
    } else if (r < 0.7) {
      pose = pick(rng, ALL_POSES)
      changes.flip = rng() < 0.5
    } else if (r < 0.8) {
      changes.anim = pick(rng, ALL_ANIMS)
      changes.frame = int(rng, 0, 3)
    } else if (r < 0.9) {
      changes.attention = pick(rng, ['waiting', 'quiet', null] as const)
      changes.marker = changes.attention === 'waiting' ? int(rng, -1, 1) : -1
    } else if (r < 0.95) {
      changes.marker = c.attention === 'waiting' ? (c.marker === 1 ? 0 : 1) : -1
      changes.frame = (c.frame + 1) % 4
    } else {
      changes.screenOn = !c.screenOn
    }
    chars.set(key, { ...c, ...changes, x, y, pose, sortY: sortYFor(pose, y) })
  }
}

function randomCharacter(rng: () => number, key: string): Character {
  const cluster = int(rng, 0, CLUSTERS.length - 1)
  const pose = pick(rng, ALL_POSES)
  const attention = pick(rng, ['waiting', 'quiet', null, null] as const)
  return character(key, {
    palette: int(rng, 0, 11),
    pose,
    anim: pick(rng, ALL_ANIMS),
    frame: int(rng, 0, 3),
    flip: rng() < 0.3,
    x: int(rng, -6, WORLD_WIDTH - 10),
    y: int(rng, -4, WORLD_HEIGHT - 4),
    attention,
    marker: attention === 'waiting' ? int(rng, 0, 1) : -1,
    screenOn: rng() < 0.4,
    cluster,
    seat: {
      kind: rng() < 0.85 ? 'seat' : 'overflow',
      index: int(rng, 0, CLUSTERS[cluster].seats.length - 1)
    }
  })
}

describe('partial redraw equals a full redraw (pixel equivalence)', () => {
  for (const [seed, scale] of [
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 1]
  ] as const) {
    it(`randomized scene sequence (seed ${seed}, scale ${scale})`, () => {
      const rng = mulberry32(seed)
      const chars = new Map<string, Character>()
      const next = { id: 0 }
      for (let i = 0; i < 6; i++) {
        const key = `k${next.id++}`
        chars.set(key, randomCharacter(rng, key))
      }
      let tinted: number[] = []
      let outlined = new Set<string>()
      const pair = twins(scale)
      const draws = scale === 1 ? 60 : 25
      for (let i = 0; i < draws; i++) {
        if (i > 0) mutate(rng, chars, next)
        if (rng() < 0.15) tinted = CLUSTERS.map((c) => c.index).filter(() => rng() < 0.3)
        if (rng() < 0.15) outlined = new Set([...chars.keys()].filter(() => rng() < 0.25))
        pair.draw([...chars.values()], tinted, outlined)
      }
      // Most of these draws really were partial (the test would prove nothing otherwise).
      expect(pair.partialDraws()).toBeGreaterThan(draws / 3)
    })
  }

  it('a simulated office (walking, tools, approvals, leavers) stays equal to a full redraw', () => {
    const T0 = 1_764_806_400_000
    const agents = (n: number, tool?: string): Record<string, AgentState> => {
      const out: Record<string, AgentState> = {}
      for (let i = 0; i <= n; i++) {
        const id = i === 0 ? 'main' : `sub-${i}`
        out[id] = {
          id,
          type: i === 0 ? 'main' : 'helper',
          isMain: i === 0,
          startedAt: T0 + i,
          ...(tool && i % 2 === 0 && { activities: [{ tool, since: T0, toolUseId: `${id}-t` }] })
        }
      }
      return out
    }
    const session = (id: string, n: number, extra: Partial<SessionState> = {}): SessionState => ({
      id,
      project: `proj-${id}`,
      status: 'working',
      agents: agents(n),
      lastEventAt: T0,
      ...extra
    })
    const office = (...sessions: SessionState[]): OfficeState => ({
      sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
      updatedAt: T0
    })
    const snapshots: OfficeState[] = [
      office(session('a', 2), session('b', 1)),
      office(session('a', 2, { agents: agents(2, 'Edit') }), session('b', 1), session('c', 3)),
      office(
        session('a', 2, { agents: agents(2, 'Bash') }),
        session('b', 1, { agents: agents(1, 'WebFetch') }),
        session('c', 3)
      ),
      office(
        session('a', 2, {
          waiting: 'approval',
          waitingSince: T0,
          approval: {
            agentIds: ['main'],
            tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 't' }]
          }
        }),
        session('c', 1)
      ),
      office(session('c', 1, { agents: agents(1, 'Read') }))
    ]
    const world = createWorld()
    const pair = twins(1)
    let draws = 0
    for (const snapshot of snapshots) {
      reconcile(world, snapshot)
      const cues = sessionCues(snapshot, T0 + 5_000)
      setSessionAttention(world, cues.quiet, cues.waits)
      // ~3 s per snapshot; draw whenever the world changed, as the loop does.
      let version = -1
      for (let i = 0; i < 180; i++) {
        step(world, 1 / 60)
        if (world.version === version || i % 3 !== 0) continue
        version = world.version
        const chars = [...world.characters.values()]
        const outlined = new Set(chars.slice(0, 1).map((c) => c.key))
        pair.draw(chars, waitingClusters(world), outlined)
        draws++
      }
    }
    expect(draws).toBeGreaterThan(50)
    expect(pair.partialDraws()).toBeGreaterThan(draws / 3)
  })
})

// --- office-life US-002: lounge corner ---------------------------------------------------------

describe('lounge corner (office-life US-002): sofa back prop and partial redraws', () => {
  const sofaAt = loungeSpriteAt(LOUNGE_SOFA, SOFA)
  const rgbAt = (ctx: FakeContext, x: number, y: number): number[] => {
    const i = (y * WORLD_WIDTH + x) * 4
    return Array.from(ctx.data.subarray(i, i + 3))
  }

  it('the sofa back is drawn over a character on the sofa; the rest of them stays visible', () => {
    for (const pose of ['standUp', 'sitUp', 'standDown'] as const) {
      for (const spot of LOUNGE_SPOTS.filter((s) => s.use === 'sofa')) {
        const empty = setup()
        empty.renderer.draw(empty.target, [])
        const { renderer, ctx, target } = setup()
        const x = spot.tile.x * TILE
        const y = spot.tile.y * TILE
        renderer.draw(target, [character('sofa', { pose, x, y, sortY: sortYFor(pose, y) })])
        let covered = 0
        for (let sy = 0; sy < SOFA_BACK.h; sy++) {
          for (let sx = 0; sx < SOFA_BACK.w; sx++) {
            const key = SOFA_BACK.rows[sy][sx]
            if (key === '.') continue
            expect(rgbAt(ctx, sofaAt.x + sx, sofaAt.y + sy), `${pose} ${sx},${sy}`).toEqual(
              hexToRgb(PALETTE[key])
            )
            covered++
          }
        }
        expect(covered).toBeGreaterThan(0)
        // The character itself is drawn above the backrest.
        let visible = 0
        for (let py = y - 14; py < sofaAt.y + SOFA_BACK_ROW; py++) {
          for (let px = x; px < x + TILE; px++) {
            if (rgbAt(ctx, px, py).join() !== rgbAt(empty.ctx, px, py).join()) visible++
          }
        }
        expect(visible, pose).toBeGreaterThan(20)
      }
    }
  })

  for (const scale of [1, 2]) {
    it(`walkers through the lounge and sitters on the sofa: partial equals full (scale ${scale})`, () => {
      const pair = twins(scale)
      const sofa = LOUNGE_SPOTS.filter((s) => s.use === 'sofa')
      const draws = 70
      for (let i = 0; i < draws; i++) {
        const chars: Character[] = []
        // Along row 15 through the spots, the counter, the cooler and over the sofa.
        const x15 = 15 * TILE + i * 3
        chars.push(
          character('row15', {
            pose: 'standSide',
            anim: 'walk',
            frame: i % 4,
            x: x15,
            y: 15 * TILE,
            sortY: sortYFor('standSide', 15 * TILE)
          })
        )
        // Back along row 14, right above the lounge.
        const x14 = 28 * TILE - i * 3
        chars.push(
          character('row14', {
            pose: 'standSide',
            flip: true,
            anim: 'walk',
            frame: (i + 1) % 4,
            x: x14,
            y: 14 * TILE,
            sortY: sortYFor('standSide', 14 * TILE)
          })
        )
        // Sitters: stand up and sit down on the sofa seats, quiet now and then.
        for (const [n, spot] of sofa.entries()) {
          const pose: Pose = (i + n * 5) % 20 < 10 ? 'sitUp' : 'standUp'
          const y = spot.tile.y * TILE
          if ((i + n * 7) % 30 > 25) continue // left the sofa for a moment
          chars.push(
            character(`sofa${n}`, {
              pose,
              anim: 'idle',
              frame: i % 2,
              x: spot.tile.x * TILE,
              y,
              sortY: sortYFor(pose, y),
              attention: i % 17 < 3 ? 'quiet' : null
            })
          )
        }
        // Standing still at the coffee and cooler spots, facing their machine.
        for (const spot of LOUNGE_SPOTS.filter((s) => s.use !== 'sofa')) {
          const y = spot.tile.y * TILE
          chars.push(
            character(`${spot.use}${spot.tile.x}`, {
              pose: 'standSide',
              flip: spot.facing === 'left',
              anim: 'idle',
              frame: Math.floor(i / 4) % 2,
              x: spot.tile.x * TILE,
              y,
              sortY: sortYFor('standSide', y)
            })
          )
        }
        pair.draw(chars, [], new Set(i % 9 < 4 ? ['sofa0'] : []))
      }
      expect(pair.partialDraws()).toBeGreaterThan(draws / 3)
    })
  }
})

// --- office-life US-003: idle routines -----------------------------------------------------------

describe('idle routines (office-life US-003): characters on breaks redraw partially, equal to full', () => {
  it('a character seated on the sofa (sunk in) stays visible above the backrest, which covers it', () => {
    const sofaAt = loungeSpriteAt(LOUNGE_SOFA, SOFA)
    const rgbAt = (ctx: FakeContext, x: number, y: number): number[] => {
      const i = (y * WORLD_WIDTH + x) * 4
      return Array.from(ctx.data.subarray(i, i + 3))
    }
    for (const spot of LOUNGE_SPOTS.filter((s) => s.use === 'sofa')) {
      const empty = setup()
      empty.renderer.draw(empty.target, [])
      const { renderer, ctx, target } = setup()
      const x = spot.tile.x * TILE
      const y = spot.tile.y * TILE + SOFA_SIT_DY
      renderer.draw(target, [
        character('sofa', { pose: 'sitUp', x, y, sortY: sortYFor('sitUp', y) })
      ])
      for (let sy = 0; sy < SOFA_BACK.h; sy++) {
        for (let sx = 0; sx < SOFA_BACK.w; sx++) {
          const key = SOFA_BACK.rows[sy][sx]
          if (key === '.') continue
          expect(rgbAt(ctx, sofaAt.x + sx, sofaAt.y + sy)).toEqual(hexToRgb(PALETTE[key]))
        }
      }
      let visible = 0
      for (let py = y - 14; py < sofaAt.y + SOFA_BACK_ROW; py++) {
        for (let px = x; px < x + TILE; px++) {
          if (rgbAt(ctx, px, py).join() !== rgbAt(empty.ctx, px, py).join()) visible++
        }
      }
      expect(visible).toBeGreaterThan(20)
    }
  })

  for (const scale of [1, 2]) {
    it(`12 resting characters taking breaks for 2 minutes: partial equals full (scale ${scale})`, () => {
      const agentsOf = (n: number): Record<string, AgentState> =>
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => {
            const id = i === 0 ? 'main' : `sub-${i}`
            return [id, { id, type: i === 0 ? 'main' : 'helper', isMain: i === 0, startedAt: i }]
          })
        )
      const session = (id: string, extra: Partial<SessionState> = {}): SessionState => ({
        id,
        project: `proj-${id}`,
        status: 'idle',
        agents: agentsOf(4),
        lastEventAt: 1,
        ...extra
      })
      const snapshot = (...sessions: SessionState[]): OfficeState => ({
        sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
        updatedAt: 1
      })
      const world = createWorld()
      reconcile(world, snapshot(session('a'), session('b'), session('c')))
      const pair = twins(scale)
      let draws = 0
      let onBreak = 0
      let sofa = 0
      let version = -1
      for (let i = 0; i < 120 * 60; i++) {
        if (i === 90 * 60) {
          // An approval mid-run: session b's main walks back with the hand up.
          reconcile(
            world,
            snapshot(
              session('a'),
              session('b', {
                status: 'working',
                waiting: 'approval',
                waitingSince: 1,
                approval: { agentIds: ['main'], tools: [] }
              }),
              session('c')
            )
          )
          setSessionAttention(world, new Set(), new Map([['b', '0:00']]))
        }
        step(world, 1 / 60)
        // Draw at ~8 fps (unfocused cadence) whenever the world changed.
        if (world.version === version || i % 8 !== 0) continue
        version = world.version
        const chars = [...world.characters.values()]
        if (chars.some((c) => c.routine.phase !== 'seated')) onBreak++
        if (chars.some((c) => c.pose === 'sitUp' && c.state === 'atPlace')) sofa++
        pair.draw(chars, waitingClusters(world), new Set(i % 400 < 100 ? ['a/main'] : []))
        draws++
      }
      expect(draws).toBeGreaterThan(400)
      expect(onBreak).toBeGreaterThan(draws / 3)
      expect(sofa).toBeGreaterThan(0)
      expect(pair.partialDraws()).toBeGreaterThan(draws / 2)
    }, 30_000)
  }
})
