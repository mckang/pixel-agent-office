// Idle routines (office-life US-003, ADR-005 §4, design §6). Pure: no DOM, no clock, no
// Math.random. A resting character (its agent idle, nothing pending for the user) gets up after a
// while, walks to a free lounge spot or a random aisle tile, lingers and walks back. The sim
// (sim.ts) owns movement: a routine only says where the character should be headed
// (`routineTarget`); walking uses the sim's Target / A* machinery like every other goal.
// Randomness comes from a small seeded generator per character (seeded from its key), time from
// the sim clock, so a run is reproducible.
// US-004: a break may be a chat. The character choosing it pairs with another resting character
// about to choose (its rest is nearly over); both walk to two adjacent wander tiles, face each
// other and take turns showing a wordless bubble (fixed symbols, never session data) for 3–6 s
// once both are there, then walk back. Either one leaving (interrupt, end) ends it for both.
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
import { CHAT_SYMBOLS } from './bubbles'

/** What a character does on its break. `chat` (US-004) pairs two characters. */
export type RoutineKind = LoungeUse | 'wander' | 'chat'

/**
 * `seated`: no break (resting, cooling down or not eligible). `walkingOut`: heading to the
 * routine's spot. `lingering`: at the spot. `returning`: walking back to the seat.
 */
export type RoutinePhase = 'seated' | 'walkingOut' | 'lingering' | 'returning'

/**
 * A chat (US-004), as seen by one of the two: where it stands, where the partner stands, which
 * way it faces (towards the partner) and the shared chat facts.
 */
export interface ChatGoal {
  kind: 'chat'
  /** This character's tile. */
  tile: Tile
  /** The partner's tile (adjacent). */
  other: Tile
  /** The partner's character key. */
  partner: string
  facing: 'left' | 'right'
  /** This character started the chat (its clock decides whose turn it is). */
  lead: boolean
  /** How long the chat lasts once both are there (routine clock, s). */
  length: number
  /** Index of the first symbol (CHAT_SYMBOLS). */
  topic: number
  /** Routine time both were there (talking since); undefined while waiting for the partner. */
  since: number | undefined
}

/** Where a break goes: a lounge spot (index into LOUNGE_SPOTS), an aisle tile or a chat. */
export type RoutineGoal =
  { kind: LoungeUse; spot: number } | { kind: 'wander'; tile: Tile } | ChatGoal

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

/** Chat length once both are there (US-004 AC1: a few seconds). */
export const CHAT_MIN_S = 3
export const CHAT_MAX_S = 6
/** A chatter waits this long at its tile for the partner before giving up. */
export const CHAT_WAIT_S = 10
/** A seated character joins a chat only when its own next break is at most this far off. */
export const CHAT_JOIN_S = 10
/** The two take turns: one shows a bubble for this long, then the other. */
export const CHAT_TURN_S = 1.5

/**
 * Relative weights of the choices; a full lounge use falls back to wandering, and so does a
 * chat with nobody to chat with (or no free pair of tiles).
 */
export const ROUTINE_WEIGHTS: Readonly<Record<RoutineKind, number>> = {
  coffee: 3,
  cooler: 2,
  sofa: 2,
  wander: 3,
  chat: 3
}
const KINDS: readonly RoutineKind[] = ['coffee', 'cooler', 'sofa', 'wander', 'chat']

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
export const chatTime = (r: Routine): number => between(r, CHAT_MIN_S, CHAT_MAX_S)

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
  /**
   * Chat goals only (US-004): the partner is at its tile (`here`), still walking there
   * (`coming`), or not in this chat any more (`gone`; absent counts as gone).
   */
  partner?: 'here' | 'coming' | 'gone'
}

/** A resting character a chat could pair with; `left`: the chooser takes the left tile. */
export interface ChatPartner {
  key: string
  left: boolean
}

/**
 * Free choices for a new break: lounge spot indexes per use that nobody has, and free aisle
 * tiles. Supplied by the sim (it knows the other characters).
 */
export interface Availability {
  freeSpots: (use: LoungeUse) => readonly number[]
  freeTiles: () => readonly Tile[]
  /** Chat partners in a stable order (US-004); none → a chat falls back to wandering. */
  partners?: () => readonly ChatPartner[]
  /** Free pairs of adjacent tiles (CHAT_SPOTS nobody holds). */
  chatSpots?: () => readonly ChatSpot[]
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
  if (kind === 'chat') {
    const partners = available.partners?.() ?? []
    const pairs = partners.length > 0 ? (available.chatSpots?.() ?? []) : []
    if (pairs.length > 0) {
      const partner = partners[Math.floor(nextRandom(r) * partners.length)]
      const [left, right] = pairs[Math.floor(nextRandom(r) * pairs.length)]
      return {
        kind: 'chat',
        tile: partner.left ? left : right,
        other: partner.left ? right : left,
        partner: partner.key,
        facing: partner.left ? 'right' : 'left',
        lead: true,
        length: chatTime(r),
        topic: Math.floor(nextRandom(r) * CHAT_SYMBOLS.length),
        since: undefined
      }
    }
  } else if (kind !== 'wander') {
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
 * The partner's side of a chat the lead just started (US-004): it gets up at once (its rest
 * timer is dropped) and heads to the other tile, facing the lead.
 */
export function joinChat(r: Routine, leadKey: string, lead: ChatGoal): void {
  r.phase = 'walkingOut'
  r.due = undefined
  r.goal = {
    kind: 'chat',
    tile: lead.other,
    other: lead.tile,
    partner: leadKey,
    facing: lead.facing === 'left' ? 'right' : 'left',
    lead: false,
    length: lead.length,
    topic: lead.topic,
    since: undefined
  }
}

/** Both chatters are there: the chat runs for its length from now. */
function startTalking(r: Routine, goal: ChatGoal, time: number): void {
  goal.since = time
  r.due = time + goal.length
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
    case 'walkingOut': {
      const chat = r.goal?.kind === 'chat' ? r.goal : undefined
      if (chat && (view.partner ?? 'gone') === 'gone') {
        // The partner was interrupted on the way: no chat, walk back.
        r.phase = 'returning'
        r.due = undefined
        return true
      }
      if (!view.arrived) return false
      r.phase = 'lingering'
      if (!chat) r.due = time + lingerTime(r)
      else if (view.partner === 'here') startTalking(r, chat, time)
      else r.due = time + CHAT_WAIT_S
      return true
    }
    case 'lingering': {
      const chat = r.goal?.kind === 'chat' ? r.goal : undefined
      if (chat) {
        const partner = view.partner ?? 'gone'
        if (partner === 'gone') {
          // The other one left (interrupted, or its chat ended first): end it too.
          r.phase = 'returning'
          r.due = undefined
          return true
        }
        if (chat.since === undefined && partner === 'here') startTalking(r, chat, time)
      }
      if (r.due !== undefined && time < r.due) return false
      r.phase = 'returning'
      r.due = undefined
      return true
    }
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
  return goal && goal.kind !== 'wander' && goal.kind !== 'chat' ? goal.spot : undefined
}

/** The aisle tile a routine holds (walking there or lingering, wandering or chatting), if any. */
export function heldTile(r: Routine): Tile | undefined {
  const goal = routineGoal(r)
  return goal && (goal.kind === 'wander' || goal.kind === 'chat') ? goal.tile : undefined
}

/**
 * Whose turn it is in a chat that has started (`lead`: the lead's goal) at routine time `time`:
 * the lead on even turns, the partner on odd ones, each turn `CHAT_TURN_S`; the symbol cycles
 * through CHAT_SYMBOLS from the chat's topic. Undefined before both are there.
 */
export function chatLine(
  lead: ChatGoal,
  time: number
): { lead: boolean; symbol: string } | undefined {
  if (lead.since === undefined) return undefined
  const turn = Math.max(0, Math.floor((time - lead.since) / CHAT_TURN_S))
  return { lead: turn % 2 === 0, symbol: CHAT_SYMBOLS[(lead.topic + turn) % CHAT_SYMBOLS.length] }
}

/** Routine time of the next turn change of a started chat (Infinity before it starts). */
export function nextChatTurn(lead: ChatGoal, time: number): number {
  if (lead.since === undefined) return Infinity
  const turn = Math.max(0, Math.floor((time - lead.since) / CHAT_TURN_S))
  return lead.since + (turn + 1) * CHAT_TURN_S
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

/**
 * Worst-case world px area of a chat bubble in its default slot over a character standing on `t`
 * (US-004 T3): the 12 × 11 symbol box, its tail (up to 7 px at scale 1 / dpr 2) and the layout
 * gap, centred above the head.
 */
function chatBubbleArea(t: Tile): { x: number; y: number; w: number; h: number } {
  return { x: t.x * TILE, y: t.y * TILE - 30, w: TILE, h: 23 }
}

/**
 * True when the chat bubbles of a pair at `spot` (default slot only, US-004 T3) stay clear of the
 * shown labels at their largest: the nameplates anchored at `plates` (world px centres) and, when
 * `overflow`, the "+N" label. Otherwise a nameplate would block the bubble on every turn.
 */
export function chatSpotClear(
  spot: ChatSpot,
  plates: readonly { x: number; y: number }[],
  overflow: boolean
): boolean {
  const labels = plates.map((p) => ({
    x: p.x - LABEL_HALF_W,
    y: p.y - LABEL_ABOVE,
    w: 2 * LABEL_HALF_W,
    h: LABEL_ABOVE + LABEL_BELOW
  }))
  if (overflow) labels.push(OVERFLOW_LABEL)
  return spot.every((t) => !labels.some((l) => overlaps(l, chatBubbleArea(t))))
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

/** Two horizontally adjacent wander tiles (left, right) where two characters can chat. */
export type ChatSpot = readonly [Tile, Tile]

/** Every pair of horizontally adjacent wander tiles (fixed for the shipped layout). */
export const CHAT_SPOTS: readonly ChatSpot[] = WANDER_TILES.flatMap((t) =>
  WANDER_TILES.some((u) => u.x === t.x + 1 && u.y === t.y)
    ? [[t, { x: t.x + 1, y: t.y }] as const]
    : []
)
