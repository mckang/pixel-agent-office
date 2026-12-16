// Dev/test-only switches (ADR-003 §7, design §6). Electron-free so the gate is unit-testable.
//
// Everything here is off in a packaged build run normally: it only turns on when the build is
// unpackaged (`npm run dev`, E2E on `out/`) or when `PIXEL_OFFICE_USER_DATA` isolates the run
// (packaged smoke tests), and then only when the matching variable is exactly "1".
import { readFile } from 'node:fs/promises'
import type { Env } from '../config'

/** `1` → main feeds the scripted demo scenario; the renderer also exposes `perf`. */
export const DEMO_ENV = 'PIXEL_OFFICE_DEMO'
/** `1` → the renderer exposes the read-only scene summary for E2E (implied by the demo). */
export const SCENE_PROBE_ENV = 'PIXEL_OFFICE_SCENE_PROBE'
/**
 * Whole minutes since local midnight (0–1439) the day/night lighting starts at instead of the
 * real local time (office-life US-005; only with the scene probe). E2E pins it to noon so pixel
 * checks don't depend on the time of day; the scene probe can change it at run time.
 */
export const LOCAL_TIME_ENV = 'PIXEL_OFFICE_LOCAL_TIME'

export interface Instrumentation {
  /** Scripted demo scenario fed into the event bus. */
  demo: boolean
  /** `window.pixelOffice.perf` (frame stats for E2E). Same gate as the demo. */
  perf: boolean
  /** `pixelOfficeScene` on the office canvas (E2E scene summary). */
  scene: boolean
  /** Fixed local time (minutes) for the lighting; only with `scene`. */
  localTime?: number
}

/** `LOCAL_TIME_ENV` as whole minutes 0–1439, else undefined. */
export function localTimeOf(raw: string | undefined): number | undefined {
  const text = raw?.trim() ?? ''
  if (!/^\d{1,4}$/.test(text)) return undefined
  const minutes = Number(text)
  return minutes < 24 * 60 ? minutes : undefined
}

/** True when dev/test switches may apply at all: unpackaged, or userData isolated by env. */
export function devSwitchesAllowed(env: Env, isPackaged: boolean): boolean {
  return !isPackaged || Boolean(env.PIXEL_OFFICE_USER_DATA?.trim())
}

export function instrumentationFor(env: Env, isPackaged: boolean): Instrumentation {
  if (!devSwitchesAllowed(env, isPackaged)) return { demo: false, perf: false, scene: false }
  const demo = env[DEMO_ENV]?.trim() === '1'
  const scene = demo || env[SCENE_PROBE_ENV]?.trim() === '1'
  const localTime = scene ? localTimeOf(env[LOCAL_TIME_ENV]) : undefined
  return { demo, perf: demo, scene, ...(localTime !== undefined && { localTime }) }
}

/** The preload argv value for `INSTRUMENT_ARG_PREFIX` (e.g. "perf,scene"), or undefined. */
export function instrumentArg(instrumentation: Instrumentation): string | undefined {
  const parts: string[] = []
  if (instrumentation.perf) parts.push('perf')
  if (instrumentation.scene) parts.push('scene')
  if (instrumentation.scene && instrumentation.localTime !== undefined) {
    parts.push(`time=${instrumentation.localTime}`)
  }
  return parts.length > 0 ? parts.join(',') : undefined
}

/**
 * Absolute path of a stand-in `claude` for E2E (command-center US-001: `tests/fixtures/
 * fake-claude.mjs`), used instead of CLI discovery. Stricter than the other switches: only in an
 * unpackaged build with the scene probe on, so a packaged app can never be pointed at another
 * executable this way.
 */
export const TEST_CLAUDE_ENV = 'PIXEL_OFFICE_TEST_CLAUDE'

/** `TEST_CLAUDE_ENV` when it applies (see there), else undefined. */
export function testClaudePathFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>
): string | undefined {
  if (isPackaged || !instrumentation.scene) return undefined
  const path = env[TEST_CLAUDE_ENV]?.trim() ?? ''
  return path.startsWith('/') ? path : undefined
}

/**
 * Idle limit (ms) of app-started runs for E2E (command-center US-004 AC3: the `stuck` flag after
 * 30 min), so a test sees the flag in seconds. Same gate as TEST_CLAUDE_ENV: unpackaged with the
 * scene probe on only; a packaged app always uses the 30 min default.
 */
export const TEST_RUN_IDLE_ENV = 'PIXEL_OFFICE_TEST_RUN_IDLE_MS'

/** `TEST_RUN_IDLE_ENV` as whole ms (100 – 3 600 000) when it applies, else undefined. */
export function testRunIdleMsFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>
): number | undefined {
  if (isPackaged || !instrumentation.scene) return undefined
  const text = env[TEST_RUN_IDLE_ENV]?.trim() ?? ''
  if (!/^\d{3,7}$/.test(text)) return undefined
  const ms = Number(text)
  return ms >= 100 && ms <= 3_600_000 ? ms : undefined
}

/**
 * Approval timeout (ms) of app-started runs for E2E (command-center US-003 AC3: deny after 5 min),
 * so a test sees the timeout denial in seconds. Same gate as TEST_CLAUDE_ENV: unpackaged with the
 * scene probe on only; a packaged app always uses the 5 min default.
 */
export const TEST_APPROVAL_TIMEOUT_ENV = 'PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS'

/** `TEST_APPROVAL_TIMEOUT_ENV` as whole ms (100 – 3 600 000) when it applies, else undefined. */
export function testApprovalTimeoutMsFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>
): number | undefined {
  if (isPackaged || !instrumentation.scene) return undefined
  const text = env[TEST_APPROVAL_TIMEOUT_ENV]?.trim() ?? ''
  if (!/^\d{3,7}$/.test(text)) return undefined
  const ms = Number(text)
  return ms >= 100 && ms <= 3_600_000 ? ms : undefined
}

/**
 * Absolute path of a stub file that stands in for the native folder dialog in E2E
 * (command-center US-002). Same gate as TEST_CLAUDE_ENV: unpackaged with the scene probe on only;
 * a packaged app always shows the real dialog. Each "Choose folder…" reads the file anew: its
 * first line is the chosen path; empty or `cancel` → cancelled; `fail` → the dialog failed.
 */
export const TEST_FOLDER_DIALOG_ENV = 'PIXEL_OFFICE_TEST_FOLDER_DIALOG'

/** `TEST_FOLDER_DIALOG_ENV` when it applies (see there), else undefined. */
export function testFolderDialogFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>
): string | undefined {
  if (isPackaged || !instrumentation.scene) return undefined
  const path = env[TEST_FOLDER_DIALOG_ENV]?.trim() ?? ''
  return path.startsWith('/') ? path : undefined
}

/** Longest stub file read (one path). */
const TEST_FOLDER_DIALOG_MAX_BYTES = 4096

/** The folder picker backed by the stub file (see TEST_FOLDER_DIALOG_ENV). */
export function testFolderPicker(file: string): () => Promise<string | undefined> {
  return async () => {
    const text = (await readFile(file, 'utf8')).slice(0, TEST_FOLDER_DIALOG_MAX_BYTES)
    const line = (text.split('\n')[0] ?? '').trim()
    if (line === 'fail') throw new Error('test folder dialog failed')
    return line === '' || line === 'cancel' ? undefined : line
  }
}

/**
 * Recorder overrides for tests (replay US-001). Same gate as TEST_CLAUDE_ENV: unpackaged with the
 * scene probe on only; a packaged app always uses the ADR-012 defaults.
 * - FLUSH_MS: flush interval in whole ms (10 – 60 000) instead of 1 s.
 * - CAPS: `<dayBytes>,<totalBytes>` (each 256 – 64 MiB) instead of 24 MiB / 64 MiB.
 * - NOW: a fake current time (epoch ms, 13 digits): day keys and retention run on a clock shifted
 *   by (NOW − real now at startup); record times stay the real arrival times.
 */
export const TEST_RECORD_FLUSH_ENV = 'PIXEL_OFFICE_TEST_RECORD_FLUSH_MS'
export const TEST_RECORD_CAPS_ENV = 'PIXEL_OFFICE_TEST_RECORD_CAPS'
export const TEST_RECORD_NOW_ENV = 'PIXEL_OFFICE_TEST_RECORD_NOW'

export interface RecordOverrides {
  flushMs?: number
  dayCapBytes?: number
  totalCapBytes?: number
  /** Fake now minus real now (ms). */
  clockOffsetMs?: number
}

const CAP_MIN = 256
const CAP_MAX = 64 * 1024 * 1024

/** The recorder overrides that apply (see TEST_RECORD_FLUSH_ENV), else an empty object. */
export function testRecordOverridesFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>,
  realNow: number = Date.now()
): RecordOverrides {
  if (isPackaged || !instrumentation.scene) return {}
  const out: RecordOverrides = {}
  const flush = env[TEST_RECORD_FLUSH_ENV]?.trim() ?? ''
  if (/^\d{2,5}$/.test(flush)) {
    const ms = Number(flush)
    if (ms >= 10 && ms <= 60_000) out.flushMs = ms
  }
  const caps = /^(\d{3,8}),(\d{3,8})$/.exec(env[TEST_RECORD_CAPS_ENV]?.trim() ?? '')
  if (caps) {
    const day = Number(caps[1])
    const total = Number(caps[2])
    const ok = (n: number): boolean => n >= CAP_MIN && n <= CAP_MAX
    if (ok(day) && ok(total)) {
      out.dayCapBytes = day
      out.totalCapBytes = total
    }
  }
  const now = env[TEST_RECORD_NOW_ENV]?.trim() ?? ''
  if (/^\d{13}$/.test(now)) out.clockOffsetMs = Number(now) - realNow
  return out
}

/**
 * Stand-in answer for the "Delete All Recordings…" confirm dialog in E2E (replay US-005): `yes`
 * deletes, `no` cancels, without a native dialog on screen. Same gate as TEST_CLAUDE_ENV:
 * unpackaged with the scene probe on only; a packaged app always shows the real dialog.
 */
export const TEST_CONFIRM_DELETE_ENV = 'PIXEL_OFFICE_TEST_CONFIRM_DELETE'

/** `TEST_CONFIRM_DELETE_ENV` as a boolean answer when it applies, else undefined. */
export function testConfirmDeleteFor(
  env: Env,
  isPackaged: boolean,
  instrumentation: Pick<Instrumentation, 'scene'>
): boolean | undefined {
  if (isPackaged || !instrumentation.scene) return undefined
  const answer = env[TEST_CONFIRM_DELETE_ENV]?.trim()
  return answer === 'yes' ? true : answer === 'no' ? false : undefined
}
