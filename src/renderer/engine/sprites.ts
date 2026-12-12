// Code-defined pixel art (ADR-003: no image files). Pure: no DOM.
// Small props are hand-drawn character maps over one shared palette; repetitive surfaces
// (floor, walls, shelves, racks) are generated deterministically in code.
import { HIGHLIGHT, HIGHLIGHT_LIGHT } from './palette'

/** Shared palette: one character per colour. '.' is transparent. */
export const PALETTE: Readonly<Record<string, string>> = {
  k: '#1a1424', // outline
  K: '#2a2036', // deep shadow
  w: '#5c3427', // dark wood
  W: '#8f563b', // wood
  o: '#b8794e', // light wood
  d: '#d9a066', // desk top
  D: '#eec39a', // desk highlight
  g: '#3a3f55', // dark plastic / metal
  G: '#596080', // plastic / metal
  h: '#8b93b5', // light metal
  H: '#cbd2ea', // highlight / paper
  s: '#1d2b53', // screen (off)
  S: '#2b3a6e', // screen (off, light) / code background
  c: '#5fcde4', // screen glow / glass
  C: '#cbf6ff', // bright glow
  n: '#2f3157', // chair dark
  N: '#454a7d', // chair
  m: '#636aa8', // chair light
  l: '#2f6b4f', // leaf dark
  L: '#37946e', // leaf
  v: '#6abe30', // leaf light
  p: '#a5472b', // pot
  P: '#df7126', // pot light
  r: '#ac3232', // red
  R: '#d95763', // rose
  y: '#fbf236', // yellow
  b: '#5b6ee1', // blue
  u: '#76428a', // purple
  U: '#9a5fb0', // light purple
  e: '#99e550', // LED green
  t: '#45283c', // dark plum
  q: '#f2f0ea', // whiteboard surface (tenx-board)
  // 10x role tags (tenx-board US-004): white letters on one dark hue per role (engine/roles.ts).
  '0': '#ffffff', // tag text
  '1': '#2f55c8', // SDE: blue
  '2': '#2e7d32', // DBA: green
  '3': '#7a3aa8', // QA: purple
  '4': '#b02a6e', // E2E: magenta
  '5': '#b3261e', // SEC: red
  '6': '#0b6e85', // SRE: cyan
  a: HIGHLIGHT, // reserved attention colour (approval marker only)
  A: HIGHLIGHT_LIGHT // its pulse frame
}

export const TRANSPARENT = '.'

/** A pixel map: `rows[y][x]` is a palette key or '.' (transparent). */
export interface Sprite {
  readonly w: number
  readonly h: number
  readonly rows: readonly string[]
}

export function sprite(rows: string[]): Sprite {
  const w = rows[0]?.length ?? 0
  for (const row of rows) {
    if (row.length !== w) throw new Error(`sprite row width ${row.length} !== ${w}: "${row}"`)
    for (const ch of row) {
      if (ch !== TRANSPARENT && !(ch in PALETTE)) throw new Error(`unknown palette key "${ch}"`)
    }
  }
  return { w, h: rows.length, rows }
}

/**
 * Approval marker (glanceability US-001): a `!` drawn above a blocked character's head, in the
 * reserved highlight colour. Two frames alternate every 250 ms (2 Hz pulse): the second one is
 * lighter (and drawn 1 px higher, see engine/cues.ts), so the marker never vanishes but always
 * moves.
 */
function marker(fill: string): Sprite {
  return sprite(
    ['.kkk.', 'k###k', 'k###k', 'k###k', '.k#k.', '.kkk.', '.....', '.kkk.', '.k#k.', '.kkk.'].map(
      (row) => row.replaceAll('#', fill)
    )
  )
}

export const MARKER_FRAMES: readonly [Sprite, Sprite] = [marker('a'), marker('A')]

/** Monitor seen from the front; `screen` is 5 rows of 8 palette keys. */
function monitorFront(screen: string[]): Sprite {
  return sprite([
    '................',
    '................',
    '..kkkkkkkkkkkk..',
    '..kgggggggggGk..',
    ...screen.map((row) => `..kg${row}gk..`),
    '..kggggggggggk..',
    '..kkkkkkkkkkkk..',
    '......kGGk......',
    '......kggk......',
    '....kkGGGGkk....',
    '....kggggggk....',
    '................'
  ])
}

export const PC_FRONT_OFF = monitorFront([
  'sssssssS',
  'sssssssS',
  'ssssssss',
  'ssssssss',
  'ssssssss'
])

export const PC_FRONT_ON = monitorFront([
  'cccSyySS',
  'ScccccSS',
  'SSyyScSS',
  'SccScccS',
  'SSSSSSSS'
])

export const PC_BACK = sprite([
  '................',
  '................',
  '..kkkkkkkkkkkk..',
  '..kGGGGGGGGGGk..',
  '..kGhhhhhhhhGk..',
  '..kGGGGGGGGGGk..',
  '..kGGGGggGGGGk..',
  '..kGGGGGGGGGGk..',
  '..kggggggggggk..',
  '..kggggggggggk..',
  '..kkkkkkkkkkkk..',
  '......kGGk......',
  '......kggk......',
  '....kkGGGGkk....',
  '....kggggggk....',
  '................'
])

/**
 * Monitor back of a PC that is on (US-003): a power LED and the screen's glow spilling past the
 * casing's sides.
 */
export const PC_BACK_ON = sprite(
  PC_BACK.rows.map((row, y) => {
    let lit = y >= 3 && y <= 9 ? `.c${row.slice(2, 14)}c.` : row
    if (y === 9) lit = `${lit.slice(0, 11)}e${lit.slice(12)}`
    return lit
  })
)

export const KEYBOARD = sprite(['kkkkkkkkkk', 'khHhHhHhHk', 'kkkkkkkkkk'])

/**
 * Typing spark (office-life US-006), one frame per step of its life: a 2 × 2 glint as it leaves
 * the keyboard, a single pixel once it has risen. Light colours: drawn untinted at night.
 */
export const SPARK_FRAMES: readonly Sprite[] = [sprite(['CC', 'Cc']), sprite(['C'])]

export const PAPERS = sprite(['kkkkkkk.', 'kHHHHHkk', 'khhhhHHk', 'kHHHHHHk', 'kkkkkkkk'])

export const MUG = sprite(['kkkk.', 'kHHkk', 'kRRkk', 'kRRk.', 'kkkk.'])

/**
 * Chat symbols (office-life US-004 T2): tiny hand-made pixel maps drawn in a chat bubble at the
 * world's integer scale (crisp at every scale / DPR, no font or emoji involved). Keyed by the
 * `CHAT_SYMBOLS` ids in bubbles.ts; nothing else can be drawn in a chat bubble. All 7 rows tall,
 * so every chat bubble has the same height.
 */
export const CHAT_SPRITES: Readonly<Record<string, Sprite>> = {
  // "…": three 2 × 2 dots.
  '…': sprite(['........', '........', '........', 'gg.gg.gg', 'gg.gg.gg', '........', '........']),
  // Coffee cup: steam, dark coffee under the rim, a white mug with a round handle.
  '☕': sprite([
    '..h..h..',
    '.h..h...',
    'kkkkkk..',
    'kwwwwkk.',
    'kHHHHk.k',
    'kHHHHkk.',
    '.kkkk...'
  ]),
  // Music note (a quaver): stem, flag and a filled head.
  '♪': sprite(['...uu..', '...u.u.', '...u..u', '...u...', '.uuu...', 'uuuu...', '.uu....'])
}

/** Office chair whose occupant faces down (backrest at the top). */
export const CHAIR_DOWN = sprite([
  '................',
  '....kkkkkkkk....',
  '....kNmmmmNk....',
  '....kNNNNNNk....',
  '....kNNNNNNk....',
  '....knnnnnnk....',
  '...kkkkkkkkkk...',
  '...kNmmmmmmNk...',
  '...kNNNNNNNNk...',
  '...knnnnnnnnk...',
  '...kkkkkkkkkk...',
  '.......kk.......',
  '.....kkggkk.....',
  '....kg.kk.gk....',
  '....kk....kk....',
  '................'
])

/** Office chair whose occupant faces up (backrest towards the viewer). */
export const CHAIR_UP = sprite([
  '................',
  '................',
  '...kkkkkkkkkk...',
  '...kNmmmmmmNk...',
  '...kNNNNNNNNk...',
  '...knnnnnnnnk...',
  '...kkkkkkkkkk...',
  '....kkkkkkkk....',
  '....kNmmmmNk....',
  '....kNNNNNNk....',
  '....kNNNNNNk....',
  '....knnnnnnk....',
  '....kkkkkkkk....',
  '.....kg..gk.....',
  '....kk....kk....',
  '................'
])

/**
 * Only the backrest of CHAIR_UP (its lower rows, nearest the viewer). Drawn again over a
 * character seated on that chair so the backrest hides their lower back.
 */
export const CHAIR_UP_BACK = sprite(
  CHAIR_UP.rows.map((row, y) => (y < 7 ? '.'.repeat(row.length) : row))
)

/** Potted plant, 16 × 22; the pot stands on the bottom of its tile, leaves rise into the tile above. */
export const PLANT = sprite([
  '................',
  '......kk........',
  '.....kvLk..kk...',
  '..kk.kLLk.kvvk..',
  '.kvLk.kLk.kLLk..',
  '.kLLLkkLkkLLk...',
  '..kLLLkLkLLlk...',
  '...klLLLLLlk.kk.',
  '.kk.klLLLlk.kvLk',
  'kvLkkklLlkkkLLlk',
  'kLLLLkklLkLLLlk.',
  '.klLLLklLLLllk..',
  '..kllLLlLLlkk...',
  '...kklllllk.....',
  '......klk.......',
  '....kkkkkkkk....',
  '....kPPPPPPk....',
  '....kpPPPPpk....',
  '.....kppppk.....',
  '.....kppppk.....',
  '.....kppppk.....',
  '......kkkk......'
])

/** Window on the back wall, 32 × 18. */
export const WINDOW = sprite([
  'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk',
  'khhhhhhhhhhhhhhhhhhhhhhhhhhhhhhk',
  'khkkkkkkkkkkkkkhkkkkkkkkkkkkkkhk',
  'khkbbbbbCbbbbbkhkbbbbbbbCbbbbkhk',
  'khkbbbbCbbbbbbkhkbbbbbbCbbbbbkhk',
  'khkbbbCbbbbbbbkhkbbbbbCbbbbbbkhk',
  'khkbbCbbbbbbbbkhkbbbbCbbbbbbbkhk',
  'khkbbbbbbbbbbbkhkbbbbbbbbbbbbkhk',
  'khkkkkkkkkkkkkkhkkkkkkkkkkkkkkhk',
  'khkccccccCccckkhkcccccccCccckkhk',
  'khkcccccCccccckhkccccccCcccccshk',
  'khkccccCcccccckhkcccccCccccccshk',
  'khkcccccccccccshkcccccccccccsshk',
  'khkkkkkkkkkkkkkhkkkkkkkkkkkkkkhk',
  'khhhhhhhhhhhhhhhhhhhhhhhhhhhhhhk',
  'kHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHk',
  'khhhhhhhhhhhhhhhhhhhhhhhhhhhhhhk',
  'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk'
])

/** Wall clock, 10 × 10. */
export const CLOCK = sprite([
  '...kkkk...',
  '.kkHHHHkk.',
  '.kHHHkHHk.',
  'kHHHHkHHHk',
  'kHHHHkHHHk',
  'kHHHHHkkHk',
  'kHHHHHHHHk',
  '.kHHHHHHk.',
  '.kkHHHHkk.',
  '...kkkk...'
])

/** Whiteboard on the back wall (tenx-board US-001), 128 × 26 px. */
export const WHITEBOARD_W = 128
export const WHITEBOARD_H = 26
/** Writing area inside the frame where the rows go: sprite y 3 … 19 (17 px). */
export const WHITEBOARD_ROWS_Y = 3
export const WHITEBOARD_ROWS_H = 17
/** Phase chip: 4 × 4 px block at sprite x 5 in each row (text starts at x 11). */
export const WHITEBOARD_CHIP_X = 5
export const WHITEBOARD_CHIP = 4
export const WHITEBOARD_TEXT_X = 11

/** Top (fractional sprite px) and height of row `index` of `count` rows on the whiteboard. */
export function whiteboardRow(index: number, count: number): { y: number; h: number } {
  const h = WHITEBOARD_ROWS_H / Math.max(1, count)
  return { y: WHITEBOARD_ROWS_Y + index * h, h }
}

/**
 * The whiteboard: aluminium frame, white surface and a marker tray below, with a phase chip per
 * row (`chips[i]`: palette key of row i's chip, or undefined for a row without one). No chips →
 * the blank board painted into the room.
 */
export function whiteboard(chips: readonly (string | undefined)[] = []): Sprite {
  const w = WHITEBOARD_W
  const grid: string[][] = Array.from({ length: WHITEBOARD_H }, () => Array<string>(w).fill('.'))
  const set = (x: number, y: number, key: string): void => {
    if (x >= 0 && y >= 0 && x < w && y < WHITEBOARD_H) grid[y][x] = key
  }
  const fill = (x: number, y: number, fw: number, fh: number, key: string): void => {
    for (let py = y; py < y + fh; py++) for (let px = x; px < x + fw; px++) set(px, py, key)
  }
  // Frame: outline, light top edge, metal sides and bottom; rounded outer corners.
  fill(0, 0, w, 23, 'k')
  fill(1, 1, w - 2, 21, 'h')
  fill(1, 1, w - 2, 1, 'H')
  fill(1, 21, w - 2, 1, 'G')
  fill(2, 2, w - 4, 19, 'q')
  // A faint shadow under the top frame edge.
  fill(2, 2, w - 4, 1, 'H')
  for (const [x, y] of [
    [0, 0],
    [w - 1, 0],
    [0, 22],
    [w - 1, 22]
  ] as const) {
    set(x, y, '.')
  }
  // Marker tray: a ledge with a red and a blue marker on it.
  fill(8, 23, w - 16, 3, 'k')
  fill(9, 23, w - 18, 2, 'G')
  fill(9, 23, w - 18, 1, 'h')
  fill(14, 23, 6, 1, 'r')
  fill(22, 23, 6, 1, 'b')
  fill(19, 23, 1, 1, 'k')
  fill(27, 23, 1, 1, 'k')
  chips.forEach((key, i) => {
    if (!key) return
    const row = whiteboardRow(i, chips.length)
    const y = Math.round(row.y + (row.h - WHITEBOARD_CHIP) / 2)
    fill(WHITEBOARD_CHIP_X, y, WHITEBOARD_CHIP, WHITEBOARD_CHIP, key)
  })
  return sprite(grid.map((row) => row.join('')))
}

/** The blank whiteboard (no rows), painted into the static room. */
export const WHITEBOARD_BLANK = whiteboard()

/**
 * 3 × 5 pixel font for the 10x role tags (tenx-board US-004): only the letters the tags use
 * (SDE, DBA, QA, E2E, SEC, SRE). '#' = ink.
 */
export const TAG_GLYPHS: Readonly<Record<string, readonly string[]>> = {
  S: ['###', '#..', '###', '..#', '###'],
  D: ['##.', '#.#', '#.#', '#.#', '##.'],
  E: ['###', '#..', '##.', '#..', '###'],
  B: ['##.', '#.#', '##.', '#.#', '##.'],
  A: ['.#.', '#.#', '###', '#.#', '#.#'],
  Q: ['.#.', '#.#', '#.#', '#.#', '.##'],
  C: ['.##', '#..', '#..', '#..', '.##'],
  R: ['##.', '#.#', '##.', '#.#', '#.#'],
  '2': ['##.', '..#', '.#.', '#..', '###']
}
export const TAG_GLYPH_W = 3
export const TAG_GLYPH_H = 5

/**
 * A role tag pill: `text` in white 3 × 5 letters (1 px apart) on a `fill`-coloured box with a
 * 1 px margin and transparent corners. Height 7; width 4 × letters + 1 (13 for three letters).
 * Letters without a glyph are left blank.
 */
export function tagPill(text: string, fill: string): Sprite {
  const w = text.length * (TAG_GLYPH_W + 1) + 1
  const h = TAG_GLYPH_H + 2
  const grid: string[][] = Array.from({ length: h }, () => Array<string>(w).fill(fill))
  for (const [x, y] of [
    [0, 0],
    [w - 1, 0],
    [0, h - 1],
    [w - 1, h - 1]
  ] as const) {
    grid[y][x] = '.'
  }
  ;[...text].forEach((ch, i) => {
    const glyph = TAG_GLYPHS[ch]
    if (!glyph) return
    glyph.forEach((row, gy) => {
      for (let gx = 0; gx < TAG_GLYPH_W; gx++) {
        if (row[gx] === '#') grid[1 + gy][1 + i * (TAG_GLYPH_W + 1) + gx] = '0'
      }
    })
  })
  return sprite(grid.map((row) => row.join('')))
}

/** Deterministic pseudo-random sequence (LCG) so generated art is stable across runs. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const BOOK_COLOURS = ['r', 'R', 'b', 'v', 'y', 'P', 'u', 'U', 'L', 'c', 'H']

/** Bookshelf against the back wall, `w` px wide × 32 px: three shelves of varied books. */
export function bookshelf(w: number, seed = 7): Sprite {
  const random = seededRandom(seed)
  const grid: string[][] = Array.from({ length: 32 }, () => Array<string>(w).fill('w'))
  const set = (x: number, y: number, key: string): void => {
    if (x >= 0 && y >= 0 && x < w && y < 32) grid[y][x] = key
  }
  // Inner back panel is darker; boards at the bottom of each compartment.
  for (let y = 3; y < 30; y++) for (let x = 3; x < w - 3; x++) set(x, y, 'K')
  const boards = [11, 20, 29]
  let top = 3
  for (const board of boards) {
    let x = 3
    while (x < w - 4) {
      const width = 2 + Math.floor(random() * 3)
      const height = Math.min(board - top, 5 + Math.floor(random() * 4))
      if (random() < 0.12) {
        x += width // a gap on the shelf
        continue
      }
      const colour = BOOK_COLOURS[Math.floor(random() * BOOK_COLOURS.length)]
      for (let bx = x; bx < Math.min(x + width, w - 3); bx++) {
        for (let by = board - height; by < board; by++) {
          const edge = bx === x || by === board - height
          set(bx, by, edge ? 'k' : colour)
        }
        // A band near the top of the spine.
        if (height > 5 && bx !== x) set(bx, board - height + 2, 'H')
      }
      x += width
    }
    for (let x = 1; x < w - 1; x++) {
      set(x, board, 'o')
      set(x, board + 1, 'W')
    }
    top = board + 2
  }
  // Frame: top cap, sides, outline.
  for (let x = 0; x < w; x++) {
    set(x, 0, 'k')
    set(x, 1, 'o')
    set(x, 2, 'W')
    set(x, 31, 'k')
  }
  for (let y = 0; y < 32; y++) {
    set(0, y, 'k')
    set(w - 1, y, 'k')
    if (y > 0 && y < 31) {
      set(1, y, 'o')
      set(2, y, 'W')
      set(w - 3, y, 'W')
      set(w - 2, y, 'w')
    }
  }
  return sprite(grid.map((row) => row.join('')))
}

const LED_COLOURS = ['e', 'e', 'e', 'y', 'c', 'r']

/** One server-rack cabinet, 16 × 32, with bays of blinkenlights. */
export function rackCabinet(seed: number): Sprite {
  const random = seededRandom(seed)
  const grid: string[][] = Array.from({ length: 32 }, () => Array<string>(16).fill('g'))
  const set = (x: number, y: number, key: string): void => {
    if (x >= 0 && y >= 0 && x < 16 && y < 32) grid[y][x] = key
  }
  for (let x = 0; x < 16; x++) {
    set(x, 0, 'k')
    set(x, 1, 'h')
    set(x, 2, 'G')
    set(x, 30, 'K')
    set(x, 31, 'k')
  }
  for (let bay = 0; bay < 8; bay++) {
    const y = 4 + bay * 3
    for (let x = 2; x < 14; x++) {
      set(x, y, 'G')
      set(x, y + 1, x % 2 === 0 && x > 7 ? 'K' : 'g')
      set(x, y + 2, 'K')
    }
    set(3, y + 1, LED_COLOURS[Math.floor(random() * LED_COLOURS.length)])
    if (random() < 0.7) set(5, y + 1, LED_COLOURS[Math.floor(random() * LED_COLOURS.length)])
  }
  for (let y = 0; y < 32; y++) {
    set(0, y, 'k')
    set(15, y, 'k')
    if (y > 0 && y < 30) {
      set(1, y, 'G')
      set(14, y, 'K')
    }
  }
  return sprite(grid.map((row) => row.join('')))
}

/** Raw colours of the generated surfaces that are not palette sprites. */
export const SURFACE = {
  floor: { base: '#9a6a44', light: '#a7764d', dark: '#8a5d3c', seam: '#6e4730' },
  wall: {
    cap: '#2b2b3f',
    capEdge: '#4a4a66',
    paper: '#56648a',
    paperStripe: '#5d6c93',
    highlight: '#8291b4',
    wainscot: '#3f4a66',
    panelLine: '#333c55',
    panelLight: '#4c5878',
    baseboard: '#262636'
  },
  outside: '#141018',
  mat: { base: '#76428a', edge: '#45283c', stripe: '#9a5fb0' }
} as const

/** Floor plank tile (16 × 16) as raw colours; `variant` staggers the plank joints. */
export function floorTile(variant: number): string[][] {
  const { base, light, dark, seam } = SURFACE.floor
  const random = seededRandom(101 + variant * 31)
  const tile: string[][] = []
  for (let y = 0; y < 16; y++) {
    const plank = Math.floor(y / 4)
    const joint = (plank * 5 + variant * 7 + 3) % 16
    const row: string[] = []
    for (let x = 0; x < 16; x++) {
      if (y % 4 === 3) row.push(seam)
      else if (x === joint) row.push(dark)
      else if (y % 4 === 0) row.push(light)
      else row.push(random() < 0.04 ? dark : base)
    }
    tile.push(row)
  }
  return tile
}

// --- Lounge corner (office-life US-002) ------------------------------------------------------

type Fill = (x: number, y: number, w: number, h: number, key: string) => void

/** A transparent `w` × `h` grid with a rect fill, turned into a Sprite (props built from blocks). */
function blocks(w: number, h: number, paint: (fill: Fill) => void): Sprite {
  const grid: string[][] = Array.from({ length: h }, () => Array<string>(w).fill(TRANSPARENT))
  paint((x, y, fw, fh, key) => {
    for (let py = Math.max(0, y); py < Math.min(h, y + fh); py++) {
      for (let px = Math.max(0, x); px < Math.min(w, x + fw); px++) grid[py][px] = key
    }
  })
  return sprite(grid.map((row) => row.join('')))
}

/** Outlined box: `key` inside a 1 px 'k' outline. */
function box(fill: Fill, x: number, y: number, w: number, h: number, key: string): void {
  fill(x, y, w, h, 'k')
  fill(x + 1, y + 1, w - 2, h - 2, key)
}

/**
 * Coffee counter, 32 × 22 (2 tiles): a wooden cabinet with an espresso machine and two mugs on
 * top. Its base stands on the bottom of its tile; the machine rises into the tile above.
 */
export const COFFEE_COUNTER = blocks(32, 22, (fill) => {
  // Cabinet: top surface, front face with two doors, outline.
  box(fill, 0, 9, 32, 13, 'W')
  fill(1, 10, 30, 1, 'D')
  fill(1, 11, 30, 1, 'd')
  fill(1, 12, 30, 1, 'o')
  fill(1, 20, 30, 1, 'w')
  fill(15, 13, 2, 7, 'w')
  fill(12, 15, 2, 1, 'h')
  fill(18, 15, 2, 1, 'h')
  // Espresso machine: body, control strip with LEDs, dark recess with a nozzle and a cup.
  box(fill, 3, 0, 12, 11, 'g')
  fill(4, 1, 10, 1, 'G')
  fill(5, 2, 8, 2, 'K')
  fill(6, 2, 1, 1, 'e')
  fill(8, 2, 1, 1, 'r')
  fill(6, 5, 6, 5, 'K')
  fill(8, 5, 2, 1, 'h')
  box(fill, 7, 7, 4, 3, 'H')
  // Two mugs on the counter.
  box(fill, 19, 5, 4, 5, 'H')
  fill(20, 7, 2, 2, 'R')
  fill(23, 6, 1, 2, 'k')
  box(fill, 25, 6, 4, 4, 'H')
  fill(26, 7, 2, 2, 'b')
})

/** Water cooler, 16 × 26: an upturned blue bottle on a white dispenser with two taps. */
export const WATER_COOLER = blocks(16, 26, (fill) => {
  // Bottle (upside down): body, shoulder, neck into the dispenser.
  box(fill, 4, 0, 8, 9, 'c')
  fill(5, 1, 1, 7, 'C')
  fill(5, 3, 6, 1, 'b')
  fill(6, 9, 4, 2, 'k')
  fill(7, 9, 2, 2, 'c')
  // Dispenser body with shaded sides, taps (hot, cold) and a drip tray; dark base.
  box(fill, 2, 10, 12, 16, 'H')
  fill(3, 11, 10, 1, 'h')
  fill(3, 12, 1, 12, 'h')
  fill(12, 12, 1, 12, 'h')
  fill(5, 14, 2, 2, 'r')
  fill(9, 14, 2, 2, 'b')
  fill(4, 17, 8, 1, 'g')
  fill(3, 23, 10, 2, 'g')
})

/**
 * Two-seat sofa against the bottom wall, 32 × 20, seen from behind: armrests, two seat cushions,
 * then the backrest nearest the viewer (rows 10+, see SOFA_BACK).
 */
export const SOFA = blocks(32, 20, (fill) => {
  // Armrests.
  box(fill, 0, 0, 5, 12, 'r')
  box(fill, 27, 0, 5, 12, 'r')
  fill(1, 1, 3, 1, 'R')
  fill(28, 1, 3, 1, 'R')
  // Seat cushions.
  box(fill, 4, 2, 12, 9, 'r')
  box(fill, 16, 2, 12, 9, 'r')
  fill(5, 3, 10, 1, 'R')
  fill(17, 3, 10, 1, 'R')
  fill(5, 9, 10, 1, 't')
  fill(17, 9, 10, 1, 't')
  // Backrest: lit top edge, buttoned back, shadow at the floor.
  box(fill, 0, 10, 32, 10, 'r')
  fill(1, 11, 30, 1, 'R')
  fill(1, 18, 30, 1, 't')
  for (const bx of [8, 16, 24]) fill(bx, 14, 1, 1, 't')
})

/** First row of SOFA that belongs to the backrest. */
export const SOFA_BACK_ROW = 10

/**
 * Only the backrest of SOFA. Drawn again over a character on the sofa so the backrest hides
 * their lower body (same idea as CHAIR_UP_BACK).
 */
export const SOFA_BACK = sprite(
  SOFA.rows.map((row, y) => (y < SOFA_BACK_ROW ? TRANSPARENT.repeat(row.length) : row))
)
