// One subscription to main's state snapshots for the whole renderer (office-life US-001 AC4,
// absorbs office-renderer m14). Every consumer (office, Sessions panel, detail panel, status bar,
// hook-silence marker) used to subscribe to `window.pixelOffice.onState` and ask `getState` on its
// own, so each snapshot crossed the context bridge once per consumer and, while the window was
// hidden, still drove the office reconcile and React updates (~4–5 % renderer CPU with the demo).
// This feed receives each snapshot once and keeps the latest. While the page is hidden it only
// stores it (`latest()` stays current, e.g. for a cheap `attentionOf`); when the page becomes
// visible again the latest snapshot is handed to every subscriber that has not seen it yet.
import type { OfficeState } from '../../shared/types'

type Listener = (state: OfficeState) => void

export interface StateFeedSources {
  /** Main's pushes; returns an unsubscribe function (never called: the feed lives as long as the page). */
  onState: (callback: Listener) => () => void
  /** The current snapshot (asked once, when the first subscriber arrives). */
  getState: () => Promise<OfficeState>
  /** Whether the page is visible now. */
  visible: () => boolean
  /** Calls `callback` when the page visibility may have changed; returns a stop function. */
  onVisibility: (callback: () => void) => () => void
}

export interface StateFeed {
  /**
   * `listener` gets the latest snapshot at once (if one is known and the page is visible), then
   * every newer one while the page is visible; while hidden, only the latest is delivered on show.
   * Returns an unsubscribe function.
   */
  subscribe: (listener: Listener) => () => void
  /** The newest snapshot received, also while hidden (undefined before the first). */
  latest: () => OfficeState | undefined
}

function safeCall(listener: Listener, state: OfficeState): void {
  try {
    listener(state)
  } catch (error) {
    console.error('[pixel-office] state listener failed', error)
  }
}

/** A feed over `sources` (started on first use, never stopped). */
export function createStateFeed(sources: StateFeedSources): StateFeed {
  let latest: OfficeState | undefined
  /** Per listener: the snapshot it was last handed (so a show never repeats one). */
  const listeners = new Map<Listener, OfficeState | undefined>()
  let started = false

  const deliver = (listener: Listener): void => {
    const state = latest
    if (!state || listeners.get(listener) === state) return
    listeners.set(listener, state)
    safeCall(listener, state)
  }

  const flush = (): void => {
    if (!sources.visible()) return
    for (const listener of [...listeners.keys()]) {
      if (listeners.has(listener)) deliver(listener)
    }
  }

  const start = (): void => {
    if (started) return
    started = true
    let pushed = false
    sources.onState((state) => {
      pushed = true
      latest = state
      flush()
    })
    sources.onVisibility(flush)
    // A pushed snapshot is newer than whatever this request returns.
    sources
      .getState()
      .then((state) => {
        if (pushed) return
        latest = state
        flush()
      })
      .catch((error: unknown) => console.error('[pixel-office] getState failed', error))
  }

  return {
    subscribe: (listener) => {
      start()
      listeners.set(listener, undefined)
      if (sources.visible()) deliver(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    latest: () => latest
  }
}
