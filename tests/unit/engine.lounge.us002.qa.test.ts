// QA office-life US-002: lounge corner gaps not covered by the story's own tests.
// - Nameplates (and their ticks, and the overflow label) never cover a character still at any
//   lounge spot in any pose it may take there (standing either way, sideways, and seated on the
//   sofa with sitUp / sitDown) at every scale / dpr the overlay supports (US-004 m15).
// - Walkers never step over a sofa seat that is not their destination, between any two still
//   spots of the office (seats, overflow, places, door).
// - Driven through the sim, characters sent to LOUNGE land on distinct spots, face their machine
//   (sideways, flipped when facing left) or sit facing up on the sofa; RACK stays standUp/up.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  type Pose
} from '../../src/renderer/engine/characters'
import {
  CLUSTERS,
  DOOR_TILE,
  FURNITURE,
  LOUNGE_SOFA,
  LOUNGE_SPOTS,
  PLACES,
  SOFA_SIT_DY,
  TILE,
  type Tile
} from '../../src/renderer/engine/layout'
import { findPath } from '../../src/renderer/engine/path'
import {
  fontSize,
  layoutLabels,
  nameplateTick,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { allSeats } from '../../src/renderer/engine/layout'
import { createWorld, reconcile, step, type Character } from '../../src/renderer/engine/sim'
import type { Nameplate } from '../../src/renderer/engine/sim'
import { settle } from './simSettle'

const key = (t: Tile): string => `${t.x},${t.y}`

// --- nameplates vs lounge characters -------------------------------------------------------------

const mono =
  (w: number) =>
  (text: string): number =>
    Array.from(text).length * w

const plates: Nameplate[] = CLUSTERS.map((c) => ({
  cluster: c.index,
  sessionId: `s${c.index}`,
  text: 'W'.repeat(64),
  x: c.nameplatePx.x,
  y: c.nameplatePx.y
}))

/** World px boxes of the 16 × 24 frame of a character still at each lounge spot in `poses`. */
interface SpriteBox {
  what: string
  x: number
  y: number
  w: number
  h: number
}

/** US-003: a character seated on the sofa is drawn SOFA_SIT_DY lower (sunk in; F1 fix). */
const sinkOf = (use: string, pose: Pose): number =>
  use === 'sofa' && (pose === 'sitUp' || pose === 'sitDown') ? SOFA_SIT_DY : 0

function spotBoxes(poses: (use: string) => readonly Pose[]): SpriteBox[] {
  return LOUNGE_SPOTS.flatMap((spot) =>
    poses(spot.use).map((pose) => ({
      what: `${spot.use} ${key(spot.tile)} ${pose}`,
      x: spot.tile.x * TILE + POSE_OFFSET[pose].x,
      y: spot.tile.y * TILE + sinkOf(spot.use, pose) + POSE_OFFSET[pose].y,
      w: CHARACTER_WIDTH,
      h: CHARACTER_HEIGHT
    }))
  )
}

/** Labels (nameplates + ticks + the overflow label) hitting any box, as readable strings. */
function coveredAt(scale: number, dpr: number, boxes: readonly SpriteBox[]): string[] {
  const view: OverlayView = { scale, left: 0, top: 0, dpr, width: 480 * scale, height: 272 * scale }
  const labels = layoutLabels(plates, 99, view, mono(fontSize(view) * 0.62))
  expect(labels).toHaveLength(9)
  const hits: string[] = []
  for (const label of labels) {
    const parts = label.kind === 'nameplate' ? [label, nameplateTick(label)] : [label]
    for (const b of parts) {
      const lx = b.x / scale
      const ly = b.y / scale
      const lw = b.w / scale
      const lh = b.h / scale
      for (const s of boxes) {
        if (lx < s.x + s.w && s.x < lx + lw && ly < s.y + s.h && s.y < ly + lh) {
          hits.push(`${label.kind} ${label.sessionId ?? ''} over ${s.what}`)
        }
      }
    }
  }
  return hits
}

const COMBOS: readonly (readonly [number, number])[] = [
  [1, 1],
  [1, 1.5],
  [1, 2],
  [2, 1],
  [2, 2],
  [3, 1],
  [3, 2],
  [4, 2],
  [6, 2]
]

/** Standing poses (what US-002's sim produces at every lounge spot today). */
const STANDING = (): readonly Pose[] => ['standSide', 'standUp', 'standDown']
/** Seated on the sofa (US-003 is expected to use sitUp there, design §5 amendment). */
const SEATED = (use: string): readonly Pose[] => (use === 'sofa' ? ['sitUp', 'sitDown'] : [])

describe('QA US-002: nameplates never cover a character at a lounge spot', () => {
  for (const [scale, dpr] of COMBOS) {
    it(`scale ${scale} dpr ${dpr}: no label box hits a character standing at any lounge spot`, () => {
      expect(coveredAt(scale, dpr, spotBoxes(STANDING))).toEqual([])
    })
  }

  // QA finding US-002 F1: at scale 1 with dpr >= 1.5 (a small window on a Retina display) the
  // nameplate font grows to 17-22 device px, so cluster 7's label box reaches world y 228 / 232,
  // while a sofa sitter in sitUp had its head from y 226 (tile 15 * 16 - 14). Fixed in US-003:
  // sofa sitters are drawn SOFA_SIT_DY (6) px lower, frame top at y 232.
  for (const [scale, dpr] of COMBOS) {
    const known = scale === 1 && dpr >= 1.5
    const name = `scale ${scale} dpr ${dpr}: no label box hits a character seated on the sofa`
    it(known ? `F1 ${name}` : name, () => {
      expect(coveredAt(scale, dpr, spotBoxes(SEATED))).toEqual([])
    })
  }
})

// --- paths around the sofa -----------------------------------------------------------------------

describe('QA US-002: walkers do not cut across the sofa', () => {
  const sofaTiles = new Set(
    Array.from({ length: LOUNGE_SOFA.w }, (_, i) => key({ x: LOUNGE_SOFA.x + i, y: LOUNGE_SOFA.y }))
  )
  const ends: Tile[] = [
    DOOR_TILE,
    ...allSeats().map((s) => s.tile),
    ...CLUSTERS.flatMap((c) => c.overflow),
    ...PLACES.map((p) => p.tile)
  ]

  it('no path between any two still spots steps over a sofa seat in the middle', () => {
    const offenders: string[] = []
    for (const from of ends) {
      for (const to of ends) {
        if (key(from) === key(to)) continue
        const path = findPath(from, to)
        expect(path, `${key(from)} → ${key(to)}`).not.toBeNull()
        const mid = path!.slice(1, -1).filter((t) => sofaTiles.has(key(t)))
        // Sofa seat to sofa seat is a direct sideways shuffle: allowed.
        const sofaToSofa = sofaTiles.has(key(from)) && sofaTiles.has(key(to))
        if (mid.length > 0 && !sofaToSofa) offenders.push(`${key(from)} → ${key(to)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('each sofa seat is entered from row 14 straight above it (not sideways over the other seat)', () => {
    for (const spot of LOUNGE_SPOTS.filter((s) => s.use === 'sofa')) {
      const path = findPath(DOOR_TILE, spot.tile)!
      expect(path.at(-2), key(spot.tile)).toEqual({ x: spot.tile.x, y: spot.tile.y - 1 })
    }
  })

  it('lounge furniture other than the sofa is never on a path', () => {
    const blocking = FURNITURE.filter((f) => f.kind === 'counter' || f.kind === 'cooler')
    expect(blocking).toHaveLength(2)
    const blocked = new Set(
      blocking.flatMap((f) => Array.from({ length: f.w }, (_, i) => key({ x: f.x + i, y: f.y })))
    )
    for (const from of ends) {
      for (const spot of LOUNGE_SPOTS) {
        for (const t of findPath(from, spot.tile)!) expect(blocked.has(key(t))).toBe(false)
      }
    }
  })
})

// --- sim: characters sent to the lounge ----------------------------------------------------------

function agent(id: string): AgentState {
  return { id, type: id === 'main' ? 'main' : 'helper', isMain: id === 'main', startedAt: 1 }
}

function session(id: string, agents: AgentState[]): SessionState {
  return {
    id,
    project: id,
    status: 'working',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: 1
})

describe('QA US-002: the sim walks characters to LOUNGE spots (as US-003 will)', () => {
  // US-003: a character on a sofa seat sits (sitUp, drawn SOFA_SIT_DY lower, seated sort key).
  it('five characters sent to LOUNGE take the five spots, face their machine or sit on the sofa', () => {
    const world = createWorld()
    const ids = ['main', 'h1', 'h2', 'h3', 'h4']
    reconcile(world, office(session('a', ids.map(agent))))
    settle(world)
    const chars = ids.map((id) => world.characters.get(`a/${id}`)!)
    for (const c of chars) expect(c.state).toBe('seated')
    // No behaviour sends anyone to LOUNGE yet (US-003): drive `want` directly, one at a time so
    // spot reservation is in index order.
    for (const c of chars) {
      // `Want` has no LOUNGE yet (sim only maps tools to RACK / BOOKSHELF).
      ;(c as unknown as { want: string }).want = 'LOUNGE'
      c.deskUntil = 0
    }
    step(world, 1 / 60) // picks the new targets up (settle stops at once while all are seated)
    for (const c of chars) expect(c.state, c.key).toBe('walkingToPlace')
    settle(world)
    const seen = new Map<string, Character>()
    for (const c of chars) {
      expect(c.state, c.key).toBe('atPlace')
      expect(c.target.kind).toBe('place')
      const spot = LOUNGE_SPOTS.find(
        (s) =>
          s.tile.x * TILE === c.x && s.tile.y * TILE + (s.use === 'sofa' ? SOFA_SIT_DY : 0) === c.y
      )
      expect(spot, `${c.key} at ${c.x},${c.y}`).toBeDefined()
      seen.set(key(spot!.tile), c)
      expect(c.facing, c.key).toBe(spot!.facing)
      const pose =
        spot!.use === 'sofa'
          ? 'sitUp'
          : spot!.facing === 'up'
            ? 'standUp'
            : spot!.facing === 'down'
              ? 'standDown'
              : 'standSide'
      expect(c.pose, c.key).toBe(pose)
      expect(c.flip, c.key).toBe(spot!.facing === 'left')
      // Standing still: feet sort key at the tile bottom; seated on the sofa: mid-tile, below
      // the SOFA_BACK prop's (tile + 15), so the backrest draws over the lower body.
      if (spot!.use === 'sofa') {
        expect(c.sortY).toBe(c.y + 8)
        expect(c.sortY).toBeLessThan(spot!.tile.y * TILE + 15)
      } else expect(c.sortY).toBe(c.y + 15)
    }
    expect(seen.size).toBe(LOUNGE_SPOTS.length)
  })
})
