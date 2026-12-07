// Room layout of the office (ADR-003, design §2). Pure: no DOM, no Electron.
// Coordinates are in tiles unless a name says px. The world buffer is 480 × 272 px (30 × 17 tiles).

export const TILE = 16
export const COLS = 30
export const ROWS = 17
export const WORLD_WIDTH = COLS * TILE
export const WORLD_HEIGHT = ROWS * TILE

export interface Tile {
  x: number
  y: number
}

export interface Rect extends Tile {
  w: number
  h: number
}

export type FurnitureKind = 'desk' | 'chair' | 'bookshelf' | 'rack' | 'plant'

export interface Furniture extends Rect {
  kind: FurnitureKind
  /** Chairs face the desk they belong to; other furniture faces the room ('down'). */
  facing: 'up' | 'down'
}

export interface Seat {
  cluster: number
  /** 0..3; seat 0 is the lead (main agent) seat. */
  index: number
  /** Chair tile: walkable, the character's path target. */
  tile: Tile
  /** Direction the seated character faces (towards the PC). */
  facing: 'up' | 'down'
  /** The desk this seat works at. */
  desk: Rect
}

export interface Cluster {
  index: number
  /** Bounding rect of the desks and chairs. */
  rect: Rect
  seats: Seat[]
  /** Standing spots for subagents beyond the 4 seats (design §2 overflow). */
  overflow: Tile[]
  /**
   * World px centre of the project nameplate: in the aisle right below the cluster, so it never
   * covers a character at its seats, its overflow spots or the rack / bookshelf spots.
   */
  nameplatePx: { x: number; y: number }
}

export type PlaceKind = 'BOOKSHELF' | 'RACK'

export interface Place {
  kind: PlaceKind
  tile: Tile
  /** Direction a character at this place faces (towards the furniture). */
  facing: 'up'
}

/** Wall rows at the top (the wall face is two tiles tall in the 3/4 view). */
export const TOP_WALL_ROWS = 2
/** Bottom wall row; the door is cut into it. */
export const BOTTOM_WALL_ROW = ROWS - 1
/** Door tiles (spawn / despawn point) in the bottom wall. */
export const DOOR: Rect = { x: 1, y: BOTTOM_WALL_ROW, w: 2, h: 1 }
/** Tile a character appears on when entering. */
export const DOOR_TILE: Tile = { x: 1, y: BOTTOM_WALL_ROW }

export const BOOKSHELF: Furniture = { kind: 'bookshelf', x: 3, y: 0, w: 4, h: 2, facing: 'down' }
/** Four rack cabinets side by side, one spot in front of each. */
export const RACK: Furniture = { kind: 'rack', x: 22, y: 0, w: 4, h: 2, facing: 'down' }

export const CLUSTER_COUNT = 8
export const SEATS_PER_CLUSTER = 4
/** Width of one cluster column including its aisle. 4 × 7 = 28 inner columns. */
const CLUSTER_PITCH = 7
/** First row of the upper and lower cluster rows (design §2: rows 3-7 and 9-13). */
const CLUSTER_ROWS = [3, 9] as const

function buildClusters(): { clusters: Cluster[]; furniture: Furniture[] } {
  const clusters: Cluster[] = []
  const furniture: Furniture[] = []
  for (let i = 0; i < CLUSTER_COUNT; i++) {
    const cx = 1 + (i % 4) * CLUSTER_PITCH + 1
    const top = CLUSTER_ROWS[i < 4 ? 0 : 1]
    // Rows: top chairs, top desks, bottom desks, bottom chairs. Desks are 2 tiles wide.
    const desks: Rect[] = [
      { x: cx, y: top + 1, w: 2, h: 1 },
      { x: cx + 2, y: top + 1, w: 2, h: 1 },
      { x: cx, y: top + 2, w: 2, h: 1 },
      { x: cx + 2, y: top + 2, w: 2, h: 1 }
    ]
    // Chairs sit on the outer tile of each desk so the pair never touch.
    const chairs: Tile[] = [
      { x: cx, y: top },
      { x: cx + 3, y: top },
      { x: cx, y: top + 3 },
      { x: cx + 3, y: top + 3 }
    ]
    const seats: Seat[] = chairs.map((tile, index) => ({
      cluster: i,
      index,
      tile,
      facing: index < 2 ? 'down' : 'up',
      desk: desks[index]
    }))
    for (const desk of desks) furniture.push({ kind: 'desk', ...desk, facing: 'down' })
    for (const seat of seats) {
      furniture.push({ kind: 'chair', ...seat.tile, w: 1, h: 1, facing: seat.facing })
    }
    clusters.push({
      index: i,
      rect: { x: cx, y: top, w: 4, h: 4 },
      seats,
      overflow: [
        { x: cx - 1, y: top + 1 },
        { x: cx + 4, y: top + 2 }
      ],
      // US-004 m15: above the cluster the label covered characters standing at the bookshelf /
      // rack. Below it, between the south chairs (row top + 3) and the next row's north heads.
      // US-005 (QA m18): 5 px nearer its own cluster than the aisle's middle (plus a tick on
      // top, see overlay), so at scale 1 it reads as the label of the row above.
      nameplatePx: { x: (cx + 2) * TILE, y: (top + 4) * TILE + 8 }
    })
  }
  return { clusters, furniture }
}

/**
 * World px offsets for characters sharing one overflow spot (the n-th sharer uses entry n, then
 * the list repeats): a slight shift so they never draw exactly on top of each other.
 */
export const POSITION_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [4, 1],
  [-4, 1],
  [2, 2],
  [-2, 2]
]

const built = buildClusters()

export const CLUSTERS: readonly Cluster[] = built.clusters

/** Decorative plants (blocking). Kept clear of the door, the aisles and the places. */
export const PLANTS: readonly Furniture[] = [
  { kind: 'plant', x: 1, y: 2, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 28, y: 2, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 28, y: 15, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 14, y: 15, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 15, y: 15, w: 1, h: 1, facing: 'down' }
]

export const FURNITURE: readonly Furniture[] = [BOOKSHELF, RACK, ...built.furniture, ...PLANTS]

export const PLACES: readonly Place[] = [
  ...[0, 1, 2, 3].map((i) => ({
    kind: 'BOOKSHELF' as const,
    tile: { x: BOOKSHELF.x + i, y: TOP_WALL_ROWS },
    facing: 'up' as const
  })),
  ...[0, 1, 2, 3].map((i) => ({
    kind: 'RACK' as const,
    tile: { x: RACK.x + i, y: TOP_WALL_ROWS },
    facing: 'up' as const
  }))
]

export function inBounds(x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < COLS && y < ROWS
}

function inRect(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h
}

export function isWall(x: number, y: number): boolean {
  if (inRect(DOOR, x, y)) return false
  return y < TOP_WALL_ROWS || y === BOTTOM_WALL_ROW || x === 0 || x === COLS - 1
}

function buildWalkable(): Uint8Array {
  const grid = new Uint8Array(COLS * ROWS)
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) grid[y * COLS + x] = isWall(x, y) ? 0 : 1
  }
  for (const item of FURNITURE) {
    // Chairs are walkable: a seated character stands on its chair tile.
    if (item.kind === 'chair') continue
    for (let y = item.y; y < item.y + item.h; y++) {
      for (let x = item.x; x < item.x + item.w; x++) grid[y * COLS + x] = 0
    }
  }
  return grid
}

/** Row-major walkability grid (1 = walkable). Walls, desks, shelves, racks and plants block. */
export const WALKABLE: Readonly<Uint8Array> = buildWalkable()

export function isWalkable(x: number, y: number): boolean {
  return inBounds(x, y) && WALKABLE[y * COLS + x] === 1
}

export function allSeats(): Seat[] {
  return CLUSTERS.flatMap((cluster) => cluster.seats)
}
