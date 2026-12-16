// Recording store layout and retention (replay US-001, ADR-012 decision 2). Electron-free.
//
// The store is `<userData>/recordings/YYYY-MM-DD.ndjson`, one file per local day. Only names
// matching DAY_FILE_PATTERN are ever read or deleted; anything else in the dir is left alone.
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

/** Sub-dir of userData that holds the day files. */
export const RECORDINGS_DIR = 'recordings'
/** The only file names the recorder reads or deletes. */
export const DAY_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.ndjson$/
/** Day files older than this many days are deleted. */
export const RETENTION_DAYS = 7
/** Total size cap of the store; the oldest day files go first when it is exceeded. */
export const TOTAL_CAP_BYTES = 64 * 1024 * 1024
/** Retention runs at start and then this often. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

/** The local calendar day of `ms` as `YYYY-MM-DD`. */
export function localDay(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** `YYYY-MM-DD.ndjson` for a local day. */
export function dayFileName(day: string): string {
  return `${day}.ndjson`
}

/** The day of an allow-listed file name, or undefined for any other name. */
export function dayOfFileName(name: string): string | undefined {
  return DAY_FILE_PATTERN.test(name) ? name.slice(0, 10) : undefined
}

/** Local days from `fromMs` to `toMs` (inclusive, ascending): a session may span midnight. */
export function daysSpanning(fromMs: number, toMs: number): string[] {
  const days: string[] = []
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return days
  const start = new Date(fromMs)
  // Walk calendar days at local noon so DST changes never skip or repeat a day.
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 12)
  const last = localDay(toMs)
  for (let i = 0; i < 400; i++) {
    const day = localDay(cursor.getTime())
    days.push(day)
    if (day >= last) break
    cursor.setDate(cursor.getDate() + 1)
  }
  return days
}

/** A day file of ours: allow-listed name, regular file, our uid. */
export interface DayFile {
  day: string
  name: string
  size: number
}

export interface ListResult {
  files: DayFile[]
  /** Error code when the dir could not be listed (ENOENT is not an error: empty list). */
  error?: string
}

const errnoCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? 'ERROR'

/**
 * Checks the store dir itself before it is listed, pruned or read: it must be a real dir (not a
 * symlink to somewhere else) owned by `uid`. Returns undefined when usable, `ENOENT` when it does
 * not exist yet, else a fixed error code (`ESYMLINK`, `ENOTDIR`, `EOWNER` or the lstat errno).
 * Never throws.
 */
export async function checkStoreDir(
  dir: string,
  uid: number | undefined = process.getuid?.()
): Promise<string | undefined> {
  try {
    const stat = await lstat(dir)
    if (stat.isSymbolicLink()) return 'ESYMLINK'
    if (!stat.isDirectory()) return 'ENOTDIR'
    if (uid !== undefined && stat.uid !== uid) return 'EOWNER'
    return undefined
  } catch (error) {
    return errnoCode(error)
  }
}

/**
 * The allow-listed day files in `dir`, oldest first. Names that do not match the pattern,
 * symlinks, non-regular files and files of another uid are left out (never read or deleted).
 * A store dir that is a symlink, not a dir or of another uid is refused (error, no files).
 * Never throws.
 */
export async function listDayFiles(
  dir: string,
  uid: number | undefined = process.getuid?.()
): Promise<ListResult> {
  const refused = await checkStoreDir(dir, uid)
  if (refused === 'ENOENT') return { files: [] }
  if (refused) return { files: [], error: refused }
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    const code = errnoCode(error)
    return code === 'ENOENT' ? { files: [] } : { files: [], error: code }
  }
  const files: DayFile[] = []
  for (const name of names) {
    const day = dayOfFileName(name)
    if (day === undefined) continue
    try {
      const stat = await lstat(join(dir, name))
      if (!stat.isFile()) continue
      if (uid !== undefined && stat.uid !== uid) continue
      files.push({ day, name, size: stat.size })
    } catch {
      // Gone between readdir and lstat: nothing to keep or delete.
    }
  }
  files.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
  return { files }
}

export interface RetentionOptions {
  /** Current time (ms); the day files' age is measured from its local day. */
  now: number
  maxAgeDays?: number
  totalCapBytes?: number
  /** The day being written: never deleted for the size cap (the writer has it open). */
  protectDay?: string
  uid?: number
}

export interface RetentionResult {
  deleted: number
  /** Error code of the first failure (listing or unlink); the caller turns recording off. */
  error?: string
}

/**
 * Deletes day files older than `maxAgeDays` (by their name's day), then the oldest files while
 * the total is over `totalCapBytes` (except `protectDay`). Never throws.
 */
export async function pruneRecordings(
  dir: string,
  options: RetentionOptions
): Promise<RetentionResult> {
  const maxAgeDays = options.maxAgeDays ?? RETENTION_DAYS
  const cap = options.totalCapBytes ?? TOTAL_CAP_BYTES
  const listed = await listDayFiles(dir, 'uid' in options ? options.uid : process.getuid?.())
  if (listed.error) return { deleted: 0, error: listed.error }
  const cutoff = localDay(options.now - maxAgeDays * DAY_MS)
  let deleted = 0
  const remove = async (file: DayFile): Promise<string | undefined> => {
    try {
      await unlink(join(dir, file.name))
      deleted++
      return undefined
    } catch (error) {
      const code = errnoCode(error)
      return code === 'ENOENT' ? undefined : code
    }
  }
  const kept: DayFile[] = []
  for (const file of listed.files) {
    if (file.day < cutoff) {
      const error = await remove(file)
      if (error) return { deleted, error }
    } else {
      kept.push(file)
    }
  }
  let total = kept.reduce((sum, file) => sum + file.size, 0)
  for (const file of kept) {
    if (total <= cap) break
    if (file.day === options.protectDay) continue
    const error = await remove(file)
    if (error) return { deleted, error }
    total -= file.size
  }
  return { deleted }
}
