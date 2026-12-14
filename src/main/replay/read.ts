// Bounded streaming reader of the recording store (replay US-001, ADR-012 decision 3).
// Electron-free; used by the session index and the replay controller (later stories).
//
// Each day file is opened like tenx/read.ts does it (O_NOFOLLOW | O_NONBLOCK, then fstat on the
// descriptor: regular file, our uid, one link, ≤ the total cap) and read in fixed chunks up to
// the size seen by fstat. Lines longer than RECORD_MAX_LINE_BYTES are skipped without being
// buffered; malformed lines (a torn tail, corruption) are skipped. Never throws.
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { READ_FLAGS } from '../tenx/read'
import { parseRecord, RECORD_MAX_LINE_BYTES, type ReplayRecord } from './record'
import { checkStoreDir, dayFileName, DAY_FILE_PATTERN, TOTAL_CAP_BYTES } from './retention'

const CHUNK_BYTES = 64 * 1024
const NEWLINE = 0x0a

export interface ReadSummary {
  /** Day files read (fully or partly). */
  files: number
  /** Valid records handed to the callback. */
  records: number
  /** Lines skipped: malformed, oversize or torn (empty lines are not counted). */
  skipped: number
  /** Day files that exist but were refused or failed to read. */
  refused: number
  /** Set when the store dir itself was refused (symlink, not a dir, other uid): nothing read. */
  error?: string
}

export interface ReadOptions {
  /** Largest file read (default: the store's total cap). */
  maxFileBytes?: number
  uid?: number
  /** Return false to stop reading (e.g. an event cap reached). */
  onRecord: (record: ReplayRecord, day: string) => boolean | void
  /**
   * Called once per accepted day file with the size that will be read (the fstat size at open);
   * the session index uses it to tell records it read from ones written afterwards.
   */
  onFile?: (day: string, size: number) => void
}

/**
 * Reads the given local days' files in order (missing days are skipped), e.g. the days a session
 * spans from `daysSpanning`. Only allow-listed names are opened. A missing store dir reads as
 * empty; a refused one (symlink, not a dir, other uid) reads nothing and sets `error`.
 */
export async function readDays(
  dir: string,
  days: readonly string[],
  options: ReadOptions
): Promise<ReadSummary> {
  const summary: ReadSummary = { files: 0, records: 0, skipped: 0, refused: 0 }
  const uid = 'uid' in options ? options.uid : process.getuid?.()
  const maxBytes = options.maxFileBytes ?? TOTAL_CAP_BYTES
  // Never read through a store dir that is not our real dir (e.g. a planted symlink).
  const refused = await checkStoreDir(dir, uid)
  if (refused === 'ENOENT') return summary
  if (refused) return { ...summary, error: refused }
  for (const day of days) {
    const name = dayFileName(day)
    if (!DAY_FILE_PATTERN.test(name)) continue
    const result = await readDayFile(join(dir, name), day, maxBytes, uid, options, summary)
    if (result === 'stop') break
  }
  return summary
}

type FileResult = 'missing' | 'refused' | 'done' | 'stop'

async function readDayFile(
  file: string,
  day: string,
  maxBytes: number,
  uid: number | undefined,
  options: ReadOptions,
  summary: ReadSummary
): Promise<FileResult> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, READ_FLAGS)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    summary.refused++
    return 'refused'
  }
  try {
    const stat = await handle.stat()
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (uid !== undefined && stat.uid !== uid) ||
      stat.size > maxBytes
    ) {
      summary.refused++
      return 'refused'
    }
    summary.files++
    options.onFile?.(day, stat.size)
    // Never more than the size seen now: a file growing during the read is not chased.
    let remaining = stat.size
    const chunk = Buffer.alloc(CHUNK_BYTES)
    // The current line's bytes (only while it is ≤ the line cap).
    let parts: Buffer[] = []
    let length = 0
    let oversize = false
    const takeLine = (line: string): boolean => {
      const record = parseRecord(line)
      if (record) {
        summary.records++
        if (options.onRecord(record, day) === false) return false
      } else {
        summary.skipped++
      }
      return true
    }
    const endLine = (): boolean => {
      let go = true
      if (oversize) {
        summary.skipped++
      } else if (length > 0) {
        go = takeLine(Buffer.concat(parts, length).toString('utf8'))
      }
      parts = []
      length = 0
      oversize = false
      return go
    }
    while (remaining > 0) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, remaining), null)
      if (bytesRead === 0) break
      remaining -= bytesRead
      let start = 0
      while (start < bytesRead) {
        const nl = chunk.indexOf(NEWLINE, start)
        const end = nl === -1 || nl >= bytesRead ? bytesRead : nl
        // Fast path (the common case): a whole line inside this chunk is decoded in place.
        if (end < bytesRead && length === 0 && !oversize) {
          const piece = end - start
          if (piece > RECORD_MAX_LINE_BYTES) summary.skipped++
          else if (piece > 0 && !takeLine(chunk.toString('utf8', start, end))) return 'stop'
          start = end + 1
          continue
        }
        if (!oversize) {
          const piece = end - start
          if (length + piece > RECORD_MAX_LINE_BYTES) {
            oversize = true
            parts = []
            length = 0
          } else if (piece > 0) {
            parts.push(Buffer.from(chunk.subarray(start, end)))
            length += piece
          }
        }
        if (end === bytesRead) break
        if (!endLine()) return 'stop'
        start = end + 1
      }
    }
    // An unterminated tail: a torn write when malformed, else the last record.
    if (!endLine()) return 'stop'
    return 'done'
  } catch {
    summary.refused++
    return 'refused'
  } finally {
    await handle.close().catch(() => {})
  }
}
