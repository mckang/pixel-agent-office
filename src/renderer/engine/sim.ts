// Character world (ADR-003 §3/§4, design §3). Pure: no DOM.
// `reconcile` diffs each OfficeState snapshot into the world (seats never reshuffle); `step`
// advances movement and animation on the fixed 60 Hz clock.
// US-002: one desk cluster per session, a seat per agent. US-003: each character acts out its
// current tool at its desk and raises its hand while an approval blocks it.
// US-004: characters walk. A new agent enters through the door and walks to its seat; a shell
// tool sends it to the server rack, a web tool to the bookshelf (a distinct standing spot per
// character), and it walks back when the tool ends (after a short linger); an agent removed from
// the snapshot walks out of the door and disappears (finished subagents stay seated during the
// store's grace period, as in US-003, then leave). Goals can change mid-walk: the character finishes
// the step to the next tile (or turns back) and follows a new A* path — never a teleport — unless
// it is caught in real churn (goal changes in quick succession for 3 s: at least 3 within 3 s,
// never more than 1 s apart), then it snaps to its seat and works there for a while.
// Characters already present in the first snapshot the world sees (app start / reload) appear
// seated at once: no entrance parade.
// US-005: each present character carries its speech-bubble content (tool + target, or an
// approval request); the overlay places and draws it.
// glanceability US-002: characters and nameplates of quiet sessions (no event for 15 min, see
// src/shared/attention.ts) are marked so the renderers draw them dimmed (`setQuietSessions`).
// glanceability US-001: the blocked characters of a session waiting for an approval carry a
// pulsing marker, and its nameplate the wait age (`setSessionAttention`).
// office-life US-003: resting characters take breaks (routines.ts): the routine picks a lounge
// spot or an aisle tile, the sim walks there and back with the same targets / A* as everything
// else. Any change that ends the rest (a tool, a prompt, an approval, quiet / stale, ambient life
// off) cancels the break and the normal target applies at once.
// office-life US-004: a break may be a chat between two resting characters (routines.ts): the
// one choosing it pulls in a partner, both walk to adjacent tiles, face each other and take
// turns showing a wordless bubble (`Character.chat`). Either one stopping ends it for both.
// office-life US-006: a character typing at its desk emits small sparks (particles.ts); they
// stop with the typing, and ambient life off, leaving the seat or a quiet session clear them.
// tenx-board US-004: a subagent whose type is a 10x role carries it (`Character.role`, roles.ts)
// from the snapshot that first names the type; the renderer draws its tag.
import type { OfficeState, SessionState } from '../../shared/types'
import { DEFAULT_AMBIENT, sameAmbient, type AmbientSettings } from './ambient'
import {
  CLUSTERS,
  DOOR_TILE,
  LOUNGE_SPOTS,
  PLACES,
  POSITION_OFFSETS,
  SOFA_SIT_DY,
  TILE,
  type Place,
  type PlaceKind,
  type Tile
} from './layout'
import { assignPalettes, fnv1a } from './palette'
import { ANIM_FRAMES, IDLE_FRAMES, type CharacterAnim, type Pose } from './characters'
import { agentAction, isHandRaised, placeFor, type Action, type ActionPlace } from './actions'
import { bubbleText, type BubbleContent } from './bubbles'
import { roleOf, type RoleKey } from './roles'
import { findPath } from './path'
import {
  EMPTY_SEATING,
  assignSeats,
  seatKey,
  seatPosition,
  type SeatPosition,
  type SeatRef,
  type SeatingState
} from './seating'
import { nameplateText } from './text'
import { markerFrame, timeToNextPulse } from './cues'
import {
  CHAT_JOIN_S,
  CHAT_SPOTS,
  chatSpotClear,
  WANDER_TILES,
  cancelRoutine,
  chatLine,
  createRoutine,
  heldSpot,
  heldTile,
  isResting,
  joinChat,
  nextChatTurn,
  routineGoal,
  spotsOf,
  updateRoutine,
  type Availability,
  type ChatGoal,
  type ChatPartner,
  type Routine,
  type RoutineGoal
} from './routines'
import {
  clearEmitter,
  createEmitter,
  drawnParticles,
  emitterWait,
  keyboardOrigin,
  updateEmitter,
  type DrawnParticle,
  type Emitter
} from './particles'
import { logAmbientDisabled } from './ambientFailure'

/**
 * `entering`: walking from the door to the seat. `seated`: at the seat (or overflow spot).
 * `walkingToPlace` → `atPlace`: at the rack / bookshelf. `returning`: walking back to the seat.
 * `leaving`: walking to the door; the character is removed when it gets there.
 */
export type CharacterState =
  'entering' | 'seated' | 'walkingToPlace' | 'atPlace' | 'returning' | 'leaving'

export type Facing = 'up' | 'down' | 'left' | 'right'

/**
 * Where a character is headed: its seat, a standing spot at a place, an aisle tile (a wandering
 * break, US-003), or out of the door.
 */
export type Target =
  | { kind: 'home' }
  | { kind: 'place'; place: PlaceKind; spot: number }
  | { kind: 'tile'; tile: Tile }
  | { kind: 'door' }

/** Where the agent's state wants the character: its desk, a place, or gone (out the door). */
export type Want = ActionPlace | 'door'

/** Walking speed (tiles per second). */
export const WALK_SPEED_TILES = 5
const WALK_SPEED_PX = WALK_SPEED_TILES * TILE
/** A churn streak lasting this long (and dense enough, see below) → snap to the seat (AC3). */
export const CHURN_SNAP_S = 3
/** A mid-walk goal change more than this long after the previous one starts a new streak. */
export const CHURN_GAP_S = 1
/** Goal changes needed within the last `CHURN_SNAP_S` for a snap (a start + end is not churn). */
export const CHURN_MIN_CHANGES = 3
/** After a churn snap the character acts out rack / shelf tools at its desk this long. */
export const CHURN_COOLDOWN_S = 5
/** A character stays at the rack / bookshelf this long after its tool ended before walking back. */
export const PLACE_LINGER_S = 1.5

const HOME: Target = { kind: 'home' }
const DOOR: Target = { kind: 'door' }

export interface Character {
  /** `${sessionId}/${agentId}` (design §1). */
  key: string
  sessionId: string
  agentId: string
  isMain: boolean
  /** Index into PALETTES. */
  palette: number
  cluster: number
  seat: SeatRef
  /** The seat (or overflow spot) in the world: tile, seated pose, px incl. offset. */
  home: SeatPosition
  pose: Pose
  /** Mirror the frame (a sideways character walking left). */
  flip: boolean
  /** World px of the character's tile top-left (plus offset), rounded from `px`/`py`. */
  x: number
  y: number
  /** Exact world px position (moves in fractions of a pixel per step). */
  px: number
  py: number
  /** Draw order: larger is drawn later (nearer the viewer). */
  sortY: number
  state: CharacterState
  facing: Facing
  /** The tile the character stands on or last passed (grid position). */
  tile: Tile
  /** Tiles still to walk to, in order (the first is the one being walked to). */
  path: Tile[]
  /** World px end point of the current walk (the target tile plus any sharing offset). */
  dest: { x: number; y: number }
  target: Target
  want: Want
  /** Still in the latest snapshot (false: removed, walking out). */
  present: boolean
  /**
   * Sim time the current churn streak started: the first of a run of mid-walk goal changes, each
   * at most `CHURN_GAP_S` after the previous one. Cleared on arrival or after a gap.
   */
  churnStart: number | undefined
  /** Sim times of the streak's goal changes within the last `CHURN_SNAP_S` (oldest first). */
  churnTimes: number[]
  /** Until this sim time rack / shelf tools are acted out at the desk (after a churn snap). */
  deskUntil: number
  /** Until this sim time the character stays at its place after the tool ended. */
  lingerUntil: number
  /** Animation phase offset (s), so characters don't breathe or type in lockstep. */
  phase: number
  /** What the agent's current tool maps to (US-003). */
  action: Action
  /** Waiting for an approval that blocks this agent: the hand is up (overrides `action`). */
  raisedHand: boolean
  /** The animation played (`walk` / `walkRaise` while walking). */
  anim: CharacterAnim
  /** The PC at this character's desk is on (seated there and running a tool). */
  screenOn: boolean
  /** Current frame of `anim`. */
  frame: number
  /** Speech bubble (US-005): current tool + target or approval request; none when idle. */
  bubble: BubbleContent | undefined
  /**
   * Attention cue (glanceability): `waiting` → this character is blocked by its session's
   * approval wait (marker above the head); `quiet` → its session is quiet (drawn dimmed).
   */
  attention: CharacterAttention
  /** Approval marker frame (0 / 1, pulsing) while `attention === 'waiting'`, else -1. */
  marker: number
  /** The session's status and wait as of the latest snapshot (routine eligibility, US-003). */
  session: Pick<SessionState, 'status' | 'waiting'> | undefined
  /** Idle routine (office-life US-003). */
  routine: Routine
  /**
   * Chat symbol shown now (office-life US-004): set only while chatting and it is this
   * character's turn; one of CHAT_SYMBOLS, never session data.
   */
  chat: string | undefined
  /** Typing sparks (office-life US-006). */
  particles: Emitter
  /**
   * 10x role of a subagent (tenx-board US-004): from its agent type, updated when the type
   * arrives after spawn (unknown → typed); undefined for the main agent and every other type.
   */
  role?: RoleKey
}

/** Per-character attention cue (glanceability design §3). */
export type CharacterAttention = 'waiting' | 'quiet' | null

export interface Nameplate {
  cluster: number
  sessionId: string
  /** Sanitized project name (not yet truncated: that depends on the overlay's scale). */
  text: string
  /** World px: centre of the label (its height depends on the overlay's scale). */
  x: number
  y: number
  /** The session is quiet: the overlay draws the nameplate dimmed (glanceability US-002). */
  quiet?: boolean
  /** The session waits for an approval: its wait age (`0:42`, `12m stale?`; US-001). */
  wait?: string
  /** The session belongs to a run started from the app: a "▶" plaque (command-center US-001). */
  appRun?: true
}

export interface World {
  seating: SeatingState
  /** Palette index per seated session. */
  palettes: Map<string, number>
  characters: Map<string, Character>
  nameplates: Nameplate[]
  /** Sessions without a desk (shown as "+N"). */
  overflow: number
  /** Simulation time, seconds. */
  time: number
  /** Bumped whenever anything visible changes (frame, position, characters, nameplates). */
  version: number
  /** A snapshot has been applied (later newcomers walk in; the first snapshot's are seated). */
  initialized: boolean
  /** The latest snapshot (re-applied when a held seat is released). */
  snapshot: Pick<OfficeState, 'sessions'> | undefined
  /** A character removed from the snapshot has walked out: its seat / cluster is free now. */
  released: boolean
  /** Bumped whenever nameplates or the "+N" count may have changed (overlay redraw). */
  labelsVersion: number
  /** Sessions currently quiet (glanceability US-002); set by `setQuietSessions`. */
  quiet: ReadonlySet<string>
  /**
   * Sessions waiting for an approval → their wait age text (glanceability US-001); set by
   * `setSessionAttention`.
   */
  waits: ReadonlyMap<string, string>
  /** Effective ambient settings (office-life US-007); set by `setAmbient`. */
  ambient: AmbientSettings
  /** A routine update threw: routines stay off for the rest of the run (design §11). */
  routinesOff: boolean
  /**
   * Clock of the idle routines' timers (rest delay, linger, cooldown), seconds. Runs at
   * `routineSpeed` × the sim clock; equals `time` unless an E2E probe sped it up.
   */
  routineTime: number
  /** 1 normally; > 1 only from the scene-probe-gated E2E probe (`setRoutineSpeed`). */
  routineSpeed: number
  /**
   * The routine (or typing-effects) error to report from the next `step` (the loop logs it),
   * then cleared.
   */
  routineError: unknown
  /**
   * A typing-effects (particles) update threw: every spark is cleared and none is spawned for the
   * rest of the run; the sim step goes on for every character (OL-SRE-1).
   */
  effectsOff: boolean
}

/** Upper bound of `setRoutineSpeed`. */
export const MAX_ROUTINE_SPEED = 100

/**
 * E2E only (scene probe gate in OfficeView): routine timers run `speed` × faster so a break can
 * be observed without waiting 20 s of real time. Walking, animation and every other timer keep
 * the sim clock. Non-finite values are ignored; clamped to [1, MAX_ROUTINE_SPEED]. True when it
 * changed.
 */
export function setRoutineSpeed(world: World, speed: number): boolean {
  if (typeof speed !== 'number' || !Number.isFinite(speed)) return false
  const next = Math.min(MAX_ROUTINE_SPEED, Math.max(1, speed))
  if (next === world.routineSpeed) return false
  world.routineSpeed = next
  return true
}

/** Idle cycle: frame 0 for most of it, frame 1 (bob + blink) briefly. */
export const IDLE_CYCLE_S = 1.6
const IDLE_SECOND_FRAME_S = 0.35

export function createWorld(): World {
  return {
    seating: EMPTY_SEATING,
    palettes: new Map(),
    characters: new Map(),
    nameplates: [],
    overflow: 0,
    time: 0,
    version: 0,
    initialized: false,
    snapshot: undefined,
    released: false,
    labelsVersion: 0,
    quiet: new Set(),
    waits: new Map(),
    ambient: { ...DEFAULT_AMBIENT },
    routinesOff: false,
    routineError: undefined,
    effectsOff: false,
    routineTime: 0,
    routineSpeed: 1
  }
}

/**
 * Stores the effective ambient settings (office-life US-007; from prefs + Reduce motion). True
 * when they changed. `life` off ends breaks in progress at the next step (US-003).
 */
export function setAmbient(world: World, next: AmbientSettings): boolean {
  if (sameAmbient(world.ambient, next)) return false
  world.ambient = { life: next.life, dayNight: next.dayNight, sound: next.sound }
  // US-006 AC4: no sparks without ambient life, not even the ones still alive.
  if (!next.life) {
    let cleared = false
    for (const c of world.characters.values()) if (clearEmitter(c.particles)) cleared = true
    if (cleared) world.version++
  }
  return true
}

export function characterKey(sessionId: string, agentId: string): string {
  return `${sessionId}/${agentId}`
}

function idleFrame(time: number, phase: number): number {
  const t = (time + phase) % IDLE_CYCLE_S
  return t >= IDLE_CYCLE_S - IDLE_SECOND_FRAME_S ? 1 % IDLE_FRAMES : 0
}

/** Seconds per frame of the action animations (ADR-003 §3: sprite cadence ~2–7 fps). */
export const ANIM_FRAME_S: Record<Exclude<CharacterAnim, 'idle'>, number> = {
  type: 0.15,
  read: 0.8,
  work: 0.45,
  raise: 0.3,
  walk: 0.15,
  walkRaise: 0.15
}

/** Frame of `anim` at simulation time `time`. */
export function animFrame(anim: CharacterAnim, time: number, phase: number): number {
  if (anim === 'idle') return idleFrame(time, phase)
  return Math.floor((time + phase) / ANIM_FRAME_S[anim]) % ANIM_FRAMES[anim]
}

/**
 * The animation for an action at the desk. Rack (shell) and bookshelf (web) actions are acted
 * out at the desk with the generic working animation only while the character stays there (after
 * a churn snap); normally it walks to the place (US-004).
 */
export function animFor(action: Action, raisedHand: boolean): CharacterAnim {
  if (raisedHand) return 'raise'
  if (action === 'type' || action === 'read' || action === 'idle') return action
  return 'work'
}

/** The animation at a place: working at the rack, reading at the shelf; idle while lingering. */
function placeAnim(c: Character): CharacterAnim {
  if (c.raisedHand) return 'raise'
  if (c.target.kind !== 'place' || placeFor(c.action) !== c.target.place) return 'idle'
  return c.target.place === 'RACK' ? 'work' : 'read'
}

export function isWalking(state: CharacterState): boolean {
  return (
    state === 'entering' ||
    state === 'walkingToPlace' ||
    state === 'returning' ||
    state === 'leaving'
  )
}

const isSeatedPose = (pose: Pose): boolean => pose === 'sitDown' || pose === 'sitUp'

/** Sort key of a character at a position: seated ones sit mid-tile, standing ones at their feet. */
function sortYFor(pose: Pose, y: number): number {
  return isSeatedPose(pose) ? y + 8 : y + 15
}

function walkPose(facing: Facing): Pose {
  if (facing === 'up') return 'standUp'
  if (facing === 'down') return 'standDown'
  return 'standSide'
}

function facingOf(dx: number, dy: number): Facing {
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left'
  return dy > 0 ? 'down' : 'up'
}

const placesOf = (kind: PlaceKind): readonly Place[] => PLACES.filter((p) => p.kind === kind)

/** The spots of each place in PLACES order (LOUNGE: the order of LOUNGE_SPOTS). */
const PLACE_SPOTS: Record<PlaceKind, readonly Place[]> = {
  RACK: placesOf('RACK'),
  BOOKSHELF: placesOf('BOOKSHELF'),
  LOUNGE: placesOf('LOUNGE')
}

/**
 * Standing spot `spot` at a place: spots 0..3 are the tiles in front of the furniture; beyond
 * that characters share them with a small offset (never exactly on top of each other).
 */
export function placeSpot(place: PlaceKind, spot: number): { tile: Tile; x: number; y: number } {
  const spots = PLACE_SPOTS[place]
  const { tile } = spots[spot % spots.length]
  const [dx, dy] = POSITION_OFFSETS[Math.floor(spot / spots.length) % POSITION_OFFSETS.length]
  return { tile, x: tile.x * TILE + dx, y: tile.y * TILE + dy }
}

/** Direction a character faces at spot `spot` of `place` (its furniture; the sofa: the room). */
export function placeFacing(place: PlaceKind, spot: number): Facing {
  const spots = PLACE_SPOTS[place]
  return spots[spot % spots.length].facing
}

/** The lowest spot at `place` no other character is headed to or standing at. */
function freeSpot(world: World, self: Character, place: PlaceKind): number {
  const used = new Set<number>()
  for (const c of world.characters.values()) {
    if (c !== self && c.target.kind === 'place' && c.target.place === place) used.add(c.target.spot)
  }
  let spot = 0
  while (used.has(spot)) spot++
  return spot
}

function sameTarget(a: Target, b: Target): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'place' && b.kind === 'place') return a.place === b.place && a.spot === b.spot
  if (a.kind === 'tile' && b.kind === 'tile') return a.tile.x === b.tile.x && a.tile.y === b.tile.y
  return true
}

/** Lounge spots and aisle tiles are only ever routine goals (never a tool's place). */
function isRoutineTarget(t: Target): boolean {
  return t.kind === 'tile' || (t.kind === 'place' && t.place === 'LOUNGE')
}

function goalTarget(goal: RoutineGoal): Target {
  return goal.kind === 'wander' || goal.kind === 'chat'
    ? { kind: 'tile', tile: goal.tile }
    : { kind: 'place', place: 'LOUNGE', spot: goal.spot }
}

/** On a sofa seat (sits there: sitUp, sunk into the cushions). */
function onSofa(c: Character): boolean {
  return (
    c.state === 'atPlace' &&
    c.target.kind === 'place' &&
    c.target.place === 'LOUNGE' &&
    LOUNGE_SPOTS[c.target.spot]?.use === 'sofa'
  )
}

function destOf(c: Character, target: Target): { tile: Tile; x: number; y: number } {
  if (target.kind === 'place') return placeSpot(target.place, target.spot)
  if (target.kind === 'tile') {
    return { tile: target.tile, x: target.tile.x * TILE, y: target.tile.y * TILE }
  }
  if (target.kind === 'door') {
    return { tile: DOOR_TILE, x: DOOR_TILE.x * TILE, y: DOOR_TILE.y * TILE }
  }
  return { tile: c.home.tile, x: c.home.x, y: c.home.y }
}

/** Where the character should be headed now, given what its agent wants. */
function desiredTarget(world: World, c: Character): Target {
  if (c.want === 'door') return DOOR
  if (c.want !== 'desk' && world.time >= c.deskUntil) {
    if (c.target.kind === 'place' && c.target.place === c.want) return c.target
    return { kind: 'place', place: c.want, spot: freeSpot(world, c, c.want) }
  }
  if (c.state === 'atPlace' && c.target.kind === 'place' && world.time < c.lingerUntil) {
    return c.target
  }
  const goal = routineGoal(c.routine)
  if (goal) return goalTarget(goal)
  return HOME
}

/** Resting = may take or continue a break (design §6 eligibility, routines.isResting). */
function restingOf(world: World, c: Character): boolean {
  return isResting({
    present: c.present,
    session: c.session,
    noTool: c.action === 'idle',
    raisedHand: c.raisedHand,
    quiet: world.quiet.has(c.sessionId),
    life: world.ambient.life
  })
}

/**
 * Lounge spots and aisle tiles nobody else holds or is headed to (US-003 reservation), chat
 * spots with both tiles free, and the characters a chat could pair with (US-004): resting,
 * seated at their own seat, not on a break, their next break due within CHAT_JOIN_S (about to
 * choose too).
 */
function availability(world: World, self: Character): Availability {
  const spots = new Set<number>()
  const tiles = new Set<string>()
  for (const c of world.characters.values()) {
    if (c === self) continue
    const spot = heldSpot(c.routine)
    if (spot !== undefined) spots.add(spot)
    if (c.target.kind === 'place' && c.target.place === 'LOUNGE') spots.add(c.target.spot)
    const tile = heldTile(c.routine) ?? (c.target.kind === 'tile' ? c.target.tile : undefined)
    if (tile) tiles.add(`${tile.x},${tile.y}`)
  }
  const free = (t: Tile): boolean => !tiles.has(`${t.x},${t.y}`)
  return {
    freeSpots: (use) => spotsOf(use).filter((i) => !spots.has(i)),
    freeTiles: () => WANDER_TILES.filter(free),
    // US-004 T3: a chat bubble has its default slot only, so pairs whose bubbles a shown label
    // would block are not offered.
    chatSpots: () =>
      CHAT_SPOTS.filter(
        (spot) =>
          free(spot[0]) &&
          free(spot[1]) &&
          chatSpotClear(spot, world.nameplates, world.overflow > 0)
      ),
    partners: () => {
      const out: ChatPartner[] = []
      for (const c of world.characters.values()) {
        if (c === self || c.state !== 'seated' || c.target.kind !== 'home') continue
        const r = c.routine
        if (r.phase !== 'seated' || r.due === undefined) continue
        if (r.due - world.routineTime > CHAT_JOIN_S || !restingOf(world, c)) continue
        const left = self.home.x < c.home.x || (self.home.x === c.home.x && self.key < c.key)
        out.push({ key: c.key, left })
      }
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    }
  }
}

/** A chat goal's partner (US-004) still in this very chat: at its tile, on its way, or gone. */
function partnerOf(world: World, c: Character, goal: ChatGoal): 'here' | 'coming' | 'gone' {
  const p = world.characters.get(goal.partner)
  const theirs = p?.routine.goal
  if (!p || theirs?.kind !== 'chat' || theirs.partner !== c.key) return 'gone'
  if (p.routine.phase === 'lingering') return 'here'
  return p.routine.phase === 'walkingOut' ? 'coming' : 'gone'
}

/**
 * The symbol `c` shows now (US-004): while both chatters are at their tiles and talking, on
 * its turn; otherwise none.
 */
function chatOf(world: World, c: Character): string | undefined {
  const goal = c.routine.goal
  if (c.routine.phase !== 'lingering' || goal?.kind !== 'chat' || c.state !== 'atPlace') {
    return undefined
  }
  if (partnerOf(world, c, goal) !== 'here') return undefined
  const theirs = world.characters.get(goal.partner)?.routine.goal as ChatGoal
  const line = chatLine(goal.lead ? goal : theirs, world.routineTime)
  return line && line.lead === goal.lead ? line.symbol : undefined
}

/** Re-derives every character's chat symbol; true when any changed. */
function updateChats(world: World): boolean {
  let changed = false
  for (const c of world.characters.values()) {
    const chat = chatOf(world, c)
    if (chat !== c.chat) {
      c.chat = chat
      changed = true
    }
  }
  return changed
}

/**
 * Advances the character's routine (US-003) from its agent's state, the session cues and the
 * ambient settings. A throw turns routines off for the rest of the run (every break ends; the
 * error is reported from the next `step`).
 */
function updateRoutineOf(world: World, c: Character): void {
  if (world.routinesOff) {
    if (c.routine.phase !== 'seated') cancelRoutine(c.routine)
    return
  }
  try {
    const resting = restingOf(world, c)
    const goal = routineGoal(c.routine)
    const arrived =
      c.state === 'atPlace' && goal !== undefined && sameTarget(c.target, goalTarget(goal))
    const before = c.routine.phase
    updateRoutine(
      c.routine,
      world.routineTime,
      {
        resting,
        seated: c.state === 'seated' && c.target.kind === 'home',
        arrived,
        ...(goal?.kind === 'chat' && { partner: partnerOf(world, c, goal) })
      },
      availability(world, c)
    )
    const chat = c.routine.goal
    if (before === 'seated' && c.routine.phase === 'walkingOut' && chat?.kind === 'chat') {
      // US-004: the chosen partner gets up too (it was resting and about to choose).
      const partner = world.characters.get(chat.partner)
      if (partner) joinChat(partner.routine, c.key, chat)
    }
  } catch (error) {
    if (!world.routinesOff) logAmbientDisabled('routines', error)
    world.routinesOff = true
    world.routineError ??= error
    for (const other of world.characters.values()) cancelRoutine(other.routine)
  }
}

/** Plans the walk to `target` from where the character is (finishing its current step first). */
function setRoute(world: World, c: Character, target: Target): void {
  c.target = target
  const dest = destOf(c, target)
  c.dest = { x: dest.x, y: dest.y }
  c.state =
    target.kind === 'door'
      ? 'leaving'
      : target.kind === 'place' || target.kind === 'tile'
        ? 'walkingToPlace'
        : c.state === 'entering'
          ? 'entering'
          : 'returning'
  const start = c.path.length > 0 ? c.path[0] : c.tile
  const route = findPath(start, dest.tile)
  if (!route) {
    // Unreachable (never for the shipped layout): appear at the destination instead of sticking.
    c.path = []
    c.tile = { ...dest.tile }
    c.px = dest.x
    c.py = dest.y
    arrive(world, c)
    return
  }
  const back = route[1]
  if (c.path.length > 0 && back && back.x === c.tile.x && back.y === c.tile.y) {
    // Turning around between two tiles: head straight back instead of finishing the step.
    c.path = route.slice(1).map((t) => ({ ...t }))
  } else {
    c.path = route.map((t) => ({ ...t }))
  }
}

/** Puts the character in its seat at once (churn guard) and keeps it at the desk for a while. */
function snapHome(world: World, c: Character): void {
  c.target = HOME
  c.path = []
  c.tile = { ...c.home.tile }
  c.px = c.home.x
  c.py = c.home.y
  c.dest = { x: c.home.x, y: c.home.y }
  c.deskUntil = world.time + CHURN_COOLDOWN_S
  arrive(world, c)
}

function endChurn(c: Character): void {
  c.churnStart = undefined
  c.churnTimes = []
}

/** Ends a churn streak once no goal change happened for `CHURN_GAP_S`. */
function expireChurn(world: World, c: Character): void {
  if (c.churnStart === undefined) return
  const last = c.churnTimes[c.churnTimes.length - 1] ?? c.churnStart
  if (world.time - last > CHURN_GAP_S) endChurn(c)
}

/**
 * Heads for `target`. Mid-walk goal changes build a churn streak; the character snaps to its
 * seat only when the streak has lasted `CHURN_SNAP_S` and holds at least `CHURN_MIN_CHANGES`
 * changes within that window — an ordinary tool start / end during a long walk turns it around.
 * Changes to or from a break's goal (US-003) are not churn.
 */
function retarget(world: World, c: Character, target: Target): void {
  if (sameTarget(c.target, target)) return
  const routine = isRoutineTarget(c.target) || isRoutineTarget(target)
  if (isWalking(c.state) && target.kind !== 'door' && !routine) {
    expireChurn(world, c)
    if (c.churnStart === undefined) c.churnStart = world.time
    const since = world.time - CHURN_SNAP_S
    c.churnTimes = c.churnTimes.filter((t) => t >= since - 1e-9)
    c.churnTimes.push(world.time)
    if (
      world.time - c.churnStart >= CHURN_SNAP_S - 1e-9 &&
      c.churnTimes.length >= CHURN_MIN_CHANGES
    ) {
      snapHome(world, c)
      return
    }
  }
  setRoute(world, c, target)
}

function arrive(world: World, c: Character): void {
  endChurn(c)
  if (c.target.kind === 'door') {
    world.characters.delete(c.key)
    world.released = true
    return
  }
  if (c.target.kind === 'place') {
    c.state = 'atPlace'
    c.facing = placeFacing(c.target.place, c.target.spot)
  } else if (c.target.kind === 'tile') {
    // A wandering break: stands where it stopped, facing the way it walked; a chatter faces
    // its partner (US-004).
    c.state = 'atPlace'
    const goal = c.routine.goal
    if (goal?.kind === 'chat' && sameTarget(c.target, goalTarget(goal))) c.facing = goal.facing
  } else {
    c.state = 'seated'
    c.facing = c.home.pose === 'sitDown' || c.home.pose === 'standDown' ? 'down' : 'up'
  }
}

/** Moves a walking character by `dt` seconds of walking; handles arrival. */
function move(world: World, c: Character, dt: number): void {
  let budget = WALK_SPEED_PX * dt
  while (budget > 0) {
    const next = c.path[0]
    const tx = next ? next.x * TILE : c.dest.x
    const ty = next ? next.y * TILE : c.dest.y
    const dx = tx - c.px
    const dy = ty - c.py
    const d = Math.hypot(dx, dy)
    if (d > 0) c.facing = facingOf(dx, dy)
    if (d <= budget) {
      c.px = tx
      c.py = ty
      budget -= d
      if (next) {
        c.tile = c.path.shift()!
        continue
      }
      arrive(world, c)
      return
    }
    c.px += (dx / d) * budget
    c.py += (dy / d) * budget
    budget = 0
  }
}

/** Derives pose, animation, frame, screen and draw position; true when anything visible changed. */
function updateLook(world: World, c: Character): boolean {
  let pose: Pose
  let flip = false
  let anim: CharacterAnim
  if (isWalking(c.state)) {
    pose = walkPose(c.facing)
    flip = c.facing === 'left'
    anim = c.raisedHand ? 'walkRaise' : 'walk'
  } else if (onSofa(c)) {
    // US-003: seated on the sofa, back to the viewer (sunk in: see SOFA_SIT_DY).
    pose = 'sitUp'
    anim = placeAnim(c)
  } else if (c.state === 'atPlace') {
    // Facing the furniture: up at the rack / bookshelf, sideways at a lounge machine (US-002).
    pose = walkPose(c.facing)
    flip = c.facing === 'left'
    anim = placeAnim(c)
  } else {
    pose = c.home.pose
    anim = animFor(c.action, c.raisedHand)
  }
  const screenOn = c.state === 'seated' && c.seat.kind === 'seat' && c.action !== 'idle'
  const frame = animFrame(anim, world.time, c.phase)
  const marker = c.attention === 'waiting' ? markerFrame(world.time) : -1
  const x = Math.round(c.px)
  const y = Math.round(c.py) + (onSofa(c) ? SOFA_SIT_DY : 0)
  const changed =
    pose !== c.pose ||
    flip !== c.flip ||
    anim !== c.anim ||
    frame !== c.frame ||
    x !== c.x ||
    y !== c.y ||
    screenOn !== c.screenOn ||
    marker !== c.marker
  c.marker = marker
  c.pose = pose
  c.flip = flip
  c.anim = anim
  c.frame = frame
  c.x = x
  c.y = y
  c.sortY = sortYFor(pose, y)
  c.screenOn = screenOn
  return changed
}

function spawn(
  world: World,
  key: string,
  sessionId: string,
  agentId: string,
  cluster: number,
  seat: SeatRef,
  seated: boolean
): Character {
  const home = seatPosition(cluster, seat)
  const start = seated ? home : { tile: DOOR_TILE, x: DOOR_TILE.x * TILE, y: DOOR_TILE.y * TILE }
  const c: Character = {
    key,
    sessionId,
    agentId,
    isMain: false,
    palette: world.palettes.get(sessionId) ?? 0,
    cluster,
    seat,
    home,
    pose: seated ? home.pose : 'standUp',
    flip: false,
    x: start.x,
    y: start.y,
    px: start.x,
    py: start.y,
    sortY: 0,
    state: seated ? 'seated' : 'entering',
    facing: seated ? 'down' : 'up',
    tile: { ...start.tile },
    path: [],
    dest: { x: start.x, y: start.y },
    target: seated ? HOME : DOOR,
    want: 'desk',
    present: true,
    churnStart: undefined,
    churnTimes: [],
    deskUntil: 0,
    lingerUntil: 0,
    phase: ((fnv1a(key) % 1000) / 1000) * IDLE_CYCLE_S,
    action: 'idle',
    raisedHand: false,
    anim: 'idle',
    screenOn: false,
    frame: 0,
    bubble: undefined,
    attention: null,
    marker: -1,
    session: undefined,
    routine: createRoutine(key),
    chat: undefined,
    particles: createEmitter(key)
  }
  world.characters.set(key, c)
  return c
}

/**
 * A character's attention cue from the stored session cues: `waiting` when its session waits for
 * an approval (per the attention model) and the wait blocks this very character (raised hand:
 * `approval.agentIds`, or main for an orphaned wait); `quiet` when its session is quiet.
 * Characters walking out never carry a cue.
 */
function attentionFor(world: World, c: Character): CharacterAttention {
  if (!c.present) return null
  if (c.raisedHand && world.waits.has(c.sessionId)) return 'waiting'
  return world.quiet.has(c.sessionId) ? 'quiet' : null
}

function isPresent(sessions: OfficeState['sessions'], sessionId: string, agentId: string): boolean {
  const agents = sessions[sessionId]?.agents
  return typeof agents === 'object' && agents !== null && Object.hasOwn(agents, agentId)
}

/**
 * Applies a snapshot. New agents of seated sessions enter through the door (seated at once in
 * the world's first snapshot); agents gone from the snapshot walk out (their seats are held
 * until they are gone); every character's action, raised hand and goal (desk, rack,
 * bookshelf) follow its agent's current activity and its session's approval wait.
 */
export function reconcile(world: World, state: Pick<OfficeState, 'sessions'>): void {
  const sessions = state.sessions ?? {}
  const initial = !world.initialized
  world.initialized = true
  world.snapshot = state

  const held = new Map<number, Set<string>>()
  for (const c of world.characters.values()) {
    if (isPresent(sessions, c.sessionId, c.agentId)) continue
    let seats = held.get(c.cluster)
    if (!seats) held.set(c.cluster, (seats = new Set()))
    seats.add(seatKey(c.seat))
  }
  world.seating = assignSeats(world.seating, { sessions }, held)
  const seated = world.seating.clusters.filter((id): id is string => id !== undefined)
  world.palettes = assignPalettes(world.palettes, seated)

  const wanted = new Set<string>()
  for (const [sessionId, seats] of world.seating.seats) {
    const cluster = world.seating.clusters.indexOf(sessionId)
    const session = sessions[sessionId]
    for (const [agentId, seat] of seats) {
      const key = characterKey(sessionId, agentId)
      wanted.add(key)
      const agent = session?.agents?.[agentId]
      let c = world.characters.get(key)
      const spawned = !c
      if (!c) c = spawn(world, key, sessionId, agentId, cluster, seat, initial)
      c.present = true
      c.isMain = agent?.isMain === true
      c.role = c.isMain ? undefined : roleOf(agent?.type)
      c.palette = world.palettes.get(sessionId) ?? c.palette
      c.action = agentAction(agent)
      c.raisedHand = isHandRaised(session, agentId, c.isMain)
      c.session = session && { status: session.status, waiting: session.waiting }
      c.bubble = bubbleText(c, agent, session)
      c.attention = attentionFor(world, c)
      if (c.cluster !== cluster || seatKey(c.seat) !== seatKey(seat)) {
        // Only when an agent that was walking out comes back: it may get another seat.
        c.cluster = cluster
        c.seat = seat
        c.home = seatPosition(cluster, seat)
        if (c.target.kind === 'home') setRoute(world, c, HOME)
      }
      const want: Want = placeFor(c.action)
      if (c.want !== want && c.state === 'atPlace') c.lingerUntil = world.time + PLACE_LINGER_S
      c.want = want
      // Interrupt (US-003): a snapshot that ends the rest cancels the break before the target.
      updateRoutineOf(world, c)
      const target = desiredTarget(world, c)
      if (spawned && !initial) setRoute(world, c, target)
      else retarget(world, c, target)
      if (world.characters.has(key)) updateLook(world, c)
    }
  }
  for (const c of world.characters.values()) {
    if (wanted.has(c.key)) continue
    c.present = false
    c.want = 'door'
    c.action = 'idle'
    c.raisedHand = false
    c.bubble = undefined
    c.attention = null
    cancelRoutine(c.routine)
    retarget(world, c, DOOR)
    if (world.characters.has(c.key)) updateLook(world, c)
  }
  // US-004: a chat ended by this snapshot (either partner) loses its bubble at once.
  updateChats(world)

  world.nameplates = world.seating.clusters.flatMap((sessionId, cluster) => {
    if (sessionId === undefined) return []
    const anchor = CLUSTERS[cluster].nameplatePx
    const text = nameplateText(sessions[sessionId]?.project, sessionId)
    const quiet = world.quiet.has(sessionId)
    const wait = world.waits.get(sessionId)
    const appRun = sessions[sessionId]?.appRun === true
    return [
      {
        cluster,
        sessionId,
        text,
        x: anchor.x,
        y: anchor.y,
        quiet,
        ...(wait && { wait }),
        ...(appRun && { appRun: true as const })
      }
    ]
  })
  world.overflow = world.seating.waiting.length
  world.labelsVersion++
  world.version++
}

/**
 * Applies the session cues of the attention model: `quiet` sessions are drawn dimmed, `waits`
 * (session → wait age text) marks the blocked characters of each waiting session and shows the
 * age on its nameplate (every other session gets no cue). Returns true (and bumps `version` /
 * `labelsVersion`) when anything visible changed. The cues are kept, so characters reconciled
 * later get the same ones.
 */
export function setSessionAttention(
  world: World,
  quiet: ReadonlySet<string>,
  waits: ReadonlyMap<string, string>
): boolean {
  const waitingBefore = [...world.waits.keys()].sort().join('\u0000')
  world.quiet = new Set(quiet)
  world.waits = new Map(waits)
  // The floor tint follows the set of waiting sessions.
  let changed = waitingBefore !== [...world.waits.keys()].sort().join('\u0000')
  for (const c of world.characters.values()) {
    const attention = attentionFor(world, c)
    if (attention !== c.attention) {
      c.attention = attention
      if (world.characters.has(c.key)) updateLook(world, c)
      changed = true
    }
  }
  let platesChanged = false
  for (const plate of world.nameplates) {
    const next = quiet.has(plate.sessionId)
    if (next !== (plate.quiet === true)) {
      plate.quiet = next
      platesChanged = true
    }
    const wait = world.waits.get(plate.sessionId)
    if (wait !== plate.wait) {
      if (wait) plate.wait = wait
      else delete plate.wait
      platesChanged = true
    }
  }
  if (platesChanged) world.labelsVersion++
  if (changed || platesChanged) world.version++
  return changed || platesChanged
}

/**
 * Marks the characters and nameplates of `quiet` sessions as quiet (and every other one as
 * not), keeping the approval cues. Returns true when anything changed (see
 * `setSessionAttention`).
 */
export function setQuietSessions(world: World, quiet: ReadonlySet<string>): boolean {
  return setSessionAttention(world, quiet, world.waits)
}

/** Clusters of the sessions waiting for an approval (their floor is tinted). */
export function waitingClusters(world: World): number[] {
  const out: number[] = []
  world.seating.clusters.forEach((sessionId, cluster) => {
    if (sessionId !== undefined && world.waits.has(sessionId)) out.push(cluster)
  })
  return out
}

/** Advances the world by `dt` seconds; returns true when something visible changed. */
export function step(world: World, dt: number): boolean {
  const seconds = Math.max(0, dt)
  world.time += seconds
  world.routineTime += seconds * world.routineSpeed
  let changed = false
  for (const c of [...world.characters.values()]) {
    expireChurn(world, c)
    if (isWalking(c.state)) move(world, c, seconds)
    if (!world.characters.has(c.key)) {
      changed = true
      continue
    }
    updateRoutineOf(world, c)
    const target = desiredTarget(world, c)
    if (!sameTarget(target, c.target)) {
      retarget(world, c, target)
      changed = true
      if (!world.characters.has(c.key)) continue
    }
    if (updateLook(world, c)) changed = true
    if (updateParticlesOf(world, c)) changed = true
  }
  if (updateChats(world)) changed = true
  if (world.released) {
    // A seat or cluster held by a character walking out is free: seat whoever waits for it.
    world.released = false
    if (world.snapshot) reconcile(world, world.snapshot)
    changed = true
  }
  if (changed) world.version++
  const error = world.routineError
  if (error !== undefined) {
    world.routineError = undefined
    throw error
  }
  return changed
}

/**
 * Advances the character's typing sparks (US-006): spawning while it types at its own desk;
 * the live ones finish their short life after it stops; cleared at once when it is not seated
 * at its desk, its session is quiet (drawn dimmed) or ambient life is off. True when what is
 * drawn changed.
 */
function updateParticlesOf(world: World, c: Character): boolean {
  if (world.effectsOff) return false
  try {
    return updateEmitterOf(world, c)
  } catch (error) {
    disableEffects(world, error)
    return true
  }
}

/**
 * Fail-safe (OL-SRE-1, QA-R1): effects off for the run, every spark gone, the step goes on for
 * the other characters; the error is reported once from the next step (like a routine throw).
 * Tripped by a throw in the emitter update, wait (`timeUntilChange`) or draw list
 * (`worldParticles`), so a corrupt emitter can neither stop the step nor stall the loop.
 */
function disableEffects(world: World, error: unknown): void {
  if (world.effectsOff) return
  world.effectsOff = true
  world.routineError ??= error
  logAmbientDisabled('effects', error)
  for (const other of world.characters.values()) {
    try {
      clearEmitter(other.particles)
    } catch {
      other.particles = createEmitter(other.key)
    }
  }
}

function updateEmitterOf(world: World, c: Character): boolean {
  const atDesk = c.state === 'seated' && c.target.kind === 'home' && c.seat.kind === 'seat'
  if (!atDesk || !world.ambient.life || c.attention === 'quiet') return clearEmitter(c.particles)
  const origin = c.anim === 'type' ? keyboardOrigin(c.pose, c.x, c.y) : undefined
  return updateEmitter(c.particles, world.time, origin)
}

/** Every live typing spark (US-006), keyed by its character, for the world renderer. */
export function worldParticles(world: World): DrawnParticle[] {
  if (world.effectsOff) return []
  try {
    return drawnParticles([...world.characters.values()].map((c) => [c.key, c.particles] as const))
  } catch (error) {
    disableEffects(world, error)
    return []
  }
}

/**
 * True when nothing is going to change on its own except sprite frames: nobody walks, nobody
 * lingers at a place, no desk cooldown is pending (tests step until this holds).
 */
export function isSettled(world: World): boolean {
  for (const c of world.characters.values()) {
    if (isWalking(c.state)) return false
    if (c.want !== 'desk' && c.want !== 'door' && c.deskUntil > world.time) return false
    if (c.state === 'atPlace' && (c.target.kind !== 'place' || c.want !== c.target.place)) {
      return false
    }
  }
  return !world.released
}

/** True while there is anything to animate. */
export function isAnimating(world: World): boolean {
  return world.characters.size > 0
}

/** True while any character walks (the loop must then run every step). */
export function isMoving(world: World): boolean {
  for (const c of world.characters.values()) if (isWalking(c.state)) return true
  return false
}

/** Seconds of simulation time until `anim`'s frame next changes (always > 0). */
export function timeToNextFrame(anim: CharacterAnim, time: number, phase: number): number {
  const t = time + phase
  if (anim === 'idle') {
    const inCycle = t % IDLE_CYCLE_S
    const second = IDLE_CYCLE_S - IDLE_SECOND_FRAME_S
    const left = inCycle < second ? second - inCycle : IDLE_CYCLE_S - inCycle
    return left > 0 ? left : IDLE_CYCLE_S
  }
  const period = ANIM_FRAME_S[anim]
  const left = (Math.floor(t / period) + 1) * period - t
  return left > 0 ? left : period
}

/**
 * Seconds until something visible changes on its own: 0 while anyone walks (movement every
 * step), else the nearest sprite frame change (incl. an approval marker's pulse) or timed goal
 * change (end of a linger at a place
 * or of the desk cooldown after a churn snap); `Infinity` with no characters. The render loop
 * sleeps this long (QA US-002 m8), so it must never overshoot a pending change. A throwing
 * spark emitter trips the effects fail-safe here (QA-R1) instead of throwing, so the loop never
 * stalls on it.
 */
export function timeUntilChange(world: World): number {
  let next = Infinity
  for (const c of world.characters.values()) {
    if (isWalking(c.state)) return 0
    next = Math.min(next, timeToNextFrame(c.anim, world.time, c.phase))
    if (c.attention === 'waiting') next = Math.min(next, timeToNextPulse(world.time))
    if (c.want !== 'desk' && c.want !== 'door' && c.deskUntil > world.time) {
      next = Math.min(next, c.deskUntil - world.time)
    }
    if (c.state === 'atPlace' && c.lingerUntil > world.time) {
      next = Math.min(next, c.lingerUntil - world.time)
    }
    // Rest / cooldown end, end of lingering at a break spot (US-003).
    const due = c.routine.due
    if (due !== undefined && due > world.routineTime) {
      next = Math.min(next, (due - world.routineTime) / world.routineSpeed)
    }
    // Chat turns (US-004): the lead's clock decides whose turn it is.
    const goal = c.routine.goal
    if (c.routine.phase === 'lingering' && goal?.kind === 'chat' && goal.lead) {
      const turn = nextChatTurn(goal, world.routineTime)
      if (turn > world.routineTime && Number.isFinite(turn)) {
        next = Math.min(next, (turn - world.routineTime) / world.routineSpeed)
      }
    }
    // Typing sparks: next spawn, rise or end (US-006); nothing once the last one is gone.
    if (!world.effectsOff) next = Math.min(next, sparkWait(world, c))
  }
  return next
}

/** `emitterWait`, tripping the effects fail-safe (and then Infinity) when the emitter throws. */
function sparkWait(world: World, c: Character): number {
  try {
    return emitterWait(c.particles, world.time)
  } catch (error) {
    disableEffects(world, error)
    return Infinity
  }
}

/** Characters in draw order (back to front). */
export function charactersInDrawOrder(world: World): Character[] {
  return [...world.characters.values()].sort((a, b) => a.sortY - b.sortY || a.x - b.x)
}
