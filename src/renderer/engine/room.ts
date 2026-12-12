// Paints the static room into an RGBA pixel buffer (pure: no DOM). render/world.ts uploads the
// result to an offscreen canvas once; nothing here runs per frame.
import {
  BOOKSHELF,
  BOTTOM_WALL_ROW,
  CLUSTERS,
  COLS,
  DOOR,
  LOUNGE_COOLER,
  LOUNGE_COUNTER,
  LOUNGE_SOFA,
  PLANTS,
  RACK,
  ROWS,
  TILE,
  TOP_WALL_ROWS,
  WALL_CLOCK,
  WALL_WINDOW_XS,
  WALL_WINDOW_Y,
  WHITEBOARD_RECT,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  isWall,
  type Rect
} from './layout'
import {
  CHAIR_DOWN,
  CHAIR_UP,
  CLOCK,
  COFFEE_COUNTER,
  KEYBOARD,
  MUG,
  PALETTE,
  PAPERS,
  PC_BACK,
  PC_FRONT_OFF,
  PLANT,
  SOFA,
  SURFACE,
  WATER_COOLER,
  WHITEBOARD_BLANK,
  WINDOW,
  bookshelf,
  floorTile,
  rackCabinet,
  type Sprite
} from './sprites'

export interface PixelBuffer {
  readonly width: number
  readonly height: number
  /** RGBA, row-major (same layout as ImageData.data). */
  readonly data: Uint8ClampedArray<ArrayBuffer>
}

export function createBuffer(width: number, height: number): PixelBuffer {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) }
}

const rgbCache = new Map<string, [number, number, number]>()

export function hexToRgb(hex: string): [number, number, number] {
  let rgb = rgbCache.get(hex)
  if (!rgb) {
    const value = Number.parseInt(hex.slice(1), 16)
    rgb = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
    rgbCache.set(hex, rgb)
  }
  return rgb
}

export function setPixel(buffer: PixelBuffer, x: number, y: number, hex: string): void {
  if (x < 0 || y < 0 || x >= buffer.width || y >= buffer.height) return
  const [r, g, b] = hexToRgb(hex)
  const i = (y * buffer.width + x) * 4
  buffer.data[i] = r
  buffer.data[i + 1] = g
  buffer.data[i + 2] = b
  buffer.data[i + 3] = 255
}

export function fillRect(
  buffer: PixelBuffer,
  x: number,
  y: number,
  w: number,
  h: number,
  hex: string
): void {
  for (let py = y; py < y + h; py++)
    for (let px = x; px < x + w; px++) setPixel(buffer, px, py, hex)
}

/** Draws a palette sprite with its top-left at (x, y); '.' pixels are skipped. */
export function blit(buffer: PixelBuffer, image: Sprite, x: number, y: number): void {
  for (let sy = 0; sy < image.h; sy++) {
    const row = image.rows[sy]
    for (let sx = 0; sx < image.w; sx++) {
      const key = row[sx]
      if (key !== '.') setPixel(buffer, x + sx, y + sy, PALETTE[key])
    }
  }
}

/**
 * A 1 px ring around the opaque pixels of `src` (4-neighbourhood) in `hex`, as a buffer 2 px
 * wider and taller than `src` (draw it at the source position − 1). The source pixels themselves
 * stay transparent, so the ring never covers the sprite (glanceability US-005 selection outline).
 */
export function outlineBuffer(src: PixelBuffer, hex: string): PixelBuffer {
  const out = createBuffer(src.width + 2, src.height + 2)
  const opaque = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < src.width && y < src.height && src.data[(y * src.width + x) * 4 + 3] > 0
  for (let y = -1; y <= src.height; y++) {
    for (let x = -1; x <= src.width; x++) {
      if (opaque(x, y)) continue
      if (opaque(x - 1, y) || opaque(x + 1, y) || opaque(x, y - 1) || opaque(x, y + 1)) {
        setPixel(out, x + 1, y + 1, hex)
      }
    }
  }
  return out
}

/** Darkens a rect (soft drop shadows). `factor` 0..1 is the fraction of brightness kept. */
export function shade(
  buffer: PixelBuffer,
  x: number,
  y: number,
  w: number,
  h: number,
  factor: number
): void {
  for (let py = Math.max(0, y); py < Math.min(buffer.height, y + h); py++) {
    for (let px = Math.max(0, x); px < Math.min(buffer.width, x + w); px++) {
      const i = (py * buffer.width + px) * 4
      buffer.data[i] = buffer.data[i] * factor
      buffer.data[i + 1] = buffer.data[i + 1] * factor
      buffer.data[i + 2] = buffer.data[i + 2] * factor
    }
  }
}

function paintFloor(buffer: PixelBuffer): void {
  const variants = [0, 1, 2].map(floorTile)
  for (let ty = 0; ty < ROWS; ty++) {
    for (let tx = 0; tx < COLS; tx++) {
      if (isWall(tx, ty)) continue
      const tile = variants[(tx * 7 + ty * 13) % variants.length]
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) setPixel(buffer, tx * TILE + x, ty * TILE + y, tile[y][x])
      }
    }
  }
}

function paintWalls(buffer: PixelBuffer): void {
  const wall = SURFACE.wall
  // Back wall: cap, wallpaper, chair rail, wainscot panels, baseboard (32 px tall).
  for (let x = 0; x < WORLD_WIDTH; x++) {
    for (let y = 0; y < TOP_WALL_ROWS * TILE; y++) {
      let colour: string
      if (y < 4) colour = y === 3 ? wall.capEdge : wall.cap
      else if (y === 4) colour = wall.highlight
      else if (y < 20) colour = x % 4 < 2 ? wall.paper : wall.paperStripe
      else if (y === 20) colour = wall.highlight
      else if (y < 29) {
        if (x % 16 === 0) colour = wall.panelLine
        else if (x % 16 === 1 || y === 21) colour = wall.panelLight
        else colour = wall.wainscot
      } else colour = y === 31 ? '#1a1424' : wall.baseboard
      setPixel(buffer, x, y, colour)
    }
  }
  // Side and bottom walls are seen from above: a dark cap with a lit inner edge.
  const capRect = (x: number, y: number, w: number, h: number): void =>
    fillRect(buffer, x, y, w, h, wall.cap)
  capRect(0, TOP_WALL_ROWS * TILE, TILE, WORLD_HEIGHT - TOP_WALL_ROWS * TILE)
  capRect(WORLD_WIDTH - TILE, TOP_WALL_ROWS * TILE, TILE, WORLD_HEIGHT - TOP_WALL_ROWS * TILE)
  capRect(0, BOTTOM_WALL_ROW * TILE, WORLD_WIDTH, TILE)
  fillRect(buffer, TILE - 1, TOP_WALL_ROWS * TILE, 1, (ROWS - 3) * TILE, wall.capEdge)
  fillRect(buffer, WORLD_WIDTH - TILE, TOP_WALL_ROWS * TILE, 1, (ROWS - 3) * TILE, wall.capEdge)
  fillRect(buffer, TILE, BOTTOM_WALL_ROW * TILE, WORLD_WIDTH - 2 * TILE, 1, wall.capEdge)
  // Shadow the wall casts on the floor.
  shade(buffer, TILE, TOP_WALL_ROWS * TILE, WORLD_WIDTH - 2 * TILE, 3, 0.72)
  shade(buffer, TILE, TOP_WALL_ROWS * TILE + 3, WORLD_WIDTH - 2 * TILE, 2, 0.86)
  shade(buffer, TILE, TOP_WALL_ROWS * TILE, 2, (ROWS - 3) * TILE, 0.8)
}

function paintDoor(buffer: PixelBuffer): void {
  const x = DOOR.x * TILE
  const y = DOOR.y * TILE
  const w = DOOR.w * TILE
  // Doorway: dark outside beyond the threshold, a mat on the inside.
  fillRect(buffer, x, y, w, TILE, SURFACE.outside)
  fillRect(buffer, x, y, w, 2, '#6b4630')
  const mat = SURFACE.mat
  fillRect(buffer, x + 3, y - 7, w - 6, 7, mat.edge)
  fillRect(buffer, x + 4, y - 6, w - 8, 5, mat.base)
  for (let mx = x + 6; mx < x + w - 6; mx += 4) fillRect(buffer, mx, y - 5, 2, 3, mat.stripe)
  // Frame posts.
  fillRect(buffer, x - 2, y, 2, TILE, PALETTE.W)
  fillRect(buffer, x + w, y, 2, TILE, PALETTE.W)
  fillRect(buffer, x - 3, y, 1, TILE, PALETTE.k)
  fillRect(buffer, x + w + 2, y, 1, TILE, PALETTE.k)
}

/**
 * Windows, clock and the blank whiteboard (tenx-board US-001: the board is furniture, always on
 * the wall; rows and phase chips are drawn over it by the world renderer when a 10x project is
 * live).
 */
function paintWallDecor(buffer: PixelBuffer): void {
  for (const x of WALL_WINDOW_XS) blit(buffer, WINDOW, x, WALL_WINDOW_Y)
  blit(buffer, CLOCK, WALL_CLOCK.x, WALL_CLOCK.y)
  blit(buffer, WHITEBOARD_BLANK, WHITEBOARD_RECT.x, WHITEBOARD_RECT.y)
}

function paintBookshelfAndRack(buffer: PixelBuffer): void {
  blit(buffer, bookshelf(BOOKSHELF.w * TILE), BOOKSHELF.x * TILE, BOOKSHELF.y * TILE)
  shade(buffer, BOOKSHELF.x * TILE, TOP_WALL_ROWS * TILE, BOOKSHELF.w * TILE, 2, 0.7)
  for (let i = 0; i < RACK.w; i++) {
    blit(buffer, rackCabinet(11 + i * 17), (RACK.x + i) * TILE, RACK.y * TILE)
  }
  shade(buffer, RACK.x * TILE, TOP_WALL_ROWS * TILE, RACK.w * TILE, 2, 0.7)
}

/** One cluster's 4 desks drawn as a single table block with a low divider between the rows. */
function paintTable(buffer: PixelBuffer, x: number, y: number, w: number, h: number): void {
  // Drop shadow first (right and below).
  shade(buffer, x + 2, y + h, w, 3, 0.7)
  shade(buffer, x + w, y + 3, 2, h, 0.75)
  const front = 6
  fillRect(buffer, x, y, w, h, PALETTE.k)
  fillRect(buffer, x + 1, y + 1, w - 2, h - front - 1, PALETTE.d)
  fillRect(buffer, x + 1, y + 1, w - 2, 1, PALETTE.D)
  fillRect(buffer, x + 1, y + 1, 1, h - front - 1, PALETTE.D)
  // Desk joints.
  fillRect(buffer, x + w / 2, y + 1, 1, h - front - 1, PALETTE.o)
  // Front face and its lit edge.
  fillRect(buffer, x + 1, y + h - front, w - 2, front - 1, PALETTE.W)
  fillRect(buffer, x + 1, y + h - front, w - 2, 1, PALETTE.o)
  fillRect(buffer, x + 1, y + h - 2, w - 2, 1, PALETTE.w)
  // Divider panel between the facing desks.
  fillRect(buffer, x + 2, y + 14, w - 4, 3, PALETTE.k)
  fillRect(buffer, x + 3, y + 14, w - 6, 1, PALETTE.h)
  fillRect(buffer, x + 3, y + 15, w - 6, 1, PALETTE.G)
}

function paintClusters(buffer: PixelBuffer): void {
  for (const cluster of CLUSTERS) {
    const { rect, seats } = cluster
    const px = rect.x * TILE
    const tableY = (rect.y + 1) * TILE
    // Chairs north of the table go first (the table overlaps nothing of theirs).
    for (const seat of seats) {
      if (seat.facing === 'down') blit(buffer, CHAIR_DOWN, seat.tile.x * TILE, seat.tile.y * TILE)
    }
    paintTable(buffer, px, tableY, rect.w * TILE, 2 * TILE)
    for (const seat of seats) {
      const sx = seat.tile.x * TILE
      // The other half of each desk gets a bit of clutter, varied per cluster.
      const otherX = (seat.tile.x === seat.desk.x ? seat.desk.x + 1 : seat.desk.x) * TILE
      const clutter = (cluster.index + seat.index) % 3
      if (seat.facing === 'down') {
        blit(buffer, PC_BACK, sx, seat.desk.y * TILE - 3)
        if (clutter === 0) blit(buffer, MUG, otherX + 6, seat.desk.y * TILE + 4)
        else if (clutter === 1) blit(buffer, PAPERS, otherX + 4, seat.desk.y * TILE + 4)
      } else {
        if (clutter === 2) blit(buffer, MUG, otherX + 6, seat.desk.y * TILE + 1)
        else if (clutter === 0) blit(buffer, PAPERS, otherX + 4, seat.desk.y * TILE + 2)
        blit(buffer, PC_FRONT_OFF, sx, seat.desk.y * TILE - 10)
        blit(buffer, KEYBOARD, sx + 3, seat.desk.y * TILE + 6)
      }
    }
    for (const seat of seats) {
      if (seat.facing === 'up') blit(buffer, CHAIR_UP, seat.tile.x * TILE, seat.tile.y * TILE)
    }
  }
}

function paintPlants(buffer: PixelBuffer): void {
  for (const plant of PLANTS) {
    const x = plant.x * TILE
    const bottom = (plant.y + 1) * TILE
    shade(buffer, x + 4, bottom - 2, 9, 2, 0.7)
    blit(buffer, PLANT, x, bottom - PLANT.h - 1)
  }
}

/** World px top-left of a lounge sprite standing on the bottom of its furniture's tiles. */
export function loungeSpriteAt(item: Rect, image: Sprite): { x: number; y: number } {
  return { x: item.x * TILE, y: (item.y + item.h) * TILE - image.h }
}

/** Lounge corner (office-life US-002): coffee counter, water cooler and sofa, with soft shadows. */
function paintLounge(buffer: PixelBuffer): void {
  for (const [item, image] of [
    [LOUNGE_COUNTER, COFFEE_COUNTER],
    [LOUNGE_COOLER, WATER_COOLER],
    [LOUNGE_SOFA, SOFA]
  ] as const) {
    const at = loungeSpriteAt(item, image)
    shade(buffer, at.x + 2, at.y + image.h - 2, image.w, 2, 0.75)
    blit(buffer, image, at.x, at.y)
  }
}

/**
 * Only the floor tiles (walls left transparent), 480 × 272: where `paintRoom()` still equals
 * this, the pixel is bare floor (glanceability US-001 tints those around a waiting cluster).
 */
export function paintFloorOnly(): PixelBuffer {
  const buffer = createBuffer(WORLD_WIDTH, WORLD_HEIGHT)
  paintFloor(buffer)
  return buffer
}

/** The static room (floor, walls, door, furniture) as a 480 × 272 RGBA buffer. */
export function paintRoom(): PixelBuffer {
  const buffer = createBuffer(WORLD_WIDTH, WORLD_HEIGHT)
  paintFloor(buffer)
  paintWalls(buffer)
  paintWallDecor(buffer)
  paintDoor(buffer)
  paintBookshelfAndRack(buffer)
  paintClusters(buffer)
  paintPlants(buffer)
  paintLounge(buffer)
  return buffer
}
