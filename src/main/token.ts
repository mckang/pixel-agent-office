// Per-install auth token for the local event endpoint (ADR-001). Electron-free: dir injected.
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats
} from 'node:fs'
import { join } from 'node:path'
import type { TokenRegenReason } from '../shared/types'

export const TOKEN_FILE_NAME = 'token'
const TOKEN_FILE_MODE = 0o600
/** 32 random bytes, hex-encoded (256 bits). */
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

export interface LoadedToken {
  token: string
  /**
   * Set when a new token was written this time, with the reason: no file yet (first run or
   * deleted), a malformed value, or a symlink (`not-regular`; the link itself is replaced, its
   * target is never read or written). Old clients that
   * hold the previous value now get 401; the hooks read the file at run time and keep working.
   */
  regenerated?: TokenRegenReason
}

/**
 * Something other than a regular file or a symlink (a directory, FIFO, socket, device) sits at
 * the token path. It is left untouched (never deleted, read or replaced) and no token is
 * loaded: the caller refuses to start the server and shows `message` (QA-US007-F3).
 */
export class TokenPathError extends Error {
  readonly reason = 'not-regular' as const
  constructor(
    readonly file: string,
    readonly kind: string
  ) {
    super(
      `the token path is a ${kind}, not a file: ${file}; move it aside and restart Pixel Office`
    )
    this.name = 'TokenPathError'
  }
}

/**
 * Returns the token stored in `<dir>/token`, creating it (mode 0600, atomic write) on first
 * use or when the existing file is malformed / a symlink. Keeps the mode at 0600. Throws
 * `TokenPathError` when another kind of entry (e.g. a directory) is at the token path.
 */
export function loadOrCreateToken(dir: string): string {
  return loadToken(dir).token
}

/** `loadOrCreateToken`, also telling whether (and why) a new token was written. */
export function loadToken(dir: string): LoadedToken {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, TOKEN_FILE_NAME)
  const existing = readValidToken(file)
  if (existing.ok) {
    if ((lstatSync(file).mode & 0o777) !== TOKEN_FILE_MODE) chmodSync(file, TOKEN_FILE_MODE)
    return { token: existing.token }
  }
  const token = randomBytes(32).toString('hex')
  writeAtomically(file, `${token}\n`)
  return { token, regenerated: existing.reason }
}

function readValidToken(
  file: string
): { ok: true; token: string } | { ok: false; reason: TokenRegenReason } {
  try {
    const stat = lstatSync(file)
    // Never read through a symlink: the rename below replaces the link itself, not its target.
    if (stat.isSymbolicLink()) return { ok: false, reason: 'not-regular' }
    // Anything else that is not a file is not ours to replace (a rename cannot replace a
    // directory, and a recursive delete could destroy data): refuse instead.
    if (!stat.isFile()) throw new TokenPathError(file, entryKind(stat))
    const value = readFileSync(file, 'utf8').trim()
    return TOKEN_PATTERN.test(value)
      ? { ok: true, token: value }
      : { ok: false, reason: 'malformed' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: 'missing' }
    throw error
  }
}

function entryKind(stat: Stats): string {
  if (stat.isDirectory()) return 'directory'
  if (stat.isFIFO()) return 'FIFO'
  if (stat.isSocket()) return 'socket'
  if (stat.isBlockDevice() || stat.isCharacterDevice()) return 'device'
  return 'special file'
}

function writeAtomically(file: string, content: string): void {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  // 'wx' fails if the temp name exists; mode applies at creation (subject to umask, fixed below).
  const fd = openSync(temp, 'wx', TOKEN_FILE_MODE)
  try {
    writeSync(fd, content)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    chmodSync(temp, TOKEN_FILE_MODE)
    renameSync(temp, file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}
