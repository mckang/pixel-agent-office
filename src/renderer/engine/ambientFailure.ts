// Dedicated one-shot logs for the ambient fail-safes (office-life Phase 6, OL-SRE-2). When the
// idle routines, the typing effects or the day/night lighting throw, that feature is turned off
// for the rest of the run and this line says so, apart from the loop's shared first-failure line
// (which reports only the first frame failure of any kind). Callers log once: on the transition.
import { describeFrameError } from './loop'

export type AmbientFeature = 'routines' | 'effects' | 'lighting' | 'board' | 'roles'

/** `[pixel-office] ambient <feature> disabled after error` (grep string, runbook §2). */
export function ambientDisabledMessage(feature: AmbientFeature): string {
  return `[pixel-office] ambient ${feature} disabled after error`
}

/** console.error (forwarded to main.log) with `Name: message` only; never throws. */
export function logAmbientDisabled(feature: AmbientFeature, error: unknown): void {
  try {
    console.error(ambientDisabledMessage(feature), describeFrameError(error))
  } catch {
    // Logging must never break a fail-safe.
  }
}
