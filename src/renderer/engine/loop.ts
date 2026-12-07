// Render loop (ADR-003 §3, §5): requestAnimationFrame + fixed-step accumulator, stopped while
// hidden, 8 fps while unfocused (ADR-005 §1), and asleep (no frames scheduled) while nothing changes. While
// only sprite frames change (no movement), it sleeps on a timer until the next frame change
// instead of ticking every display refresh (QA US-002 m8).
// The host (clock, rAF, timers) is injected so the throttling logic is unit-testable.

/** Simulation step: 60 Hz. */
export const STEP_MS = 1000 / 60
/** At most this many simulation steps per frame; the rest of a long gap is dropped. */
export const MAX_STEPS_PER_FRAME = 5
/** Frame interval while the window is visible but not focused (8 fps; office-life ADR-005). */
export const UNFOCUSED_FRAME_MS = 1000 / 8
/** Frame-time samples kept for stats (10 s at 60 fps). */
export const FRAME_STATS_SIZE = 600
/** Logged (console.error, forwarded to main.log) the first time a frame throws. */
export const FRAME_FAILED_MESSAGE = '[pixel-office] render frame failed; loop continues'
/** Longest error description logged with it. */
const FRAME_ERROR_MAX = 120

/** Logged instead when the thrown value cannot be described (throwing getter, revoked Proxy). */
export const FRAME_ERROR_UNREADABLE = 'unreadable thrown value'

/**
 * `Name: message` of a thrown value, first line only, capped (never a stack or a payload).
 * Never throws: it runs inside the loop's catch (QA-F3).
 */
export function describeFrameError(error: unknown): string {
  try {
    const text =
      error instanceof Error ? `${error.name}: ${error.message}` : `thrown ${typeof error}`
    return text.split('\n', 1)[0]!.slice(0, FRAME_ERROR_MAX)
  } catch {
    return FRAME_ERROR_UNREADABLE
  }
}

export interface LoopHost {
  now(): number
  requestFrame(callback: () => void): number
  cancelFrame(id: number): void
  setTimer(callback: () => void, ms: number): number
  clearTimer(id: number): void
}

export interface LoopCallbacks {
  /**
   * Advances the simulation by one fixed step (seconds). Returns false when nothing visible
   * changed (no draw needed for this step); `void`/true means "changed".
   */
  step(dt: number): boolean | void
  /**
   * Simulated ms until something visible changes on its own: 0 (or anything ≤ one step) while
   * something moves every step, the time to the next sprite frame while only frames change,
   * `Infinity` when nothing is pending. The loop sleeps that long.
   */
  msUntilChange(): number
  /** Draws the current world. Called only when something changed. */
  draw(): void
}

/**
 * `stopped`: not started, or hidden. `idle`: visible, nothing pending, nothing scheduled.
 * `sleeping`: visible, only a timer is pending for the next sprite frame change (no rAF).
 * `running`: frames are being scheduled.
 */
export type LoopState = 'stopped' | 'idle' | 'sleeping' | 'running'

export interface FrameStats {
  count: number
  /** Milliseconds of work per drawn frame (step + draw). */
  p50: number
  p95: number
  max: number
}

export interface Loop {
  start(): void
  stop(): void
  setVisible(visible: boolean): void
  setFocused(focused: boolean): void
  /** Something outside the simulation changed (resize, new snapshot): draw on the next frame. */
  markDirty(): void
  /**
   * Runs the simulation steps owed up to now (e.g. the part of a sleep that has passed). Call it
   * before changing the world from outside (applying a snapshot), so that change does not get
   * the time that elapsed before it (office-renderer US-004: a walker woken from a long sleep
   * would otherwise jump ahead by the whole sleep).
   */
  catchUp(): void
  state(): LoopState
  frameStats(): FrameStats
  /** Work times of the most recent drawn frames (ms, oldest first). */
  frameTimes(): number[]
  /** Loop callbacks run (one per rAF) and frames drawn since creation. */
  counters(): { ticks: number; draws: number }
}

/** Fixed-size ring buffer of frame times. */
export class FrameTimes {
  private readonly samples: Float64Array
  private next = 0
  private filled = 0

  constructor(size = FRAME_STATS_SIZE) {
    this.samples = new Float64Array(size)
  }

  push(ms: number): void {
    this.samples[this.next] = ms
    this.next = (this.next + 1) % this.samples.length
    this.filled = Math.min(this.filled + 1, this.samples.length)
  }

  /** Samples oldest first. */
  values(): number[] {
    const size = this.samples.length
    const out: number[] = []
    for (let i = 0; i < this.filled; i++) {
      out.push(this.samples[(this.next - this.filled + i + size) % size])
    }
    return out
  }

  stats(): FrameStats {
    if (this.filled === 0) return { count: 0, p50: 0, p95: 0, max: 0 }
    const sorted = Array.from(this.samples.subarray(0, this.filled)).sort((a, b) => a - b)
    const at = (q: number): number =>
      sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]
    return { count: this.filled, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] }
  }
}

/**
 * Whole steps to run for `elapsed` ms plus the carried accumulator (capped at `maxSteps`;
 * the excess is dropped).
 */
export function stepsFor(
  accumulator: number,
  elapsed: number,
  maxSteps: number = MAX_STEPS_PER_FRAME
): { steps: number; rest: number } {
  let acc = accumulator + Math.max(0, elapsed)
  let steps = 0
  while (acc >= STEP_MS && steps < maxSteps) {
    acc -= STEP_MS
    steps++
  }
  // After a long stall, don't try to catch up: keep less than one step.
  if (steps === maxSteps && acc >= STEP_MS) acc %= STEP_MS
  return { steps, rest: acc }
}

export function createLoop(
  callbacks: LoopCallbacks,
  host: LoopHost,
  onStateChange?: (state: LoopState) => void
): Loop {
  let started = false
  let visible = true
  let focused = true
  let dirty = true
  let accumulator = 0
  let last: number | undefined
  let frameId: number | undefined
  let timerId: number | undefined
  /** When the pending timer fires (host clock). */
  let timerDue = 0
  /** The pending timer waits for a sprite frame change (not just the unfocused cadence). */
  let sleeping = false
  /** ms the loop deliberately waited before this tick: those steps are owed, not a stall. */
  let planned = 0
  let ticks = 0
  let draws = 0
  const times = new FrameTimes()
  let reported: LoopState | undefined
  let failed = false

  /**
   * A throwing step/draw/msUntilChange must not end the loop (maintenance US-002 AC2): the
   * first failure is logged once, later ones are dropped, and the loop keeps scheduling.
   */
  const failure = (error: unknown): void => {
    if (failed) return
    failed = true
    console.error(FRAME_FAILED_MESSAGE, describeFrameError(error))
  }

  /** `msUntilChange`, or Infinity (sleep until the next markDirty) when it throws. */
  const untilChange = (): number => {
    try {
      return callbacks.msUntilChange()
    } catch (error) {
      failure(error)
      return Infinity
    }
  }

  const currentState = (): LoopState => {
    if (!started || !visible) return 'stopped'
    if (frameId !== undefined) return 'running'
    if (timerId !== undefined) return sleeping ? 'sleeping' : 'running'
    return 'idle'
  }

  const report = (): void => {
    const state = currentState()
    if (state === reported) return
    reported = state
    onStateChange?.(state)
  }

  const cancel = (): void => {
    if (frameId !== undefined) host.cancelFrame(frameId)
    if (timerId !== undefined) host.clearTimer(timerId)
    frameId = undefined
    timerId = undefined
    sleeping = false
  }

  const scheduled = (): boolean => frameId !== undefined || timerId !== undefined

  /** Shortest wait between frames right now: next refresh, or 8 fps while unfocused. */
  const cadence = (): number => (focused ? 0 : UNFOCUSED_FRAME_MS)

  /** Next tick after at least `delayMs` (never sooner than the current cadence allows). */
  const schedule = (delayMs = 0): void => {
    if (!started || !visible || scheduled()) return
    const delay = Math.max(delayMs, cadence())
    if (delay <= STEP_MS) {
      frameId = host.requestFrame(tick)
      return
    }
    sleeping = delay > Math.max(STEP_MS, cadence())
    planned = delay
    timerDue = host.now() + delay
    timerId = host.setTimer(() => {
      timerId = undefined
      sleeping = false
      frameId = host.requestFrame(tick)
      report()
    }, delay)
  }

  /** Runs the steps owed for the time since the last tick; true when something changed. */
  function advance(now: number): boolean {
    const elapsed = last === undefined ? STEP_MS : now - last
    // A deliberate sleep is caught up in full (nothing moved meanwhile); a stall is not.
    const cap = MAX_STEPS_PER_FRAME + Math.ceil(planned / STEP_MS)
    const { steps, rest } = stepsFor(accumulator, elapsed, cap)
    accumulator = rest
    let changed = false
    last = now
    try {
      for (let i = 0; i < steps; i++) {
        if (callbacks.step(STEP_MS / 1000) !== false) changed = true
      }
    } catch (error) {
      // Skip the rest of this frame's steps; draw whatever state the world is in.
      failure(error)
      changed = true
    }
    return changed
  }

  function tick(): void {
    frameId = undefined
    if (!started || !visible) return
    ticks++
    const begin = host.now()
    const timed = untilChange() !== Infinity
    let changed = false
    if (timed) {
      changed = advance(begin)
    } else {
      accumulator = 0
      last = undefined
    }
    planned = 0
    if (changed || dirty) {
      dirty = false
      try {
        callbacks.draw()
        draws++
        times.push(host.now() - begin)
      } catch (error) {
        // Not re-marked dirty: a draw that always throws must not spin every frame; the next
        // change (step or markDirty) draws again.
        failure(error)
      }
    }
    // Keep going while something changes; sleep until the next sprite frame; else until
    // markDirty().
    if (dirty) schedule()
    else {
      const wait = untilChange()
      if (wait !== Infinity) schedule(Math.max(0, wait))
    }
    report()
  }

  const wake = (): void => {
    last = undefined
    accumulator = 0
    schedule()
  }

  return {
    start() {
      if (started) return
      started = true
      dirty = true
      wake()
      report()
    },
    stop() {
      started = false
      cancel()
      report()
    },
    setVisible(next) {
      if (next === visible) return
      visible = next
      if (!visible) {
        cancel()
      } else {
        dirty = true
        wake()
      }
      report()
    },
    setFocused(next) {
      if (next === focused) return
      focused = next
      // Re-schedule with the new cadence.
      if (scheduled()) {
        cancel()
        schedule()
      }
      report()
    },
    catchUp() {
      if (!started || !visible || last === undefined) return
      if (untilChange() === Infinity) return
      if (advance(host.now())) dirty = true
      planned = 0
    },
    markDirty() {
      dirty = true
      if (!scheduled()) {
        schedule()
      } else if (timerId !== undefined && timerDue - host.now() > cadence()) {
        // Asleep until a later sprite frame: draw the change now (at the current cadence).
        cancel()
        schedule()
      }
      report()
    },
    state: currentState,
    frameStats: () => times.stats(),
    frameTimes: () => times.values(),
    counters: () => ({ ticks, draws })
  }
}

/** The browser host: performance.now, rAF, setTimeout. */
export function browserLoopHost(): LoopHost {
  return {
    now: () => performance.now(),
    requestFrame: (callback) => requestAnimationFrame(() => callback()),
    cancelFrame: (id) => cancelAnimationFrame(id),
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (id) => window.clearTimeout(id)
  }
}
