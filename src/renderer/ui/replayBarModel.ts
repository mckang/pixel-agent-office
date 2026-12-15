// Replay bar model (replay US-003): display text and rules for the bottom replay bar. Pure; the
// bar renders everything as React text.
import { attentionOf } from '../../shared/attention'
import type { OfficeState, ReplayStartError, ReplayStatePush } from '../../shared/types'
import { approvalCards } from './approvalModel'

export const LIVE_BANNER_TEXT = 'Live: approval waiting'
export const TRUNCATED_TEXT = 'Only the first part of this session is replayed.'

/** Inline History message when a replay did not start. */
export function startErrorText(error: ReplayStartError): string {
  return error === 'invalid'
    ? 'That recording is no longer available.'
    : 'That recording could not be played.'
}

/** `0:42`, `12:05`, `1:02:09` (whole seconds, rounded down; invalid → `0:00`). */
export function clockText(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

export interface BarView {
  elapsed: string
  total: string
  /** 0–1 along the recording (real time, gaps included). */
  progress: number
  /** Approval prompt positions, 0–1. */
  marks: number[]
  playing: boolean
  speed: ReplayStatePush['speed']
  truncated: boolean
  /** Accessible text of the progress bar, e.g. `0:42 of 12:05`. */
  label: string
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** The bar's content for a frame (undefined before the first frame: zeros, paused). */
export function barView(frame: ReplayStatePush | undefined): BarView {
  if (!frame) {
    return {
      elapsed: '0:00',
      total: '0:00',
      progress: 0,
      marks: [],
      playing: false,
      speed: 1,
      truncated: false,
      label: '0:00 of 0:00'
    }
  }
  const totalMs = Math.max(0, frame.end - frame.start)
  const elapsedMs = Math.min(totalMs, Math.max(0, frame.t - frame.start))
  const elapsed = clockText(elapsedMs)
  const total = clockText(totalMs)
  const marks = Array.isArray(frame.marks)
    ? frame.marks
        .filter((m) => Number.isFinite(m))
        .map((m) => (totalMs > 0 ? clamp01(m / totalMs) : 0))
    : []
  return {
    elapsed,
    total,
    progress: totalMs > 0 ? clamp01(elapsedMs / totalMs) : frame.t >= frame.end ? 1 : 0,
    marks,
    playing: frame.playing,
    speed: frame.speed,
    truncated: frame.truncated === true,
    label: `${elapsed} of ${total}`
  }
}

/**
 * The "Live: approval waiting" banner (AC4): from the LIVE state only — a session waiting for
 * an approval (the tray's count) or an app-started run with a pending approval card.
 */
export function liveApprovalWaiting(
  state: Pick<OfficeState, 'sessions' | 'runs'> | undefined
): boolean {
  if (!state) return false
  if (attentionOf(state, Date.now()).totals.waiting > 0) return true
  return approvalCards(state.runs).length > 0
}

export type EscapeAction = 'close-drawer' | 'exit-replay' | 'clear-selection'

/** Escape: closes the drawer first; with it closed, leaves replay; else clears the selection. */
export function escapeAction(drawerOpen: boolean, replaying: boolean): EscapeAction {
  if (drawerOpen) return 'close-drawer'
  return replaying ? 'exit-replay' : 'clear-selection'
}
