// The hook-silence marker shared by the status bar and the Hooks panel (glanceability US-009).
// One store for the renderer: it follows the hooks status, the state snapshots (sessions) and the
// socket's last accepted event (ingest stats, asked again after events), and sleeps on a single
// timer until the text can next change (the marker appearing, then once a minute).
import type { HooksStatus, IngestEvent, IngestStats, OfficeState } from '../../shared/types'
import { hookSilenceText, msUntilHookSilenceChange, socketLastEventAt } from './hookSilenceModel'

type Listener = () => void

/** setTimeout's limit; longer waits are re-armed. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface HookSilenceSources {
  hooks: { get: () => HooksStatus | undefined; subscribe: (listener: Listener) => () => void }
  getState: () => Promise<OfficeState>
  onState: (callback: (state: OfficeState) => void) => () => void
  getStats: () => Promise<IngestStats>
  onEvent: (callback: (event: IngestEvent) => void) => () => void
  clock: { now: () => number; subscribe: (listener: Listener) => () => void }
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface HookSilenceStore {
  /** `no hook events for 12m`, or '' when the marker is not shown. */
  get: () => string
  /** The first subscriber starts the store, the last one stops it. */
  subscribe: (listener: Listener) => () => void
}

export function createHookSilence(sources: HookSilenceSources): HookSilenceStore {
  const setTimer = sources.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    sources.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const listeners = new Set<Listener>()
  let text = ''
  let state: OfficeState | undefined
  let lastSocketEventAt = 0
  let statsInFlight = false
  let statsAgain = false
  let timer: unknown
  let stop: (() => void) | undefined

  const input = (): Parameters<typeof hookSilenceText>[0] => ({
    hooks: sources.hooks.get(),
    state,
    lastSocketEventAt
  })

  const clear = (): void => {
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
  }

  function recompute(): void {
    clear()
    if (!stop) return
    const now = sources.clock.now()
    const next = hookSilenceText(input(), now)
    // An event may have arrived that the stats in flight do not show yet: hiding is safe at
    // once, showing waits for the answer (no flash of a stale marker).
    if (next !== text && !(next !== '' && text === '' && statsInFlight)) {
      text = next
      for (const listener of [...listeners]) listener()
    }
    const wait = msUntilHookSilenceChange(input(), now)
    if (Number.isFinite(wait)) {
      // Ask main again when the timer fires: an event since the last answer moves the deadline.
      timer = setTimer(
        () => {
          timer = undefined
          refreshStats()
        },
        Math.min(Math.max(1, Math.ceil(wait)), MAX_TIMER_MS)
      )
    }
  }

  function refreshStats(): void {
    if (statsInFlight) {
      statsAgain = true
      return
    }
    statsInFlight = true
    sources
      .getStats()
      .then((stats) => {
        lastSocketEventAt = Math.max(lastSocketEventAt, socketLastEventAt(stats))
      })
      .catch((error: unknown) => console.error('[pixel-office] getIngestStats failed', error))
      .finally(() => {
        statsInFlight = false
        if (statsAgain) {
          statsAgain = false
          refreshStats()
        } else recompute()
      })
  }

  function start(): () => void {
    let pushed = false
    const stops = [
      sources.onState((next) => {
        pushed = true
        state = next
        recompute()
      }),
      // Recompute first: hooks that stop being current hide the marker now, not after the
      // stats round trip (hiding is always safe); the refresh then catches a re-install.
      sources.hooks.subscribe(() => {
        recompute()
        refreshStats()
      }),
      sources.onEvent(() => {
        // Only the hooks' socket counts; the stats tell which transport it came by.
        if (sources.hooks.get()?.state === 'installed-current') refreshStats()
      }),
      sources.clock.subscribe(() => recompute())
    ]
    // A pushed snapshot is newer than whatever this request returns.
    sources
      .getState()
      .then((current) => {
        if (!pushed) {
          state = current
          recompute()
        }
      })
      .catch((error: unknown) => console.error('[pixel-office] getState failed', error))
    return () => {
      for (const unsubscribe of stops) unsubscribe()
    }
  }

  return {
    get: () => text,
    subscribe: (listener) => {
      listeners.add(listener)
      if (!stop) {
        stop = start()
        refreshStats()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && stop) {
          const stopping = stop
          stop = undefined
          clear()
          stopping()
        }
      }
    }
  }
}
