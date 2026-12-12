// tenx-board US-004 QA (independent): role tags vs the approval cues of OTHER characters
// (overflow sharers, place sharers, seat neighbours, walkers), bubbles never landing on a tag,
// night colours, the probe mapping and late-type damage via the real reducer path.
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from '../../src/renderer/engine/characters'
import { markerPosition, MARKER_HEIGHT, MARKER_WIDTH } from '../../src/renderer/engine/cues'
import { CLUSTERS, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { DAY_LIGHTING, lightingAt, type Lighting } from '../../src/renderer/engine/lighting'
import { ROLE_KEYS, roleOf, tagBox, type RoleKey } from '../../src/renderer/engine/roles'
import { seatPosition, type SeatRef } from '../../src/renderer/engine/seating'
import { placeSpot } from '../../src/renderer/engine/sim'
import { headObstacles, layoutBubbles } from '../../src/renderer/engine/bubbles'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import { createWorld, reconcile, step, type Character } from '../../src/renderer/engine/sim'
import { fakeCanvasFactory, fakeTarget, installImageData, type FakeContext } from './fakeCanvas'

beforeAll(() => installImageData())

const NIGHT = lightingAt(23 * 60)
const T0 = 1_764_806_400_000

function at(
  key: string,
  pos: { x: number; y: number; pose: Pose },
  over: Partial<Character> = {}
): Character {
  const sitting = pos.pose === 'sitDown' || pos.pose === 'sitUp'
  return {
    key,
    palette: 1,
    pose: pos.pose,
    anim: 'idle',
    frame: 0,
    flip: false,
    x: pos.x,
    y: pos.y,
    sortY: sitting ? pos.y + 8 : pos.y + 15,
    attention: null,
    marker: -1,
    screenOn: false,
    cluster: 0,
    seat: { kind: 'seat', index: 0 },
    state: 'seated',
    present: true,
    raisedHand: false,
    ...over
  } as Character
}

const waitingOver = (marker: number): Partial<Character> => ({
  attention: 'waiting',
  marker,
  raisedHand: true,
  anim: 'raise'
})

function render(light: Lighting, chars: Character[]): FakeContext {
  const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  r.setLighting(light)
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  r.draw(target, chars)
  return ctx
}

const rgbaAt = (ctx: FakeContext, x: number, y: number): number[] => {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(ctx.data.subarray(i, i + 4))
}

/**
 * Pixels of `waiter`'s approval cues (the `!` marker and the raised-arm columns 12–15 from the
 * frame top to the chin) that differ between a render where `other` has a role and one where it
 * has none. Any difference = the other character's tag covers a cue.
 */
function coveredCuePixels(
  waiter: Character,
  other: Character | Character[],
  role: RoleKey
): string[] {
  const others = Array.isArray(other) ? other : [other]
  const out: string[] = []
  for (const light of [DAY_LIGHTING, NIGHT]) {
    // Cue mask: pixels the raised arm / marker actually paint (waiting vs a plain idle pose).
    const calm = render(light, [
      { ...waiter, attention: null, marker: -1, raisedHand: false, anim: 'idle' }
    ])
    const cue = render(light, [waiter])
    const plain = render(light, [waiter, ...others])
    const tagged = render(light, [waiter, ...others.map((o) => ({ ...o, role }))])
    const m = markerPosition(waiter, waiter.marker)
    const fx = waiter.x + POSE_OFFSET[waiter.pose].x
    const fy = waiter.y + POSE_OFFSET[waiter.pose].y
    const cells: [number, number][] = []
    for (let y = m.y; y < m.y + MARKER_HEIGHT; y++) {
      for (let x = m.x; x < m.x + MARKER_WIDTH; x++) cells.push([x, y])
    }
    for (let y = fy; y < fy + 13; y++) {
      for (let x = fx + 12; x < fx + CHARACTER_WIDTH; x++) cells.push([x, y])
    }
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= WORLD_WIDTH || y >= WORLD_HEIGHT) continue
      if (rgbaAt(calm, x, y).join() === rgbaAt(cue, x, y).join()) continue
      if (rgbaAt(plain, x, y).join() !== rgbaAt(tagged, x, y).join()) out.push(`${x},${y}`)
    }
  }
  return out
}

// --- Tags vs other characters' cues --------------------------------------------------------------

describe('QA AC4: a tag never covers another character’s approval cue', () => {
  it('seat neighbours (first and last cluster, every seat pair)', () => {
    const bad: string[] = []
    // Every cluster has the same geometry: the first and the last suffice.
    for (const cluster of [CLUSTERS[0], CLUSTERS[CLUSTERS.length - 1]]) {
      for (let w = 0; w < 4; w++) {
        for (let o = 0; o < 4; o++) {
          if (o === w) continue
          const waiter = at('w', seatPosition(cluster.index, { kind: 'seat', index: w }), {
            ...waitingOver(0)
          })
          const other = at('o', seatPosition(cluster.index, { kind: 'seat', index: o }))
          const px = coveredCuePixels(waiter, other, 'security-engineer')
          if (px.length) bad.push(`c${cluster.index} seat${o} covers seat${w}: ${px.length}px`)
        }
      }
    }
    expect(bad).toEqual([])
  }, 120_000)

  it('overflow: contiguous occupancy up to 6 overflow agents (seats + overflow 0..n-1, the order seating fills them)', () => {
    const bad: string[] = []
    for (const cluster of [CLUSTERS[5]]) {
      for (let n = 1; n <= 6; n++) {
        const refs: SeatRef[] = [
          ...[0, 1, 2, 3].map((index) => ({ kind: 'seat' as const, index })),
          ...Array.from({ length: n }, (_, index) => ({ kind: 'overflow' as const, index }))
        ]
        refs.forEach((w, wi) => {
          const waiter = at('w', seatPosition(cluster.index, w), waitingOver(0))
          const others = refs
            .filter((_, oi) => oi !== wi)
            .map((o, oi) => at(`o${oi}`, seatPosition(cluster.index, o)))
          const px = coveredCuePixels(waiter, others, 'sde')
          if (px.length)
            bad.push(`c${cluster.index} n${n} covers ${w.kind}${w.index}: ${px.length}px`)
        })
      }
    }
    expect(bad).toEqual([])
  }, 120_000)

  // QA finding m1 (MINOR): a sharer of an overflow spot at offset [-4, 1] / [-2, 2] puts its tag
  // (frame x + 16) over columns 12–15 of the character it shares the spot with, so part of a
  // waiting character's raised arm is hidden. Reached with 7+ overflow subagents in one session
  // (contiguous), or with 5+ after a departure leaves a gap. The `!` marker is never covered.
  // Fixed in the integration fix pass (US-004 T2): roles.ts placeTags moves such a tag (left of
  // the frame / beside the torso) or leaves it out for that frame.
  it('m1a: 7 overflow agents (contiguous) — overflow 2 keeps its raised arm clear', () => {
    const c = CLUSTERS[0].index
    const refs: SeatRef[] = [
      ...[0, 1, 2, 3].map((index) => ({ kind: 'seat' as const, index })),
      ...Array.from({ length: 7 }, (_, index) => ({ kind: 'overflow' as const, index }))
    ]
    const waiter = at('w', seatPosition(c, { kind: 'overflow', index: 2 }), waitingOver(0))
    const others = refs
      .filter((r) => !(r.kind === 'overflow' && r.index === 2))
      .map((r, i) => at(`o${i}`, seatPosition(c, r)))
    expect(coveredCuePixels(waiter, others, 'sde')).toEqual([])
  })

  it('m1b: overflow 0 + 4 (index 2 gone) — overflow 0 keeps its raised arm clear', () => {
    const c = CLUSTERS[0].index
    const waiter = at('w', seatPosition(c, { kind: 'overflow', index: 0 }), waitingOver(0))
    const other = at('o', seatPosition(c, { kind: 'overflow', index: 4 }))
    expect(coveredCuePixels(waiter, other, 'sde')).toEqual([])
  })

  it('overflow spots of neighbouring clusters (spot cx+4 vs next cluster spot cx-1)', () => {
    const bad: string[] = []
    for (const [a, b] of [
      [0, 1],
      [6, 7]
    ]) {
      // Adjacent spots only: cluster a's right spot (odd index) vs cluster b's left (even).
      for (const i of [1, 3, 5]) {
        for (const j of [0, 2, 4]) {
          const pairs: [number, number, number, number][] = [
            [a, i, b, j],
            [b, j, a, i]
          ]
          for (const [wc, wi, oc, oi] of pairs) {
            const waiter = at(
              'w',
              seatPosition(wc, { kind: 'overflow', index: wi }),
              waitingOver(0)
            )
            const other = at('o', seatPosition(oc, { kind: 'overflow', index: oi }))
            const px = coveredCuePixels(waiter, other, 'sde')
            if (px.length) bad.push(`c${oc}/o${oi} covers c${wc}/o${wi}: ${px.length}px`)
          }
        }
      }
    }
    expect(bad).toEqual([])
  }, 120_000)

  it('place spots (rack, bookshelf): contiguous occupancy up to 4 (one per tile)', () => {
    const bad: string[] = []
    for (const kind of ['RACK', 'BOOKSHELF'] as const) {
      for (let n = 2; n <= 4; n++) {
        for (let w = 0; w < n; w++) {
          const pw = placeSpot(kind, w)
          const waiter = at('w', { x: pw.x, y: pw.y, pose: 'standUp' }, waitingOver(0))
          const others = Array.from({ length: n }, (_, o) => o)
            .filter((o) => o !== w)
            .map((o) => {
              const po = placeSpot(kind, o)
              return at(`o${o}`, { x: po.x, y: po.y, pose: 'standUp' })
            })
          const px = coveredCuePixels(waiter, others, 'qa-engineer')
          if (px.length) bad.push(`${kind} n${n} covers spot${w}: ${px.length}px`)
        }
      }
    }
    expect(bad).toEqual([])
  }, 120_000)

  // QA finding m1c (MINOR), same mechanism at the rack / bookshelf: with 5 characters at a
  // place, the 5th (spot 4, tile 0, offset [4, 1]) puts its tag over columns 4–15 of the spot-1
  // character: its raised arm loses 1 px. Fixed by placeTags (US-004 T2).
  it('m1c: 5 at the rack — spot 1 keeps its raised arm clear', () => {
    const pw = placeSpot('RACK', 1)
    const waiter = at('w', { x: pw.x, y: pw.y, pose: 'standUp' }, waitingOver(0))
    const others = [0, 2, 3, 4].map((o) => {
      const po = placeSpot('RACK', o)
      return at(`o${o}`, { x: po.x, y: po.y, pose: 'standUp' })
    })
    expect(coveredCuePixels(waiter, others, 'qa-engineer')).toEqual([])
  })
})

// --- Bubbles never land on a tag when a free spot exists ----------------------------------------

describe('QA AC4: bubbles vs tags', () => {
  it('a bubble of a seated speaker never covers its own tag or a seated neighbour’s tag', () => {
    const view = { left: 0, top: 0, scale: 2, dpr: 1, width: 960, height: 544 }
    const issues: string[] = []
    let placedCount = 0
    for (const cluster of CLUSTERS) {
      const chars = [0, 1, 2, 3].map((i) =>
        at(`s/${i}`, seatPosition(cluster.index, { kind: 'seat', index: i }), {
          role: ROLE_KEYS[i]
        })
      )
      const heads = headObstacles(chars)
      for (const speaker of chars) {
        const placed = layoutBubbles(
          [
            {
              key: speaker.key,
              kind: 'tool',
              text: 'Edit app.ts',
              x: speaker.x,
              y: speaker.y,
              pose: speaker.pose,
              isMain: false
            }
          ],
          [],
          view,
          (t) => t.length * 6,
          new Map(),
          heads
        )
        placedCount += placed.length
        for (const b of placed) {
          for (const c of chars) {
            const t = tagBox(c, c.role!)
            const d = { x: t.x * 2, y: t.y * 2, w: t.w * 2, h: t.h * 2 }
            if (b.x < d.x + d.w && d.x < b.x + b.w && b.y < d.y + d.h && d.y < b.y + b.h) {
              issues.push(`c${cluster.index} ${speaker.key} bubble covers ${c.key} tag`)
            }
          }
        }
      }
    }
    expect(issues).toEqual([])
    expect(placedCount).toBe(CLUSTERS.length * 4)
  })
})

// --- Night, mapping, probe -----------------------------------------------------------------------

describe('QA AC2/AC4: night and mapping', () => {
  it('every role tag is pixel-identical day vs night, scales and seats aside', () => {
    for (const role of ROLE_KEYS) {
      const c = at('s/a', seatPosition(6, { kind: 'seat', index: 2 }), { role })
      const day = render(DAY_LIGHTING, [c])
      const night = render(NIGHT, [c])
      const box = tagBox(c, role)
      for (let y = box.y + 1; y < box.y + box.h - 1; y++) {
        for (let x = box.x; x < box.x + box.w; x++) {
          expect(rgbaAt(night, x, y)).toEqual(rgbaAt(day, x, y))
        }
      }
    }
  })

  it('no role for main / wrong case / wrong position / prototype keys; sim agrees', () => {
    for (const t of [
      'main',
      'SDE',
      'x:SDE',
      'sde:x',
      ':sde',
      '__proto__',
      'x:__proto__',
      'hasOwnProperty',
      'x:'
    ]) {
      expect(roleOf(t), t).toBeUndefined()
    }
    const agents: Record<string, AgentState> = {
      main: { id: 'main', type: 'main', isMain: true, startedAt: T0 },
      a: { id: 'a', type: 'SDE', isMain: false, startedAt: T0 },
      b: { id: 'b', type: 'x:SDE', isMain: false, startedAt: T0 },
      c: { id: 'c', type: 'sde:x', isMain: false, startedAt: T0 },
      d: { id: 'd', type: ':sde', isMain: false, startedAt: T0 },
      e: { id: 'e', type: '__proto__', isMain: false, startedAt: T0 },
      f: { id: 'f', type: 'p:e2e-tester', isMain: false, startedAt: T0 }
    }
    const s: SessionState = { id: 's', project: 'p', status: 'working', agents, lastEventAt: T0 }
    const state: OfficeState = { sessions: { s }, updatedAt: T0 }
    const world = createWorld()
    reconcile(world, state)
    for (let i = 0; i < 30; i++) step(world, 1 / 60)
    const roles = Object.fromEntries([...world.characters.values()].map((c) => [c.key, c.role]))
    expect(roles).toEqual({
      's/main': undefined,
      's/a': undefined,
      's/b': undefined,
      's/c': undefined,
      's/d': undefined,
      's/e': undefined,
      's/f': 'e2e-tester'
    })
  })

  it('a type that goes from a role back to another type drops the tag', () => {
    const mk = (type: string): OfficeState => ({
      sessions: {
        s: {
          id: 's',
          project: 'p',
          status: 'working',
          agents: {
            main: { id: 'main', type: 'main', isMain: true, startedAt: T0 },
            a: { id: 'a', type, isMain: false, startedAt: T0 }
          },
          lastEventAt: T0
        }
      },
      updatedAt: T0
    })
    const world = createWorld()
    reconcile(world, mk('sre'))
    expect(world.characters.get('s/a')?.role).toBe('sre')
    reconcile(world, mk('Explore'))
    expect(world.characters.get('s/a')?.role).toBeUndefined()
  })
})
