// Dev/test-only switches (ADR-003 §7, design §6). Electron-free so the gate is unit-testable.
//
// Everything here is off in a packaged build run normally: it only turns on when the build is
// unpackaged (`npm run dev`, E2E on `out/`) or when `PIXEL_OFFICE_USER_DATA` isolates the run
// (packaged smoke tests), and then only when the matching variable is exactly "1".
import type { Env } from '../config'

/** `1` → main feeds the scripted demo scenario; the renderer also exposes `perf`. */
export const DEMO_ENV = 'PIXEL_OFFICE_DEMO'
/** `1` → the renderer exposes the read-only scene summary for E2E (implied by the demo). */
export const SCENE_PROBE_ENV = 'PIXEL_OFFICE_SCENE_PROBE'

export interface Instrumentation {
  /** Scripted demo scenario fed into the event bus. */
  demo: boolean
  /** `window.pixelOffice.perf` (frame stats for E2E). Same gate as the demo. */
  perf: boolean
  /** `pixelOfficeScene` on the office canvas (E2E scene summary). */
  scene: boolean
}

/** True when dev/test switches may apply at all: unpackaged, or userData isolated by env. */
export function devSwitchesAllowed(env: Env, isPackaged: boolean): boolean {
  return !isPackaged || Boolean(env.PIXEL_OFFICE_USER_DATA?.trim())
}

export function instrumentationFor(env: Env, isPackaged: boolean): Instrumentation {
  if (!devSwitchesAllowed(env, isPackaged)) return { demo: false, perf: false, scene: false }
  const demo = env[DEMO_ENV]?.trim() === '1'
  return { demo, perf: demo, scene: demo || env[SCENE_PROBE_ENV]?.trim() === '1' }
}

/** The preload argv value for `INSTRUMENT_ARG_PREFIX` (e.g. "perf,scene"), or undefined. */
export function instrumentArg(instrumentation: Instrumentation): string | undefined {
  const parts: string[] = []
  if (instrumentation.perf) parts.push('perf')
  if (instrumentation.scene) parts.push('scene')
  return parts.length > 0 ? parts.join(',') : undefined
}
