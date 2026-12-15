// The renderer's replay session (replay US-003, ADR-012 decisions 6/7): which recorded session
// this window replays, its latest `pixel:replay-state` frame, and the controls. Main owns the
// replay (ReplayController); this store only mirrors it for the office (view feed) and the
// replay bar. Leaving replay is instant on this side (the office goes back to the cached live
// snapshot at once), main is told afterwards.
// The end of a recording: main pauses there (`playing: false`, `t === end`); this store holds the
// last frame `END_HOLD_MS`, then goes back to live unless the user acted meanwhile.
// Replay frames never feed attention: nothing here touches the live state feed, the tray or
// notifications.
import type {
  PixelOfficeApi,
  ReplayEndReason,
  ReplaySpeed,
  ReplayStartError,
  ReplayStatePush
} from '../../shared/types'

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

  const clearNoticeTimer = (): void => {
    if (noticeTimer !== undefined) timers.clear(noticeTimer)
    noticeTimer = undefined
  }

  /** Live now, with an optional notice (cleared after NOTICE_MS). */
  const toLive = (notice?: string): void => {
    cancelHold()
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
    const wasAtEnd = atEnd(status.frame)
    const nowAtEnd = atEnd(push)
    let holding = status.holding
    if (!nowAtEnd) {
      cancelHold()
      holding = false
    } else if (!wasAtEnd && status.phase === 'replaying') {
      cancelHold()
      holding = true
      holdTimer = timers.set(() => {
        holdTimer = undefined
        exit()
      }, END_HOLD_MS)
    }
    set({ ...status, frame: push, holding })
  })

  api.onReplayEnded((ended) => {
    // A start in flight answers for itself (a refusal also arrives here); live: nothing to end.
    if (status.phase !== 'replaying') return
    startToken++
    toLive(REPLAY_ENDED_NOTICES[ended?.reason])
  })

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
        holdTimer = timers.set(() => {
          holdTimer = undefined
          exit()
        }, END_HOLD_MS)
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
    }
  }
}
