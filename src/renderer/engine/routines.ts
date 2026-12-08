// Idle routines (office-life US-003, ADR-005 §4, design §6). Pure: no DOM, no clock, no
// Math.random. A resting character (its agent idle, nothing pending for the user) gets up after a
// while, walks to a free lounge spot or a random aisle tile, lingers and walks back. The sim
// (sim.ts) owns movement: a routine only says where the character should be headed
// (`routineTarget`); walking uses the sim's Target / A* machinery like every other goal.
// Randomness comes from a small seeded generator per character (seeded from its key), time from
// the sim clock, so a run is reproducible.
import type { SessionState } from '../../shared/types'
import {
  CLUSTERS,
  DOOR,
  DOOR_TILE,
  LOUNGE_SPOTS,
  PLACES,
  ROWS,
  COLS,
  FURNITURE,
  SEATING_KINDS,
  TILE,
  allSeats,
  isWalkable,
  type LoungeUse,
  type Tile
} from './layout'
import { fnv1a } from './palette'

/** What a character does on its break. `chat` (US-004) will pair two characters. */
export type RoutineKind = LoungeUse | 'wander'

/**
 * `seated`: no break (resting, cooling down or not eligible). `walkingOut`: heading to the
 * routine's spot. `lingering`: at the spot. `returning`: walking back to the seat.
 */
export type RoutinePhase = 'seated' | 'walkingOut' | 'lingering' | 'returning'

/** Where a break goes: a lounge spot (index into LOUNGE_SPOTS) or an aisle tile. */
export type RoutineGoal = { kind: LoungeUse; spot: number } | { kind: 'wander'; tile: Tile }

export interface Routine {
  phase: RoutinePhase
  /** The current break's goal (walkingOut / lingering / returning). */
  goal: RoutineGoal | undefined
  /**
   * Sim time of the next timed transition: `seated` → when the next break starts (undefined:
   * not resting, the rest timer starts once it is); `lingering` → when it walks back.
   */
  due: number | undefined
  /** Generator state (mulberry32). */
  seed: number
}

/** Rest before the first break: 20 s ± 5 s (design §6). */
export const REST_DELAY_S = 20
export const REST_JITTER_S = 5
/** Time at the spot. */
export const LINGER_MIN_S = 4
export const LINGER_MAX_S = 10
/** Seated pause after a break before the next one. */
export const COOLDOWN_MIN_S = 15
export const COOLDOWN_MAX_S = 40

/** Relative weights of the choices; a full lounge use falls back to wandering. */
export const ROUTINE_WEIGHTS: Readonly<Record<RoutineKind, number>> = {
  coffee: 3,
  cooler: 2,
  sofa: 2,
  wander: 3
}
const KINDS: readonly RoutineKind[] = ['coffee', 'cooler', 'sofa', 'wander']

export function createRoutine(key: string): Routine {
  return { phase: 'seated', goal: undefined, due: undefined, seed: fnv1a(`routine:${key}`) }
}

/** Next number in [0, 1) from the routine's generator (mulberry32). */
export function nextRandom(r: Routine): number {
  r.seed = (r.seed + 0x6d2b79f5) >>> 0
  let t = r.seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const between = (r: Routine, min: number, max: number): number => min + nextRandom(r) * (max - min)

export const restDelay = (r: Routine): number =>
  between(r, REST_DELAY_S - REST_JITTER_S, REST_DELAY_S + REST_JITTER_S)
export const lingerTime = (r: Routine): number => between(r, LINGER_MIN_S, LINGER_MAX_S)
export const cooldownTime = (r: Routine): number => between(r, COOLDOWN_MIN_S, COOLDOWN_MAX_S)

/** What decides whether a character is resting (design §6 eligibility). */
export interface RestingInput {
  /** The character's agent is still in the snapshot (not walking out). */
  present: boolean
  session: Pick<SessionState, 'status' | 'waiting'> | undefined
  /** The agent runs no tool. */
  noTool: boolean
  /** Its hand is up (an approval blocks it). */
  raisedHand: boolean
  /** Its session is quiet (attention model; drawn dimmed). */
  quiet: boolean
  /** Ambient life is on (preference and not Reduce motion). */
  life: boolean
}

/**
 * Resting = may take a break: session `idle` (turn finished / waiting for input), the agent runs
 * no tool, no approval pending in the session, the session neither quiet nor stale, ambient life
 * on. Anything else cancels a break in progress.
 */
export function isResting(input: RestingInput): boolean {
  const s = input.session
  return (
    input.present &&
    input.life &&
    !input.quiet &&
    !input.raisedHand &&
    input.noTool &&
    s !== undefined &&
    s.status === 'idle' &&
    s.waiting !== 'approval'
  )
}

/** What the sim tells a routine about its character each update. */
export interface RoutineView {
  resting: boolean
  /** Sitting (or standing) still at its own seat. */
  seated: boolean
  /** Standing still at the current goal. */
  arrived: boolean
}

/**
 * Free choices for a new break: lounge spot indexes per use that nobody has, and free aisle
 * tiles. Supplied by the sim (it knows the other characters).
 */
export interface Availability {
  freeSpots: (use: LoungeUse) => readonly number[]
  freeTiles: () => readonly Tile[]
}

/**
 * Picks a weighted kind; a lounge use with no free spot falls back to wandering; no free tile
 * either → undefined (stay seated).
 */
export function chooseGoal(r: Routine, available: Availability): RoutineGoal | undefined {
  const total = KINDS.reduce((sum, k) => sum + ROUTINE_WEIGHTS[k], 0)
  let roll = nextRandom(r) * total
  let kind: RoutineKind = 'wander'
  for (const k of KINDS) {
    roll -= ROUTINE_WEIGHTS[k]
    if (roll < 0) {
      kind = k
      break
    }
  }
  if (kind !== 'wander') {
    const spots = available.freeSpots(kind)
    if (spots.length > 0) {
      return { kind, spot: spots[Math.floor(nextRandom(r) * spots.length)] }
    }
  }
  const tiles = available.freeTiles()
  if (tiles.length === 0) return undefined
  return { kind: 'wander', tile: tiles[Math.floor(nextRandom(r) * tiles.length)] }
}

/** Ends a break at once (not resting any more): the sim's normal target applies. */
export function cancelRoutine(r: Routine): void {
  r.phase = 'seated'
  r.goal = undefined
  r.due = undefined
}

/**
 * Advances the state machine at sim time `time`. Returns true when the phase changed.
 * seated → (resting for the rest delay / cooldown) → walkingOut → (arrived) → lingering →
 * (linger over) → returning → (seated) → seated with a cooldown. Not resting at any point →
 * cancelled (back to `seated`, rest timer cleared).
 */
export function updateRoutine(
  r: Routine,
  time: number,
  view: RoutineView,
  available: Availability
): boolean {
  if (!view.resting) {
    const changed = r.phase !== 'seated'
    cancelRoutine(r)
    return changed
  }
  switch (r.phase) {
    case 'seated': {
      if (!view.seated) {
        // Not at the seat (e.g. still walking back from the rack): rest starts once it sits.
        r.due = undefined
        return false
      }
      r.due ??= time + restDelay(r)
      if (time < r.due) return false
      const goal = chooseGoal(r, available)
      if (!goal) {
        r.due = time + cooldownTime(r)
        return false
      }
      r.goal = goal
      r.phase = 'walkingOut'
      r.due = undefined
      return true
    }
    case 'walkingOut':
      if (!view.arrived) return false
      r.phase = 'lingering'
      r.due = time + lingerTime(r)
      return true
    case 'lingering':
      if (r.due !== undefined && time < r.due) return false
      r.phase = 'returning'
      r.due = undefined
      return true
    case 'returning':
      if (!view.seated) return false
      r.phase = 'seated'
      r.goal = undefined
      r.due = time + cooldownTime(r)
      return true
  }
}

/**
 * What the character's break is, for the E2E scene summary: the goal's kind while on a break
 * (walking out, lingering or walking back), `none` while seated.
 */
export function routineKind(r: Routine): RoutineKind | 'none' {
  return r.phase !== 'seated' && r.goal ? r.goal.kind : 'none'
}

/** The goal the character should be headed to now, or undefined (its normal target applies). */
export function routineGoal(r: Routine): RoutineGoal | undefined {
  return r.phase === 'walkingOut' || r.phase === 'lingering' ? r.goal : undefined
}

/** The lounge spot a routine holds (walking there or lingering), if any. */
export function heldSpot(r: Routine): number | undefined {
  const goal = routineGoal(r)
  return goal && goal.kind !== 'wander' ? goal.spot : undefined
}

/** The aisle tile a routine holds (walking there or lingering), if any. */
export function heldTile(r: Routine): Tile | undefined {
  const goal = routineGoal(r)
  return goal && goal.kind === 'wander' ? goal.tile : undefined
}

/** Lounge spot indexes of `use`, in LOUNGE_SPOTS order. */
export function spotsOf(use: LoungeUse): number[] {
  return LOUNGE_SPOTS.flatMap((s, i) => (s.use === use ? [i] : []))
}

/*
 * Wander tiles: walkable aisle tiles where a character may stand for a while. Not on furniture
 * or a seat / overflow / place / lounge spot / the door, not right above or below one (it would
 * stand in front of or behind a seated character), and clear of every nameplate and the "+N"
 * label at their largest (scale 1, dpr 2; US-004 m15: labels never cover a still character).
 */
/** Worst-case label extent around a nameplate centre, world px (box ± tick on top). */
const LABEL_HALF_W = 48
const LABEL_ABOVE = 24
const LABEL_BELOW = 16
/** Worst-case "+N" label box, world px (see overlay layoutLabels). */
const OVERFLOW_LABEL = {
  x: (DOOR.x + DOOR.w) * TILE + 4,
  y: (DOOR.y + 0.5) * TILE - LABEL_BELOW,
  w: 80,
  h: 2 * LABEL_BELOW
}

function standingBox(t: Tile): { x: number; y: number; w: number; h: number } {
  return { x: t.x * TILE, y: t.y * TILE - 8, w: TILE, h: 24 }
}

const overlaps = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

function buildWanderTiles(): Tile[] {
  const key = (t: Tile): string => `${t.x},${t.y}`
  const taken = new Set<string>([
    key(DOOR_TILE),
    ...allSeats().map((s) => key(s.tile)),
    ...CLUSTERS.flatMap((c) => c.overflow.map(key)),
    ...PLACES.map((p) => key(p.tile))
  ])
  for (const f of FURNITURE) {
    if (!SEATING_KINDS.has(f.kind)) continue
    for (let x = f.x; x < f.x + f.w; x++) taken.add(key({ x, y: f.y }))
  }
  const labels = [
    ...CLUSTERS.map((c) => ({
      x: c.nameplatePx.x - LABEL_HALF_W,
      y: c.nameplatePx.y - LABEL_ABOVE,
      w: 2 * LABEL_HALF_W,
      h: LABEL_ABOVE + LABEL_BELOW
    })),
    OVERFLOW_LABEL
  ]
  const tiles: Tile[] = []
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const t = { x, y }
      if (!isWalkable(x, y) || taken.has(key(t))) continue
      if (taken.has(key({ x, y: y - 1 })) || taken.has(key({ x, y: y + 1 }))) continue
      if (y >= ROWS - 1) continue
      const box = standingBox(t)
      if (labels.some((l) => overlaps(l, box))) continue
      tiles.push(t)
    }
  }
  return tiles
}

/** Aisle tiles a wandering character may linger on (fixed for the shipped layout). */
export const WANDER_TILES: readonly Tile[] = buildWanderTiles()
