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

export type FurnitureKind =
  'desk' | 'chair' | 'bookshelf' | 'rack' | 'plant' | 'counter' | 'cooler' | 'sofa'

export interface Furniture extends Rect {
  kind: FurnitureKind
  /**
   * Chairs face the desk they belong to and the sofa faces the room ('up': it stands against the
   * bottom wall); other furniture faces the viewer ('down').
   */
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

export type PlaceKind = 'BOOKSHELF' | 'RACK' | 'LOUNGE'

/** What a lounge spot is for (office-life US-002; idle routines pick one in US-003). */
export type LoungeUse = 'coffee' | 'cooler' | 'sofa'

/** A standing spot at the bookshelf or the rack. */
export interface WorkPlace {
  kind: 'BOOKSHELF' | 'RACK'
  tile: Tile
  /** Direction a character at this place faces (towards the furniture). */
  facing: 'up'
}

/** A spot in the lounge corner: next to the coffee counter / water cooler, or on the sofa. */
export interface LoungeSpot {
  kind: 'LOUNGE'
  use: LoungeUse
  tile: Tile
  /** Direction a character at this spot faces: towards its machine, or into the room (sofa). */
  facing: 'up' | 'down' | 'left' | 'right'
}

export type Place = WorkPlace | LoungeSpot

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

/**
 * Back-wall decor (tenx-board US-001, design §3): two 32 px windows at cols 8 and 20, the clock
 * between the bookshelf and the left window (col 7), and the whiteboard over cols 11–18. World px.
 */
export const WALL_WINDOW_XS: readonly number[] = [8 * TILE, 20 * TILE]
export const WALL_WINDOW_Y = 6
export const WALL_CLOCK = { x: 7 * TILE + 3, y: 8 } as const
/** The whiteboard's box on the wall face (128 × 26 px from x 176, y 4). */
export const WHITEBOARD_RECT: Rect = { x: 11 * TILE, y: 4, w: 8 * TILE, h: 26 }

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

/*
 * Lounge corner (office-life US-002, design §5): bottom strip, right side, against the bottom
 * wall on row 15. The spots are on row 15 too, beside the machines and on the sofa, not on row
 * 14: row 14 is the aisle under the lower clusters, where their nameplates cover the head of
 * anyone standing still (US-004 m15). Row 14 stays walkable end to end.
 */
const LOUNGE_ROW = BOTTOM_WALL_ROW - 1
/** Coffee counter (machine + cups), 2 tiles; blocking. */
export const LOUNGE_COUNTER: Furniture = {
  kind: 'counter',
  x: 17,
  y: LOUNGE_ROW,
  w: 2,
  h: 1,
  facing: 'down'
}
/** Water cooler, 1 tile; blocking. */
export const LOUNGE_COOLER: Furniture = {
  kind: 'cooler',
  x: 21,
  y: LOUNGE_ROW,
  w: 1,
  h: 1,
  facing: 'down'
}
/** Two-seat sofa, its back towards the viewer; walkable like chairs (its tiles are the seats). */
export const LOUNGE_SOFA: Furniture = {
  kind: 'sofa',
  x: 23,
  y: LOUNGE_ROW,
  w: 2,
  h: 1,
  facing: 'up'
}

export const LOUNGE_FURNITURE: readonly Furniture[] = [LOUNGE_COUNTER, LOUNGE_COOLER, LOUNGE_SOFA]

/**
 * World px a character seated on the sofa (sitUp) is drawn lower than on a chair: sunk into the
 * cushions, head and shoulders above the backrest. It also keeps the frame (top at world y 232)
 * clear of the lower clusters' nameplates, whose box ends at y 232 at scale 1 / dpr 2 (US-002
 * QA F1, US-004 m15).
 */
export const SOFA_SIT_DY = 6

/**
 * Lounge spots in a fixed order (index = the `spot` of a `{ kind: 'place', place: 'LOUNGE' }`
 * walk target): coffee ×2 either side of the counter, cooler ×1 left of it, sofa ×2 on its seats.
 */
export const LOUNGE_SPOTS: readonly LoungeSpot[] = [
  {
    kind: 'LOUNGE',
    use: 'coffee',
    tile: { x: LOUNGE_COUNTER.x - 1, y: LOUNGE_ROW },
    facing: 'right'
  },
  {
    kind: 'LOUNGE',
    use: 'coffee',
    tile: { x: LOUNGE_COUNTER.x + LOUNGE_COUNTER.w, y: LOUNGE_ROW },
    facing: 'left'
  },
  {
    kind: 'LOUNGE',
    use: 'cooler',
    tile: { x: LOUNGE_COOLER.x - 1, y: LOUNGE_ROW },
    facing: 'right'
  },
  { kind: 'LOUNGE', use: 'sofa', tile: { x: LOUNGE_SOFA.x, y: LOUNGE_ROW }, facing: 'up' },
  { kind: 'LOUNGE', use: 'sofa', tile: { x: LOUNGE_SOFA.x + 1, y: LOUNGE_ROW }, facing: 'up' }
]

export const CLUSTERS: readonly Cluster[] = built.clusters

/** Decorative plants (blocking). Kept clear of the door, the aisles and the places. */
export const PLANTS: readonly Furniture[] = [
  { kind: 'plant', x: 1, y: 2, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 28, y: 2, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 28, y: 15, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 14, y: 15, w: 1, h: 1, facing: 'down' },
  { kind: 'plant', x: 15, y: 15, w: 1, h: 1, facing: 'down' }
]

export const FURNITURE: readonly Furniture[] = [
  BOOKSHELF,
  RACK,
  ...built.furniture,
  ...PLANTS,
  ...LOUNGE_FURNITURE
]

/** Kinds of furniture a character can stand or sit on (the rest blocks). */
export const SEATING_KINDS: ReadonlySet<FurnitureKind> = new Set(['chair', 'sofa'])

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
  })),
  ...LOUNGE_SPOTS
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
    // Chairs (and the sofa) are walkable: a seated character stands on its chair tile.
    if (SEATING_KINDS.has(item.kind)) continue
    for (let y = item.y; y < item.y + item.h; y++) {
      for (let x = item.x; x < item.x + item.w; x++) grid[y * COLS + x] = 0
    }
  }
  return grid
}

/**
 * Row-major walkability grid (1 = walkable). Walls, desks, shelves, racks, plants and the lounge
 * counter / cooler block.
 */
export const WALKABLE: Readonly<Uint8Array> = buildWalkable()

export function isWalkable(x: number, y: number): boolean {
  return inBounds(x, y) && WALKABLE[y * COLS + x] === 1
}

export function allSeats(): Seat[] {
  return CLUSTERS.flatMap((cluster) => cluster.seats)
}
