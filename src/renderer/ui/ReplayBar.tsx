import { useEffect, useRef, useState, type RefObject } from 'react'
import { REPLAY_SPEEDS } from '../../shared/types'
import {
  barView,
  fractionAtClientX,
  LIVE_BANNER_TEXT,
  liveApprovalWaiting,
  liveBannerLabel,
  NARROW_BAR_QUERY,
  offsetAtFraction,
  seekKeyStep,
  TRUNCATED_TEXT,
  type BarView
} from './replayBarModel'
import { useReplayStatus } from './replayHooks'
import { barShown } from './replaySession'
import { replaySession } from './sharedReplaySession'
import { stateFeed } from './sharedStateFeed'

/** Whether `query` matches now; follows changes (window resizes). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const onChange = (): void => setMatches(list.matches)
    onChange()
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])
  return matches
}

/** Whether keys typed at `target` belong to it (text fields, selects, editable content). */
function inTextEntry(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !==
      null
  )
}

/**
 * The replay scrubber (US-004): where the replay is along the recording, with approval-wait
 * marks. Click or drag (pointer capture) to seek — the thumb follows the pointer at once, seeks
 * go to main ~10/s plus one on release, then the thumb snaps to the frames. Home / End jump to
 * the start / end; ←/→ (±10 s) are handled for the whole bar by `ReplayBarBody`.
 */
export function ReplayTimeline({
  view,
  onDrag,
  onSeek
}: {
  view: BarView
  /** The pointer's position while dragging (undefined when the drag ends). */
  onDrag: (offset: number | undefined) => void
  onSeek: (offset: number, final: boolean) => void
}): React.JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; offset: number } | null>(null)

  const offsetAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect) return 0
    return offsetAtFraction(fractionAtClientX(clientX, rect.left, rect.width), view.totalMs)
  }
  const move = (offset: number): void => {
    if (drag.current) drag.current.offset = offset
    onDrag(offset)
    onSeek(offset, false)
  }
  const finish = (): void => {
    const current = drag.current
    if (!current) return
    drag.current = null
    onDrag(undefined)
    onSeek(current.offset, true)
  }

  return (
    <div
      className="replay-timeline"
      role="slider"
      tabIndex={0}
      aria-label="Replay position"
      aria-orientation="horizontal"
      aria-valuemin={0}
      aria-valuemax={Math.floor(view.totalMs / 1000)}
      aria-valuenow={Math.floor(view.elapsedMs / 1000)}
      aria-valuetext={view.label}
      data-testid="replay-progress"
      data-frame-ms={Math.round(view.frameMs)}
      onPointerDown={(event) => {
        if (event.button !== 0 || view.totalMs <= 0) return
        // No text selection / native drag; keep the keyboard on the scrubber.
        event.preventDefault()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointerId: event.pointerId, offset: 0 }
        move(offsetAt(event.clientX))
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return
        const offset = offsetAt(event.clientX)
        if (offset !== drag.current.offset) move(offset)
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return
        drag.current.offset = offsetAt(event.clientX)
        finish()
      }}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          onSeek(event.key === 'Home' ? 0 : view.totalMs, true)
        }
      }}
    >
      <div className="replay-timeline-track" ref={trackRef}>
        <div className="replay-timeline-fill" style={{ width: `${view.progress * 100}%` }} />
        {view.marks.map((at, i) => (
          <span
            key={i}
            className="replay-timeline-mark"
            style={{ left: `${at * 100}%` }}
            data-testid="replay-mark"
          />
        ))}
        <span
          className="replay-timeline-thumb"
          style={{ left: `${view.progress * 100}%` }}
          data-testid="replay-thumb"
        />
      </div>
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
  // The pointer while dragging, else a seek on its way, else the frame (US-004).
  const [dragMs, setDragMs] = useState<number | undefined>(undefined)
  const view = barView(status.frame, dragMs ?? status.seekTo)
  const barRef = useRef<HTMLDivElement>(null)
  const playRef = useRef<HTMLButtonElement>(null)
  const [liveWaiting, setLiveWaiting] = useState(false)
  // QA-US004-m3: a narrow bar shows the short banner label (the full one does not fit).
  const narrow = useMediaQuery(NARROW_BAR_QUERY)

  // AC4: the banner follows the LIVE state only (the shared live feed, never the replay frame).
  useEffect(() => stateFeed().subscribe((state) => setLiveWaiting(liveApprovalWaiting(state))), [])

  // AC1: ←/→ step ±10 s anywhere in the window while replaying, except in text fields; other
  // keys (Esc, the drawer shortcut) are left to their handlers.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const delta = seekKeyStep({
        key: event.key,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        inTextEntry: inTextEntry(event.target)
      })
      if (delta === undefined) return
      event.preventDefault()
      replaySession().step(delta)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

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
      {/* A stable width (monospace: elapsed never wider than the total) so the scrubber does
          not move under the pointer when a seek changes the elapsed text (US-004). Only while
          the scrubber is shown: styles.css drops it when the scrubber yields to the live banner
          in a narrow bar (QA-US004-m3). */}
      <span
        className="replay-time"
        style={{ '--replay-time-min': `${view.total.length * 2 + 3}ch` } as React.CSSProperties}
        data-testid="replay-time"
      >
        {view.elapsed} / {view.total}
      </span>
      <ReplayTimeline
        view={view}
        onDrag={setDragMs}
        onSeek={(offset, final) => session.seek(offset, final)}
      />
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
          aria-label={LIVE_BANNER_TEXT}
          data-testid="replay-live-banner"
          onClick={() => session.exit()}
        >
          {liveBannerLabel(narrow)}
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
 * the scrubber with approval-wait marks (US-004: click / drag / ←→ seek), "Back to live", and a
 * "Live: approval waiting" banner from the live state (click → live). `fallbackFocusRef` takes the focus on exit when the element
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
