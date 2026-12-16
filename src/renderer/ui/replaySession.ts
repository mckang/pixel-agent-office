// The renderer's replay session (replay US-003, ADR-012 decisions 6/7): which recorded session
// this window replays, its latest `pixel:replay-state` frame, and the controls. Main owns the
// replay (ReplayController); this store only mirrors it for the office (view feed) and the
// replay bar. Leaving replay is instant on this side (the office goes back to the cached live
// snapshot at once), main is told afterwards.
// The end of a recording: main pauses there (`playing: false`, `t === end`); this store holds the
// last frame `END_HOLD_MS`, then goes back to live unless the user acted meanwhile. The hold
// arms only when playback took the replay there (QA-US004-M1): the frame before was playing
// (natural end, or End / → past the end while playing), or a drag that began while playing was
// released at the end. Never while a drag is in progress, never for a paused replay seeking to
// the end. A seek during the hold also pauses main, so main's play intent (kept for a drag that
// touches the end and comes back, QA-US004-m2) does not resume an ended replay.
// Seeking (US-004): `seek` shows the new position at once (`seekTo`, optimistic) and sends it to
// main through a ~10/s throttle; the first frame after main answered the latest seek replaces
// it (the bar snaps to the frame). Play / pause is main's: a seek never toggles it.
// Replay frames never feed attention: nothing here touches the live state feed, the tray or
// notifications.
import type {
  PixelOfficeApi,
  ReplayEndReason,
  ReplaySpeed,
  ReplayStartError,
  ReplayStatePush
} from '../../shared/types'
import { clampOffset, createSeekThrottle, frameOffset, totalMsOf } from './replayBarModel'

/** How long the last frame stays on screen before the office returns to live (AC3). */
export const END_HOLD_MS = 2000
/** How long a "replay ended" notice stays. */
export const NOTICE_MS = 5000

export type ReplayPhase = 'live' | 'starting' | 'replaying'

export interface ReplayStatus {
  /** `starting`: a start is in flight (the office keeps showing what it showed). */
  phase: ReplayPhase
  /** The row handle being replayed (or started). */
  handle?: number
  /** The latest frame of `handle` (undefined until the first one arrives). */
  frame?: ReplayStatePush
  /** The end hold is running (the office returns to live when it fires). */
  holding: boolean
  /** A short fixed message after main ended the replay (deleted / error). */
  notice?: string
  /** A seek on its way (ms after start): shown until the frame that answers it arrives. */
  seekTo?: number
}

/** Fixed notices for replays main ended (other reasons need none). */
export const REPLAY_ENDED_NOTICES: Partial<Record<ReplayEndReason, string>> = {
  deleted: 'Replay ended: the recordings were deleted.',
  error: 'Replay stopped: the recording could not be played.'
}

export type ReplayStartOutcome =
  | { ok: true }
  | { ok: false; error: ReplayStartError }
  /** A newer start or an exit replaced this one: nothing to show. */
  | { ok: false; error: 'cancelled' }

export type ReplayApi = Pick<
  PixelOfficeApi,
  | 'startReplay'
  | 'stopReplay'
  | 'playReplay'
  | 'pauseReplay'
  | 'setReplaySpeed'
  | 'seekReplay'
  | 'onReplayState'
  | 'onReplayEnded'
>

export interface ReplayTimers {
  set: (callback: () => void, ms: number) => unknown
  clear: (id: unknown) => void
}

export interface ReplaySession {
  get: () => ReplayStatus
  /** Listeners run on every change (frames included, ≤ 10/s). */
  subscribe: (listener: () => void) => () => void
  /** Starts replaying a History row; resolves once main answered. */
  start: (handle: number) => Promise<ReplayStartOutcome>
  /** Back to live now (Back to live, Esc, the live banner, the end hold). */
  exit: () => void
  play: () => void
  pause: () => void
  setSpeed: (speed: ReplaySpeed) => void
  /**
   * Seeks to `offset` ms after the recording's start (clamped). Drag moves and key repeats are
   * throttled (~10/s, trailing kept); `final` (release, click) is sent at once.
   */
  seek: (offset: number, final?: boolean) => void
  /** Seeks `deltaMs` from the shown position (←/→). */
  step: (deltaMs: number) => void
}

/** The position the bar shows: a seek on its way, else the frame's (ms after start). */
export function shownOffset(status: ReplayStatus): number | undefined {
  if (status.seekTo !== undefined) return status.seekTo
  return status.frame ? frameOffset(status.frame) : undefined
}

/** The frame the office shows: the current replay's latest frame, else none (live). */
export function replayFrameOf(status: ReplayStatus): ReplayStatePush | undefined {
  return status.phase === 'live' ? undefined : status.frame
}

/** Whether the office shows a replay (a frame of the current replay has arrived). */
export function isReplayView(status: ReplayStatus): boolean {
  return replayFrameOf(status) !== undefined
}

/** Whether the replay bar is shown: a replay is running (or being replaced by another). */
export function barShown(status: ReplayStatus): boolean {
  return status.phase === 'replaying' || isReplayView(status)
}

/**
 * Whether Escape leaves replay: a replay is shown or a start is in flight (even before its first
 * frame, when no bar is shown yet — Esc then cancels the start; QA-US003-I2).
 */
export function escapeLeavesReplay(status: ReplayStatus): boolean {
  return status.phase !== 'live'
}

/** Main paused at the end of the recording. */
export function atEnd(frame: ReplayStatePush | undefined): boolean {
  return frame !== undefined && !frame.playing && frame.t >= frame.end
}

const LIVE: ReplayStatus = { phase: 'live', holding: false }

const logError =
  (what: string) =>
  (error: unknown): void =>
    console.error(`[pixel-office] ${what} failed`, error)

export function createReplaySession(api: ReplayApi, timers: ReplayTimers): ReplaySession {
  let status: ReplayStatus = LIVE
  const listeners = new Set<() => void>()
  /** Bumped by every start and exit: an older start's answer is stale. */
  let startToken = 0
  let holdTimer: unknown
  let noticeTimer: unknown
  /** Bumped by every seek sent, start and exit: an older seek's answer is stale. */
  let seekToken = 0
  /** Main answered the latest seek: the next frame shows it. */
  let seekAnswered = false
  /** A scrubber drag is in progress (moves sent, no release yet): no end hold meanwhile. */
  let dragging = false
  /** The drag in progress began while the replay was playing. */
  let dragFromPlaying = false
  /** A drag that began while playing was released at the end: the end frame arms the hold. */
  let holdOnEnd = false

  const sendSeek = (offset: number): void => {
    const token = ++seekToken
    seekAnswered = false
    const settle = (ok: boolean): void => {
      if (token !== seekToken) return
      if (ok) seekAnswered = true
      // No replay in main (or a refusal): stop showing a position that will never come.
      else if (status.seekTo !== undefined) set({ ...status, seekTo: undefined })
    }
    let reply: Promise<boolean>
    try {
      reply = api.seekReplay(offset)
    } catch (error) {
      reply = Promise.reject(error)
    }
    reply.then(
      (ok) => settle(ok === true),
      (error) => {
        logError('seekReplay')(error)
        settle(false)
      }
    )
  }
  const seeks = createSeekThrottle(sendSeek, timers)

  /** Forgets seeks of a replay that ended or is being replaced. */
  const dropSeeks = (): void => {
    seeks.cancel()
    seekToken++
    seekAnswered = false
    dragging = false
    dragFromPlaying = false
    holdOnEnd = false
  }

  const set = (next: ReplayStatus): void => {
    status = next
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[pixel-office] replay listener failed', error)
      }
    }
  }

  const cancelHold = (): void => {
    if (holdTimer !== undefined) timers.clear(holdTimer)
    holdTimer = undefined
  }

  /** Starts the end hold (the caller sets `holding: true`). */
  const armHold = (): void => {
    cancelHold()
    holdOnEnd = false
    holdTimer = timers.set(() => {
      holdTimer = undefined
      exit()
    }, END_HOLD_MS)
  }

  const clearNoticeTimer = (): void => {
    if (noticeTimer !== undefined) timers.clear(noticeTimer)
    noticeTimer = undefined
  }

  /** Live now, with an optional notice (cleared after NOTICE_MS). */
  const toLive = (notice?: string): void => {
    cancelHold()
    dropSeeks()
    clearNoticeTimer()
    if (notice) {
      noticeTimer = timers.set(() => {
        noticeTimer = undefined
        if (status.notice) set({ ...status, notice: undefined })
      }, NOTICE_MS)
    }
    set(notice ? { ...LIVE, notice } : LIVE)
  }

  const exit = (): void => {
    if (status.phase === 'live') return
    startToken++
    toLive()
    api.stopReplay().catch(logError('stopReplay'))
  }

  /** A user control during the end hold keeps the replay on screen. */
  const userActed = (): boolean => {
    if (status.phase === 'live') return false
    if (status.holding) {
      cancelHold()
      set({ ...status, holding: false })
    }
    return true
  }

  api.onReplayState((push) => {
    if (status.phase === 'live' || push?.handle !== status.handle) return
    const nowAtEnd = atEnd(push)
    // Playback reached the end: the frame before was playing (or a playing drag was released
    // at the end). A paused seek to the end, or a drag still held there, is no end (M1).
    const playedToEnd = status.frame?.playing === true || holdOnEnd
    let holding = status.holding
    if (!nowAtEnd) {
      cancelHold()
      holding = false
      holdOnEnd = false
    } else if (!holding && playedToEnd && !dragging && status.phase === 'replaying') {
      armHold()
      holding = true
    }
    // The first frame after main answered the latest seek (none waiting) shows where it went.
    let seekTo = status.seekTo
    if (seekAnswered && !seeks.pending()) {
      seekAnswered = false
      seekTo = undefined
    }
    const next: ReplayStatus = { ...status, frame: push, holding }
    if (seekTo === undefined) delete next.seekTo
    else next.seekTo = seekTo
    set(next)
  })

  api.onReplayEnded((ended) => {
    // A start in flight answers for itself (a refusal also arrives here); live: nothing to end.
    if (status.phase !== 'replaying') return
    startToken++
    toLive(REPLAY_ENDED_NOTICES[ended?.reason])
  })

  /** `drag`: a scrubber move (not final) — the end hold waits for the release. */
  const seekTo = (offset: number, final: boolean, drag: boolean): void => {
    // Only a running replay with a frame of its own (not one being started or replaced).
    const frame = status.frame
    if (status.phase !== 'replaying' || !frame || frame.handle !== status.handle) return
    if (!Number.isFinite(offset)) return
    // A seek from the end hold stays paused there: drop main's play intent first (pause is
    // sent before the seek, so main handles it first).
    if (status.holding) api.pauseReplay().catch(logError('pauseReplay'))
    userActed()
    const total = totalMsOf(frame)
    const target = clampOffset(offset, total)
    if (drag && !dragging) {
      dragging = true
      dragFromPlaying = frame.playing
    }
    let sent = true
    if (final) {
      // A drag begun while playing and released at the end ends like playback would.
      holdOnEnd = dragging && dragFromPlaying && target >= total && total > 0
      dragging = false
      dragFromPlaying = false
      // A click (down + up) sends once: the release repeats nothing, and must not bring back a
      // position its frame already replaced.
      sent = seeks.flush(target)
    } else seeks.push(target)
    if (sent && status.seekTo !== target) set({ ...status, seekTo: target })
    // Released where main already is (at the end): no frame will come to arm the hold.
    if (holdOnEnd && atEnd(status.frame) && !status.holding) {
      armHold()
      set({ ...status, holding: true })
    }
  }

  const seek = (offset: number, final = false): void => seekTo(offset, final, !final)

  return {
    get: () => status,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async start(handle) {
      const token = ++startToken
      cancelHold()
      dropSeeks()
      clearNoticeTimer()
      // Replacing a running replay keeps its last frame on screen until the new one arrives.
      set({
        phase: 'starting',
        handle,
        holding: false,
        ...(status.phase !== 'live' && status.frame && { frame: status.frame })
      })
      let result: Awaited<ReturnType<ReplayApi['startReplay']>>
      try {
        result = await api.startReplay(handle)
      } catch (error) {
        logError('startReplay')(error)
        result = { ok: false, error: 'error' }
      }
      if (token !== startToken) {
        // Exited meanwhile: main started it anyway, so stop it there too.
        if (result.ok && status.phase === 'live') api.stopReplay().catch(logError('stopReplay'))
        return { ok: false, error: 'cancelled' }
      }
      if (!result.ok) {
        toLive()
        return { ok: false, error: result.error === 'invalid' ? 'invalid' : 'error' }
      }
      // Frames of `handle` that arrived before the answer were kept (first frame first).
      const frame = status.frame?.handle === handle ? status.frame : undefined
      set({ phase: 'replaying', handle, holding: false, ...(frame && { frame }) })
      // The answer can follow a frame already paused at the end (a very short recording).
      if (atEnd(frame)) {
        armHold()
        set({ ...status, holding: true })
      }
      return { ok: true }
    },
    exit,
    play() {
      if (userActed()) api.playReplay().catch(logError('playReplay'))
    },
    pause() {
      if (userActed()) api.pauseReplay().catch(logError('pauseReplay'))
    },
    setSpeed(speed) {
      if (userActed()) api.setReplaySpeed(speed).catch(logError('setReplaySpeed'))
    },
    seek,
    step(deltaMs) {
      const from = shownOffset(status)
      if (from === undefined || !Number.isFinite(deltaMs)) return
      seekTo(from + deltaMs, false, false)
    }
  }
}
