// Holds the live OfficeState (event-ingest US-005): applies events from the bus, runs the expiry
// tick, and tells subscribers about changes — coalesced, so a burst of events causes one
// notification. Electron-free; the clock and the timers are injectable for tests.
import type { IngestEvent, OfficeState } from '../../shared/types'
import { initialState, reduce, tick } from './reducer'

/** How often expiry (stale, removal, finished subagents) is checked. */
export const STATE_TICK_MS = 1_000
/** Change notifications are at least this far apart (≤ 20/s) unless `emitDelayMs` says otherwise. */
export const STATE_EMIT_DELAY_MS = 50
/**
 * `emitDelayMs` of the app's store: `pixel:state` pushes are at least this far apart (≤ 10/s,
 * US-006 AC1). Trailing: the latest state is always delivered one interval after a change.
 */
export const STATE_PUSH_INTERVAL_MS = 100

interface TimerHandle {
  unref?: () => unknown
}

/** The subset of the timer API the store uses (defaults to the globals). */
export interface StoreTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  setInterval: (callback: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
}

export interface StateStoreOptions {
  now?: () => number
  timers?: StoreTimers
  tickMs?: number
  emitDelayMs?: number
  /** Called when a subscriber throws; the other subscribers still run. */
  onListenerError?: (error: unknown) => void
}

export type StateListener = (state: OfficeState) => void

export interface StateStore {
  getState: () => OfficeState
  /** Applies one validated event now. */
  apply: (event: IngestEvent) => void
  /** Runs expiry now (the timer calls this every `tickMs`). */
  tick: () => void
  /** Called with the latest state after changes (coalesced); returns an unsubscribe function. */
  subscribe: (listener: StateListener) => () => void
  /** Starts the expiry timer (unref'd: it never keeps the process alive). */
  start: () => void
  /** Stops the expiry timer and drops a pending notification. */
  stop: () => void
}

const defaultTimers: StoreTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout)
}

function unref(handle: unknown): void {
  ;(handle as TimerHandle | undefined)?.unref?.()
}

export function createStateStore(options: StateStoreOptions = {}): StateStore {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  const tickMs = options.tickMs ?? STATE_TICK_MS
  const emitDelayMs = options.emitDelayMs ?? STATE_EMIT_DELAY_MS
  const onListenerError = options.onListenerError ?? (() => {})
  const listeners = new Set<StateListener>()
  let state = initialState()
  let pendingEmit: unknown
  let tickTimer: unknown

  const flush = (): void => {
    pendingEmit = undefined
    const current = state
    for (const listener of [...listeners]) {
      try {
        listener(current)
      } catch (error) {
        onListenerError(error)
      }
    }
  }

  const update = (next: OfficeState): void => {
    if (next === state) return
    state = next
    if (pendingEmit !== undefined || listeners.size === 0) return
    pendingEmit = timers.setTimeout(flush, emitDelayMs)
    unref(pendingEmit)
  }

  return {
    getState: () => state,
    apply: (event) => update(reduce(state, event, now())),
    tick: () => update(tick(state, now())),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start: () => {
      if (tickTimer !== undefined) return
      tickTimer = timers.setInterval(() => update(tick(state, now())), tickMs)
      unref(tickTimer)
    },
    stop: () => {
      if (tickTimer !== undefined) timers.clearInterval(tickTimer)
      if (pendingEmit !== undefined) timers.clearTimeout(pendingEmit)
      tickTimer = undefined
      pendingEmit = undefined
    }
  }
}
