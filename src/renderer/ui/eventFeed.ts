// One subscription to `window.pixelOffice.onEvent` for the whole renderer (glanceability US-005).
// The preload hands events that arrived before anyone subscribed (main's replay) to the first
// subscriber only; this feed is that subscriber and keeps the last `EVENT_FEED_SIZE` events, so
// every consumer (Debug log, the detail panel's recent tools) can start from the same replay.
import type { IngestEvent } from '../../shared/types'

/** Same as main's replay buffer and the preload's pending queue. */
export const EVENT_FEED_SIZE = 200

type Listener = (event: IngestEvent) => void

export interface EventFeed {
  /**
   * `listener` gets every event from now on; with `replay`, first the buffered ones (oldest
   * first). Returns an unsubscribe function.
   */
  subscribe: (listener: Listener, options?: { replay?: boolean }) => () => void
}

function safeCall(listener: Listener, event: IngestEvent): void {
  try {
    listener(event)
  } catch (error) {
    console.error('[pixel-office] event listener failed', error)
  }
}

/** A feed over `source` (subscribed on first use, never unsubscribed). */
export function createEventFeed(
  source: (callback: Listener) => () => void,
  size = EVENT_FEED_SIZE
): EventFeed {
  const buffer: IngestEvent[] = []
  const listeners = new Set<Listener>()
  let started = false
  const start = (): void => {
    if (started) return
    started = true
    source((event) => {
      buffer.push(event)
      if (buffer.length > size) buffer.shift()
      for (const listener of [...listeners]) safeCall(listener, event)
    })
  }
  return {
    subscribe: (listener, options) => {
      start()
      if (options?.replay) for (const event of [...buffer]) safeCall(listener, event)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
