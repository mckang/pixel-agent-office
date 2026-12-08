// office-renderer US-004 AC1/AC5: 4-neighbour A* on the walkability grid — shortest, valid,
// deterministic, cached; every seat / overflow spot / place spot reachable from the door and back.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  CLUSTERS,
  COLS,
  DOOR_TILE,
  FURNITURE,
  PLACES,
  ROWS,
  allSeats,
  isWalkable,
  type Tile
} from '../../src/renderer/engine/layout'
import { clearPathCache, findPath } from '../../src/renderer/engine/path'

const key = (t: Tile): string => `${t.x},${t.y}`
/** Tiles crossed at a cost: chairs and (office-life US-002) the sofa's seats. */
const CHAIRS = new Set(
  FURNITURE.filter((f) => f.kind === 'chair' || f.kind === 'sofa').flatMap((f) =>
    Array.from({ length: f.w }, (_, i) => key({ x: f.x + i, y: f.y }))
  )
)

/**
 * BFS distance (steps) between two walkable tiles, or -1. `avoidChairs`: chair tiles other than
 * the two ends are treated as blocked.
 */
function bfsDistance(from: Tile, to: Tile, avoidChairs = false): number {
  const dist = new Map([[key(from), 0]])
  const queue: Tile[] = [from]
  while (queue.length > 0) {
    const t = queue.shift()!
    if (t.x === to.x && t.y === to.y) return dist.get(key(t))!
    for (const [dx, dy] of [
      [0, -1],
      [0, 1],
      [-1, 0],
      [1, 0]
    ]) {
      const n = { x: t.x + dx, y: t.y + dy }
      if (!isWalkable(n.x, n.y) || dist.has(key(n))) continue
      if (avoidChairs && CHAIRS.has(key(n)) && key(n) !== key(to)) continue
      dist.set(key(n), dist.get(key(t))! + 1)
      queue.push(n)
    }
  }
  return -1
}

/** A path is valid: starts / ends right, every tile walkable, consecutive tiles 4-adjacent. */
function expectValid(path: readonly Tile[] | null, from: Tile, to: Tile): readonly Tile[] {
  expect(path, `${key(from)} → ${key(to)}`).not.toBeNull()
  const p = path!
  expect(p[0]).toEqual(from)
  expect(p.at(-1)).toEqual(to)
  for (const t of p) expect(isWalkable(t.x, t.y), key(t)).toBe(true)
  for (let i = 1; i < p.length; i++) {
    expect(Math.abs(p[i].x - p[i - 1].x) + Math.abs(p[i].y - p[i - 1].y)).toBe(1)
  }
  return p
}

const SPOTS: { name: string; tile: Tile }[] = [
  ...allSeats().map((s) => ({ name: `seat ${s.cluster}/${s.index}`, tile: s.tile })),
  ...CLUSTERS.flatMap((c) =>
    c.overflow.map((tile, i) => ({ name: `overflow ${c.index}/${i}`, tile }))
  ),
  ...PLACES.map((p, i) => ({ name: `${p.kind} ${i}`, tile: p.tile }))
]

/**
 * The path is optimal for the cost model: a step costs 1, crossing a chair that is not the
 * destination costs 3 more (turns cost ~nothing). So it avoids chairs whenever the detour is
 * shorter than 3 extra steps, and is a plain shortest path otherwise.
 */
function expectOptimal(path: readonly Tile[], from: Tile, to: Tile): void {
  const steps = path.length - 1
  const plain = bfsDistance(from, to)
  const avoiding = bfsDistance(from, to, true)
  const crossed = path.slice(1, -1).filter((t) => CHAIRS.has(key(t))).length
  const label = `${key(from)} → ${key(to)}`
  if (avoiding >= 0 && avoiding < plain + 3) {
    expect(crossed, label).toBe(0)
    expect(steps, label).toBe(avoiding)
  } else if (avoiding < 0 || avoiding > plain + 3) {
    expect(steps, label).toBe(plain)
  } else {
    expect([plain, avoiding], label).toContain(steps)
  }
}

beforeEach(() => clearPathCache())

describe('findPath (A*, 4-neighbour)', () => {
  it('reaches every seat, overflow spot and place spot from the door and back, optimally', () => {
    for (const { tile } of SPOTS) {
      expectOptimal(expectValid(findPath(DOOR_TILE, tile), DOOR_TILE, tile), DOOR_TILE, tile)
      expectOptimal(expectValid(findPath(tile, DOOR_TILE), tile, DOOR_TILE), tile, DOOR_TILE)
    }
  })

  it('connects every seat with every place spot (to the rack / shelf and back)', () => {
    for (const seat of allSeats()) {
      for (const place of PLACES) {
        const p = expectValid(findPath(seat.tile, place.tile), seat.tile, place.tile)
        expectOptimal(p, seat.tile, place.tile)
        expectOptimal(
          expectValid(findPath(place.tile, seat.tile), place.tile, seat.tile),
          place.tile,
          seat.tile
        )
      }
    }
  })

  it('crosses other chairs only when the way round is more than 3 steps longer', () => {
    let crossings = 0
    for (const { tile } of SPOTS) {
      for (const p of [findPath(DOOR_TILE, tile)!, findPath(tile, DOOR_TILE)!]) {
        crossings += p.slice(1, -1).filter((t) => CHAIRS.has(key(t))).length
      }
    }
    // Only cluster 0's north-west chair (2,3) is on the door ↔ first-two-shelf-spots routes
    // (the way round through the next aisle is ~10 steps longer).
    expect(crossings).toBeLessThanOrEqual(4)
  })

  it('is deterministic (same path after clearing the cache) and cached (same array)', () => {
    const first = SPOTS.map(({ tile }) => findPath(DOOR_TILE, tile)!.map(key).join(' '))
    const cached = findPath(DOOR_TILE, SPOTS[5].tile)
    expect(findPath(DOOR_TILE, SPOTS[5].tile)).toBe(cached)
    clearPathCache()
    const second = SPOTS.map(({ tile }) => findPath(DOOR_TILE, tile)!.map(key).join(' '))
    expect(second).toEqual(first)
    expect(Object.isFrozen(cached)).toBe(true)
  })

  it('prefers few turns among shortest paths (straight runs along the aisles)', () => {
    const from = { x: 7, y: 8 }
    const to = { x: 20, y: 8 }
    expect(findPath(from, to)!.every((t) => t.y === 8)).toBe(true)
    // Door → rack spot: shortest, and with at most 4 turns.
    const p = findPath(DOOR_TILE, PLACES.find((pl) => pl.kind === 'RACK')!.tile)!
    let turns = 0
    for (let i = 2; i < p.length; i++) {
      const d1 = [p[i - 1].x - p[i - 2].x, p[i - 1].y - p[i - 2].y].join()
      const d2 = [p[i].x - p[i - 1].x, p[i].y - p[i - 1].y].join()
      if (d1 !== d2) turns++
    }
    expect(turns).toBeLessThanOrEqual(4)
  })

  it('returns [tile] for the same tile and null for unwalkable or out-of-range ends', () => {
    expect(findPath(DOOR_TILE, DOOR_TILE)).toEqual([DOOR_TILE])
    const desk = FURNITURE.find((f) => f.kind === 'desk')!
    expect(findPath(DOOR_TILE, { x: desk.x, y: desk.y })).toBeNull()
    expect(findPath({ x: desk.x, y: desk.y }, DOOR_TILE)).toBeNull()
    expect(findPath(DOOR_TILE, { x: -1, y: 3 })).toBeNull()
    expect(findPath(DOOR_TILE, { x: COLS, y: ROWS })).toBeNull()
    expect(findPath(DOOR_TILE, { x: 0, y: 0 })).toBeNull() // wall
  })
})
