// Recording controls (replay US-005, ADR-012 decision 8): "Delete All Recordings…". Electron-free:
// the confirm dialog is injected (main's native dialog in the app, a stub in tests).
//
// Order: the user confirms → listeners are told first (a replay in progress exits to live) →
// the writer drops what it has queued or in flight and closes its day file → only allow-listed
// day files (DAY_FILE_PATTERN, regular, our uid) in a store dir that passes `checkStoreDir` are
// unlinked → listeners are told the result (the session index starts afresh). While this runs
// `deleting` is true so the recorder queues nothing that could land in a file being deleted.
// Recording resumes afterwards on its own if the `recordSessions` preference is on.
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecordingsDeleteResult } from '../../shared/types'
import type { Logger } from '../logger'
import { checkStoreDir, DAY_FILE_PATTERN } from './retention'
import type { ResetOptions } from './writer'

export const DELETED_MESSAGE = 'recordings deleted'
export const DELETE_FAILED_MESSAGE = 'recordings not deleted'

const errnoCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? code : 'ERROR'
}

export interface DeleteFilesResult {
  deleted: number
  /** Fixed code of the first failure: the store refused (`ESYMLINK`, ...) or an unlink errno. */
  error?: string
  /** True when the store dir itself was refused (nothing was deleted). */
  refused?: boolean
}

/**
 * Unlinks every allow-listed day file in `dir`: name matches DAY_FILE_PATTERN, a regular file
 * (not a symlink, dir or FIFO) owned by `uid`. Anything else is left alone. A store dir that is a
 * symlink, not a dir or of another uid is refused as a whole; a missing one has nothing to delete.
 * Keeps going after a failed unlink (deletes as much as it can) and reports the first error.
 * Never throws.
 */
export async function deleteDayFiles(
  dir: string,
  uid: number | undefined = process.getuid?.()
): Promise<DeleteFilesResult> {
  const refused = await checkStoreDir(dir, uid)
  if (refused === 'ENOENT') return { deleted: 0 }
  if (refused) return { deleted: 0, error: refused, refused: true }
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    const code = errnoCode(error)
    return code === 'ENOENT' ? { deleted: 0 } : { deleted: 0, error: code }
  }
  let deleted = 0
  let firstError: string | undefined
  for (const name of names) {
    if (!DAY_FILE_PATTERN.test(name)) continue
    const path = join(dir, name)
    try {
      const stat = await lstat(path)
      if (!stat.isFile()) continue
      if (uid !== undefined && stat.uid !== uid) continue
      await unlink(path)
      deleted++
    } catch (error) {
      const code = errnoCode(error)
      // Gone meanwhile (retention): nothing left to delete.
      if (code !== 'ENOENT') firstError ??= code
    }
  }
  return firstError ? { deleted, error: firstError } : { deleted }
}

export interface RecordingsControlOptions<C> {
  /** The store dir (`<userData>/recordings`). */
  dir: string
  /** `reset()` drops queued and in-flight records and closes the day file. */
  recorder: { reset: (options?: ResetOptions) => Promise<void> }
  /**
   * Asks the user (main's native dialog; Cancel is the default). Resolves true only for an
   * explicit "Delete". `context` is what `deleteAll` was called with (the requesting window).
   */
  confirm: (context: C | undefined) => Promise<boolean>
  logger: Logger
  /** Owner checked on the dir and each file (defaults to the current uid). */
  uid?: number
}

export interface RecordingsControl<C> {
  /**
   * Confirm, then delete every recording. A second call while one is running (dialog open or
   * deleting) gets the same result, no second dialog. Never rejects.
   */
  deleteAll(context?: C): Promise<RecordingsDeleteResult>
  /** True from the confirmation until the files are gone: the recorder must queue nothing. */
  readonly deleting: boolean
  /**
   * Called after the user confirmed, before anything is deleted (a replay in progress exits to
   * live). Returns an unsubscribe.
   */
  onBeforeDelete(listener: () => void): () => void
  /** Called with the result after a confirmed delete (the session index resets). */
  onDeleted(listener: (result: RecordingsDeleteResult) => void): () => void
}

export function createRecordingsControl<C = unknown>(
  options: RecordingsControlOptions<C>
): RecordingsControl<C> {
  const { logger } = options
  const before = new Set<() => void>()
  const after = new Set<(result: RecordingsDeleteResult) => void>()
  let running: Promise<RecordingsDeleteResult> | undefined
  let deleting = false

  const notify = <A extends unknown[]>(listeners: Set<(...args: A) => void>, ...args: A): void => {
    for (const listener of [...listeners]) {
      try {
        listener(...args)
      } catch {
        // A failing listener must not stop the deletion.
      }
    }
  }

  const run = async (context: C | undefined): Promise<RecordingsDeleteResult> => {
    let confirmed: boolean
    try {
      confirmed = (await options.confirm(context)) === true
    } catch {
      logger.warn(DELETE_FAILED_MESSAGE, { reason: 'dialog-failed' })
      return { error: 'dialog-failed' }
    }
    if (!confirmed) return { cancelled: true }
    deleting = true
    let result: RecordingsDeleteResult
    try {
      notify(before)
      // Recording may stay on: a write already hung stays stall-watched (maintenance US-010).
      // With the preference off the toggle's reset already stopped the watch; keeping it re-arms
      // nothing.
      await options.recorder.reset({ keepStallWatch: true })
      const files = await deleteDayFiles(options.dir, options.uid)
      if (files.error) {
        result = { error: files.refused ? 'store-refused' : 'delete-failed' }
        logger.warn(DELETE_FAILED_MESSAGE, { reason: files.error, deleted: files.deleted })
      } else {
        result = { deleted: files.deleted }
        logger.info(DELETED_MESSAGE, { deleted: files.deleted })
      }
    } catch {
      result = { error: 'delete-failed' }
      logger.warn(DELETE_FAILED_MESSAGE, { reason: 'ERROR' })
    } finally {
      deleting = false
    }
    notify(after, result)
    return result
  }

  return {
    deleteAll(context) {
      if (!running) {
        running = run(context).finally(() => {
          running = undefined
        })
      }
      return running
    },
    get deleting() {
      return deleting
    },
    onBeforeDelete(listener) {
      before.add(listener)
      return () => {
        before.delete(listener)
      }
    },
    onDeleted(listener) {
      after.add(listener)
      return () => {
        after.delete(listener)
      }
    }
  }
}
