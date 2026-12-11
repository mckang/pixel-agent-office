// Day/night lighting from local time (office-life US-005, ADR-005 §4/§5, design §7). Pure: no
// DOM, no clock of its own (callers pass local minutes since midnight).
// Fixed boundaries: dawn 05–07, day 07–17, dusk 17–19, night 19–05. Inside dawn and dusk the
// darkness ramps linearly; it is quantised to 32 levels and computed from whole minutes, so the
// light changes at most once a minute (and only every ~4 minutes during a ramp).
// The world renderer applies a level as a multiply tint (room, characters, props) plus additive
// light pools (desk lamps, window light) baked into the room layer; the attention cues are never
// tinted.
import { CLUSTERS, TILE, TOP_WALL_ROWS, WALL_WINDOW_XS } from './layout'
import { createBuffer, type PixelBuffer } from './room'

export type LightPhase = 'dawn' | 'day' | 'dusk' | 'night'

export type Rgb = readonly [number, number, number]

export interface Lighting {
  phase: LightPhase
  /** Darkness 0 (day, identity) … `LIGHT_LEVELS − 1` (full night). */
  level: number
  /** Multiply factor per channel, 0..255 (255 = unchanged). */
  tint: Rgb
  /** level / (LIGHT_LEVELS − 1). */
  strength: number
  /** Desk lamps on (dusk, night, and fading out through dawn). */
  lamps: boolean
  /** Window light pool intensity 0..1 (low sun at dawn / dusk; 0 at day and at night). */
  window: number
  /**
   * Identity of what is drawn: two lightings with the same key render the same pixels (`day`,
   * `night`, else phase + level).
   */
  key: string
}

export const LIGHT_LEVELS = 32
const MAX_LEVEL = LIGHT_LEVELS - 1
export const MINUTES_PER_DAY = 24 * 60

export const DAWN_START = 5 * 60
export const DAY_START = 7 * 60
export const DUSK_START = 17 * 60
export const NIGHT_START = 19 * 60

const WHITE: Rgb = [255, 255, 255]
/** Full night: a dark blue cast, characters and furniture still readable. */
export const NIGHT_TINT: Rgb = [92, 104, 168]
/** Middle of dusk: warm orange. */
export const DUSK_TINT: Rgb = [255, 196, 150]
/** Middle of dawn: cool pink. */
export const DAWN_TINT: Rgb = [232, 196, 214]

/** Warm desk-lamp light added at full strength (centre of a pool). */
export const LAMP_LIGHT: Rgb = [96, 70, 28]
/** Low-sun light added under the windows at full `window`. */
export const WINDOW_LIGHT: Rgb = [70, 52, 34]

const lerp = (a: number, b: number, t: number): number => Math.round(a + (b - a) * t)
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t)
]

/** Whole minutes since local midnight, 0..1439 (any finite number; others → noon). */
export function minuteOfDay(localMinutes: number): number {
  if (!Number.isFinite(localMinutes)) return 12 * 60
  const m = Math.floor(localMinutes) % MINUTES_PER_DAY
  return m < 0 ? m + MINUTES_PER_DAY : m
}

/** Local minutes since midnight of `date` (fractional: seconds and ms included). */
export function localMinutesOf(date: Date): number {
  return (
    date.getHours() * 60 +
    date.getMinutes() +
    date.getSeconds() / 60 +
    date.getMilliseconds() / 60_000
  )
}

function phaseOf(m: number): LightPhase {
  if (m >= DAWN_START && m < DAY_START) return 'dawn'
  if (m >= DAY_START && m < DUSK_START) return 'day'
  if (m >= DUSK_START && m < NIGHT_START) return 'dusk'
  return 'night'
}

/** Darkness 0..1 at whole minute `m` (linear inside dawn / dusk). */
function darknessOf(m: number, phase: LightPhase): number {
  if (phase === 'day') return 0
  if (phase === 'night') return 1
  if (phase === 'dawn') return 1 - (m - DAWN_START) / (DAY_START - DAWN_START)
  return (m - DUSK_START) / (NIGHT_START - DUSK_START)
}

const cache = new Map<string, Lighting>()

function build(phase: LightPhase, level: number): Lighting {
  const key = level === 0 ? 'day' : level === MAX_LEVEL ? 'night' : `${phase}:${level}`
  const cacheKey = `${phase}:${level}`
  let light = cache.get(cacheKey)
  if (light) return light
  const strength = level / MAX_LEVEL
  // White → warm (half way) → night blue; dawn and dusk differ only in the warm colour, so the
  // ends of both ramps meet day and night exactly (no jump at a boundary).
  const warm = phase === 'dawn' ? DAWN_TINT : DUSK_TINT
  const tint: Rgb =
    strength <= 0.5 ? mix(WHITE, warm, strength * 2) : mix(warm, NIGHT_TINT, strength * 2 - 1)
  light = {
    phase,
    level,
    tint,
    strength,
    lamps: level > 0,
    window: Math.round(4 * strength * (1 - strength) * 1000) / 1000,
    key
  }
  cache.set(cacheKey, light)
  return light
}

/** Day: no tint, no lamps (also the lighting when day/night is off). */
export const DAY_LIGHTING: Lighting = build('day', 0)

/** The lighting at `localMinutes` since local midnight (only the whole minute counts). */
export function lightingAt(localMinutes: number): Lighting {
  const m = minuteOfDay(localMinutes)
  const phase = phaseOf(m)
  return build(phase, Math.round(darknessOf(m, phase) * MAX_LEVEL))
}

/**
 * Ms from `localMinutes` until the drawn lighting (its `key`) next changes: always at a whole
 * minute, > 0, at most a day.
 */
export function msUntilLightingChange(localMinutes: number): number {
  const exact = Number.isFinite(localMinutes) ? localMinutes : 12 * 60
  const start = Math.floor(exact)
  const key = lightingAt(start).key
  for (let m = start + 1; m <= start + MINUTES_PER_DAY; m++) {
    if (lightingAt(m).key !== key) return Math.max(1, Math.ceil((m - exact) * 60_000))
  }
  return MINUTES_PER_DAY * 60_000
}

/** Longest wait between two lighting checks (clock jumps, timer drift after sleep). */
export const LIGHTING_RECHECK_MS = 60_000
/** Lands a check just after the minute boundary, not before it. */
export const LIGHTING_WAKE_SLACK_MS = 50

/** Ms until the next lighting check: the next change, at most `LIGHTING_RECHECK_MS`. */
export function lightingWakeMs(localMinutes: number): number {
  return Math.min(LIGHTING_RECHECK_MS, msUntilLightingChange(localMinutes) + LIGHTING_WAKE_SLACK_MS)
}

// --- Pixels ---------------------------------------------------------------------------------

/** A copy of `src` with every colour multiplied by `tint` / 255 (alpha unchanged). */
export function multiplied(src: PixelBuffer, tint: Rgb): PixelBuffer {
  const out = createBuffer(src.width, src.height)
  const [r, g, b] = tint
  const s = src.data
  const d = out.data
  for (let i = 0; i < s.length; i += 4) {
    d[i] = Math.round((s[i] * r) / 255)
    d[i + 1] = Math.round((s[i + 1] * g) / 255)
    d[i + 2] = Math.round((s[i + 2] * b) / 255)
    d[i + 3] = s[i + 3]
  }
  return out
}

/** A light pool: `weights` (0..1 per pixel, row-major `w × h`) placed at world px (x, y). */
export interface LightPool {
  x: number
  y: number
  w: number
  h: number
  weights: Float32Array
}

/** Stepped falloff (pixel-art bands) at normalised distance `r` from a pool's centre. */
function band(r: number): number {
  if (r < 0.45) return 1
  if (r < 0.75) return 0.6
  if (r < 1) return 0.3
  return 0
}

function ellipsePool(cx: number, cy: number, rx: number, ry: number): LightPool {
  const x = Math.floor(cx - rx)
  const y = Math.floor(cy - ry)
  const w = Math.ceil(rx * 2) + 1
  const h = Math.ceil(ry * 2) + 1
  const weights = new Float32Array(w * h)
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const dx = (x + px + 0.5 - cx) / rx
      const dy = (y + py + 0.5 - cy) / ry
      weights[py * w + px] = band(Math.sqrt(dx * dx + dy * dy))
    }
  }
  return { x, y, w, h, weights }
}

/** One desk-lamp pool per cluster, centred on its table. */
export const LAMP_POOLS: readonly LightPool[] = CLUSTERS.map((c) =>
  ellipsePool((c.rect.x + c.rect.w / 2) * TILE, (c.rect.y + 2) * TILE, 40, 26)
)

/** Top-wall windows (room.ts paintWallDecor): x of each 32 px window (tenx-board: cols 8, 20). */
const WINDOW_XS = WALL_WINDOW_XS

/** Light falling through each window onto the floor below the wall: a widening, fading wedge. */
function windowPool(wx: number): LightPool {
  const top = TOP_WALL_ROWS * TILE
  const h = 44
  const spread = 14
  const x = wx - spread
  const w = 32 + spread * 2
  const weights = new Float32Array(w * h)
  for (let py = 0; py < h; py++) {
    const t = py / h
    const half = 16 + spread * t
    const fade = t < 0.4 ? 1 : t < 0.7 ? 0.6 : 0.3
    for (let px = 0; px < w; px++) {
      const off = Math.abs(x + px + 0.5 - (wx + 16))
      weights[py * w + px] = off <= half ? fade : 0
    }
  }
  return { x, y: top, w, h, weights }
}

export const WINDOW_POOLS: readonly LightPool[] = WINDOW_XS.map(windowPool)

/** Adds `colour × amount × weight` to `buf` under `pool` (additive, clamped at 255). */
export function addPool(buf: PixelBuffer, pool: LightPool, colour: Rgb, amount: number): void {
  if (!(amount > 0)) return
  const [r, g, b] = colour
  for (let py = 0; py < pool.h; py++) {
    const wy = pool.y + py
    if (wy < 0 || wy >= buf.height) continue
    for (let px = 0; px < pool.w; px++) {
      const wx = pool.x + px
      if (wx < 0 || wx >= buf.width) continue
      const k = pool.weights[py * pool.w + px] * amount
      if (k <= 0) continue
      const i = (wy * buf.width + wx) * 4
      buf.data[i] = Math.min(255, buf.data[i] + Math.round(r * k))
      buf.data[i + 1] = Math.min(255, buf.data[i + 1] + Math.round(g * k))
      buf.data[i + 2] = Math.min(255, buf.data[i + 2] + Math.round(b * k))
    }
  }
}

/**
 * The room under `light`: multiplied by the tint, then the desk-lamp pools (when on, growing with
 * the darkness) and the window light added. Day → `room` itself.
 */
export function litRoom(room: PixelBuffer, light: Lighting): PixelBuffer {
  if (light.level === 0) return room
  const out = multiplied(room, light.tint)
  if (light.lamps) for (const pool of LAMP_POOLS) addPool(out, pool, LAMP_LIGHT, light.strength)
  for (const pool of WINDOW_POOLS) addPool(out, pool, WINDOW_LIGHT, light.window)
  return out
}

// --- Monitor glow (office-life US-006) --------------------------------------------------------

/** Screen light around a PC that is on (`c` of the sprite palette, the lit screen colour). */
export const GLOW_LIGHT: Rgb = [95, 205, 228]
/** Glow opacity by day (subtle) and at full night (strong); linear in the darkness between. */
export const GLOW_DAY_ALPHA = 0.4
export const GLOW_NIGHT_ALPHA = 0.85

/** Opacity of the monitor glow under `light`: stronger the darker it is. */
export function glowAlpha(light: Pick<Lighting, 'strength'>): number {
  const s = Math.min(1, Math.max(0, light.strength))
  return Math.round((GLOW_DAY_ALPHA + (GLOW_NIGHT_ALPHA - GLOW_DAY_ALPHA) * s) * 1000) / 1000
}

/**
 * The glow pool of seat `seat` of cluster `cluster`: a stepped ellipse centred on its monitor
 * (the lit screen of a south seat, the lit back of a north seat), clipped to the inside of the
 * cluster's table. The glow is drawn under the monitors and the characters, and since it never
 * leaves the table top it never touches the bare floor (the waiting cluster tint), a face (north
 * seat characters end above the table, south seat ones are drawn over it) or a walker (aisles).
 * Undefined for an unknown seat.
 */
export function monitorGlowPool(cluster: number, seat: number): LightPool | undefined {
  const c = CLUSTERS[cluster]
  const s = c?.seats[seat]
  if (!c || !s) return undefined
  const sx = s.tile.x * TILE
  // Monitor centre: the lit screen of a south seat sits at desk top − 10 (screen rows 4–8), the
  // monitor back of a north seat at desk top − 3 (casing rows 2–10).
  const cy = s.facing === 'up' ? s.desk.y * TILE - 4 : s.desk.y * TILE + 3
  const pool = ellipsePool(sx + 8, cy, 14, s.facing === 'up' ? 10 : 9)
  // Inside the table outline: (rect.y + 1) .. (rect.y + 3) tiles, 1 px border.
  const x0 = c.rect.x * TILE + 1
  const x1 = (c.rect.x + c.rect.w) * TILE - 1
  const y0 = (c.rect.y + 1) * TILE + 1
  const y1 = (c.rect.y + 3) * TILE - 1
  const left = Math.max(pool.x, x0)
  const top = Math.max(pool.y, y0)
  const right = Math.min(pool.x + pool.w, x1)
  const bottom = Math.min(pool.y + pool.h, y1)
  const w = right - left
  const h = bottom - top
  const weights = new Float32Array(Math.max(0, w * h))
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      weights[py * w + px] = pool.weights[(top + py - pool.y) * pool.w + (left + px - pool.x)]
    }
  }
  return { x: left, y: top, w, h, weights }
}

/** `pool` as an RGBA buffer of `colour` with the weights as alpha (transparent outside). */
export function poolImage(pool: LightPool, colour: Rgb): PixelBuffer {
  const out = createBuffer(pool.w, pool.h)
  for (let i = 0; i < pool.w * pool.h; i++) {
    const a = Math.round(pool.weights[i] * 255)
    if (a <= 0) continue
    out.data[i * 4] = colour[0]
    out.data[i * 4 + 1] = colour[1]
    out.data[i * 4 + 2] = colour[2]
    out.data[i * 4 + 3] = a
  }
  return out
}
