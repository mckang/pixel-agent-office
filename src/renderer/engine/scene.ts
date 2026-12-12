// Draw order of everything that moves or can be covered (design §3 render/world: characters
// y-sorted with the props that must overlap them). Pure: no DOM.
// The static room already contains these props; they are drawn again after the characters
// behind them: a monitor back in front of a character at a north chair, and a chair backrest in
// front of a character at a south chair. US-003: the PC of a seat whose character runs a tool is
// switched on (a lit screen for south seats, a lit monitor back for north seats).
// office-life US-002: the sofa's backrest is drawn again over a character on the sofa.
import { CLUSTERS, LOUNGE_SOFA, TILE, type LoungeSpot } from './layout'
import { loungeSpriteAt } from './room'
import {
  CHAIR_UP_BACK,
  PC_BACK,
  PC_BACK_ON,
  PC_FRONT_ON,
  SOFA,
  SOFA_BACK,
  type Sprite
} from './sprites'
import type { AmbientSettings } from './ambient'
import type { BoardProbe } from './board'
import type { Bubble } from './bubbles'
import type { Label, OverlayView } from './render/overlay'
import type { Character } from './sim'

export interface Prop {
  sprite: Sprite
  /** World px top-left. */
  x: number
  y: number
  sortY: number
}

/** Same positions as room.ts paintClusters (and paintLounge for the sofa back). */
function buildForegroundProps(): Prop[] {
  const props: Prop[] = []
  for (const cluster of CLUSTERS) {
    for (const seat of cluster.seats) {
      const x = seat.tile.x * TILE
      if (seat.facing === 'down') {
        props.push({
          sprite: PC_BACK,
          x,
          y: seat.desk.y * TILE - 3,
          sortY: seat.desk.y * TILE + 12
        })
      } else {
        props.push({
          sprite: CHAIR_UP_BACK,
          x,
          y: seat.tile.y * TILE,
          sortY: seat.tile.y * TILE + 15
        })
      }
    }
  }
  // Last, so the indexes of the monitor backs above stay put. Covers anyone on the sofa's tiles
  // (standing: sort key tile + 15, the same as this; seated: less).
  const sofa = loungeSpriteAt(LOUNGE_SOFA, SOFA)
  props.push({ sprite: SOFA_BACK, x: sofa.x, y: sofa.y, sortY: LOUNGE_SOFA.y * TILE + 15 })
  return props
}

export const FOREGROUND_PROPS: readonly Prop[] = buildForegroundProps()

const seatKey = (cluster: number, seat: number): string => `${cluster}:${seat}`

/** FOREGROUND_PROPS index of each north seat's monitor back. */
const MONITOR_BACK_INDEX: ReadonlyMap<string, number> = new Map(
  CLUSTERS.flatMap((cluster) =>
    cluster.seats
      .filter((seat) => seat.facing === 'down')
      .map((seat) => {
        const index = FOREGROUND_PROPS.findIndex(
          (prop) =>
            prop.sprite === PC_BACK &&
            prop.x === seat.tile.x * TILE &&
            prop.y === seat.desk.y * TILE - 3
        )
        return [seatKey(cluster.index, seat.index), index] as const
      })
  )
)

/** A lit screen over the static (off) monitor of a south seat; behind everything that moves. */
function litScreen(cluster: number, seat: number): Prop | undefined {
  const s = CLUSTERS[cluster]?.seats[seat]
  if (!s || s.facing !== 'up') return undefined
  const y = s.desk.y * TILE - 10
  return { sprite: PC_FRONT_ON, x: s.tile.x * TILE, y, sortY: y }
}

/**
 * The props for these characters: FOREGROUND_PROPS (same array when no screen is on), with the
 * monitors of seats whose character runs a tool switched on.
 */
export function sceneProps(characters: Iterable<Character>): readonly Prop[] {
  let props: Prop[] | undefined
  for (const c of characters) {
    if (!c.screenOn || c.seat.kind !== 'seat') continue
    props ??= [...FOREGROUND_PROPS]
    const back = MONITOR_BACK_INDEX.get(seatKey(c.cluster, c.seat.index))
    if (back !== undefined && back >= 0) {
      props[back] = { ...FOREGROUND_PROPS[back], sprite: PC_BACK_ON }
      continue
    }
    const screen = litScreen(c.cluster, c.seat.index)
    if (screen) props.push(screen)
  }
  return props ?? FOREGROUND_PROPS
}

export type Drawable = { kind: 'character'; character: Character } | { kind: 'prop'; prop: Prop }

const sortYOf = (d: Drawable): number => (d.kind === 'character' ? d.character.sortY : d.prop.sortY)

/**
 * Characters and foreground props back to front (props default to `sceneProps(characters)`). At
 * equal sort keys characters go first, so a prop that shares a character's key still covers it.
 */
export function drawOrder(characters: Iterable<Character>, props?: readonly Prop[]): Drawable[] {
  const chars = [...characters]
  const list: Drawable[] = [
    ...chars.map((character) => ({ kind: 'character' as const, character })),
    ...(props ?? sceneProps(chars)).map((prop) => ({ kind: 'prop' as const, prop }))
  ]
  return list.sort((a, b) => {
    const dy = sortYOf(a) - sortYOf(b)
    if (dy !== 0) return dy
    if (a.kind !== b.kind) return a.kind === 'character' ? -1 : 1
    const ax = a.kind === 'character' ? a.character.x : a.prop.x
    const bx = b.kind === 'character' ? b.character.x : b.prop.x
    return ax - bx
  })
}

/** What the office currently shows; read by E2E through the world canvas property `pixelOfficeScene`. */
export interface SceneSummary {
  characters: {
    key: string
    sessionId: string
    agentId: string
    cluster: number
    seat: string
    palette: number
    pose: string
    x: number
    y: number
    /**
     * `entering`, `seated`, `walkingToPlace`, `atPlace`, `returning` or `leaving` (US-004).
     */
    state: string
    /** Direction the character faces (`up`, `down`, `left`, `right`). */
    facing: string
    /** Action of the agent's current tool (`type`, `read`, `rack`, `shelf`, `work`, `idle`). */
    action: string
    /** Animation played (`idle`, `type`, `read`, `work`, `raise`, `walk`, `walkRaise`). */
    anim: string
    raisedHand: boolean
    screenOn: boolean
    /** Attention cue of the character's session (`quiet` = drawn dimmed), or null. */
    attention: string | null
    /**
     * Idle routine (office-life US-003): `none` (no break), or the break's kind while walking
     * out, lingering and walking back (`coffee`, `cooler`, `sofa`, `wander`, `chat` (US-004)).
     */
    routine: string
    /**
     * 10x role of the subagent from its type (tenx-board US-004: `sde`, `dba`, `qa-engineer`,
     * `e2e-tester`, `security-engineer`, `sre`), or null (main agent, any other type).
     */
    role: string | null
    /** The role tag drawn in the last world draw (text and world px box), or null. */
    tag: { text: string; x: number; y: number; w: number; h: number } | null
  }[]
  labels: Label[]
  /**
   * Speech bubbles drawn (US-005): box, tail and kind (`tool` / `approval` / `chat` (office-life
   * US-004)) per character key. Never the text — tool names and targets stay out of the summary.
   */
  bubbles: Omit<Bubble, 'text'>[]
  overflow: number
  /** Overlay placement of the world (device px origin, scale). */
  view: OverlayView | undefined
  /** ms added to the clock the attention cues are computed with (E2E time offset; 0 normally). */
  clockOffsetMs: number
  /**
   * Effective ambient settings stored on the world (office-life US-007), plus whether the OS
   * asks for reduced motion and whether the preferences have arrived yet.
   */
  ambient: AmbientSettings & { reducedMotion: boolean; prefsKnown: boolean }
  /**
   * Day/night lighting last drawn (office-life US-005): `dawn` / `day` / `dusk` / `night` and the
   * darkness level 0–31, plus the local time override in minutes (E2E / demo only; null = clock).
   */
  lighting: { phase: string; level: number; localTimeOverride: number | null }
  /**
   * Effects in the last world draw (office-life US-006): typing sparks and monitor glows drawn
   * (counts only).
   */
  effects: { particles: number; glows: number }
  /**
   * The whiteboard rows shown (tenx-board US-001; the `+N` row excluded), the hidden count and
   * the texts drawn (US-002): display strings only, never a path. null when no live session is in a 10x project (blank board) or the board is
   * off after an error.
   */
  board: BoardProbe | null
}

/** Static layout facts; read by E2E through the world canvas property `pixelOfficeLayout`. */
export interface LayoutSummary {
  /** Lounge spots in LOUNGE_SPOTS order (office-life US-002), tile coordinates. */
  lounge: { use: LoungeSpot['use']; x: number; y: number; facing: LoungeSpot['facing'] }[]
}
