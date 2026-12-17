// Renderer failure signals for main.log (maintenance US-002, SRE OR-SRE-1/3). Electron-free:
// index.ts wires these to `console-message` and `did-fail-load`.
//
// Log content rule (security, maintenance US-001): only the first line of the renderer's own
// message text reaches the file, sanitized and capped. Never stacks, source URLs or other event
// fields.
import { isAppOriginUrl, APP_ORIGIN } from './appProtocol'
import { sanitizeDisplay } from './ingest/schema'
import type { Logger } from './logger'

/** Longest forwarded renderer message (characters, after sanitizing). */
export const RENDERER_MESSAGE_MAX = 200
/** Renderer console errors forwarded per run; the rest are only counted. */
export const RENDERER_ERROR_LIMIT = 20
/** Window title suffix after the main frame failed to load (a broken install). */
export const LOAD_FAILED_MESSAGE = 'page failed to load; reinstall'
/** Chromium's net::ERR_ABORTED: a navigation replaced by another one, not a failure. */
export const ERR_ABORTED = -3

/** Input read before sanitizing; bounds the work on a huge message. */
const MESSAGE_SCAN = 1000
/** The auth token's shape: any hex run of 64 or more is masked whole, as in the file logger. */
const TOKEN_LIKE = /[0-9a-f]{64,}/gi
/** A hex run at the end of a cut scan window: maybe the head of a token cut in two. */
const TRAILING_HEX = /[0-9a-f]+$/i
/** Line breaks: only the text before the first one is kept. */
const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029|\x85/u
/** Longest path logged for a failed load. */
const MAX_URL_PATH = 200

/**
 * Display-safe first line of a renderer console message: later lines (Chromium appends an
 * Error's stack there) are dropped; controls, bidi and zero-width chars are removed; whitespace
 * collapses; hex runs of 64+ are masked before the cut to `RENDERER_MESSAGE_MAX`.
 *
 * Only the first `MESSAGE_SCAN` chars are read (bounded work). When that window cuts the first
 * line, the hex run it ends in may be the head of a token whose tail lies past the cut (padding
 * that collapses could bring it into the output), so that run is masked too (QA-F1).
 */
export function sanitizeRendererMessage(text: unknown): string {
  if (typeof text !== 'string') return ''
  const scan = text.slice(0, MESSAGE_SCAN)
  const lineBreak = LINE_BREAK.exec(scan)
  const firstLine = lineBreak ? scan.slice(0, lineBreak.index) : scan
  const cut = !lineBreak && text.length > MESSAGE_SCAN
  let clean = sanitizeDisplay(firstLine, MESSAGE_SCAN)
  if (cut) clean = clean.replace(TRAILING_HEX, '[redacted]')
  clean = clean.replace(TOKEN_LIKE, '[redacted]')
  return sanitizeDisplay(clean, RENDERER_MESSAGE_MAX)
}

export interface ConsoleErrorForwarder {
  /** Handles one `console-message` (Electron 45 details: `level` string, `message`). */
  onConsoleMessage(level: unknown, message: unknown): void
  /** Writes the one `suppressed` line if anything was dropped (call when quitting). */
  flush(): void
  /** Errors over the limit so far. */
  suppressed(): number
}

/**
 * Forwards renderer console messages at level `error` to `logger.warn` as
 * `renderer console error {message}`, at most `limit` per run; the rest are counted and
 * reported once by `flush()` as `renderer console errors suppressed {count}`.
 */
export function createConsoleErrorForwarder(
  logger: Logger,
  limit: number = RENDERER_ERROR_LIMIT
): ConsoleErrorForwarder {
  let forwarded = 0
  let dropped = 0
  let flushed = false
  return {
    onConsoleMessage(level, message) {
      if (level !== 'error') return
      if (forwarded >= limit) {
        dropped++
        return
      }
      forwarded++
      logger.warn('renderer console error', { message: sanitizeRendererMessage(message) })
    },
    flush() {
      if (flushed || dropped === 0) return
      flushed = true
      logger.warn('renderer console errors suppressed', { count: dropped })
    },
    suppressed: () => dropped
  }
}

/**
 * The `did-fail-load` worth logging, or undefined: main frame only, and not an aborted
 * navigation (-3, replaced by another load).
 */
export function loadFailure(
  code: number,
  url: string,
  isMainFrame: boolean
): { code: number; url: string } | undefined {
  if (!isMainFrame || code === ERR_ABORTED) return undefined
  return { code, url: loadFailureUrl(url) }
}

/** `app://pixel-office/<path>` (no query/hash, capped); anything else is not logged as-is. */
export function loadFailureUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (isAppOriginUrl(url)) return `${APP_ORIGIN}${url.pathname.slice(0, MAX_URL_PATH)}`
  } catch {
    // Fall through.
  }
  return '(not app://)'
}
