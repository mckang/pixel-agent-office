// Recording writer and recorder (replay US-001, ADR-012 decisions 1–3). Electron-free.
//
// The recorder runs on the bus `event` topic, which the server emits only after the 202 was sent
// (SLO-4). `record()` only copies the allow-listed fields into a bounded in-memory queue; all
// disk work happens later, batched (every second or every 128 records) and asynchronously, so a
// slow, blocked or failing disk never touches the ingest path. Any I/O error turns recording off
// for the rest of the run with one fixed warn line (no path, no event data).
import { constants } from 'node:fs'
import { lstat, mkdir, open, chmod, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { IngestEvent, RecordingState } from '../../shared/types'
import type { Logger } from '../logger'
import { encodeRecord, recordFields, type ReplayRecord } from './record'
import {
  dayFileName,
  localDay,
  pruneRecordings,
  RETENTION_INTERVAL_MS,
  TOTAL_CAP_BYTES
} from './retention'

/** Flush at least this often while records are queued. */
export const FLUSH_INTERVAL_MS = 1000
/** Flush as soon as this many records are queued. */
export const FLUSH_BATCH = 128
/** Queue bound; on overflow the oldest records are dropped (and counted). */
export const QUEUE_MAX = 2048
/** Per-day cap: at the cap recording pauses until the next local day. */
export const DAY_CAP_BYTES = 24 * 1024 * 1024
/** A flush pending longer than this logs one `recording write stalled` (maintenance US-008). */
export const STALL_AFTER_MS = 30_000

const DIR_MODE = 0o700
const FILE_MODE = 0o600
/**
 * O_NOFOLLOW: a symlink at the day file is refused (ELOOP). O_NONBLOCK: a FIFO planted there fails
 * (ENXIO) instead of parking an I/O thread. Writes always append.
 */
const OPEN_FLAGS =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK

export const DISABLED_MESSAGE = 'recording disabled after error'
export const PAUSED_MESSAGE = 'recording paused: daily limit'
/** Warn, once per run, at the first record dropped from a full queue (maintenance US-008). */
export const DROPPED_MESSAGE = 'recording queue overflow'
/** Info at quit, always: `{ written, dropped, capped }` (maintenance US-008). */
export const STATS_MESSAGE = 'recording stats'
/** Warn when a flush has been pending for STALL_AFTER_MS; info when it then completes. */
export const STALLED_MESSAGE = 'recording write stalled'
export const RESUMED_MESSAGE = 'recording write resumed'
/** Info once per launch: the `recordSessions` preference as loaded (maintenance US-008). */
export const STATE_MESSAGE = 'recording state'

/** Logs `recording state {state}` (`on` / `off`) for the preference loaded at launch. */
export function logRecordingState(logger: Logger, preference: boolean): void {
  logger.info(STATE_MESSAGE, { state: preference ? 'on' : 'off' })
}

/** An open day file. */
export interface DayHandle {
  /** Size when opened; the writer adds what it writes. */
  size: number
  write(data: Buffer): Promise<void>
  close(): Promise<void>
  /**
   * Closes the handle and removes the file if it is still empty, a regular file of ours with one
   * link, and still the file at its path. Used for a batch abandoned while its open was pending
   * (replay US-005): its O_CREAT may have re-created a day file just deleted. Optional (test stubs).
   */
  discard?(): Promise<void>
}

/** File system seam (tests stub it to hang or fail). */
export interface RecordingIo {
  /** Creates (or tightens) the store dir: 0700, a real dir, our uid. */
  ensureDir(dir: string): Promise<void>
  /** Opens a day file for appending, with the checks in `openDayFile`. */
  openDay(path: string): Promise<DayHandle>
}

const refusal = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code })

/** The real file system, with the same refusals as logger.ts (owner, links, symlinks). */
export function createRecordingIo(uid: number = process.getuid?.() ?? -1): RecordingIo {
  return {
    async ensureDir(dir) {
      await mkdir(dir, { recursive: true, mode: DIR_MODE })
      const stat = await lstat(dir)
      if (stat.isSymbolicLink()) throw refusal('ESYMLINK', 'store dir is a symlink')
      if (!stat.isDirectory()) throw refusal('ENOTDIR', 'store path is not a dir')
      if (stat.uid !== uid) throw refusal('EOWNER', 'store dir not owned by the current user')
      // mkdir's mode is filtered by umask and does not apply to an existing dir.
      if ((stat.mode & 0o777) !== DIR_MODE) await chmod(dir, DIR_MODE)
    },
    async openDay(path) {
      const handle = await open(path, OPEN_FLAGS, FILE_MODE)
      let size: number
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) throw refusal('ENOTFILE', 'day file is not a regular file')
        // Checked before any chmod or write: a planted hard link or a foreign file is never
        // changed or appended to.
        if (stat.uid !== uid) throw refusal('EOWNER', 'day file not owned by the current user')
        if (stat.nlink > 1) throw refusal('ENLINK', 'day file has other hard links')
        if ((stat.mode & 0o777) !== FILE_MODE) await handle.chmod(FILE_MODE)
        size = stat.size
      } catch (error) {
        await handle.close().catch(() => {})
        throw error
      }
      return {
        size,
        async write(data) {
          let offset = 0
          while (offset < data.length) {
            const { bytesWritten } = await handle.write(data, offset, data.length - offset)
            offset += bytesWritten
          }
        },
        close: () => handle.close(),
        async discard() {
          try {
            const stat = await handle.stat()
            if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.size !== 0) return
            // Same checks as the delete pass, plus: the name still points at this very file.
            const named = await lstat(path)
            if (
              named.isFile() &&
              named.uid === uid &&
              named.dev === stat.dev &&
              named.ino === stat.ino
            ) {
              await unlink(path)
            }
          } finally {
            await handle.close()
          }
        }
      }
    }
  }
}

/** Only errno-like codes reach the log; never a message (it may hold a path). */
export function reasonOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? code : 'ERROR'
}

export interface WriterOptions {
  /** The store dir (`<userData>/recordings`). */
  dir: string
  logger: Logger
  io?: RecordingIo
  flushMs?: number
  batchMax?: number
  queueMax?: number
  dayCapBytes?: number
  /** A flush pending this long logs `recording write stalled` (default STALL_AFTER_MS). */
  stallMs?: number
  /** Local day key of a record time (default `localDay`; tests shift it). */
  dayOf?: (t: number) => string
  /** Called once when recording turns off (after the warn line). */
  onDisable?: (reason: string) => void
  /**
   * Called once when a day reaches the daily cap (after the warn line; maintenance US-007), once
   * the records of that day that still fit are written and reported to `onWritten` (US-008), so
   * a re-list on this push includes them. Must not throw (errors are swallowed).
   */
  onPause?: (day: string) => void
  /**
   * Called after records reached their day file (replay US-002: the session index follows the
   * store). `ends[i]` is the file offset right after record i's JSON (before its newline). Not
   * called for a batch abandoned by `reset()`. Must not throw (errors are swallowed).
   */
  onWritten?: (records: readonly ReplayRecord[], day: string, ends: readonly number[]) => void
}

export interface WriterStats {
  /** Records written to disk. */
  written: number
  /** Records dropped because the queue was full. */
  dropped: number
  /** Records not written because their day reached the daily cap. */
  capped: number
}

/** How `reset()` treats the flush it abandons (maintenance US-010). */
export interface ResetOptions {
  /**
   * Keep watching the abandoned flush for a stall: Delete All while recording stays on. A write
   * already hung still logs `recording write stalled` once, and `resumed` when it settles. Default
   * (preference turned off): the watch stops, no `stalled` and no `resumed` for it — until the
   * next record pushed (recording on again) resumes it while that write still hangs (US-010 m4).
   */
  keepStallWatch?: boolean
}

export interface RecordingWriter {
  /** Queues a record; never blocks, never throws. Ignored after `close()`. */
  push(record: ReplayRecord): void
  /** Writes everything queued now (tests, quit). Resolves when done; never rejects. */
  flush(): Promise<void>
  /** Turns recording off for the run (e.g. retention failed). */
  disable(reason: string): void
  /**
   * Flushes and closes the open file; logs `recording stats` once (the first call), the
   * writer's last line. Never rejects.
   */
  close(timeoutMs?: number): Promise<void>
  /**
   * Drops everything not yet written, at once: stops the timer, empties the queue, makes an
   * in-flight batch stop before its next write (its errors no longer turn recording off), waits
   * for it (bounded) and closes the open day file. Clears the daily-cap pause (the files may be
   * about to go, replay US-005). Stops watching the abandoned flush for a stall unless
   * `keepStallWatch` (Delete All while on, US-010); the next `push()` while it still hangs
   * resumes the watch (threshold from its start; one `stalled` per flush). A writer turned off by
   * an error stays off.
   * Never rejects.
   */
  reset(timeoutMs?: number, options?: ResetOptions): Promise<void>
  readonly enabled: boolean
  /** The day whose file is open, if any. */
  readonly currentDay: string | undefined
  /** The day paused at the daily cap, if any. */
  readonly pausedDay: string | undefined
  readonly queued: number
  stats(): WriterStats
}

export function createRecordingWriter(options: WriterOptions): RecordingWriter {
  const io = options.io ?? createRecordingIo()
  const flushMs = options.flushMs ?? FLUSH_INTERVAL_MS
  const batchMax = options.batchMax ?? FLUSH_BATCH
  const queueMax = options.queueMax ?? QUEUE_MAX
  const dayCap = options.dayCapBytes ?? DAY_CAP_BYTES
  const dayOf = options.dayOf ?? localDay
  const stallMs = options.stallMs ?? STALL_AFTER_MS
  /** Set when `close()` logs `recording stats`: the writer's last line (US-008 QA m2). */
  let finished = false
  // Every writer line goes through here, so nothing (a late resumed, disabled or paused line
  // from a write still hung at quit) follows the stats line.
  const logger: Logger = {
    debug: (message, meta) => {
      if (!finished) options.logger.debug(message, meta)
    },
    info: (message, meta) => {
      if (!finished) options.logger.info(message, meta)
    },
    warn: (message, meta) => {
      if (!finished) options.logger.warn(message, meta)
    },
    error: (message, meta) => {
      if (!finished) options.logger.error(message, meta)
    }
  }

  let enabled = true
  let closed = false
  /** Bumped by `reset()`: a batch started under an older generation stops and is discarded. */
  let generation = 0
  let queue: ReplayRecord[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushing: Promise<void> | undefined
  let dirReady = false
  let current: { day: string; handle: DayHandle; lead: boolean } | undefined
  let pausedDay: string | undefined
  const stats: WriterStats = { written: 0, dropped: 0, capped: 0 }
  /** The overflow warn was logged this run (one-shot; later drops only count). */
  let overflowLogged = false
  /** Armed only while a flush is pending; fires once if it is still pending after `stallMs`. */
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  /** The pending flush was reported stalled: its completion logs `resumed`. */
  let stalled = false
  /** The pending flush is stall-watched (false after a plain `reset()`: preference off). */
  let stallWatched = false
  /** When the pending flush started (its stall threshold is measured from here). */
  let flushStartedAt = 0
  /** The pending flush already logged `stalled` (at most once per flush, US-010 QA m4). */
  let stallReported = false

  const clearStallTimer = (): void => {
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    stallTimer = undefined
  }

  /** Watches the pending flush: `stalled` once when it is pending `stallMs` from its start. */
  const armStallWatch = (): void => {
    clearStallTimer()
    stallWatched = true
    stallTimer = setTimeout(
      () => {
        stallTimer = undefined
        if (stalled || !enabled) return
        stalled = true
        stallReported = true
        logger.warn(STALLED_MESSAGE)
      },
      Math.max(0, flushStartedAt + stallMs - Date.now())
    )
    stallTimer.unref?.()
  }

  /**
   * A record arrived (recording is on again) while a flush abandoned by a plain `reset()` is
   * still pending (US-010 QA m4): watch it again. Already reported stalled → only its `resumed`
   * is still owed; otherwise the threshold still counts from the flush start.
   */
  const resumeStallWatch = (): void => {
    if (!flushing || stallWatched) return
    if (stallReported) {
      stallWatched = true
      stalled = true
    } else {
      armStallWatch()
    }
  }

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const closeCurrent = (): Promise<void> => {
    const open = current
    current = undefined
    return open ? open.handle.close().catch(() => {}) : Promise.resolve()
  }

  const disable = (reason: string): void => {
    if (!enabled) return
    enabled = false
    queue = []
    clearTimer()
    // Off: no stall watch; a write already reported stalled logs no `resumed` (this warn says why).
    clearStallTimer()
    // Not awaited: a hung disk must not hold anything up.
    void closeCurrent()
    logger.warn(DISABLED_MESSAGE, { reason })
    try {
      options.onDisable?.(reason)
    } catch {
      // A failing callback must not break the event path.
    }
  }

  const schedule = (delay: number): void => {
    if (!enabled || closed || timer !== undefined || flushing) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, delay)
    timer.unref?.()
  }

  type OpenDay = { day: string; handle: DayHandle; lead: boolean }
  /** The open file for `day`; `opened` when this call opened it (and may have created it). */
  const handleFor = async (day: string): Promise<{ target: OpenDay; opened: boolean }> => {
    if (current?.day === day) return { target: current, opened: false }
    await closeCurrent()
    const handle = await io.openDay(join(options.dir, dayFileName(day)))
    // An existing file may end in a torn line (crash mid-write): start on a fresh line. The
    // reader skips the empty line this may leave.
    current = { day, handle, lead: handle.size > 0 }
    return { target: current, opened: true }
  }

  const writeBatch = async (batch: ReplayRecord[], gen: number): Promise<void> => {
    const live = (): boolean => enabled && gen === generation
    if (!dirReady) {
      await io.ensureDir(options.dir)
      // A check finished for an older generation does not count: reset() asked for a new one.
      if (gen === generation) dirReady = true
    }
    // Recording may have been turned off (or reset) while the dir check was pending.
    if (!live()) return
    let i = 0
    while (i < batch.length && live()) {
      const day = dayOf(batch[i]!.t)
      let end = i
      while (end < batch.length && dayOf(batch[end]!.t) === day) end++
      const group = batch.slice(i, end)
      i = end
      if (day === pausedDay) {
        stats.capped += group.length
        continue
      }
      const { target, opened } = await handleFor(day)
      if (!live()) {
        // Turned off or reset while the open was pending: drop the batch, release the handle.
        // An empty file this open created (O_CREAT, maybe right after "Delete all") goes too.
        if (opened && target.handle.size === 0 && target.handle.discard) {
          if (current?.handle === target.handle) current = undefined
          await target.handle.discard().catch(() => {})
        } else {
          await closeCurrent()
        }
        return
      }
      const prefix = target.lead ? '\n' : ''
      const lines: string[] = []
      const start = target.handle.size
      // Each record's end offset in the file (before its newline), for `onWritten`.
      const ends: number[] = []
      let bytes = prefix.length
      let count = 0
      let capReached = false
      for (const record of group) {
        const line = encodeRecord(record)
        const length = Buffer.byteLength(line)
        if (target.handle.size + bytes + length > dayCap) {
          pausedDay = day
          stats.capped += group.length - count
          capReached = true
          break
        }
        lines.push(line)
        bytes += length
        ends.push(start + bytes - 1)
        count++
      }
      if (count > 0) {
        const data = Buffer.from(prefix + lines.join(''))
        await target.handle.write(data)
        target.handle.size += data.length
        target.lead = false
        stats.written += count
        // On disk now; a batch abandoned by reset() (all recordings deleted) is not reported.
        if (options.onWritten && gen === generation) {
          try {
            options.onWritten(count === group.length ? group : group.slice(0, count), day, ends)
          } catch {
            // The index must never break the writer.
          }
        }
      }
      // After the records that still fit are written and indexed (US-007 QA m1): a History
      // re-list on this push includes them.
      if (capReached) {
        logger.warn(PAUSED_MESSAGE)
        try {
          options.onPause?.(day)
        } catch {
          // A failing callback must not break the writer.
        }
      }
    }
  }

  const flush = (): Promise<void> => {
    if (flushing) return flushing
    clearTimer()
    if (!enabled || queue.length === 0) return Promise.resolve()
    const batch = queue
    queue = []
    const gen = generation
    // Stall watch for this flush only: no timer while idle or off. Unref'd: never holds quit.
    flushStartedAt = Date.now()
    stallReported = false
    armStallWatch()
    flushing = writeBatch(batch, gen)
      // A batch abandoned by `reset()` may fail on its closed handle: that is not a disk error.
      .catch((error: unknown) => {
        if (gen === generation) disable(reasonOf(error))
      })
      .finally(() => {
        clearStallTimer()
        stallWatched = false
        if (stalled) {
          stalled = false
          // A write that failed instead logged `recording disabled after error`.
          if (enabled) logger.info(RESUMED_MESSAGE)
        }
        flushing = undefined
        if (queue.length >= batchMax) schedule(0)
        else if (queue.length > 0) schedule(flushMs)
      })
    return flushing
  }

  return {
    push(record) {
      // After close() the writer is done: nothing is queued and no timer is armed.
      if (!enabled || closed) return
      if (queue.length >= queueMax) {
        queue.shift()
        stats.dropped++
        if (!overflowLogged) {
          overflowLogged = true
          logger.warn(DROPPED_MESSAGE)
        }
      }
      queue.push(record)
      // Recording is on (the recorder pushes only then): a hung write it waits behind is watched.
      resumeStallWatch()
      if (queue.length >= batchMax) {
        // A full batch flushes on the next turn, never inside the caller.
        clearTimer()
        schedule(0)
      } else {
        schedule(flushMs)
      }
    },
    flush,
    disable,
    async close(timeoutMs = 1000) {
      const first = !closed
      closed = true
      clearTimer()
      const done = (async () => {
        if (flushing) await flushing
        await flush()
        await closeCurrent()
      })()
      let guard: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          guard = setTimeout(resolve, timeoutMs)
          guard.unref?.()
        })
      ])
      clearTimeout(guard)
      // A flush still hung at the timeout: stop watching it (nothing may outlive quit) and log
      // no `resumed` for it after the stats line.
      clearStallTimer()
      stalled = false
      if (first) {
        logger.info(STATS_MESSAGE, { ...stats })
        finished = true
      }
    },
    async reset(timeoutMs = 1000, resetOptions: ResetOptions = {}) {
      // Synchronous part first: nothing queued now is ever written, whatever happens next.
      generation++
      queue = []
      clearTimer()
      pausedDay = undefined
      // The store dir is checked again before the next write.
      dirReady = false
      // Preference turned off: the abandoned flush is no longer watched (US-008 QA m1): no
      // `stalled` after the toggle, no `resumed` for a stall already reported (as disable()).
      // Delete All while on keeps the watch (US-010): that write still blocks new flushes, so a
      // hung disk must still show as `stalled` (and `resumed` when it settles).
      // Turned back on while it still hangs: the next record resumes the watch (US-010 QA m4).
      if (!resetOptions.keepStallWatch) {
        clearStallTimer()
        stalled = false
        stallWatched = false
      }
      const done = (async () => {
        if (flushing) await flushing
        await closeCurrent()
      })()
      let guard: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          guard = setTimeout(resolve, timeoutMs)
          guard.unref?.()
        })
      ])
      clearTimeout(guard)
    },
    get enabled() {
      return enabled
    },
    get currentDay() {
      return current?.day
    },
    get pausedDay() {
      return pausedDay
    },
    get queued() {
      return queue.length
    },
    stats: () => ({ ...stats })
  }
}

// --- recorder: allow-list + writer + retention ------------------------------------------------

export interface RecorderOptions {
  /** The store dir (`<userData>/recordings`). */
  dir: string
  logger: Logger
  /**
   * Recording on/off (pref `recordSessions`, US-005; default: always on). Read for every event;
   * when it turns off, call `reset()` so records already queued are dropped too.
   */
  enabled?: () => boolean
  io?: RecordingIo
  flushMs?: number
  queueMax?: number
  dayCapBytes?: number
  totalCapBytes?: number
  /** Added to the real clock for day keys and retention (test override: fake now/day). */
  clockOffsetMs?: number
  retentionIntervalMs?: number
  /** Owner checked by retention (defaults to the current uid). */
  uid?: number
  /** Records that reached the store (`WriterOptions.onWritten`; the session index, US-002). */
  onWritten?: WriterOptions['onWritten']
  /**
   * Called once per transition when the writer turns off after an error or a day first reaches
   * the daily cap (maintenance US-007: History re-lists). Must not throw (errors are swallowed).
   */
  onStateChange?: () => void
}

export interface Recorder {
  /** Bus `event` listener: allow-list + queue. Never blocks, never throws. */
  record(event: IngestEvent): void
  /** Retention now and then every hour. */
  start(): void
  /** One retention pass (start, hourly, tests). Never rejects. */
  prune(): Promise<void>
  /** Quit: stops the timer, flushes and closes. Never rejects. */
  stop(): Promise<void>
  /**
   * Drops everything queued or in flight and closes the day file (`writer.reset()`): recording
   * turned off, or all recordings about to be deleted (replay US-005; pass `keepStallWatch`
   * there, US-010). Never rejects.
   */
  reset(options?: ResetOptions): Promise<void>
  /** The writer is paused at the daily cap for today (on the recorder's clock). */
  pausedToday(): boolean
  readonly writer: RecordingWriter
}

/**
 * The listing's `recordingState` (maintenance US-007). Precedence: off > failed > paused > on.
 * `preference`: `recordSessions`; `failed`: the writer turned off after an error; `paused`: the
 * writer is at the daily cap for today.
 */
export function recordingStateOf(state: {
  preference: boolean
  failed: boolean
  paused: boolean
}): RecordingState {
  if (!state.preference) return 'off'
  if (state.failed) return 'failed'
  if (state.paused) return 'paused'
  return 'on'
}

export function createRecorder(options: RecorderOptions): Recorder {
  const enabled = options.enabled ?? (() => true)
  const offset = options.clockOffsetMs ?? 0
  const now = (): number => Date.now() + offset
  let retentionTimer: ReturnType<typeof setInterval> | undefined
  const stopRetention = (): void => {
    if (retentionTimer !== undefined) clearInterval(retentionTimer)
    retentionTimer = undefined
  }
  const stateChanged = (): void => {
    try {
      options.onStateChange?.()
    } catch {
      // A failing listener must not break the writer.
    }
  }
  const writer = createRecordingWriter({
    dir: options.dir,
    logger: options.logger,
    ...(options.io && { io: options.io }),
    ...(options.flushMs !== undefined && { flushMs: options.flushMs }),
    ...(options.queueMax !== undefined && { queueMax: options.queueMax }),
    ...(options.dayCapBytes !== undefined && { dayCapBytes: options.dayCapBytes }),
    dayOf: (t) => localDay(t + offset),
    onDisable: () => {
      stopRetention()
      stateChanged()
    },
    onPause: stateChanged,
    ...(options.onWritten && { onWritten: options.onWritten })
  })

  const prune = async (): Promise<void> => {
    if (!writer.enabled) return
    try {
      const result = await pruneRecordings(options.dir, {
        now: now(),
        totalCapBytes: options.totalCapBytes ?? TOTAL_CAP_BYTES,
        protectDay: writer.currentDay ?? localDay(now()),
        ...('uid' in options && { uid: options.uid })
      })
      if (result.error) writer.disable(result.error)
    } catch (error) {
      writer.disable(reasonOf(error))
    }
  }

  return {
    record(event) {
      try {
        if (!writer.enabled || !enabled()) return
        const record = recordFields(event)
        if (record) writer.push(record)
      } catch {
        // Recording must never break the bus; the writer reports its own failures.
      }
    },
    start() {
      if (retentionTimer !== undefined) return
      setTimeout(() => void prune(), 0).unref?.()
      retentionTimer = setInterval(
        () => void prune(),
        options.retentionIntervalMs ?? RETENTION_INTERVAL_MS
      )
      retentionTimer.unref?.()
    },
    prune,
    async stop() {
      stopRetention()
      await writer.close()
    },
    reset: (resetOptions) => writer.reset(undefined, resetOptions),
    // The pause is per local day: once the day changes this is false even before reset().
    pausedToday: () => writer.pausedDay !== undefined && writer.pausedDay === localDay(now()),
    writer
  }
}
