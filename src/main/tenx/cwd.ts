// The raw session cwd for the 10x board (ADR-008 decision 1). Kept apart from `toIngestEvent`:
// the IngestEvent stays basename-only and the full path only ever reaches the main-side
// SessionCwdRegistry — never the bus, the event buffer, logs or snapshots. Electron-free.
import { isAbsolute, normalize } from 'node:path'

/** Longer cwds are ignored (no real project path is this long). */
export const CWD_MAX_LENGTH = 1024

/** Controls (C0 incl. NUL, DEL, C1), format chars (bidi, zero-width) and line / paragraph separators. */
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u

/**
 * The payload's own `cwd` string when it is a usable absolute path: ≤ CWD_MAX_LENGTH, no
 * NUL / control characters, normalised (`.`/`..` resolved lexically, duplicate slashes merged,
 * no trailing slash except for the root). Anything else → undefined. Never throws.
 */
export function extractCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  if (!Object.hasOwn(raw, 'cwd')) return undefined
  const cwd = (raw as Record<string, unknown>)['cwd']
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > CWD_MAX_LENGTH) return undefined
  if (CONTROL.test(cwd) || !isAbsolute(cwd)) return undefined
  let out = normalize(cwd)
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}
