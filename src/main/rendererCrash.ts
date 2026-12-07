// Reload-once loop guard for renderer crashes (maintenance US-001 AC3, SRE G2). Electron-free.

/** A second crash this soon after the previous one is not reloaded again. */
export const CRASH_RELOAD_WINDOW_MS = 10_000

/** Shown in the status line (and the window title) once auto-reload stopped. */
export const RENDERER_GAVE_UP_MESSAGE =
  'display crashed twice within 10 s; auto-reload stopped (reload or restart Pixel Office)'

export type CrashDecision = 'reload' | 'give-up'

export interface CrashGuard {
  /** Records a crash and says whether to reload the page. */
  onCrash(): CrashDecision
}

/** Reloads after a crash unless the previous crash was less than `windowMs` ago. */
export function createCrashGuard(
  windowMs: number = CRASH_RELOAD_WINDOW_MS,
  now: () => number = Date.now
): CrashGuard {
  let last: number | undefined
  return {
    onCrash() {
      const at = now()
      const tooSoon = last !== undefined && at - last < windowMs
      last = at
      return tooSoon ? 'give-up' : 'reload'
    }
  }
}
