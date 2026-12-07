// The renderer's one view of the Claude Code hooks status (event-ingest US-004; shared with the
// status bar's hook-silence marker since glanceability US-009). Refreshed on every server status
// change and when the window regains focus or becomes visible (the file can change outside the
// app, QA-US004-L1); the Hooks panel publishes the status an apply / dismiss returned.
import type { HooksStatus } from '../../shared/types'

type Listener = () => void

export interface HooksStatusStore {
  get: () => HooksStatus | undefined
  /** Asks main again (subscribed listeners get the answer). */
  refresh: () => void
  /** A status main returned elsewhere (apply, dismiss); newer than any refresh in flight. */
  publish: (status: HooksStatus) => void
  /** The first subscriber starts the refresh triggers; returns an unsubscribe function. */
  subscribe: (listener: Listener) => () => void
}

export interface HooksStatusSources {
  fetch: () => Promise<HooksStatus>
  /** Calls `refresh` on each trigger (server status, focus, visibility); returns a stop function. */
  triggers: (refresh: () => void) => () => void
}

export function createHooksStatusStore(sources: HooksStatusSources): HooksStatusStore {
  let current: HooksStatus | undefined
  // A refresh answer older than a published status (or a later refresh) is dropped.
  let generation = 0
  const listeners = new Set<Listener>()
  let stopTriggers: (() => void) | undefined

  const set = (status: HooksStatus): void => {
    current = status
    for (const listener of [...listeners]) listener()
  }
  const refresh = (): void => {
    const mine = ++generation
    sources
      .fetch()
      .then((status) => {
        if (mine === generation) set(status)
      })
      .catch((error: unknown) => console.error('[pixel-office] getHooksStatus failed', error))
  }
  return {
    get: () => current,
    refresh,
    publish: (status) => {
      generation++
      set(status)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      if (!stopTriggers) {
        stopTriggers = sources.triggers(refresh)
        refresh()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && stopTriggers) {
          stopTriggers()
          stopTriggers = undefined
        }
      }
    }
  }
}
