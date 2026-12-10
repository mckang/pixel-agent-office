// office-renderer US-001 AC2: room layout invariants.
import { describe, expect, it } from 'vitest'
import { findPath } from '../../src/renderer/engine/path'
import { placeFacing, placeSpot } from '../../src/renderer/engine/sim'
import {
  BOOKSHELF,
  DOOR,
  LOUNGE_COOLER,
  LOUNGE_COUNTER,
  LOUNGE_FURNITURE,
  LOUNGE_SOFA,
  LOUNGE_SPOTS,
  PLANTS,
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
const DIRECTION: Record<string, readonly [number, number]> = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0]
}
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

  it('blocks walls, desks, the bookshelf, the rack, plants and lounge machines; chairs and the sofa stay walkable', () => {
    for (const item of FURNITURE) {
      for (let y = item.y; y < item.y + item.h; y++) {
        for (let x = item.x; x < item.x + item.w; x++) {
          expect(isWalkable(x, y)).toBe(item.kind === 'chair' || item.kind === 'sofa')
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

/**
 * Coordinates of everything that existed before the lounge (office-life US-002 AC2), captured from
 * the layout before the change: no seat, cluster, overflow spot, nameplate anchor, bookshelf /
 * rack place or door may move or disappear.
 */
const BEFORE_LOUNGE: readonly string[] = [
  'cluster 0 rect 2,3,4,4 overflow 1,4 6,5 nameplate 64,120',
  'seat 0/0 2,3 down desk 2,4,2,1',
  'seat 0/1 5,3 down desk 4,4,2,1',
  'seat 0/2 2,6 up desk 2,5,2,1',
  'seat 0/3 5,6 up desk 4,5,2,1',
  'cluster 1 rect 9,3,4,4 overflow 8,4 13,5 nameplate 176,120',
  'seat 1/0 9,3 down desk 9,4,2,1',
  'seat 1/1 12,3 down desk 11,4,2,1',
  'seat 1/2 9,6 up desk 9,5,2,1',
  'seat 1/3 12,6 up desk 11,5,2,1',
  'cluster 2 rect 16,3,4,4 overflow 15,4 20,5 nameplate 288,120',
  'seat 2/0 16,3 down desk 16,4,2,1',
  'seat 2/1 19,3 down desk 18,4,2,1',
  'seat 2/2 16,6 up desk 16,5,2,1',
  'seat 2/3 19,6 up desk 18,5,2,1',
  'cluster 3 rect 23,3,4,4 overflow 22,4 27,5 nameplate 400,120',
  'seat 3/0 23,3 down desk 23,4,2,1',
  'seat 3/1 26,3 down desk 25,4,2,1',
  'seat 3/2 23,6 up desk 23,5,2,1',
  'seat 3/3 26,6 up desk 25,5,2,1',
  'cluster 4 rect 2,9,4,4 overflow 1,10 6,11 nameplate 64,216',
  'seat 4/0 2,9 down desk 2,10,2,1',
  'seat 4/1 5,9 down desk 4,10,2,1',
  'seat 4/2 2,12 up desk 2,11,2,1',
  'seat 4/3 5,12 up desk 4,11,2,1',
  'cluster 5 rect 9,9,4,4 overflow 8,10 13,11 nameplate 176,216',
  'seat 5/0 9,9 down desk 9,10,2,1',
  'seat 5/1 12,9 down desk 11,10,2,1',
  'seat 5/2 9,12 up desk 9,11,2,1',
  'seat 5/3 12,12 up desk 11,11,2,1',
  'cluster 6 rect 16,9,4,4 overflow 15,10 20,11 nameplate 288,216',
  'seat 6/0 16,9 down desk 16,10,2,1',
  'seat 6/1 19,9 down desk 18,10,2,1',
  'seat 6/2 16,12 up desk 16,11,2,1',
  'seat 6/3 19,12 up desk 18,11,2,1',
  'cluster 7 rect 23,9,4,4 overflow 22,10 27,11 nameplate 400,216',
  'seat 7/0 23,9 down desk 23,10,2,1',
  'seat 7/1 26,9 down desk 25,10,2,1',
  'seat 7/2 23,12 up desk 23,11,2,1',
  'seat 7/3 26,12 up desk 25,11,2,1',
  'BOOKSHELF 3,2 up',
  'BOOKSHELF 4,2 up',
  'BOOKSHELF 5,2 up',
  'BOOKSHELF 6,2 up',
  'RACK 22,2 up',
  'RACK 23,2 up',
  'RACK 24,2 up',
  'RACK 25,2 up',
  'door 1,16,2,1 tile 1,16',
  'bookshelf 3,0,4,2',
  'rack 22,0,4,2'
]

function coordinates(): string[] {
  const lines: string[] = []
  for (const c of CLUSTERS) {
    const r = c.rect
    const overflow = c.overflow.map((t) => `${t.x},${t.y}`).join(' ')
    lines.push(
      `cluster ${c.index} rect ${r.x},${r.y},${r.w},${r.h} overflow ${overflow} nameplate ${c.nameplatePx.x},${c.nameplatePx.y}`
    )
    for (const s of c.seats) {
      const d = s.desk
      lines.push(
        `seat ${s.cluster}/${s.index} ${s.tile.x},${s.tile.y} ${s.facing} desk ${d.x},${d.y},${d.w},${d.h}`
      )
    }
  }
  for (const p of PLACES) {
    if (p.kind !== 'LOUNGE') lines.push(`${p.kind} ${p.tile.x},${p.tile.y} ${p.facing}`)
  }
  lines.push(`door ${DOOR.x},${DOOR.y},${DOOR.w},${DOOR.h} tile ${DOOR_TILE.x},${DOOR_TILE.y}`)
  lines.push(`bookshelf ${BOOKSHELF.x},${BOOKSHELF.y},${BOOKSHELF.w},${BOOKSHELF.h}`)
  lines.push(`rack ${RACK.x},${RACK.y},${RACK.w},${RACK.h}`)
  return lines
}

const inFurniture = (x: number, y: number): boolean =>
  FURNITURE.some((f) => x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h)

describe('lounge corner (office-life US-002)', () => {
  it('AC2: no existing seat, cluster, overflow spot, nameplate, bookshelf / rack place or door moved', () => {
    expect(coordinates()).toEqual(BEFORE_LOUNGE)
  })

  it('AC3: has named LOUNGE spots (coffee ×2, cooler ×1, sofa ×2 at least) in PLACES', () => {
    const count = (use: string): number => LOUNGE_SPOTS.filter((s) => s.use === use).length
    expect(count('coffee')).toBeGreaterThanOrEqual(2)
    expect(count('cooler')).toBeGreaterThanOrEqual(1)
    expect(count('sofa')).toBeGreaterThanOrEqual(2)
    expect(PLACES.filter((p) => p.kind === 'LOUNGE')).toEqual(LOUNGE_SPOTS)
  })

  it('AC1: lounge furniture is inside the room, on the bottom strip, right side, clear of everything else', () => {
    expect(LOUNGE_FURNITURE.map((f) => f.kind).sort()).toEqual(['cooler', 'counter', 'sofa'])
    const others = FURNITURE.filter((f) => !LOUNGE_FURNITURE.includes(f))
    for (const f of LOUNGE_FURNITURE) {
      expect(f.y).toBe(ROWS - 2)
      expect(f.x).toBeGreaterThanOrEqual(COLS / 2)
      expect(f.x + f.w).toBeLessThanOrEqual(COLS - 1)
      for (let x = f.x; x < f.x + f.w; x++) {
        expect(isWall(x, f.y)).toBe(false)
        expect(others.some((o) => x >= o.x && x < o.x + o.w && f.y >= o.y && f.y < o.y + o.h)).toBe(
          false
        )
      }
    }
    expect(PLANTS.some((p) => p.x === 14 && p.y === 15)).toBe(true)
  })

  it('AC3: each spot is a distinct walkable tile next to its machine (facing it) or on a sofa seat', () => {
    const taken = new Set([
      ...allSeats().map((s) => key(s.tile)),
      ...CLUSTERS.flatMap((c) => c.overflow.map(key)),
      ...PLACES.filter((p) => p.kind !== 'LOUNGE').map((p) => key(p.tile)),
      key(DOOR_TILE)
    ])
    const spots = new Set<string>()
    for (const spot of LOUNGE_SPOTS) {
      const { x, y } = spot.tile
      expect(isWalkable(x, y), key(spot.tile)).toBe(true)
      expect(taken.has(key(spot.tile))).toBe(false)
      spots.add(key(spot.tile))
      const [dx, dy] = DIRECTION[spot.facing]
      const front = { x: x + dx, y: y + dy }
      const machine = spot.use === 'coffee' ? LOUNGE_COUNTER : LOUNGE_COOLER
      if (spot.use === 'sofa') {
        expect(y).toBe(LOUNGE_SOFA.y)
        expect(x >= LOUNGE_SOFA.x && x < LOUNGE_SOFA.x + LOUNGE_SOFA.w).toBe(true)
        expect(spot.facing).toBe(LOUNGE_SOFA.facing)
      } else {
        expect(front.y).toBe(machine.y)
        expect(front.x >= machine.x && front.x < machine.x + machine.w, key(spot.tile)).toBe(true)
      }
    }
    expect(spots.size).toBe(LOUNGE_SPOTS.length)
  })

  it('AC2: the door is reachable from every seat and every lounge spot (A*, both ways)', () => {
    for (const tile of [...allSeats().map((s) => s.tile), ...LOUNGE_SPOTS.map((s) => s.tile)]) {
      expect(findPath(tile, DOOR_TILE), key(tile)).not.toBeNull()
      expect(findPath(DOOR_TILE, tile), key(tile)).not.toBeNull()
    }
  })

  it('AC2: every seat stays walkable-adjacent; row 14 stays walkable wall to wall', () => {
    for (const seat of allSeats()) {
      const free = NEIGHBOURS.filter(
        ([dx, dy]) =>
          isWalkable(seat.tile.x + dx, seat.tile.y + dy) &&
          !inFurniture(seat.tile.x + dx, seat.tile.y + dy)
      )
      expect(free.length, `seat ${seat.cluster}/${seat.index}`).toBeGreaterThan(0)
    }
    for (let x = 1; x < COLS - 1; x++) expect(isWalkable(x, ROWS - 3), `${x},14`).toBe(true)
  })

  it('AC2: all nameplate aisles, the door and every place are one connected walkable area', () => {
    const reachable = reachableFrom(DOOR_TILE)
    for (const cluster of CLUSTERS) {
      const tile = {
        x: Math.floor(cluster.nameplatePx.x / TILE),
        y: Math.floor(cluster.nameplatePx.y / TILE)
      }
      expect(reachable.has(key(tile)), `nameplate aisle ${cluster.index}`).toBe(true)
    }
    for (const place of PLACES) expect(reachable.has(key(place.tile)), key(place.tile)).toBe(true)
  })

  it('AC3: lounge spots are walk targets: placeSpot / placeFacing resolve them in order', () => {
    LOUNGE_SPOTS.forEach((spot, i) => {
      expect(placeSpot('LOUNGE', i)).toEqual({
        tile: spot.tile,
        x: spot.tile.x * TILE,
        y: spot.tile.y * TILE
      })
      expect(placeFacing('LOUNGE', i)).toBe(spot.facing)
    })
    // Rack and bookshelf unchanged: their spots and the facing at them.
    expect(placeSpot('RACK', 0).tile).toEqual({ x: RACK.x, y: RACK.y + RACK.h })
    expect(placeFacing('RACK', 3)).toBe('up')
    expect(placeFacing('BOOKSHELF', 5)).toBe('up')
  })
})
