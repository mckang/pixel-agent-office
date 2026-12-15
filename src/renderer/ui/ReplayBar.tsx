import { useEffect, useRef, useState, type RefObject } from 'react'
import { REPLAY_SPEEDS } from '../../shared/types'
import {
  barView,
  LIVE_BANNER_TEXT,
  liveApprovalWaiting,
  TRUNCATED_TEXT,
  type BarView
} from './replayBarModel'
import { useReplayStatus } from './replayHooks'
import { barShown } from './replaySession'
import { replaySession } from './sharedReplaySession'
import { stateFeed } from './sharedStateFeed'

/**
 * Where the replay is along the recording, with the approval prompts marked. Read-only in
 * US-003; US-004 replaces it with a scrubber (same props).
 */
export function ReplayTimeline({ view }: { view: BarView }): React.JSX.Element {
  return (
    <div
      className="replay-timeline"
      role="progressbar"
      aria-label="Replay position"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(view.progress * 100)}
      aria-valuetext={view.label}
      data-testid="replay-progress"
    >
      <div className="replay-timeline-fill" style={{ width: `${view.progress * 100}%` }} />
      {view.marks.map((at, i) => (
        <span
          key={i}
          className="replay-timeline-mark"
          style={{ left: `${at * 100}%` }}
          data-testid="replay-mark"
        />
      ))}
    </div>
  )
}

/** Whether `el` can take the focus back (still in the page and rendered). */
function focusable(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0
}

function ReplayBarBody({
  fallbackFocusRef
}: {
  fallbackFocusRef?: RefObject<HTMLElement | null>
}): React.JSX.Element {
  const status = useReplayStatus()
  const session = replaySession()
  const view = barView(status.frame)
  const barRef = useRef<HTMLDivElement>(null)
  const playRef = useRef<HTMLButtonElement>(null)
  const [liveWaiting, setLiveWaiting] = useState(false)

  // AC4: the banner follows the LIVE state only (the shared live feed, never the replay frame).
  useEffect(() => stateFeed().subscribe((state) => setLiveWaiting(liveApprovalWaiting(state))), [])

  // Focus moves to the bar when replay starts and back when it ends (if it was still inside).
  useEffect(() => {
    const returnTo = document.activeElement
    const fallback = fallbackFocusRef?.current
    playRef.current?.focus()
    const bar = barRef.current
    return () => {
      const active = document.activeElement
      const inBar = !!bar && !!active && bar.contains(active)
      if (!inBar && active && active !== document.body) return
      if (focusable(returnTo) && !bar?.contains(returnTo)) returnTo.focus()
      else fallback?.focus()
    }
  }, [fallbackFocusRef])

  return (
    <div
      className={liveWaiting ? 'replay-bar replay-bar-live' : 'replay-bar'}
      ref={barRef}
      role="toolbar"
      aria-label="Replay controls"
      data-testid="replay-bar"
      data-playing={view.playing}
      data-speed={view.speed}
      data-holding={status.holding}
    >
      <button
        ref={playRef}
        type="button"
        className="replay-play"
        aria-label={view.playing ? 'Pause replay' : 'Play replay'}
        title={view.playing ? 'Pause' : 'Play'}
        data-testid="replay-play"
        onClick={() => (view.playing ? session.pause() : session.play())}
      >
        {view.playing ? '❚❚' : '▶'}
      </button>
      <div className="replay-speeds" role="group" aria-label="Replay speed">
        {REPLAY_SPEEDS.map((speed) => (
          <button
            key={speed}
            type="button"
            className="replay-speed"
            aria-pressed={view.speed === speed}
            aria-label={`Speed ${speed}×`}
            data-testid={`replay-speed-${speed}`}
            onClick={() => session.setSpeed(speed)}
          >
            {speed}×
          </button>
        ))}
      </div>
      <span className="replay-time" data-testid="replay-time">
        {view.elapsed} / {view.total}
      </span>
      <ReplayTimeline view={view} />
      {view.truncated && (
        <span className="replay-truncated" data-testid="replay-truncated">
          {TRUNCATED_TEXT}
        </span>
      )}
      {liveWaiting && (
        <button
          type="button"
          className="replay-live-banner"
          title={LIVE_BANNER_TEXT}
          data-testid="replay-live-banner"
          onClick={() => session.exit()}
        >
          {LIVE_BANNER_TEXT}
        </button>
      )}
      <button
        type="button"
        className="replay-exit"
        data-testid="replay-exit"
        onClick={() => session.exit()}
      >
        Back to live
      </button>
    </div>
  )
}

/**
 * The bottom replay bar (replay US-003, ADR-012 decision 7): mounted only while this window
 * replays a recording. Play / pause, speed 1× / 4× / 16×, elapsed / total (real recording time),
 * the position with approval marks, "Back to live", and a "Live: approval waiting" banner from
 * the live state (click → live). `fallbackFocusRef` takes the focus on exit when the element
 * that had it before the replay is gone or hidden (e.g. a History row in the closed drawer).
 */
export function ReplayBar({
  fallbackFocusRef
}: {
  fallbackFocusRef?: RefObject<HTMLElement | null>
}): React.JSX.Element | null {
  const status = useReplayStatus()
  return barShown(status) ? <ReplayBarBody fallbackFocusRef={fallbackFocusRef} /> : null
}

/** A short fixed message after main ended a replay (recordings deleted, playback error). */
export function ReplayNotice(): React.JSX.Element | null {
  const { notice } = useReplayStatus()
  if (!notice) return null
  return (
    <p className="replay-notice" aria-live="polite" data-testid="replay-notice">
      {notice}
    </p>
  )
}
