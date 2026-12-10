// One subscription to main's state snapshots for the whole renderer (office-life US-001 AC4,
// absorbs office-renderer m14). Every consumer (office, Sessions panel, detail panel, status bar,
// hook-silence marker) used to subscribe to `window.pixelOffice.onState` and ask `getState` on its
// own, so each snapshot crossed the context bridge once per consumer and, while the window was
// hidden, still drove the office reconcile and React updates (~4–5 % renderer CPU with the demo).
// This feed receives each snapshot once and keeps the latest. While the page is hidden it only
// stores it (`latest()` stays current, e.g. for a cheap `attentionOf`); when the page becomes
// visible again the latest snapshot is handed to every subscriber that has not seen it yet.
// On becoming visible it also asks main for the current snapshot once (ADR-006 risk mitigation,
// OL-SRE-3): a missed show/restore in main's push gate would otherwise leave the office stale
// until the next push. An answer never replaces a newer snapshot (compared by `updatedAt`).
import type { OfficeState } from '../../shared/types'

type Listener = (state: OfficeState) => void

export interface StateFeedSources {
  /** Main's pushes; returns an unsubscribe function (never called: the feed lives as long as the page). */
  onState: (callback: Listener) => () => void
  /** The current snapshot (asked when the first subscriber arrives and on each show). */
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

  /**
   * Asks main for the current snapshot. Main stamps every change with `updatedAt`, so the answer
   * is applied unless the feed already holds a newer snapshot (a push or another answer, in
   * whatever order they arrive; QA-R2). An equal stamp is applied too: a mute change re-sends the
   * same `updatedAt` with other content, and an equal snapshot only costs one reconcile.
   */
  const fetchState = (): void => {
    sources
      .getState()
      .then((state) => {
        if (latest && state.updatedAt < latest.updatedAt) return
        latest = state
        flush()
      })
      .catch((error: unknown) => console.error('[pixel-office] getState failed', error))
  }

  const start = (): void => {
    if (started) return
    started = true
    let wasVisible = sources.visible()
    sources.onState((state) => {
      // Pushes arrive in main's send order: always the newest.
      latest = state
      flush()
    })
    sources.onVisibility(() => {
      const visible = sources.visible()
      const shown = visible && !wasVisible
      wasVisible = visible
      flush()
      // Nothing while hidden; one request per hidden → visible transition.
      if (shown) fetchState()
    })
    fetchState()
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
