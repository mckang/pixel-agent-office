// Bounded, no-follow file reads (ADR-008 decision 3), shared by the preferences file
// (glanceability US-003, behaviour unchanged) and the 10x board reader (tenx-board US-001).
// A file is opened with O_NOFOLLOW | O_NONBLOCK (a symlink at the path is refused, a FIFO never
// blocks), checked on the descriptor with fstat (regular file, our uid, optionally one link,
// ≤ maxBytes) and read for at most maxBytes + 1 bytes, so a file swapped or grown between the
// check and the read can neither hang the caller nor be read in full. Electron-free.
import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

/** Opened without following a symlink and without blocking on a FIFO (security G-US003-L1). */
export const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** Why a file that exists was not read. */
export type RefusalReason =
  /** A symlink at the path (ELOOP on open). */
  | 'symlink'
  /** Not a regular file (directory, FIFO, socket, device). */
  | 'not-regular'
  /** More than one hard link (only when `singleLink` is asked for). */
  | 'hardlink'
  /** Owned by another user. */
  | 'foreign'
  /** Larger than `maxBytes` (by fstat or by the bytes actually read). */
  | 'too-large'
  /** open() failed for another reason (EACCES, EISDIR, …). */
  | 'open-error'
  /** fstat / read failed. */
  | 'read-error'

export type BoundedRead =
  | { kind: 'missing' }
  | { kind: 'refused'; reason: RefusalReason; code?: string; bytes?: number }
  | { kind: 'text'; text: string }

export interface BoundedReadOptions {
  maxBytes: number
  /** Refuse a file with more than one hard link (preferences: security G-US004-L1). */
  singleLink?: boolean
  /**
   * Called with the descriptor once the checks passed, before the read (preferences use it to
   * tighten the file mode). Sync variant only. Exceptions are the caller's to handle.
   */
  afterCheck?: (fd: number, stat: Stats) => void
}

const MISSING: BoundedRead = { kind: 'missing' }

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code

/** The refusal for an opened file's fstat result, or undefined when it may be read. */
function checkStat(
  stat: Pick<Stats, 'isFile' | 'nlink' | 'uid' | 'size'>,
  options: BoundedReadOptions
): BoundedRead | undefined {
  if (!stat.isFile()) return { kind: 'refused', reason: 'not-regular' }
  if (options.singleLink && stat.nlink !== 1) return { kind: 'refused', reason: 'hardlink' }
  const uid = process.getuid?.()
  if (uid !== undefined && stat.uid !== uid) return { kind: 'refused', reason: 'foreign' }
  if (stat.size > options.maxBytes) {
    return { kind: 'refused', reason: 'too-large', bytes: stat.size }
  }
  return undefined
}

function openRefusal(error: unknown): BoundedRead {
  const code = errnoCode(error)
  if (code === 'ENOENT') return MISSING
  if (code === 'ELOOP') return { kind: 'refused', reason: 'symlink' }
  return { kind: 'refused', reason: 'open-error', code }
}

function textOf(buffer: Buffer, length: number, maxBytes: number): BoundedRead {
  if (length > maxBytes) return { kind: 'refused', reason: 'too-large', bytes: length }
  return { kind: 'text', text: buffer.toString('utf8', 0, length) }
}

/** Synchronous bounded read (startup paths such as the preferences file). */
export function readBoundedFile(file: string, options: BoundedReadOptions): BoundedRead {
  let fd: number
  try {
    fd = openSync(file, READ_FLAGS)
  } catch (error) {
    return openRefusal(error)
  }
  try {
    const stat = fstatSync(fd)
    const refused = checkStat(stat, options)
    if (refused) return refused
    options.afterCheck?.(fd, stat)
    const buffer = Buffer.alloc(options.maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    return textOf(buffer, length, options.maxBytes)
  } catch (error) {
    return { kind: 'refused', reason: 'read-error', code: errnoCode(error) }
  } finally {
    closeSync(fd)
  }
}

/** Asynchronous bounded read (the 10x board service: never blocks the main thread on I/O). */
export async function readBoundedFileAsync(
  file: string,
  options: Omit<BoundedReadOptions, 'afterCheck'>
): Promise<BoundedRead> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, READ_FLAGS)
  } catch (error) {
    return openRefusal(error)
  }
  try {
    const stat = await handle.stat()
    const refused = checkStat(stat, options)
    if (refused) return refused
    const buffer = Buffer.alloc(options.maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return textOf(buffer, length, options.maxBytes)
  } catch (error) {
    return { kind: 'refused', reason: 'read-error', code: errnoCode(error) }
  } finally {
    await handle.close().catch(() => {})
  }
}

// --- 10x project files (ADR-008) ---------------------------------------------------------------

export const TENX_DIR = '.10x'
export const STATE_FILE = 'state.json'
/** `state.json` holds a handful of keys; anything larger is not read. */
export const STATE_MAX_BYTES = 64 * 1024
export const STATUS_FILE = 'status.md'
/** `status.md` (story boards, tenx-board US-003): anything larger is not read. */
export const STATUS_MAX_BYTES = 256 * 1024

/** What a cheap lstat says about one file: enough to tell whether it changed. */
export interface FileSignature {
  mtimeMs: number
  size: number
  ino: number
}

export type TenxStat =
  /** `<cwd>/.10x` does not exist (or cwd itself is gone): not a 10x project. */
  | { kind: 'absent' }
  /** `.10x` exists but is a symlink, not a directory, owned by someone else, or lstat failed. */
  | {
      kind: 'refused'
      reason: 'tenx-symlink' | 'tenx-not-dir' | 'tenx-foreign' | 'tenx-error'
      code?: string
    }
  /** `.10x` is a real directory; `state` is the lstat of `state.json`. */
  | { kind: 'dir'; state: TenxFileStat }

/**
 * lstat `<cwd>/.10x` (must be a real directory owned by `uid`) and `<cwd>/.10x/state.json`.
 * Never throws.
 */
export async function statTenx(
  cwd: string,
  uid: number | undefined = process.getuid?.()
): Promise<TenxStat> {
  const dir = join(cwd, TENX_DIR)
  let dirStat: Stats
  try {
    dirStat = await lstat(dir)
  } catch (error) {
    const code = errnoCode(error)
    // ENOTDIR: a path component of cwd is not a directory any more.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' }
    return { kind: 'refused', reason: 'tenx-error', code }
  }
  if (dirStat.isSymbolicLink()) return { kind: 'refused', reason: 'tenx-symlink' }
  if (!dirStat.isDirectory()) return { kind: 'refused', reason: 'tenx-not-dir' }
  if (uid !== undefined && dirStat.uid !== uid) return { kind: 'refused', reason: 'tenx-foreign' }
  return { kind: 'dir', state: await lstatFile(join(dir, STATE_FILE)) }
}

/** What an lstat says about one fixed file inside `.10x`. */
export type TenxFileStat =
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'not-regular' }
  | { kind: 'error'; code?: string }
  | { kind: 'file'; signature: FileSignature }

async function lstatFile(file: string): Promise<TenxFileStat> {
  try {
    const stat = await lstat(file)
    if (stat.isSymbolicLink()) return { kind: 'symlink' }
    if (!stat.isFile()) return { kind: 'not-regular' }
    return { kind: 'file', signature: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino } }
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', code }
  }
}

/**
 * lstat of `<root>/.10x/status.md` (tenx-board US-003): its signature joins the change detection.
 * Called only after statTenx found `.10x` a real directory of ours. Never throws.
 */
export function statTenxStatus(root: string): Promise<TenxFileStat> {
  return lstatFile(join(root, TENX_DIR, STATUS_FILE))
}

export type TenxRead =
  | BoundedRead
  /**
   * `.10x` was not the same real directory just before and just after the read (swapped,
   * replaced by a symlink, removed): the text is dropped, the caller retries on its next tick.
   */
  | { kind: 'changed' }

export interface ReadTenxStateOptions {
  uid?: number
  /** Injectable for tests (e.g. to swap `.10x` while the file is being read). */
  read?: typeof readBoundedFileAsync
}

const CHANGED: TenxRead = { kind: 'changed' }

/** lstat of `.10x` as a real directory owned by `uid`; undefined for anything else. */
async function tenxDirIdentity(
  dir: string,
  uid: number | undefined
): Promise<{ dev: number; ino: number } | undefined> {
  try {
    const stat = await lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
    if (uid !== undefined && stat.uid !== uid) return undefined
    return { dev: stat.dev, ino: stat.ino }
  } catch {
    return undefined
  }
}

/**
 * Reads `<root>/.10x/<name>` (bounded, no-follow, one link only, our uid) and keeps the text only
 * when `.10x` is the same real directory (dev/ino) right before and right after the read
 * (security TX-US001-L2). O_NOFOLLOW guards only the last path component; this check narrows a
 * `.10x` swap during the read to a window Node cannot close without openat. Never throws.
 */
async function readTenxFile(
  root: string,
  name: string,
  maxBytes: number,
  options: ReadTenxStateOptions
): Promise<TenxRead> {
  const uid = 'uid' in options ? options.uid : process.getuid?.()
  const read = options.read ?? readBoundedFileAsync
  const dir = join(root, TENX_DIR)
  const before = await tenxDirIdentity(dir, uid)
  if (!before) return CHANGED
  const result = await read(join(dir, name), { maxBytes, singleLink: true })
  const after = await tenxDirIdentity(dir, uid)
  if (!after || after.dev !== before.dev || after.ino !== before.ino) return CHANGED
  return result
}

/** `<root>/.10x/state.json` (≤ STATE_MAX_BYTES) under the rules of readTenxFile. */
export function readTenxState(root: string, options: ReadTenxStateOptions = {}): Promise<TenxRead> {
  return readTenxFile(root, STATE_FILE, STATE_MAX_BYTES, options)
}

/** `<root>/.10x/status.md` (≤ STATUS_MAX_BYTES) under the same rules (tenx-board US-003). */
export function readTenxStatus(
  root: string,
  options: ReadTenxStateOptions = {}
): Promise<TenxRead> {
  return readTenxFile(root, STATUS_FILE, STATUS_MAX_BYTES, options)
}
