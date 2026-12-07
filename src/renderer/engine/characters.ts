// Code-drawn character sprites (ADR-003: no image files; design §3). Pure: no DOM.
// Each pose is a 16 × 24 pixel map over symbolic keys; a session palette turns it into RGBA.
// Two idle frames per pose (the second bobs the head and shoulders down a pixel and blinks), plus
// two frames each for typing, reading, working and a raised hand (US-003), built as overlays.
// US-004: standing poses facing up (back view) and sideways (right; mirrored for left), and a
// 4-frame walk cycle (with or without a raised hand) for the three standing poses.
import type { CharacterPalette } from './palette'
import { createBuffer, setPixel, type PixelBuffer } from './room'

export const CHARACTER_WIDTH = 16
export const CHARACTER_HEIGHT = 24
export const IDLE_FRAMES = 2

/**
 * `sitDown`: on a north chair, facing the viewer (and the desk below). `sitUp`: on a south chair,
 * back to the viewer, facing the desk above. `standDown`: standing (overflow spots), facing down.
 * `standUp`: standing with the back to the viewer (walking up, working at the rack / bookshelf).
 * `standSide`: standing in profile facing right (walking sideways; drawn mirrored for left).
 */
export type Pose = 'sitDown' | 'sitUp' | 'standDown' | 'standUp' | 'standSide'
/** Poses at a seat or an overflow spot (where the desk animations are played). */
export const POSES: readonly Pose[] = ['sitDown', 'sitUp', 'standDown']
/** Standing poses a walking character uses, by direction (US-004). */
export const WALK_POSES: readonly Pose[] = ['standDown', 'standUp', 'standSide']
export const ALL_POSES: readonly Pose[] = ['sitDown', 'sitUp', 'standDown', 'standUp', 'standSide']

/**
 * Symbolic keys: k outline, e eyes, s/S skin (light/shade), h/H hair, t/T shirt, p/P pants,
 * b shoes, w/W paper (light/lines), g device, c/C screen glow, '.' transparent.
 *
 * Seated poses show no legs: at a north chair the body ends at the waist just above the monitor
 * back (which hides the rest), at a south chair the backrest covers the lower back. The top rows
 * stay free for a raised arm.
 */
const TEMPLATES: Record<Pose, readonly string[]> = {
  sitDown: [
    '................',
    '................',
    '................',
    '................',
    '................',
    '.....kkkkkk.....',
    '....khhhhhhk....',
    '...khhhhhhhhk...',
    '...khhhhhhhHk...',
    '...khssssssHk...',
    '...ksesssseSk...',
    '...kssssssSSk...',
    '....kSsssSSk....',
    '....kkTTTTkk....',
    '...ktttttttTk...',
    '..kttttttttTTk..',
    '..kttttttttTTk..',
    '..ktttttttTTTk..',
    '..ksktttttTkSk..',
    '...kppppppppk...',
    '................',
    '................',
    '................',
    '................'
  ],
  sitUp: [
    '................',
    '................',
    '................',
    '................',
    '................',
    '.....kkkkkk.....',
    '....khhhhhhk....',
    '...khhhhhhhhk...',
    '..kkhhhhhhhHkk..',
    '.kskhhhhhhHHksk.',
    '.kskHhhhhHHHksk.',
    '.ktkkHHHHHHkktk.',
    '.kttkSSSSSSkttk.',
    '.kTttttttttttTk.',
    '..kTttttttttTk..',
    '..kttttttttTTk..',
    '..kttttttttTTk..',
    '..kttttttttTTk..',
    '..kTtttttttTTk..',
    '..kTTTTTTTTTTk..',
    '..kppppppppppk..',
    '..kkkkkkkkkkkk..',
    '................',
    '................'
  ],
  standDown: [
    '................',
    '................',
    '................',
    '................',
    '.....kkkkkk.....',
    '....khhhhhhk....',
    '...khhhhhhhhk...',
    '...khhhhhhhHk...',
    '...khssssssHk...',
    '...ksesssseSk...',
    '...kssssssSSk...',
    '....kSsssSSk....',
    '....kkTTTTkk....',
    '...ktttttttTk...',
    '..kttttttttTTk..',
    '..kttttttttTTk..',
    '..ksttttttTTSk..',
    '...kkttttttkk...',
    '....kppppppk....',
    '....kpPkkpPk....',
    '....kpPkkpPk....',
    '....kbbkkbbk....',
    '....kkk..kkk....',
    '................'
  ],
  standUp: [
    '................',
    '................',
    '................',
    '................',
    '.....kkkkkk.....',
    '....khhhhhhk....',
    '...khhhhhhhhk...',
    '...khhhhhhhHk...',
    '...khhhhhhHHk...',
    '...kHhhhhHHHk...',
    '...kkHHHHHHkk...',
    '....kSSSSSSk....',
    '....kkTTTTkk....',
    '...ktttttttTk...',
    '..kttttttttTTk..',
    '..kttttttttTTk..',
    '..ksttttttTTSk..',
    '...kkttttttkk...',
    '....kppppppk....',
    '....kpPkkpPk....',
    '....kpPkkpPk....',
    '....kbbkkbbk....',
    '....kkk..kkk....',
    '................'
  ],
  standSide: [
    '................',
    '................',
    '................',
    '................',
    '.....kkkkkk.....',
    '....khhhhhhk....',
    '...khhhhhhhhk...',
    '...khhhhhhhsk...',
    '...khhhhsssssk..',
    '...khHhssssesk..',
    '...kHHssssssk...',
    '....kHSsssSk....',
    '.....kkTTTkk....',
    '....kttttttk....',
    '....kttTTttk....',
    '....kttTTttk....',
    '....kttssttk....',
    '....kkttttkk....',
    '.....kppppk.....',
    '.....kpPPpk.....',
    '.....kpPPpk.....',
    '.....kbbbbbk....',
    '.....kkkkkkk....',
    '................'
  ]
}

/** Rows above this one move down by a pixel in the second idle frame (head + shoulders). */
const BOB_SPLIT: Record<Pose, number> = {
  sitDown: 14,
  sitUp: 13,
  standDown: 13,
  standUp: 13,
  standSide: 13
}

/**
 * Where the 16 × 24 frame's top-left sits relative to the top-left of the character's tile, in
 * world px. North seats: the waist row ends right above the monitor back (tile top + 15). South
 * seats: the backrest (tile top + 7) covers the lower back. Standing feet end on the tile bottom.
 */
export const POSE_OFFSET: Record<Pose, { x: number; y: number }> = {
  sitDown: { x: 0, y: -5 },
  sitUp: { x: 0, y: -14 },
  standDown: { x: 0, y: -8 },
  standUp: { x: 0, y: -8 },
  standSide: { x: 0, y: -8 }
}

/**
 * Animation a character plays (US-003): idle breathing, typing, reading, generic working, or a
 * raised hand (waiting for approval; overrides everything else). US-004: `walk` and `walkRaise`
 * (walking with the hand up) for the standing poses.
 */
export type CharacterAnim = 'idle' | 'type' | 'read' | 'work' | 'raise' | 'walk' | 'walkRaise'
/** Animations played in place (at a seat, an overflow spot or a place). */
export const CHARACTER_ANIMS: readonly CharacterAnim[] = ['idle', 'type', 'read', 'work', 'raise']
export const WALK_ANIMS: readonly CharacterAnim[] = ['walk', 'walkRaise']
export const ALL_ANIMS: readonly CharacterAnim[] = [...CHARACTER_ANIMS, ...WALK_ANIMS]

/** Frames per animation. */
export const ANIM_FRAMES: Record<CharacterAnim, number> = {
  idle: IDLE_FRAMES,
  type: 2,
  read: 2,
  work: 2,
  raise: 2,
  walk: 4,
  walkRaise: 4
}

/**
 * Overlays `patch` with its top-left at (x, y): '.' keeps the pixel, '_' clears it, any other key
 * sets it. Out-of-frame pixels are ignored.
 */
function overlay(rows: string[], x: number, y: number, patch: readonly string[]): string[] {
  const out = [...rows]
  patch.forEach((line, dy) => {
    const ry = y + dy
    if (ry < 0 || ry >= out.length) return
    const row = out[ry].split('')
    for (let dx = 0; dx < line.length; dx++) {
      const rx = x + dx
      const key = line[dx]
      if (key === '.' || rx < 0 || rx >= row.length) continue
      row[rx] = key === '_' ? '.' : key
    }
    out[ry] = row.join('')
  })
  return out
}

/** Head and shoulders (rows above `split`) one pixel lower. */
function bob(rows: string[], split: number): string[] {
  return ['.'.repeat(CHARACTER_WIDTH), ...rows.slice(0, split), ...rows.slice(split + 1)]
}

/** Shifts rows `from`..`to` (inclusive) one pixel to the right. */
function shiftRight(rows: string[], from: number, to: number): string[] {
  return rows.map((row, y) => (y >= from && y <= to ? `.${row.slice(0, -1)}` : row))
}

/** Eyes one row lower (looking down at the desk); `dx` moves them sideways. */
function eyesDown(rows: string[], eyeRow: number, dx = 0): string[] {
  const out = [...rows]
  const eyes: number[] = []
  out[eyeRow] = out[eyeRow].replace(/e/g, (_m, index: number) => {
    eyes.push(index)
    return 's'
  })
  const below = out[eyeRow + 1].split('')
  for (const x of eyes) below[x + dx] = 'e'
  out[eyeRow + 1] = below.join('')
  return out
}

/** A right arm raised above the head (columns 12-15) for poses whose neck row is `neck`. */
function raisedArm(neck: number): string[] {
  const lines: string[] = []
  for (let y = 0; y < neck; y++) {
    if (y === 0) lines.push('.kk.')
    else if (y <= 3) lines.push('kssk')
    else if (y === 4) lines.push('kSSk')
    else if (y <= 6) lines.push('kssk')
    else lines.push('kttk')
  }
  lines.push('kTTk', 'tTTk', 'TTk.')
  return lines
}

/** The waving hand of the second raise frame: tilted one pixel left. */
const WAVE_HAND = ['_kk__', 'kssk_', 'kssk_', 'kssk_', '_kSSk']

const SIT_DOWN_EYES = 10
const STAND_EYES = 9

/** Arms brought forward from the sides (north seat): sleeves only, hands placed by the action. */
const SIT_DOWN_ARMS_IN = ['..kttttttttTTk..']

function sitDownFrame(base: string[], anim: CharacterAnim, frame: number): string[] {
  const f = frame % 2
  switch (anim) {
    case 'type': {
      // Hands on the keyboard (just above the monitor edge), alternating.
      let rows = overlay(eyesDown(base, SIT_DOWN_EYES), 0, 18, SIT_DOWN_ARMS_IN)
      rows = overlay(rows, 4, f === 0 ? 18 : 19, ['ss'])
      return overlay(rows, 10, f === 0 ? 19 : 18, ['ss'])
    }
    case 'read': {
      // A page held in front of the chest; the head tilts and the page turns on frame 2.
      const head = f === 0 ? base : bob(base, BOB_SPLIT.sitDown)
      const rows = overlay(eyesDown(head, SIT_DOWN_EYES + f), 0, 18, SIT_DOWN_ARMS_IN)
      return overlay(
        rows,
        4,
        15,
        f === 0
          ? ['.kkkkkk.', '.kwWWwk.', '.kwwwwk.', 'skwWWwks', '.kwwwwk.']
          : ['.kkkkkk.', '.kWWwwk.', '.kwwwwk.', 'skWWwwks', '.kwwwwk.']
      )
    }
    case 'work': {
      // Both hands at the desk, the right one on the mouse; the gaze moves across the screen.
      let rows = overlay(eyesDown(base, SIT_DOWN_EYES, f), 0, 18, SIT_DOWN_ARMS_IN)
      rows = overlay(rows, 4, 19, ['ss'])
      return f === 0 ? overlay(rows, 10, 19, ['ss']) : overlay(rows, 11, 19, ['ssk'])
    }
    case 'raise':
      return raiseFrame(overlay(base, 11, 18, ['TTk']), 13, f)
    default:
      return base
  }
}

function sitUpFrame(base: string[], anim: CharacterAnim, frame: number): string[] {
  const f = frame % 2
  const handUp = ['.k.', 'ksk', 'ksk', 'ktk']
  switch (anim) {
    case 'type':
      // Seen from behind: the hands on the keyboard beside the head, alternating up.
      return overlay(base, f === 0 ? 12 : 1, 7, handUp)
    case 'read':
      // A page held up beside the head, moved to the other hand on frame 2 (turning it).
      return f === 0
        ? overlay(base, 11, 3, ['.kkkk', '.kwwk', 'kwWwk', 'kwWwk', 'kwwwk', 'kkkkk'])
        : overlay(base, 0, 3, ['kkkk.', 'kwwk.', 'kwWwk', 'kwWwk', 'kwwwk', 'kkkkk'])
    case 'work':
      // The right hand moves the mouse, then the head turns towards the screen's side.
      return f === 0 ? overlay(base, 12, 9, ['ktk', 'ksk', 'ksk']) : shiftRight(base, 5, 7)
    case 'raise': {
      // Back view: the arm rises from the shoulder at rows 8-12 (sleeve), replacing the hand.
      const arm = [...raisedArm(7).slice(0, 7), 'kttk', 'kttk', 'kttk', 'kttk', 'kttk', 'tttk']
      const rows = overlay(base, 12, 0, arm)
      return f === 0 ? rows : overlay(rows, 11, 0, WAVE_HAND)
    }
    default:
      return base
  }
}

function standDownFrame(base: string[], anim: CharacterAnim, frame: number): string[] {
  const f = frame % 2
  // No desk at an overflow spot: a tablet (type / work) or a page (read) held at the chest.
  const held = (line: string): string[] => {
    const rows = overlay(eyesDown(base, STAND_EYES), 3, 16, ['t........T'])
    return overlay(rows, 4, 14, ['.kkkkkk.', line, '.kkkkkk.'])
  }
  switch (anim) {
    case 'type':
    case 'work':
      return held(f === 0 ? 'skcccCks' : 'skCcccks')
    case 'read':
      return held(f === 0 ? 'skwWWwks' : 'skWwwWks')
    case 'raise':
      return raiseFrame(overlay(base, 12, 16, ['T']), 12, f)
    case 'walk':
    case 'walkRaise':
      return walkFrontBack(base, anim, frame)
    default:
      return base
  }
}

/** Legs of the front / back walk cycle (rows 18-22): left foot lifted, right foot lifted. */
const LEGS_STEP_LEFT = [
  '....kppppppk....',
  '....kpPkkpPk....',
  '....kbbkkpPk....',
  '....kkkkkbbk....',
  '.........kkk....'
]
const LEGS_STEP_RIGHT = [
  '....kppppppk....',
  '....kpPkkpPk....',
  '....kpPkkbbk....',
  '....kbbkkkkk....',
  '....kkk.........'
]
/** Legs of the side walk cycle (rows 18-22): a stride; the second one with the shading swapped. */
const LEGS_STRIDE = [
  '....kppppppk....',
  '...kpPk..kpPk...',
  '..kpPk....kpPk..',
  '.kbbbk....kbbbbk',
  '.kkkkk....kkkkkk'
]
const LEGS_STRIDE_2 = [
  '....kppppppk....',
  '...kPpk..kPpk...',
  '..kPpk....kPpk..',
  '.kbbbk....kbbbbk',
  '.kkkkk....kkkkkk'
]
const LEGS_ROW = 18

function withLegs(rows: string[], legs: readonly string[]): string[] {
  return [...rows.slice(0, LEGS_ROW), ...legs, ...rows.slice(LEGS_ROW + legs.length)]
}

/** Walk cycle facing down / up: step left, stand, step right, stand (+ raised arm). */
function walkFrontBack(base: string[], anim: CharacterAnim, frame: number): string[] {
  const f = frame % 4
  let rows =
    f === 0 ? withLegs(base, LEGS_STEP_LEFT) : f === 2 ? withLegs(base, LEGS_STEP_RIGHT) : base
  if (anim === 'walkRaise') rows = raiseFrame(overlay(rows, 12, 16, ['T']), 12, 0)
  return rows
}

function standUpFrame(base: string[], anim: CharacterAnim, frame: number): string[] {
  const f = frame % 2
  const handUp = ['.k.', 'ksk', 'ksk', 'ktk']
  switch (anim) {
    case 'type':
    case 'work':
      // At the rack: hands up on the cabinet, alternating.
      return overlay(base, f === 0 ? 12 : 1, 9, handUp)
    case 'read':
      // At the bookshelf: a book held up beside the head, moved to the other hand on frame 2.
      return f === 0
        ? overlay(base, 11, 7, ['.kkkk', '.kwwk', 'kwWwk', 'kwWwk', 'kwwwk', 'kkkkk'])
        : overlay(base, 0, 7, ['kkkk.', 'kwwk.', 'kwWwk', 'kwWwk', 'kwwwk', 'kkkkk'])
    case 'raise':
      return raiseFrame(overlay(base, 12, 16, ['T']), 12, f)
    case 'walk':
    case 'walkRaise':
      return walkFrontBack(base, anim, frame)
    default:
      return base
  }
}

function standSideFrame(base: string[], anim: CharacterAnim, frame: number): string[] {
  switch (anim) {
    case 'raise':
      return raiseFrame(base, 12, frame % 2)
    case 'walk':
    case 'walkRaise': {
      // Stride with the arm swung forward, stand, stride (other leg in front) with the arm back.
      const f = frame % 4
      let rows = base
      if (f === 0) {
        rows = overlay(withLegs(base, LEGS_STRIDE), 7, 14, ['tt', 'tt', 'tt'])
        rows = overlay(rows, 9, 14, ['TT', 'TT', 'ss'])
      } else if (f === 2) {
        rows = overlay(withLegs(base, LEGS_STRIDE_2), 7, 14, ['tt', 'tt', 'tt'])
        rows = overlay(rows, 5, 14, ['TT', 'TT', 'ss'])
      }
      return anim === 'walkRaise' ? raiseFrame(rows, 12, 0) : rows
    }
    default:
      // Never seen sideways at work: a standing character works facing its furniture.
      return base
  }
}

/** Adds the raised right arm (neck row `neck`) and, on frame 2, the waving hand. */
function raiseFrame(rows: string[], neck: number, f: number): string[] {
  const raised = overlay(rows, 12, 0, raisedArm(neck))
  return f === 0 ? raised : overlay(raised, 11, 0, WAVE_HAND)
}

const OUTLINE = '#1a1424'
const EYES = '#1a1424'
const SHOES = '#2a2036'
const PAPER = '#f4f1e6'
const PAPER_LINE = '#8a90aa'
const DEVICE = '#2a2f45'
const GLOW = '#5fcde4'
const GLOW_BRIGHT = '#cbf6ff'

const mirror = (rows: string[]): string[] => rows.map((row) => [...row].reverse().join(''))

/**
 * The pixel map of one pose / animation / frame (symbolic keys); `flip` mirrors it horizontally
 * (a sideways character facing left).
 */
export function characterRows(
  pose: Pose,
  frame: number,
  anim: CharacterAnim = 'idle',
  flip = false
): string[] {
  const rows = poseRows(pose, frame, anim)
  return flip ? mirror(rows) : rows
}

function poseRows(pose: Pose, frame: number, anim: CharacterAnim): string[] {
  const rows = [...(TEMPLATES[pose] ?? TEMPLATES.standDown)]
  if (anim === 'idle' || !(anim in ANIM_FRAMES)) {
    if (frame % IDLE_FRAMES === 0) return rows
    // Blink: eyes become skin shade.
    return bob(rows, BOB_SPLIT[pose] ?? 13).map((row) => row.replaceAll('e', 'S'))
  }
  const index = ((frame % ANIM_FRAMES[anim]) + ANIM_FRAMES[anim]) % ANIM_FRAMES[anim]
  switch (pose) {
    case 'sitDown':
      return sitDownFrame(rows, anim, index)
    case 'sitUp':
      return sitUpFrame(rows, anim, index)
    case 'standUp':
      return standUpFrame(rows, anim, index)
    case 'standSide':
      return standSideFrame(rows, anim, index)
    default:
      return standDownFrame(rows, anim, index)
  }
}

/** Darker shade of a #rrggbb colour (`factor` of the brightness kept). */
export function darken(hex: string, factor = 0.72): string {
  const value = Number.parseInt(hex.slice(1), 16)
  const channel = (shift: number): string =>
    Math.round(((value >> shift) & 0xff) * factor)
      .toString(16)
      .padStart(2, '0')
  return `#${channel(16)}${channel(8)}${channel(0)}`
}

/** Concrete colour of every symbolic key for a palette. */
export function characterColours(palette: CharacterPalette): Record<string, string> {
  return {
    k: OUTLINE,
    e: EYES,
    b: SHOES,
    s: palette.skin,
    S: darken(palette.skin, 0.82),
    h: palette.hair,
    H: darken(palette.hair),
    t: palette.shirt,
    T: darken(palette.shirt),
    p: palette.pants,
    P: darken(palette.pants),
    w: PAPER,
    W: PAPER_LINE,
    g: DEVICE,
    c: GLOW,
    C: GLOW_BRIGHT
  }
}

/**
 * One pose / frame of a character in `palette` as a 16 × 24 RGBA buffer (transparent around).
 * `anim` defaults to idle (US-002 frames).
 */
export function renderCharacter(
  palette: CharacterPalette,
  pose: Pose,
  frame: number,
  anim: CharacterAnim = 'idle',
  flip = false
): PixelBuffer {
  const colours = characterColours(palette)
  const buffer = createBuffer(CHARACTER_WIDTH, CHARACTER_HEIGHT)
  const rows = characterRows(pose, frame, anim, flip)
  for (let y = 0; y < rows.length; y++) {
    for (let x = 0; x < rows[y].length; x++) {
      const key = rows[y][x]
      if (key !== '.') setPixel(buffer, x, y, colours[key])
    }
  }
  return buffer
}

const KNOWN_KEYS = new Set('.kebsShHtTpPwWgcC')

/** Validates every pose / animation / frame (row sizes, known keys); used by tests. */
export function templateProblems(): string[] {
  const problems: string[] = []
  for (const pose of ALL_POSES) {
    for (const anim of ALL_ANIMS) {
      for (let frame = 0; frame < ANIM_FRAMES[anim]; frame++) {
        const rows = characterRows(pose, frame, anim)
        const at = `${pose}/${anim}/${frame}`
        if (rows.length !== CHARACTER_HEIGHT) problems.push(`${at}: ${rows.length} rows`)
        rows.forEach((row, y) => {
          if (row.length !== CHARACTER_WIDTH) problems.push(`${at}[${y}]: width ${row.length}`)
          for (const ch of row) if (!KNOWN_KEYS.has(ch)) problems.push(`${at}[${y}]: key "${ch}"`)
        })
      }
    }
  }
  return problems
}
