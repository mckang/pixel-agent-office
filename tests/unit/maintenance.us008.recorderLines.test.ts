// maintenance US-008: main.log says what the recorder is doing — launch state, quit stats, a
// one-shot queue overflow, a stalled / resumed write, failed listings and refused day files —
// with fixed messages, counts and reason codes only. Plus US-007 QA m1: the pause push follows
// the write of the records that still fit.
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createReplayController, type ReplayController } from '../../src/main/replay/controller'
import { readDays } from '../../src/main/replay/read'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createListFailureLog,
  createRecordingsListing,
  createSessionIndex,
  FILES_SKIPPED_MESSAGE,
  LIST_FAILED_MESSAGE,
  type SessionIndex
} from '../../src/main/replay/sessionIndex'
import {
  createRecorder,
  createRecordingWriter,
  DISABLED_MESSAGE,
  DROPPED_MESSAGE,
  logRecordingState,
  PAUSED_MESSAGE,
  RESUMED_MESSAGE,
  STALL_AFTER_MS,
  STALLED_MESSAGE,
  STATE_MESSAGE,
  STATS_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'
import type { RecordingsListError } from '../../src/shared/types'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)

type Call = [string, string, unknown]

function spyLogger(): Logger & { calls: Call[] } {
  const calls: Call[] = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

const rec = (i: number, t = T0 + i): ReplayRecord => ({ t, k: 'Stop', s: `s-${i}`, p: 'proj' })
const never = <T>(): Promise<T> => new Promise<T>(() => {})
const withMessage = (calls: Call[], message: string): Call[] =>
  calls.filter(([, m]) => m === message)

interface Deferred {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}
function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** An in-memory day file whose writes wait for the test (one deferred per write). */
function controlledIo(): { io: RecordingIo; writes: Deferred[]; written: Buffer[] } {
  const writes: Deferred[] = []
  const written: Buffer[] = []
  const io: RecordingIo = {
    ensureDir: async () => {},
    openDay: async (): Promise<DayHandle> => ({
      size: 0,
      write: (data) => {
        const d = deferred()
        writes.push(d)
        return d.promise.then(() => {
          written.push(data)
        })
      },
      close: async () => {}
    })
  }
  return { io, writes, written }
}

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-us008-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

/** No logged field carries a path, the store dir, or record content. */
function expectNoPathOrContent(calls: Call[]): void {
  const text = JSON.stringify(calls)
  expect(text).not.toContain(base)
  expect(text).not.toContain('/')
  expect(text).not.toContain('proj')
  expect(text).not.toContain('s-')
}

describe('AC1: recording state at launch', () => {
  it('logs one info `recording state` with on / off', () => {
    const logger = spyLogger()
    logRecordingState(logger, true)
    logRecordingState(logger, false)
    expect(STATE_MESSAGE).toBe('recording state')
    expect(logger.calls).toEqual([
      ['info', 'recording state', { state: 'on' }],
      ['info', 'recording state', { state: 'off' }]
    ])
  })
})

describe('AC2: recording stats at quit', () => {
  it('always logs one info line with written / dropped / capped, also when all are 0', async () => {
    const logger = spyLogger()
    const writer = createRecordingWriter({ dir, logger })
    await writer.close()
    await writer.close() // a second close logs nothing more
    expect(STATS_MESSAGE).toBe('recording stats')
    expect(logger.calls).toEqual([
      ['info', 'recording stats', { written: 0, dropped: 0, capped: 0 }]
    ])
  })

  it('reports the real counts (written and capped) and nothing else', async () => {
    const logger = spyLogger()
    const recorder = createRecorder({ dir, logger, dayCapBytes: 200 })
    for (let i = 0; i < 6; i++) {
      recorder.record({
        kind: 'Stop',
        name: 'Stop',
        sessionId: `s-${i}`,
        project: 'proj',
        receivedAt: Date.now() + i
      })
    }
    await recorder.stop()
    const stats = withMessage(logger.calls, STATS_MESSAGE)
    expect(stats).toHaveLength(1)
    const [level, , meta] = stats[0]!
    expect(level).toBe('info')
    const { written, dropped, capped } = meta as Record<string, number>
    expect(Object.keys(meta as object)).toEqual(['written', 'dropped', 'capped'])
    expect(written).toBeGreaterThan(0)
    expect(capped).toBeGreaterThan(0)
    expect(written + capped).toBe(6)
    expect(dropped).toBe(0)
    expectNoPathOrContent(logger.calls)
  })

  it('still logs the stats when the disk hangs past the close timeout', async () => {
    const logger = spyLogger()
    const writer = createRecordingWriter({
      dir,
      logger,
      io: { ensureDir: never, openDay: never }
    })
    writer.push(rec(1))
    void writer.flush()
    await writer.close(10)
    expect(logger.calls).toEqual([
      ['info', 'recording stats', { written: 0, dropped: 0, capped: 0 }]
    ])
  })
})

describe('AC3: queue overflow is one-shot', () => {
  it('warns once at the first drop, later drops only count; no line without a drop', async () => {
    const logger = spyLogger()
    const writer = createRecordingWriter({
      dir,
      logger,
      queueMax: 4,
      batchMax: 1000,
      io: { ensureDir: never, openDay: never }
    })
    for (let i = 0; i < 4; i++) writer.push(rec(i))
    expect(withMessage(logger.calls, DROPPED_MESSAGE)).toEqual([])
    writer.push(rec(4))
    expect(logger.calls).toEqual([['warn', 'recording queue overflow', undefined]])
    for (let i = 5; i < 50; i++) writer.push(rec(i))
    // A reset (toggle off / delete all) does not re-arm it: one per run.
    await writer.reset(5)
    for (let i = 50; i < 60; i++) writer.push(rec(i))
    expect(withMessage(logger.calls, DROPPED_MESSAGE)).toHaveLength(1)
    await writer.close(5)
    expect(withMessage(logger.calls, STATS_MESSAGE)[0]![2]).toEqual({
      written: 0,
      dropped: 46 + 6,
      capped: 0
    })
  })
})

describe('AC4: write stalled / resumed', () => {
  it('a flush pending > 30 s warns once; its completion logs resumed once', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS - 1)
    expect(writes).toHaveLength(1)
    expect(withMessage(logger.calls, STALLED_MESSAGE)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(STALL_AFTER_MS).toBe(30_000)
    expect(logger.calls).toEqual([['warn', 'recording write stalled', undefined]])
    // Still hung: no more lines, no polling timer left.
    await vi.advanceTimersByTimeAsync(5 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await flushed
    expect(logger.calls).toEqual([
      ['warn', 'recording write stalled', undefined],
      ['info', 'recording write resumed', undefined]
    ])
    expect(RESUMED_MESSAGE).toBe('recording write resumed')
    // A later normal flush logs nothing.
    writer.push(rec(2))
    const next = writer.flush()
    await vi.advanceTimersByTimeAsync(0)
    writes[1]!.resolve()
    await next
    expect(logger.calls).toHaveLength(2)
  })

  it('a later stall logs its own pair', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    for (let round = 0; round < 2; round++) {
      writer.push(rec(round))
      const flushed = writer.flush()
      await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
      writes[round]!.resolve()
      await flushed
    }
    expect(logger.calls.map(([, m]) => m)).toEqual([
      STALLED_MESSAGE,
      RESUMED_MESSAGE,
      STALLED_MESSAGE,
      RESUMED_MESSAGE
    ])
  })

  it('normal operation logs nothing and leaves no timer while idle', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 1000 })
    expect(vi.getTimerCount()).toBe(0)
    writer.push(rec(1))
    // Only the flush timer while records wait: no stall timer before a flush starts.
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(writes).toHaveLength(1)
    writes[0]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(writer.queued).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([])
  })

  it('close() clears the stall timer of a flush still hung at the timeout', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    void writer.flush()
    await vi.advanceTimersByTimeAsync(0)
    const closed = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closed
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(withMessage(logger.calls, STALLED_MESSAGE)).toEqual([])
  })

  it('the stall timer is unref’d (never holds quit)', async () => {
    const unref = vi.fn()
    const realSetTimeout = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      ms?: number
    ) => {
      const handle = realSetTimeout(callback, ms)
      if (ms === STALL_AFTER_MS) {
        const original = handle.unref.bind(handle)
        handle.unref = () => {
          unref()
          return original()
        }
      }
      return handle
    }) as typeof setTimeout)
    try {
      const { io, writes } = controlledIo()
      const writer = createRecordingWriter({ dir, logger: spyLogger(), io, dayOf: () => DAY })
      writer.push(rec(1))
      const flushed = writer.flush()
      expect(unref).toHaveBeenCalledTimes(1)
      await new Promise((resolve) => realSetTimeout(resolve, 0))
      writes[0]!.resolve()
      await flushed
    } finally {
      spy.mockRestore()
    }
  })

  it('a stalled write that then fails logs the disabled warn, not resumed', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[0]!.reject(Object.assign(new Error(`EIO ${dir}`), { code: 'EIO' }))
    await flushed
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['warn', DISABLED_MESSAGE, { reason: 'EIO' }]
    ])
    expectNoPathOrContent(logger.calls)
  })

  it('a writer turned off does not arm the stall timer', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.disable('EIO')
    writer.push(rec(1))
    void writer.flush()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('AC6 (US-007 QA m1): the pause push follows the write of the last records', () => {
  it('onPause fires only after the records that fit are written and reported', async () => {
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const order: string[] = []
    const line = Buffer.byteLength(encodeRecord(rec(0)))
    const writer = createRecordingWriter({
      dir,
      logger,
      io,
      dayOf: () => DAY,
      // Two records fit, the third reaches the cap.
      dayCapBytes: 2 * line + 1,
      onWritten: (records) => order.push(`written:${records.length}`),
      onPause: () => order.push('pause')
    })
    for (let i = 0; i < 3; i++) writer.push(rec(i))
    const flushed = writer.flush()
    await new Promise((resolve) => setTimeout(resolve, 5))
    // The write is pending: no pause push (and no pause line) yet.
    expect(writes).toHaveLength(1)
    expect(order).toEqual([])
    expect(withMessage(logger.calls, PAUSED_MESSAGE)).toEqual([])
    writes[0]!.resolve()
    await flushed
    expect(order).toEqual(['written:2', 'pause'])
    expect(withMessage(logger.calls, PAUSED_MESSAGE)).toEqual([['warn', PAUSED_MESSAGE, undefined]])
    expect(writer.stats()).toEqual({ written: 2, dropped: 0, capped: 1 })
  })

  it('a re-list on the pause push includes the last written records', async () => {
    const day = localDay(Date.now())
    const index = createSessionIndex({ dir, isLive: () => false })
    const listing = createRecordingsListing({ index, recording: () => true })
    await listing.list() // built (empty store): later records arrive via onWritten
    const line = Buffer.byteLength(encodeRecord(rec(0, Date.now())))
    let relisted: Promise<number> | undefined
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      dayCapBytes: 2 * line + 1,
      onWritten: (records, d, ends) => index.add(records, d, ends),
      onStateChange: () => {
        relisted = listing.list().then((result) => result.rows.length)
      }
    })
    for (let i = 0; i < 3; i++) {
      recorder.record({
        kind: 'Stop',
        name: 'Stop',
        sessionId: `s-${i}`,
        project: 'proj',
        receivedAt: Date.now()
      })
    }
    await recorder.writer.flush()
    expect(recorder.writer.pausedDay).toBe(day)
    expect(await relisted).toBe(2)
    await recorder.stop()
  })
})

describe('AC5: recordings list failed / files skipped', () => {
  it('createListFailureLog: one warn per reason per run, reason code only', () => {
    const logger = spyLogger()
    const log = createListFailureLog(logger)
    log('store-refused')
    log('store-refused')
    log('read-failed')
    log('read-failed')
    log('store-refused')
    expect(LIST_FAILED_MESSAGE).toBe('recordings list failed')
    expect(logger.calls).toEqual([
      ['warn', 'recordings list failed', { reason: 'store-refused' }],
      ['warn', 'recordings list failed', { reason: 'read-failed' }]
    ])
  })

  it('a refused store: the listing logs `store-refused` once across listings, no path', async () => {
    mkdirSync(join(base, 'elsewhere'))
    symlinkSync(join(base, 'elsewhere'), dir)
    const logger = spyLogger()
    const listing = createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false, logger }),
      recording: () => true,
      onListFailed: createListFailureLog(logger)
    })
    expect((await listing.list()).error).toBe('store-refused')
    expect((await listing.list()).error).toBe('store-refused')
    expect(logger.calls).toEqual([['warn', LIST_FAILED_MESSAGE, { reason: 'store-refused' }]])
    expectNoPathOrContent(logger.calls)
  })

  it('a read failure (`read-failed`) is logged; a good listing logs nothing', async () => {
    const logger = spyLogger()
    let error: RecordingsListError | undefined = 'read-failed'
    const index: SessionIndex = {
      list: async () => ({ sessions: [], total: 0, ...(error && { error }) }),
      add: () => {},
      reset: () => {},
      built: false
    }
    const listing = createRecordingsListing({
      index,
      recording: () => true,
      onListFailed: createListFailureLog(logger)
    })
    await listing.list()
    error = undefined
    await listing.list()
    expect(logger.calls).toEqual([['warn', LIST_FAILED_MESSAGE, { reason: 'read-failed' }]])
  })

  it('a throwing onListFailed never breaks the listing', async () => {
    mkdirSync(join(base, 'elsewhere'))
    symlinkSync(join(base, 'elsewhere'), dir)
    const listing = createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false }),
      recording: () => true,
      onListFailed: () => {
        throw new Error('boom')
      }
    })
    expect((await listing.list()).error).toBe('store-refused')
  })

  it('a build that refused day files logs one `files skipped {refused}` (not per file or row)', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const good = (day: string, t: number): void =>
      writeFileSync(
        join(dir, `${day}.ndjson`),
        `${encodeRecord({ t, k: 'Stop', s: `ok-${day}`, p: 'proj' })}\n`,
        { mode: 0o600 }
      )
    good('2026-12-10', new Date(2026, 11, 10, 12).getTime())
    good('2026-12-11', new Date(2026, 11, 11, 12).getTime())
    good('2026-12-12', new Date(2026, 11, 12, 12).getTime())
    // Two hard-linked day files: both refused by the reader (nlink 2).
    linkSync(join(dir, '2026-12-12.ndjson'), join(dir, '2026-12-13.ndjson'))
    const logger = spyLogger()
    const index = createSessionIndex({ dir, isLive: () => false, logger })
    const listing = createRecordingsListing({
      index,
      recording: () => true,
      onListFailed: createListFailureLog(logger)
    })
    const first = await listing.list()
    expect(first.error).toBeUndefined()
    expect(first.rows).toHaveLength(2)
    // Built once: later listings do not log again.
    await listing.list()
    expect(FILES_SKIPPED_MESSAGE).toBe('recordings files skipped')
    expect(logger.calls).toEqual([['info', 'recordings files skipped', { refused: 2 }]])
    expectNoPathOrContent(logger.calls)
    // A rebuild (all deleted / reset) that still skips logs once more.
    listing.reset()
    await listing.list()
    expect(withMessage(logger.calls, FILES_SKIPPED_MESSAGE)).toHaveLength(2)
  })

  it('a build without refused files logs nothing', async () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, `${DAY}.ndjson`), `${encodeRecord(rec(1))}\n`, { mode: 0o600 })
    const logger = spyLogger()
    const index = createSessionIndex({ dir, isLive: () => false, logger })
    expect((await index.list()).sessions).toHaveLength(1)
    expect(logger.calls).toEqual([])
  })

  it('a replay read: refused store → `store-refused`, a throwing read → `read-failed`', async () => {
    const reasons: RecordingsListError[] = []
    const make = (read: typeof readDays): ReplayController<{ name: string }> =>
      createReplayController<{ name: string }>({
        dir,
        resolve: () => ({ sessionId: 's-1', days: [DAY], first: T0, last: T0, live: false }),
        output: { state: () => {}, ended: () => {} },
        read,
        onReadFailed: (reason) => reasons.push(reason)
      })
    const refused = make(async () => ({
      files: 0,
      records: 0,
      skipped: 0,
      refused: 0,
      error: 'ESYMLINK'
    }))
    expect(await refused.start(1, { name: 'w' })).toEqual({ ok: false, error: 'error' })
    const throwing = make(async () => {
      throw new Error(`EIO ${dir}`)
    })
    expect(await throwing.start(1, { name: 'w' })).toEqual({ ok: false, error: 'error' })
    // An empty but readable store is not a read failure.
    mkdirSync(dir, { mode: 0o700 })
    const empty = make(readDays)
    expect(await empty.start(1, { name: 'w' })).toEqual({ ok: false, error: 'invalid' })
    expect(reasons).toEqual(['store-refused', 'read-failed'])
  })

  it('the replay controller survives a throwing onReadFailed', async () => {
    const controller = createReplayController<{ name: string }>({
      dir,
      resolve: () => ({ sessionId: 's-1', days: [DAY], first: T0, last: T0, live: false }),
      output: { state: () => {}, ended: () => {} },
      read: async () => ({ files: 0, records: 0, skipped: 0, refused: 0, error: 'ESYMLINK' }),
      onReadFailed: () => {
        throw new Error('boom')
      }
    })
    expect(await controller.start(1, { name: 'w' })).toEqual({ ok: false, error: 'error' })
  })
})

describe('T2 (QA m1): reset() stops watching the flush it abandons', () => {
  it('reset before the threshold: no stall line ever, no stall timer left', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    // Preference turned off while the write hangs: the bounded reset gives up on it.
    const reset = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await reset
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await flushed
    expect(logger.calls).toEqual([])
    expect(writer.enabled).toBe(true)
  })

  it('a stall already reported: no resumed after reset (as disable())', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const reset = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await reset
    writes[0]!.resolve()
    await flushed
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
  })

  it('after the abandoned flush settles, a later stall still logs its own pair', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    const reset = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await reset
    writes[0]!.resolve()
    await first
    writer.push(rec(2))
    const second = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[1]!.resolve()
    await second
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
  })
})

describe('T2 (QA m2): nothing is logged after `recording stats`', () => {
  it('a stalled write completing after close() timed out logs no resumed', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const closed = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closed
    writes[0]!.resolve()
    await flushed
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', STATS_MESSAGE, { written: 0, dropped: 0, capped: 0 }]
    ])
  })

  it('a write hung at close() that then fails logs no disabled line after the stats', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    const closed = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closed
    writes[0]!.reject(Object.assign(new Error(`EIO ${dir}`), { code: 'EIO' }))
    await flushed
    expect(logger.calls).toEqual([['info', STATS_MESSAGE, { written: 0, dropped: 0, capped: 0 }]])
    expect(writer.enabled).toBe(false)
  })

  it('a write hung at close() that completes at the daily cap logs no pause line after the stats', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const line = Buffer.byteLength(encodeRecord(rec(0)))
    const writer = createRecordingWriter({
      dir,
      logger,
      io,
      dayOf: () => DAY,
      dayCapBytes: line + 1
    })
    writer.push(rec(1))
    writer.push(rec(2))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    const closed = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closed
    writes[0]!.resolve()
    await flushed
    expect(logger.calls).toEqual([['info', STATS_MESSAGE, { written: 0, dropped: 0, capped: 1 }]])
  })
})
