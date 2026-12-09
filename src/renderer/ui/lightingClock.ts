// Day/night lighting sync and its wall-clock timer (office-life US-005, ADR-007), with the
// fail-safe of office-life Phase 6 (OL-SRE-1/2): a throw while computing or applying the lighting
// turns day/night off for the rest of the run (constant, untinted day), logs one dedicated line,
// and never stops the draw that asked nor the timer chain.
import { logAmbientDisabled } from '../engine/ambientFailure'
import {
  DAY_LIGHTING,
  LIGHTING_RECHECK_MS,
  lightingAt,
  lightingWakeMs,
  type Lighting
} from '../engine/lighting'

export interface LightingClockDeps {
  /** Day/night setting (off → always day). */
  dayNight: () => boolean
  /** Local minutes since midnight (the clock, or the E2E override). */
  localMinutes: () => number
  /** Hands the lighting to the renderer; true when what is drawn changed. */
  apply: (light: Lighting) => boolean
  /** Whether the page is visible (the timer only re-arms while hidden). */
  visible: () => boolean
  /** Called by the timer when the drawn lighting changed (loop.markDirty). */
  redraw: () => void
  setTimer: (callback: () => void, ms: number) => number
  clearTimer: (id: number) => void
  /** Injectable for tests; `lightingAt` by default. */
  lightingAt?: (localMinutes: number) => Lighting
}

export interface LightingClock {
  /** Applies the lighting for now; true when what is drawn changed. Never throws. */
  sync: () => boolean
  /** (Re-)arms the timer for the next lighting change (≤ 60 s). */
  schedule: () => void
  /** Clears the timer. */
  stop: () => void
  /** True once a throw turned day/night off for the run. */
  disabled: () => boolean
}

export function createLightingClock(deps: LightingClockDeps): LightingClock {
  const at = deps.lightingAt ?? lightingAt
  let timer: number | undefined
  let disabled = false

  const sync = (): boolean => {
    if (!disabled) {
      try {
        return deps.apply(deps.dayNight() ? at(deps.localMinutes()) : DAY_LIGHTING)
      } catch (error) {
        disabled = true
        logAmbientDisabled('lighting', error)
      }
    }
    try {
      return deps.apply(DAY_LIGHTING)
    } catch {
      // Already logged once; the draw goes on with whatever the renderer holds.
      return true
    }
  }

  const wakeMs = (): number => {
    if (disabled) return LIGHTING_RECHECK_MS
    try {
      return lightingWakeMs(deps.localMinutes())
    } catch {
      return LIGHTING_RECHECK_MS
    }
  }

  const schedule = (): void => {
    if (timer !== undefined) deps.clearTimer(timer)
    timer = deps.setTimer(() => {
      timer = undefined
      try {
        if (deps.visible() && sync()) deps.redraw()
      } finally {
        schedule()
      }
    }, wakeMs())
  }

  return {
    sync,
    schedule,
    stop: () => {
      if (timer !== undefined) deps.clearTimer(timer)
      timer = undefined
    },
    disabled: () => disabled
  }
}
