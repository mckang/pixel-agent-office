// Replay bar model (replay US-003, US-004): display text and rules for the bottom replay bar and
// its scrubber. Pure; the bar renders everything as React text.
import { attentionOf } from '../../shared/attention'
import type { OfficeState, ReplayStartError, ReplayStatePush } from '../../shared/types'
import { approvalCards } from './approvalModel'

export const LIVE_BANNER_TEXT = 'Live: approval waiting'
/** The banner's label in a narrow bar (QA-US004-m3); the full text stays its title / name. */
export const LIVE_BANNER_SHORT_TEXT = 'Live: approval'
/** A narrow bar: tighter spacing and the short banner. Keep in step with styles.css. */
export const NARROW_BAR_QUERY = '(max-width: 679px)'

/** The live banner's visible label for a narrow or a wide bar. */
export function liveBannerLabel(narrow: boolean): string {
  return narrow ? LIVE_BANNER_SHORT_TEXT : LIVE_BANNER_TEXT
}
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
  /** Shown position, ms after the recording's start (0 … totalMs). */
  elapsedMs: number
  /** Recording length, ms (real time, gaps included). */
  totalMs: number
  /** Where the latest frame is, ms after start (not the optimistic position). */
  frameMs: number
  /** 0–1 along the recording (real time, gaps included). */
  progress: number
  /** Approval-wait starts, 0–1. */
  marks: number[]
  playing: boolean
  speed: ReplayStatePush['speed']
  truncated: boolean
  /** Accessible text of the scrubber, e.g. `0:42 of 12:05`. */
  label: string
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** Recording length of a frame, ms (0 for an empty or invalid one). */
export function totalMsOf(frame: Pick<ReplayStatePush, 'start' | 'end'>): number {
  const total = frame.end - frame.start
  return Number.isFinite(total) && total > 0 ? total : 0
}

/** A seek offset clamped to the recording ([0, totalMs]; invalid → 0). */
export function clampOffset(offset: number, totalMs: number): number {
  if (!Number.isFinite(offset) || !(totalMs > 0)) return 0
  return Math.min(totalMs, Math.max(0, offset))
}

/** Where a frame is, ms after the recording's start (clamped). */
export function frameOffset(frame: ReplayStatePush): number {
  return clampOffset(frame.t - frame.start, totalMsOf(frame))
}

/** Scrubber fraction (0–1, clamped) → seek offset in ms. */
export function offsetAtFraction(fraction: number, totalMs: number): number {
  return clampOffset(clamp01(fraction) * totalMs, totalMs)
}

/** Seek offset → scrubber fraction (0–1). */
export function fractionAtOffset(offset: number, totalMs: number): number {
  return totalMs > 0 ? clamp01(offset / totalMs) : 0
}

/** The fraction under a pointer at `clientX` over a track spanning `left` … `left + width`. */
export function fractionAtClientX(clientX: number, left: number, width: number): number {
  return width > 0 ? clamp01((clientX - left) / width) : 0
}

/**
 * The bar's content for a frame (undefined before the first frame: zeros, paused). `shownMs`
 * (ms after start) overrides the frame's position while the user drags or a seek is on its way.
 */
export function barView(frame: ReplayStatePush | undefined, shownMs?: number): BarView {
  if (!frame) {
    return {
      elapsed: '0:00',
      total: '0:00',
      elapsedMs: 0,
      totalMs: 0,
      frameMs: 0,
      progress: 0,
      marks: [],
      playing: false,
      speed: 1,
      truncated: false,
      label: '0:00 of 0:00'
    }
  }
  const totalMs = totalMsOf(frame)
  const frameMs = frameOffset(frame)
  const elapsedMs =
    shownMs !== undefined && Number.isFinite(shownMs) ? clampOffset(shownMs, totalMs) : frameMs
  const elapsed = clockText(elapsedMs)
  const total = clockText(totalMs)
  const marks = Array.isArray(frame.marks)
    ? frame.marks.filter((m) => Number.isFinite(m)).map((m) => fractionAtOffset(m, totalMs))
    : []
  return {
    elapsed,
    total,
    elapsedMs,
    totalMs,
    frameMs,
    progress: totalMs > 0 ? clamp01(elapsedMs / totalMs) : frame.t >= frame.end ? 1 : 0,
    marks,
    playing: frame.playing,
    speed: frame.speed,
    truncated: frame.truncated === true,
    label: `${elapsed} of ${total}`
  }
}

/** ←/→ step (AC1). */
export const SEEK_STEP_MS = 10_000
/** Drag / key-repeat seeks reach main at most this often (~10/s, main's frame rate). */
export const SEEK_THROTTLE_MS = 100

export interface SeekKey {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
  /** The event's target takes text or option keys (input, textarea, select, contenteditable). */
  inTextEntry: boolean
}

/**
 * The seek step of a key press while replaying: ← −10 s, → +10 s; undefined for anything else,
 * with a modifier, already handled, or typed into a text field (its caret keys).
 */
export function seekKeyStep(event: SeekKey): number | undefined {
  if (event.defaultPrevented || event.inTextEntry) return undefined
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return undefined
  if (event.key === 'ArrowLeft') return -SEEK_STEP_MS
  if (event.key === 'ArrowRight') return SEEK_STEP_MS
  return undefined
}

export interface SeekThrottle {
  /** A drag / key-repeat seek: sent now, or as the trailing one at most every interval. */
  push: (offset: number) => void
  /** The final seek (release, click, Home/End): sent now unless it was just sent (→ false). */
  flush: (offset: number) => boolean
  /** A trailing seek is waiting. */
  pending: () => boolean
  /** Drops a waiting seek (the replay ended or changed). */
  cancel: () => void
}

/**
 * Seek throttle (leading + trailing): the first seek goes at once, later ones within the interval
 * coalesce to the latest, which goes when the interval ends. `flush` sends at once (the release
 * of a drag) but skips a repeat of what was sent within the interval (a click: down, then up).
 */
export function createSeekThrottle(
  send: (offset: number) => void,
  timers: { set: (callback: () => void, ms: number) => unknown; clear: (id: unknown) => void },
  intervalMs = SEEK_THROTTLE_MS
): SeekThrottle {
  let timer: unknown
  let queued: number | undefined
  let lastSent: number | undefined

  const stopTimer = (): void => {
    if (timer !== undefined) timers.clear(timer)
    timer = undefined
  }
  const fire = (offset: number): void => {
    lastSent = offset
    timer = timers.set(() => {
      timer = undefined
      if (queued === undefined) return
      const next = queued
      queued = undefined
      fire(next)
    }, intervalMs)
    send(offset)
  }

  return {
    push(offset) {
      if (timer !== undefined) queued = offset
      else fire(offset)
    },
    flush(offset) {
      if (timer !== undefined) {
        if (queued === undefined && offset === lastSent) return false
        stopTimer()
        queued = undefined
      }
      fire(offset)
      return true
    },
    pending: () => queued !== undefined,
    cancel() {
      stopTimer()
      queued = undefined
      lastSent = undefined
    }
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
