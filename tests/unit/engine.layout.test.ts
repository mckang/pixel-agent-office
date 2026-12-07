// office-renderer US-001 AC2: room layout invariants.
import { describe, expect, it } from 'vitest'
import {
  BOOKSHELF,
  CLUSTERS,
  CLUSTER_COUNT,
  COLS,
  DOOR_TILE,
  FURNITURE,
  PLACES,
  RACK,
  ROWS,
  SEATS_PER_CLUSTER,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  allSeats,
  isWalkable,
  isWall,
  type Tile
} from '../../src/renderer/engine/layout'

const key = (t: Tile): string => `${t.x},${t.y}`
const NEIGHBOURS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1]
] as const

/** Tiles reachable from `start` by 4-neighbour moves over walkable tiles. */
function reachableFrom(start: Tile): Set<string> {
  const seen = new Set([key(start)])
  const queue: Tile[] = [start]
  while (queue.length > 0) {
    const tile = queue.shift() as Tile
    for (const [dx, dy] of NEIGHBOURS) {
      const next = { x: tile.x + dx, y: tile.y + dy }
      if (isWalkable(next.x, next.y) && !seen.has(key(next))) {
        seen.add(key(next))
        queue.push(next)
      }
    }
  }
  return seen
}

describe('room layout', () => {
  it('is a 480 × 272 world of 30 × 17 tiles of 16 px', () => {
    expect([COLS, ROWS, TILE]).toEqual([30, 17, 16])
    expect([WORLD_WIDTH, WORLD_HEIGHT]).toEqual([480, 272])
  })

  it('has 8 clusters of 4 seats, seat 0 first, inside the room', () => {
    expect(CLUSTERS).toHaveLength(CLUSTER_COUNT)
    expect(CLUSTER_COUNT).toBeGreaterThanOrEqual(8)
    for (const cluster of CLUSTERS) {
      expect(cluster.seats.map((seat) => seat.index)).toEqual([0, 1, 2, 3])
      expect(cluster.seats).toHaveLength(SEATS_PER_CLUSTER)
      for (const seat of cluster.seats) {
        expect(isWall(seat.tile.x, seat.tile.y)).toBe(false)
        expect(seat.cluster).toBe(cluster.index)
      }
    }
    expect(new Set(allSeats().map((seat) => key(seat.tile))).size).toBe(32)
  })

  it('puts every seat on a walkable chair tile next to its desk and another walkable tile', () => {
    for (const seat of allSeats()) {
      expect(isWalkable(seat.tile.x, seat.tile.y)).toBe(true)
      const chair = FURNITURE.find(
        (f) => f.kind === 'chair' && f.x === seat.tile.x && f.y === seat.tile.y
      )
      expect(chair?.facing).toBe(seat.facing)
      // The desk is directly in front of the chair, in the facing direction.
      const deskRow = seat.tile.y + (seat.facing === 'down' ? 1 : -1)
      expect(seat.desk.y).toBe(deskRow)
      expect(seat.tile.x).toBeGreaterThanOrEqual(seat.desk.x)
      expect(seat.tile.x).toBeLessThan(seat.desk.x + seat.desk.w)
      expect(isWalkable(seat.tile.x, deskRow)).toBe(false)
      const walkableNeighbours = NEIGHBOURS.filter(([dx, dy]) =>
        isWalkable(seat.tile.x + dx, seat.tile.y + dy)
      )
      expect(walkableNeighbours.length).toBeGreaterThan(0)
    }
  })

  it('blocks walls, desks, the bookshelf, the rack and plants; chairs stay walkable', () => {
    for (const item of FURNITURE) {
      for (let y = item.y; y < item.y + item.h; y++) {
        for (let x = item.x; x < item.x + item.w; x++) {
          expect(isWalkable(x, y)).toBe(item.kind === 'chair')
        }
      }
    }
    expect(isWalkable(0, 5)).toBe(false)
    expect(isWalkable(COLS - 1, 5)).toBe(false)
    expect(isWalkable(5, 0)).toBe(false)
    expect(isWalkable(10, ROWS - 1)).toBe(false)
    expect(isWalkable(-1, 3)).toBe(false)
    expect(isWalkable(COLS, 3)).toBe(false)
  })

  it('has a walkable door in the bottom wall', () => {
    expect(DOOR_TILE.y).toBe(ROWS - 1)
    expect(isWalkable(DOOR_TILE.x, DOOR_TILE.y)).toBe(true)
  })

  it('reaches every seat, place and overflow spot from the door', () => {
    const reachable = reachableFrom(DOOR_TILE)
    for (const seat of allSeats()) expect(reachable.has(key(seat.tile))).toBe(true)
    for (const place of PLACES) expect(reachable.has(key(place.tile))).toBe(true)
    for (const cluster of CLUSTERS) {
      for (const spot of cluster.overflow) {
        expect(isWalkable(spot.x, spot.y)).toBe(true)
        expect(reachable.has(key(spot))).toBe(true)
      }
    }
  })

  it('has 4 bookshelf and 4 rack places, each walkable and directly in front of its furniture', () => {
    const shelf = PLACES.filter((place) => place.kind === 'BOOKSHELF')
    const rack = PLACES.filter((place) => place.kind === 'RACK')
    expect(shelf).toHaveLength(4)
    expect(rack).toHaveLength(4)
    for (const [places, furniture] of [
      [shelf, BOOKSHELF],
      [rack, RACK]
    ] as const) {
      for (const place of places) {
        expect(isWalkable(place.tile.x, place.tile.y)).toBe(true)
        expect(place.tile.y).toBe(furniture.y + furniture.h)
        expect(place.tile.x).toBeGreaterThanOrEqual(furniture.x)
        expect(place.tile.x).toBeLessThan(furniture.x + furniture.w)
      }
    }
  })

  it('keeps nameplate anchors inside the world, in the aisle below their cluster (US-004 m15)', () => {
    for (const cluster of CLUSTERS) {
      const { x, y } = cluster.nameplatePx
      expect(x).toBeGreaterThan(0)
      expect(x).toBeLessThan(WORLD_WIDTH)
      expect(y).toBeGreaterThan((cluster.rect.y + cluster.rect.h) * TILE)
      expect(y).toBeLessThan(WORLD_HEIGHT - TILE)
      expect(isWalkable(Math.floor(x / TILE), Math.floor(y / TILE))).toBe(true)
    }
  })
})
