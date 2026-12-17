// Per-window delivery of the `state` and `event` pushes (ADR-006): nothing is pushed to a window
// that is hidden or minimised; when it becomes visible it gets the current snapshot once, then
// the buffered events it has not seen yet (oldest first), then live pushes again. Electron-free:
// ipc.ts adapts BrowserWindow / webContents to `PushTarget` and feeds the window events in.
import { RingBuffer } from './eventBuffer'

/** One window's page as the gate sees it. */
export interface PushTarget<S, E> {
  /** False for a destroyed page or one that is not the app's own (nothing is sent to it). */
  trusted: () => boolean
  sendState: (snapshot: S) => void
  sendEvent: (event: E) => void
}

/** Window lifecycle input for one target. */
export interface PushTargetHandle {
  /** Visible = shown and not minimised (occluded counts as visible). Repeats are ignored. */
  setVisible: (visible: boolean) => void
  /** A new document started loading: no event pushes until `loaded`. */
  navigated: () => void
  /** The document finished loading: replay the buffer now if visible, else on show. */
  loaded: () => void
  /** The window is gone: forget it. */
  dispose: () => void
}

export interface PushGate<S, E> {
  /** Adds a window's page; `visible` is its visibility right now. */
  add: (target: PushTarget<S, E>, visible: boolean) => PushTargetHandle
  /** Buffers the event and sends it to each loaded, visible target. */
  event: (event: E) => void
  /**
   * Sends a state push to each visible target; `snapshot` is built at most once per call.
   * `recheck` (optional) runs first and may feed real window states in; a target it un-gates
   * already got the current snapshot from that show, so it is not sent the same push again
   * (maintenance US-010 / US-006 m1: one snapshot per push).
   */
  state: (snapshot: () => S, recheck?: () => void) => void
  /** Number of targets currently tracked (tests / leak checks). */
  size: () => number
}

export interface PushGateOptions<S> {
  /** How many recent events are kept for replay (ADR-001: 200). */
  bufferSize: number
  /** The current snapshot, sent to a target when it becomes visible. */
  snapshot: () => S
  /** Called when a target missed more events while hidden than the buffer still holds. */
  onGap?: (dropped: number) => void
  /**
   * Called when "any target visible" flips (tenx-board US-001: the board polls only while a
   * window is visible). On show it runs after that target got its snapshot.
   */
  onVisibleChange?: (anyVisible: boolean) => void
}

interface Entry<S, E> {
  target: PushTarget<S, E>
  visible: boolean
  /** The current document has finished loading (events may be sent). */
  ready: boolean
  /** Sequence number of the newest event this document has received (or skipped on purpose). */
  delivered: number
}

export function createPushGate<S, E>({
  bufferSize,
  snapshot,
  onGap,
  onVisibleChange
}: PushGateOptions<S>): PushGate<S, E> {
  const recent = new RingBuffer<{ seq: number; event: E }>(bufferSize)
  const entries = new Set<Entry<S, E>>()
  let lastSeq = 0
  let anyVisible = false
  /** While a `state` call's recheck runs: targets that recheck un-gated (sent their snapshot). */
  let shownDuringRecheck: Set<Entry<S, E>> | undefined

  /** Reports a flip of "any tracked target visible". */
  function visibilityChanged(): void {
    let next = false
    for (const entry of entries) if (entry.visible) next = true
    if (next === anyVisible) return
    anyVisible = next
    onVisibleChange?.(next)
  }

  /** Sends the buffered events newer than `entry.delivered`, oldest first. */
  function replay(entry: Entry<S, E>): void {
    const pending = recent.toArray().filter((item) => item.seq > entry.delivered)
    const dropped = lastSeq - entry.delivered - pending.length
    if (dropped > 0) onGap?.(dropped)
    for (const item of pending) entry.target.sendEvent(item.event)
    entry.delivered = lastSeq
  }

  return {
    add(target, visible) {
      const entry: Entry<S, E> = { target, visible, ready: false, delivered: lastSeq }
      entries.add(entry)
      visibilityChanged()
      return {
        setVisible(next) {
          if (next === entry.visible || !entries.has(entry)) return
          entry.visible = next
          if (next && entry.target.trusted()) {
            entry.target.sendState(snapshot())
            shownDuringRecheck?.add(entry)
            if (entry.ready) replay(entry)
          }
          visibilityChanged()
        },
        navigated() {
          entry.ready = false
        },
        loaded() {
          if (!entries.has(entry) || !entry.target.trusted()) return
          entry.ready = true
          // A fresh document gets the whole buffer, never a "gap" for what came before it.
          entry.delivered = lastSeq - recent.size
          if (entry.visible) replay(entry)
        },
        dispose() {
          entries.delete(entry)
          visibilityChanged()
        }
      }
    },

    event(event) {
      lastSeq++
      recent.push({ seq: lastSeq, event })
      for (const entry of entries) {
        if (!entry.ready || !entry.visible || !entry.target.trusted()) continue
        entry.target.sendEvent(event)
        entry.delivered = lastSeq
      }
    },

    state(build, recheck) {
      const shown = new Set<Entry<S, E>>()
      if (recheck) {
        const outer = shownDuringRecheck
        shownDuringRecheck = shown
        try {
          recheck()
        } finally {
          shownDuringRecheck = outer
        }
      }
      let built: S | undefined
      let has = false
      for (const entry of entries) {
        if (!entry.visible || shown.has(entry) || !entry.target.trusted()) continue
        if (!has) {
          built = build()
          has = true
        }
        entry.target.sendState(built as S)
      }
    },

    size: () => entries.size
  }
}
