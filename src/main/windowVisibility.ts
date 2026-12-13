// Feeds the push gate (ADR-006) from the window's real state instead of the event name
// (maintenance US-006). macOS/Electron events can disagree with the window: `win.hide()` without a
// `hide` event, or a `hide` event while the window stays on screen. So every trigger re-reads
// `isVisible() && !isMinimized()` and hands that to the gate (repeats are no-ops there). An event
// that disagrees with the real state is logged once per run per trigger kind.
// Electron-free: ipc.ts passes the BrowserWindow (only the two getters are used).

/** The two BrowserWindow getters the reconciler reads. */
export interface VisibilityWindow {
  isVisible: () => boolean
  isMinimized: () => boolean
}

/**
 * What made main look at the window: a window event, the renderer's trusted `getState`, a state
 * push, a 10x board poll tick, or a `ui:select` push (tray / notification click, right after
 * main showed the window).
 */
export type VisibilityTrigger =
  | 'hide'
  | 'minimize'
  | 'blur'
  | 'show'
  | 'restore'
  | 'focus'
  | 'getState'
  | 'push'
  | 'poll'
  | 'select'

export interface VisibilityMismatch {
  event: VisibilityTrigger
  visible: boolean
  minimized: boolean
}

export const VISIBILITY_MISMATCH_MESSAGE = 'window visibility event mismatch'

export interface VisibilityReconciler {
  /**
   * Starts following one window that the gate was given with its real state
   * (`isVisible() && !isMinimized()`). `setVisible` is the gate handle's; every trigger calls it
   * with the real state. Returns the function to call on each trigger.
   */
  track: (
    win: VisibilityWindow,
    setVisible: (visible: boolean) => void
  ) => (trigger: VisibilityTrigger) => void
}

/** Window events that name a state; the other triggers carry no claim of their own. */
const NAMED: ReadonlySet<VisibilityTrigger> = new Set([
  'hide',
  'minimize',
  'show',
  'restore',
  'focus'
])

/** True when a named event says something the window's real state contradicts. */
function namedEventDisagrees(
  trigger: VisibilityTrigger,
  visible: boolean,
  minimized: boolean
): boolean {
  switch (trigger) {
    case 'hide':
      return visible
    case 'minimize':
      return !minimized
    case 'show':
      return !visible
    case 'restore':
      return minimized
    case 'focus':
      return !visible || minimized
    default:
      return false
  }
}

/**
 * How long a flip found by a claimless trigger (blur / getState / push / poll / select) waits for the
 * window event that explains it. macOS delivers `show` / `hide` after `isVisible()` has changed,
 * so a renderer `getState` on show can arrive first; that race is not a missed event.
 */
export const MISSED_EVENT_GRACE_MS = 1_000

export interface ReconcilerTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  now: () => number
}

const defaultTimers: ReconcilerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now()
}

/**
 * One reconciler per run: `onMismatch` gets at most one call per trigger kind, whatever the
 * number of windows (no spam; no paths, only booleans). A named event is reported at once when
 * the real state contradicts it; a flip found by a claimless trigger (an earlier event was
 * missed) is reported when no named event explains it within MISSED_EVENT_GRACE_MS and the window
 * is still in that state.
 */
export function createVisibilityReconciler(
  onMismatch: (mismatch: VisibilityMismatch) => void,
  timers: ReconcilerTimers = defaultTimers
): VisibilityReconciler {
  const reported = new Set<VisibilityTrigger>()
  const report = (mismatch: VisibilityMismatch): void => {
    if (reported.has(mismatch.event)) return
    reported.add(mismatch.event)
    onMismatch(mismatch)
  }
  return {
    track(win, setVisible) {
      let believed = win.isVisible() && !win.isMinimized()
      let pending: { timer: unknown; mismatch: VisibilityMismatch } | undefined
      /** When a claimless trigger last flipped the gate visible (its late `show` is expected). */
      let shownEarlyAt = -Infinity
      const cancelPending = (): void => {
        if (pending) timers.clearTimeout(pending.timer)
        pending = undefined
      }
      return (trigger) => {
        const visible = win.isVisible()
        const minimized = win.isMinimized()
        const next = visible && !minimized
        if (NAMED.has(trigger)) {
          // `show` / `restore` only fire after the window was off screen. If main still thought
          // it visible, the hide went unnoticed (no event, no check in between): run the hidden →
          // visible transition anyway, so the window gets its snapshot + replay and the 10x board
          // re-resolves and refreshes as on any show. Not when a claimless trigger flipped it
          // visible within the grace period: this event is that flip's late explanation.
          const reshown =
            (trigger === 'show' || trigger === 'restore') &&
            believed &&
            next &&
            timers.now() - shownEarlyAt >= MISSED_EVENT_GRACE_MS
          if (namedEventDisagrees(trigger, visible, minimized)) {
            report({ event: trigger, visible, minimized })
          } else {
            cancelPending()
          }
          if (reshown) setVisible(false)
        } else if (next !== believed) {
          if (next) shownEarlyAt = timers.now()
          if (!reported.has(trigger)) {
            cancelPending()
            const mismatch: VisibilityMismatch = { event: trigger, visible, minimized }
            pending = {
              mismatch,
              timer: timers.setTimeout(() => {
                pending = undefined
                try {
                  if ((win.isVisible() && !win.isMinimized()) === next) report(mismatch)
                } catch {
                  // The window is gone: nothing to report.
                }
              }, MISSED_EVENT_GRACE_MS)
            }
          }
        }
        believed = next
        setVisible(next)
      }
    }
  }
}
