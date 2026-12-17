// Tiny leveled logger for the main process (console wrapper plus an optional rotating file
// sink, maintenance US-001). Electron-free. Never pass the auth token or full event bodies to it.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  writeSync,
  type Stats
} from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir } from './socketPath'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogMeta = Record<string, unknown>

export interface Logger {
  debug(message: string, meta?: LogMeta): void
  info(message: string, meta?: LogMeta): void
  warn(message: string, meta?: LogMeta): void
  error(message: string, meta?: LogMeta): void
}

/** Where log lines go; defaults to `console`. */
export type LogSink = Pick<Console, 'debug' | 'info' | 'warn' | 'error'>

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface LoggerOptions {
  /** Minimum level written; defaults to 'info'. */
  level?: LogLevel
  /** Prefix after `[pixel-office]`, e.g. 'server'. */
  scope?: string
  sink?: LogSink
  /** Also writes JSON lines here (info and above, redacted). Console output is unchanged. */
  file?: FileSink
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const min = LEVEL_ORDER[options.level ?? 'info']
  const sink = options.sink ?? console
  const prefix = options.scope ? `[pixel-office:${options.scope}]` : '[pixel-office]'
  const write =
    (level: LogLevel) =>
    (message: string, meta?: LogMeta): void => {
      if (LEVEL_ORDER[level] < min) return
      if (meta === undefined) sink[level](prefix, message)
      else sink[level](prefix, message, meta)
      if (options.file && LEVEL_ORDER[level] >= LEVEL_ORDER.info) {
        options.file.write(formatLogLine(level, options.scope, message, meta))
      }
    }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}

/** Discards everything; the default for library code and tests. */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
}

export const LOG_FILE_NAME = 'main.log'
/** The file is rotated to `main.log.1` before it would grow past this (1 MB, 2 files kept). */
export const LOG_MAX_BYTES = 1024 * 1024
/** Longest line written; longer ones are cut (a single line can never exceed the rotation size). */
export const LOG_MAX_LINE_BYTES = 16 * 1024
const LOG_FILE_MODE = 0o600

/** Meta keys whose values never reach the log file, whatever a caller passes. */
const SECRET_KEY = /token|authori[sz]ation|secret|password|cookie|body|prompt|input/i
/**
 * The auth token's shape (64 hex); any hex run of 64 or more is masked whole, anywhere in a
 * written line, also when glued to more hex or word chars (US-010, QA-F4). One greedy class run:
 * linear time.
 */
const TOKEN_LIKE = /[0-9a-f]{64,}/gi
const REDACTED = '[redacted]'

/**
 * One JSON line for the file sink: `{time, level, scope, msg, meta}`. Defence in depth on top of
 * the callers' rule (no token, bodies, prompts or tool inputs): secret-looking keys are replaced
 * and token-shaped strings masked. Never throws.
 */
export function formatLogLine(
  level: LogLevel,
  scope: string | undefined,
  message: string,
  meta?: LogMeta
): string {
  const record: Record<string, unknown> = { time: new Date().toISOString(), level }
  if (scope) record['scope'] = scope
  record['msg'] = message
  if (meta !== undefined) record['meta'] = meta
  let line: string
  try {
    line = JSON.stringify(record, redactValue)
  } catch {
    record['meta'] = '[unserializable]'
    line = JSON.stringify(record, redactValue)
  }
  line = line.replace(TOKEN_LIKE, REDACTED)
  if (Buffer.byteLength(line) > LOG_MAX_LINE_BYTES) {
    line = JSON.stringify({
      time: record['time'],
      level,
      scope,
      msg: '[line truncated]',
      head: Buffer.from(line)
        .subarray(0, LOG_MAX_LINE_BYTES / 2)
        .toString('utf8')
    })
  }
  return line
}

function redactValue(this: unknown, key: string, value: unknown): unknown {
  if (key !== '' && key !== 'meta' && key !== 'msg' && SECRET_KEY.test(key)) return REDACTED
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (typeof value === 'bigint') return value.toString()
  return value
}

/** Appends log lines to a file; `write` never throws. */
export interface FileSink {
  write(line: string): void
  /** Full path of the current log file. */
  readonly path: string
  /** False once a failure disabled the sink for the rest of the run. */
  readonly enabled: boolean
  close(): void
}

export interface FileSinkOptions {
  /** Dir for `main.log` / `main.log.1`; created (or tightened) to 0700, never a symlink. */
  dir: string
  /** Rotation size; defaults to LOG_MAX_BYTES. */
  maxBytes?: number
  /** Called once when the sink gives up (default: one console warning). */
  onDisable?: (reason: { code: string; message: string; path: string }) => void
  /** Owner check for the dir and an existing main.log; defaults to the current uid. */
  uid?: number
  /** Test seam: stats the opened log fd (defaults to `fs.fstatSync`). */
  fstat?: (fd: number) => Stats
}

/**
 * Rotating append-only log file: `<dir>/main.log` (0600, O_APPEND, a symlinked file is refused
 * via O_NOFOLLOW; an existing file owned by another uid or with extra hard links is refused) is
 * renamed to `main.log.1` (replacing the previous one) before a write would take it past
 * `maxBytes`. If main.log disappears or is replaced mid-run, a fresh one is opened with the same
 * checks. Any other failure (unwritable dir, ENOSPC, a symlink, a failed re-open, …) disables the
 * sink for the run with one warning; the app keeps logging to the console only (AC4).
 */
export function createFileSink(options: FileSinkOptions): FileSink {
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES
  const path = join(options.dir, LOG_FILE_NAME)
  const uid = options.uid ?? process.getuid?.() ?? -1
  const fstat = options.fstat ?? fstatSync
  const onDisable =
    options.onDisable ??
    ((reason) =>
      console.warn('[pixel-office:main]', 'file logging disabled', {
        code: reason.code,
        message: reason.message
      }))
  let fd: number | undefined
  let size = 0
  let enabled = true
  /** Identity of the open file, to notice main.log being deleted or replaced mid-run. */
  let identity: { dev: number; ino: number } | undefined
  /** The existing file did not end in a newline; the next line written to it starts with one. */
  let needsNewline = false

  const disable = (error: unknown): void => {
    if (!enabled) return
    enabled = false
    closeFd()
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ERROR'
    const message = error instanceof Error ? error.message : String(error)
    try {
      onDisable({ code, message, path })
    } catch {
      // A failing warning must not break logging callers either.
    }
  }

  const closeFd = (): void => {
    if (fd === undefined) return
    try {
      closeSync(fd)
    } catch {
      // Already gone; nothing left to release.
    }
    fd = undefined
  }

  const refuse = (code: string, message: string): never => {
    throw Object.assign(new Error(message), { code })
  }

  const open = (): void => {
    // O_NOFOLLOW: a symlink at main.log makes open fail (ELOOP) instead of writing its target.
    // O_RDWR (not O_WRONLY) only to read the last byte of an existing file; writes still append.
    const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW
    const opened = openSync(path, flags, LOG_FILE_MODE)
    try {
      const stat = fstat(opened)
      if (!stat.isFile()) refuse('ENOTFILE', `not a file: ${path}`)
      // Checked before any fchmod or write: a planted hard link (or a foreign file) must not
      // have its mode changed or log lines appended (MT-US001-L1).
      if (stat.uid !== uid) refuse('EOWNER', `log file not owned by the current user: ${path}`)
      if (stat.nlink > 1) refuse('ENLINK', `log file has other hard links: ${path}`)
      // The create mode is filtered by umask and does not apply to an existing file.
      if ((stat.mode & 0o777) !== LOG_FILE_MODE) fchmodSync(opened, LOG_FILE_MODE)
      size = stat.size
      needsNewline = false
      if (size > 0) {
        const last = Buffer.alloc(1)
        if (readSync(opened, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) needsNewline = true
      }
      identity = { dev: stat.dev, ino: stat.ino }
    } catch (error) {
      closeSync(opened)
      throw error
    }
    fd = opened
  }

  /** True when main.log no longer names the file we have open (deleted or replaced). */
  const fileLost = (): boolean => {
    try {
      const stat = lstatSync(path)
      return stat.dev !== identity?.dev || stat.ino !== identity?.ino
    } catch (error) {
      // Other errors (e.g. EACCES on the dir) are left to the write/rotation path.
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  /** Moves main.log aside (if it still exists) and opens a fresh one; throws on failure. */
  const rotate = (lost: boolean): void => {
    closeFd()
    try {
      // rename replaces main.log.1 (even a symlink there is replaced, never followed).
      renameSync(path, `${path}.1`)
    } catch (error) {
      // main.log deleted mid-run: nothing to move aside, a fresh file is opened below.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (lost) ensurePrivateDir(options.dir, options.uid)
    }
    open()
  }

  try {
    ensurePrivateDir(options.dir, options.uid)
    open()
  } catch (error) {
    disable(error)
  }

  return {
    path,
    get enabled() {
      return enabled
    },
    write(line: string): void {
      if (!enabled || fd === undefined) return
      try {
        const lineData = Buffer.from(`${line}\n`)
        const lost = fileLost()
        const extra = needsNewline ? 1 : 0
        if (lost || (size > 0 && size + extra + lineData.length > maxBytes)) rotate(lost)
        const data = needsNewline ? Buffer.concat([Buffer.from('\n'), lineData]) : lineData
        let offset = 0
        while (offset < data.length) offset += writeSync(fd!, data, offset)
        size += data.length
        needsNewline = false
      } catch (error) {
        disable(error)
      }
    },
    close: closeFd
  }
}
