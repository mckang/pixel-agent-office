// QA (glanceability US-008): independent checks of the head-avoiding bubble layout.
// - The head box (rows 4–12, columns 3–12; raised hand to column 15 from row 0; marker from
//   row 1 − MARKER_BUBBLE_LIFT) is checked against the real sprite pixels of every pose,
//   in-place animation and frame (mirrored frames only occur while walking).
// - An exact placement-order oracle (not the "all other bubbles" superset the SDE test uses):
//   on seeded random crowds, each bubble is re-checked against only the bubbles placed BEFORE it
//   (approval → previously shown → main → key) plus the hard obstacles:
//     a) a bubble covering another head had no free candidate clear of heads;
//     b) it took the free candidate with the least head area (previous slot wins ties);
//     c) a dropped tool bubble had no free candidate at all (heads never drop a bubble);
//     d) every approval is shown; e) with no heads the layout is unchanged.
import { describe, expect, it } from 'vitest'
import {
  bubbleFontSize,
  headObstacles,
  layoutBubbles,
  type Box,
  type Bubble,
  type BubbleRequest,
  type HeadObstacle
} from '../../src/renderer/engine/bubbles'
import {
  ALL_POSES,
  CHARACTER_ANIMS,
  ANIM_FRAMES,
  characterRows,
  type Pose
} from '../../src/renderer/engine/characters'
import { MARKER_BUBBLE_LIFT } from '../../src/renderer/engine/cues'
import type { OverlayView } from '../../src/renderer/engine/render/overlay'
import { graphemes } from '../../src/renderer/engine/text'

describe('QA head box vs sprite pixels', () => {
  const box = (raised: boolean, waiting: boolean): Box => {
    const [h] = headObstacles([
      {
        key: 'k',
        x: 0,
        y: 0,
        pose: 'sitDown',
        state: 'seated',
        present: true,
        raisedHand: raised,
        attention: waiting ? 'waiting' : null
      }
    ])
    // Undo the pose offset (sitDown: y −5) to get frame coordinates.
    return { x: h.x, y: h.y + 5, w: h.w, h: h.h }
  }
  const inBox = (b: Box, x: number, y: number): boolean =>
    x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h

  for (const pose of ALL_POSES) {
    it(`${pose}: hair, eyes and a raised hand lie inside the head box (every in-place anim × frame)`, () => {
      const misses: string[] = []
      for (const anim of CHARACTER_ANIMS) {
        const raised = anim === 'raise'
        const b = box(raised, false)
        for (let f = 0; f < ANIM_FRAMES[anim]; f++) {
          // Mirroring (`flip`) is only used while walking (sim.updateLook), and walkers are not
          // head obstacles, so only unmirrored frames apply.
          for (const flip of [false]) {
            const rows = characterRows(pose as Pose, f, anim, flip)
            rows.forEach((row, y) => {
              for (let x = 0; x < row.length; x++) {
                const key = row[x]!
                const head = 'hHe'.includes(key)
                // The raised arm: everything in the top rows right of the face.
                const arm = raised && y < 4 && key !== '.'
                if ((head || arm) && !inBox(b, x, y)) {
                  misses.push(`${anim}#${f}${flip ? 'm' : ''} (${x},${y}) '${key}'`)
                }
              }
            })
          }
        }
      }
      expect(misses).toEqual([])
    })
  }

  it('a waiting character’s box starts at the bobbed marker top (both pulse frames inside)', () => {
    expect(box(true, true).y).toBe(1 - MARKER_BUBBLE_LIFT)
  })
})

// ---- exact placement-order oracle ------------------------------------------------------------

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const mono =
  (w: number) =>
  (text: string): number =>
    graphemes(text).length * w

const view = (scale: number, dpr: number, left = 0, top = 0): OverlayView => ({
  scale,
  dpr,
  left,
  top,
  width: Math.round((480 * scale) / dpr + 2 * left) * dpr,
  height: Math.round((272 * scale) / dpr + 2 * top) * dpr
})

function headDevice(h: HeadObstacle, v: OverlayView): Box & { key: string } {
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  const x = Math.round(ox + h.x * v.scale)
  const y = Math.round(oy + h.y * v.scale)
  return {
    key: h.key,
    x,
    y,
    w: Math.round(ox + (h.x + h.w) * v.scale) - x,
    h: Math.round(oy + (h.y + h.h) * v.scale) - y
  }
}

const area = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

interface Scene {
  requests: BubbleRequest[]
  heads: HeadObstacle[]
  hard: Box[]
}

const TOOLS = ['Edit main.ts', 'Read a-much-longer-file-name.md', 'Bash', 'Grep x', 'WebFetch d.io']

/** A random crowd: characters on a coarse grid (so heads and bubbles collide a lot). */
function randomScene(r: () => number, v: OverlayView): Scene {
  const n = 6 + Math.floor(r() * 26)
  const requests: BubbleRequest[] = []
  const heads: HeadObstacle[] = []
  const used = new Set<string>()
  for (let i = 0; i < n; i++) {
    const x = 8 + Math.floor(r() * 28) * 16
    const y = 24 + Math.floor(r() * 14) * 16
    if (used.has(`${x},${y}`)) continue
    used.add(`${x},${y}`)
    const key = `c${String(i).padStart(2, '0')}`
    const pose: Pose = (['sitDown', 'sitUp', 'standDown', 'standUp'] as const)[Math.floor(r() * 4)]!
    const approval = r() < 0.2
    const waiting = approval && r() < 0.7
    const isMain = r() < 0.3
    const raised = approval
    const speaks = approval || r() < 0.75
    heads.push(
      ...headObstacles([
        {
          key,
          x,
          y,
          pose,
          state: r() < 0.9 ? 'seated' : 'atPlace',
          present: true,
          raisedHand: raised,
          attention: waiting ? 'waiting' : null
        }
      ])
    )
    if (!speaks) continue
    requests.push({
      key,
      kind: approval ? 'approval' : 'tool',
      text: approval ? '? approve Bash' : TOOLS[Math.floor(r() * TOOLS.length)]!,
      x,
      y,
      pose,
      isMain,
      ...(waiting && { lift: MARKER_BUBBLE_LIFT })
    })
  }
  // A few nameplate-like hard obstacles.
  const hard: Box[] = []
  for (let i = 0; i < 3; i++) {
    hard.push({
      x: Math.floor(r() * v.width * 0.8),
      y: Math.floor(r() * v.height * 0.8),
      w: Math.round(40 * v.scale),
      h: Math.round(8 * v.scale)
    })
  }
  return { requests, heads, hard }
}

/** Candidate i of request `r` alone (a free previous slot is kept, so slot i is returned). */
function candidates(r: BubbleRequest, v: OverlayView, m: (t: string) => number): Box[] {
  return Array.from({ length: 9 }, (_, i) => {
    const [b] = layoutBubbles([r], [], v, m, new Map([[r.key, i]]))
    expect(b!.slot).toBe(i)
    return { x: b!.x, y: b!.y, w: b!.w, h: b!.h }
  })
}

function checkExact(
  s: Scene,
  v: OverlayView,
  m: (t: string) => number,
  previous: ReadonlyMap<string, number>,
  placed: readonly Bubble[],
  where: string
): string[] {
  const problems: string[] = []
  const gap = Math.max(1, Math.round(v.dpr))
  const near = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
  const rank = (r: BubbleRequest): number =>
    (r.kind === 'approval' ? 0 : 4) + (previous.has(r.key) ? 0 : 2) + (r.isMain ? 0 : 1)
  const order = [...s.requests].sort(
    (a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
  const soft = s.heads.map((h) => headDevice(h, v))
  const before: Bubble[] = []
  for (const r of order) {
    const b = placed.find((p) => p.key === r.key)
    const blockers = [...s.hard, ...before]
    const others = soft.filter((h) => h.key !== r.key)
    const cover = (c: Box): number => others.reduce((sum, h) => sum + area(c, h), 0)
    const cands = candidates(r, v, m)
    const free = cands.map((c) => blockers.every((o) => !near(c, o)))
    if (!b) {
      if (r.kind === 'approval') problems.push(`${where}: approval ${r.key} dropped`)
      else if (free.some(Boolean)) problems.push(`${where}: ${r.key} dropped with a free spot`)
      continue
    }
    before.push(b)
    if (!free.some(Boolean)) {
      if (r.kind !== 'approval') problems.push(`${where}: tool ${r.key} placed with no free spot`)
      continue
    }
    if (!free[b.slot]) {
      problems.push(`${where}: ${r.key} took a blocked slot ${b.slot} while one was free`)
      continue
    }
    const least = Math.min(...cands.map((c, i) => (free[i] ? cover(c) : Infinity)))
    const got = cover(cands[b.slot]!)
    if (got !== least) problems.push(`${where}: ${r.key} head area ${got} > least ${least}`)
    const prev = previous.get(r.key)
    if (prev !== undefined && free[prev] && cover(cands[prev]!) === least && b.slot !== prev) {
      problems.push(`${where}: ${r.key} hopped from ${prev} to ${b.slot} on a tie`)
    }
  }
  return problems
}

describe('QA exact placement-order oracle (seeded random crowds)', () => {
  const VIEWS: [string, OverlayView][] = [
    ['x1@1', view(1, 1)],
    ['x2@1', view(2, 1, 8, 8)],
    ['x2@2', view(2, 2)],
    ['x3@1.5', view(3, 1.5, 5, 3)],
    ['x4@2', view(4, 2)]
  ]
  for (const [name, v] of VIEWS) {
    it(`${name}: 60 crowds, fresh and steady-state (previous slots) layouts`, () => {
      const m = mono(bubbleFontSize(v) * 0.62)
      const r = rng(0x5eed + v.scale * 100 + v.dpr * 10)
      const problems: string[] = []
      let coveredSomewhere = 0
      for (let t = 0; t < 60; t++) {
        const s = randomScene(r, v)
        const fresh = layoutBubbles(s.requests, s.hard, v, m, new Map(), s.heads)
        problems.push(...checkExact(s, v, m, new Map(), fresh, `${name}#${t} fresh`))
        // (e) no heads: identical to the pre-US-008 call.
        const plainA = layoutBubbles(s.requests, s.hard, v, m)
        const plainB = layoutBubbles(s.requests, s.hard, v, m, new Map(), [])
        if (JSON.stringify(plainA) !== JSON.stringify(plainB)) problems.push(`${name}#${t} (e)`)
        const prev = new Map(fresh.map((b) => [b.key, b.slot]))
        const steady = layoutBubbles(s.requests, s.hard, v, m, prev, s.heads)
        problems.push(...checkExact(s, v, m, prev, steady, `${name}#${t} steady`))
        const soft = s.heads.map((h) => headDevice(h, v))
        if (fresh.some((b) => soft.some((h) => h.key !== b.key && area(b, h) > 0)))
          coveredSomewhere++
      }
      expect(problems.slice(0, 10)).toEqual([])
      // The generator is crowded enough to exercise the fallback (some heads stay covered).
      expect(coveredSomewhere).toBeGreaterThan(0)
    })
  }

  it('the oracle has teeth: a layout that ignores heads is flagged', () => {
    const v = view(2, 1)
    const m = mono(bubbleFontSize(v) * 0.62)
    const r = rng(42)
    let flagged = 0
    for (let t = 0; t < 40; t++) {
      const s = randomScene(r, v)
      const blind = layoutBubbles(s.requests, s.hard, v, m)
      flagged += checkExact(s, v, m, new Map(), blind, `blind#${t}`).length
    }
    expect(flagged).toBeGreaterThan(0)
  })
})
