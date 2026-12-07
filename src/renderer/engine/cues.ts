// Approval cue (glanceability US-001, ADR-004 §8, design §3). Pure: no DOM.
// A session waiting for a tool approval gets: a pulsing `!` marker above each blocked character's
// head, its cluster's floor tinted in the reserved highlight colour, and its wait age after the
// nameplate (`· 0:42`, `· 12m stale?`). Everything is derived from the shared attention model
// (src/shared/attention.ts), the same data the tray and notifications use.
// Timing helpers tell the render loop when the next visible change is due (pulse flip, age label
// change), so a waiting but otherwise idle office still sleeps between them.
import { attentionOf, formatAge, msUntilAttentionChange } from '../../shared/attention'
import type { OfficeState } from '../../shared/types'
import { CLUSTERS, TILE, type Rect } from './layout'
import { HIGHLIGHT } from './palette'
import { createBuffer, hexToRgb, type PixelBuffer } from './room'
import { MARKER_FRAMES } from './sprites'
import { POSE_OFFSET, type Pose } from './characters'

/** The marker switches frames every 250 ms: a full on/off cycle at 2 Hz (AC4). */
export const PULSE_HALF_PERIOD_S = 0.25

/** Marker frame (0 or 1) at simulation time `time` (seconds); every marker pulses in sync. */
export function markerFrame(time: number): 0 | 1 {
  const t = Number.isFinite(time) && time > 0 ? time : 0
  return pulseIndex(t) % 2 === 0 ? 0 : 1
}

/**
 * Half-periods elapsed at `t`. The simulation clock is a sum of 1/60 s steps, so 0.5 s arrives as
 * 0.4999…: a small tolerance keeps the flip on the step that reaches the grid point.
 */
function pulseIndex(t: number): number {
  return Math.floor(t / PULSE_HALF_PERIOD_S + 1e-6)
}

/** Seconds of simulation time until the marker's frame next changes (always > 0). */
export function timeToNextPulse(time: number): number {
  const t = Number.isFinite(time) && time > 0 ? time : 0
  return (pulseIndex(t) + 1) * PULSE_HALF_PERIOD_S - t
}

/**
 * Sprite-only changes (idle breathing, typing frames, the marker pulse) are drawn on a 250 ms
 * grid of simulation time: the loop sleeps until the first grid point at or after the next
 * change, then draws every change due by then at once. Twenty characters with their own
 * animation phases then cost at most 4 draws/s instead of one per character frame (design §6:
 * ≤ 4 draws/s for the pulse + 1/s for the age), and the pulse flips land on the same draws.
 * A sprite frame is late by less than 250 ms; movement (wait 0) is never delayed.
 */
export const WAKE_GRID_S = PULSE_HALF_PERIOD_S

/**
 * Seconds to sleep for a change due in `wait` seconds at simulation time `time`, rounded up to
 * the next `WAKE_GRID_S` point. 0 (something moves every step) and `Infinity` pass through.
 */
export function alignedWait(time: number, wait: number): number {
  if (!(wait > 0) || !Number.isFinite(wait)) return wait
  const t = Number.isFinite(time) && time > 0 ? time : 0
  const due = Math.ceil((t + wait) / WAKE_GRID_S - 1e-9) * WAKE_GRID_S
  return Math.max(wait, due - t)
}

/**
 * The loop's sleep (ms) for a sprite change in `spriteMs` (already grid-aligned) and a wall-clock
 * cue change (wait age label, quiet / stale crossing) in `cueMs`: a cue change shortly before a
 * sprite draw waits for that draw (at most one grid step late), so a waiting idle office draws
 * the age on a pulse frame instead of an extra frame.
 */
export function wakeAfter(spriteMs: number, cueMs: number): number {
  const cue = Math.max(0, cueMs)
  if (spriteMs <= cue) return spriteMs
  if (Number.isFinite(spriteMs) && spriteMs - cue < WAKE_GRID_S * 1000) return spriteMs
  return cue
}

/** Marker sprite size, world px. */
export const MARKER_WIDTH = MARKER_FRAMES[0].w
export const MARKER_HEIGHT = MARKER_FRAMES[0].h
/**
 * Where the marker's bottom sits in the 16 × 24 character frame: the head's top outline is on
 * row 4 (standing) / 5 (seated), so a bottom on row 3 keeps one free row above the hair; the
 * raised hand (columns 12–15) is right of the marker (columns 6–10).
 */
const MARKER_BOTTOM_ROW = 3
/** Frame 1 is drawn this much higher (a small bob on top of the colour change). */
const MARKER_BOB = 1
/**
 * A blocked character's speech bubble points at the top of its marker instead of its head: the
 * tip moves up by this many world px (from frame row 1 to the bobbed marker's top row).
 */
export const MARKER_BUBBLE_LIFT = MARKER_HEIGHT + MARKER_BOB - MARKER_BOTTOM_ROW

/** World px top-left of the marker of a character at (`x`, `y`) in `pose`, for `frame`. */
export function markerPosition(
  c: { x: number; y: number; pose: Pose },
  frame: number
): { x: number; y: number } {
  const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
  return {
    x: c.x + offset.x + 8 - Math.floor(MARKER_WIDTH / 2),
    y: c.y + offset.y + MARKER_BOTTOM_ROW + 1 - MARKER_HEIGHT - (frame === 1 ? MARKER_BOB : 0)
  }
}

/** Text after the nameplate: `0:42`, `3m`, `1h 5m`; `stale` adds ` stale?` (≥ 10 min). */
export function waitAgeText(waitAgeMs: number, stale: boolean): string {
  const age = formatAge(waitAgeMs)
  return stale ? `${age} stale?` : age
}

/**
 * Ms until the wait age label next changes: the next whole second under a minute (`0:42`), else
 * the next whole minute (`3m`, `1h 5m`, and the `stale?` crossing at 10 min). Always > 0, so the
 * label changes at most once per second (AC2).
 */
export function msUntilWaitLabelChange(waitAgeMs: number): number {
  const age = Number.isFinite(waitAgeMs) && waitAgeMs > 0 ? waitAgeMs : 0
  const unit = age < 60_000 ? 1000 : 60_000
  return unit - (age % unit)
}

/** The office's per-session cues at one moment, from the shared attention model. */
export interface SessionCues {
  /** Sessions drawn dimmed (glanceability US-002). */
  quiet: Set<string>
  /** Sessions waiting for an approval → wait age text (`0:42`, `12m stale?`). */
  waits: Map<string, string>
  /**
   * Ms until any of these cues changes on its own: a quiet or stale crossing, or the next
   * change of a wait age label; `Infinity` when nothing is pending.
   */
  msUntilChange: number
}

/** The cues of every session of `state` at `now` (wall clock, ms since the epoch). */
export function sessionCues(state: Pick<OfficeState, 'sessions'>, now: number): SessionCues {
  const attention = attentionOf(state, now)
  const quiet = new Set<string>()
  const waits = new Map<string, string>()
  let msUntilChange = msUntilAttentionChange(state, now)
  for (const [id, session] of Object.entries(attention.sessions)) {
    if (session.quiet) quiet.add(id)
    if (!session.waitingApproval) continue
    const age = session.waitAgeMs ?? 0
    waits.set(id, waitAgeText(age, session.staleWait))
    msUntilChange = Math.min(msUntilChange, msUntilWaitLabelChange(age))
  }
  return { quiet, waits, msUntilChange }
}

/** Opacity of the highlight mixed into a waiting cluster's floor. */
export const TINT_MIX = 0.4

/**
 * World px rect tinted for a waiting session at `cluster`: the desks, the chairs, the overflow
 * spots either side and the heads of the north row; a free tile column stays between
 * neighbouring clusters, and the nameplate's aisle below stays untinted.
 */
export function clusterTintRect(cluster: number): Rect | undefined {
  const c = CLUSTERS[cluster]
  if (!c) return undefined
  const { rect } = c
  return {
    x: (rect.x - 1) * TILE,
    y: rect.y * TILE - 6,
    w: (rect.w + 2) * TILE,
    h: rect.h * TILE + 8
  }
}

/**
 * The tint layer of one cluster (`rect`-sized RGBA, transparent where nothing is tinted): only
 * bare floor pixels — where `room` still equals the floor-only paint `floor` — are mixed with
 * the highlight colour, so desks, chairs and shadows keep their colours; the rect's outermost
 * floor pixels are drawn solid, which frames the session's area.
 */
export function paintClusterTint(room: PixelBuffer, floor: PixelBuffer, rect: Rect): PixelBuffer {
  const out = createBuffer(rect.w, rect.h)
  const [hr, hg, hb] = hexToRgb(HIGHLIGHT)
  for (let y = 0; y < rect.h; y++) {
    const wy = rect.y + y
    if (wy < 0 || wy >= room.height) continue
    for (let x = 0; x < rect.w; x++) {
      const wx = rect.x + x
      if (wx < 0 || wx >= room.width) continue
      const i = (wy * room.width + wx) * 4
      const bare =
        room.data[i] === floor.data[i] &&
        room.data[i + 1] === floor.data[i + 1] &&
        room.data[i + 2] === floor.data[i + 2] &&
        floor.data[i + 3] === 255
      if (!bare) continue
      const o = (y * rect.w + x) * 4
      const edge = x === 0 || y === 0 || x === rect.w - 1 || y === rect.h - 1
      const mix = edge ? 1 : TINT_MIX
      out.data[o] = Math.round(room.data[i] * (1 - mix) + hr * mix)
      out.data[o + 1] = Math.round(room.data[i + 1] * (1 - mix) + hg * mix)
      out.data[o + 2] = Math.round(room.data[i + 2] * (1 - mix) + hb * mix)
      out.data[o + 3] = 255
    }
  }
  return out
}
