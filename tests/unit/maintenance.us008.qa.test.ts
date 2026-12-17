// maintenance US-008 (QA): gaps beyond the SDE's tests — the m1 order when the final write throws
// or nothing fits, the stall watch around disable / reset / close, and the one-shot
// `recordings list failed` shared by the History listing and the replay controller.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createReplayController } from '../../src/main/replay/controller'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createListFailureLog,
  createRecordingsListing,
  createSessionIndex,
  LIST_FAILED_MESSAGE
} from '../../src/main/replay/sessionIndex'
import {
  createRecordingWriter,
  DISABLED_MESSAGE,
  PAUSED_MESSAGE,
  RESUMED_MESSAGE,
  STALL_AFTER_MS,
  STALLED_MESSAGE,
  STATS_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'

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
const messages = (calls: Call[]): string[] => calls.map(([, m]) => m)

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

/** An in-memory day file (initial size `size`) whose writes wait for the test. */
function controlledIo(size = 0): { io: RecordingIo; writes: Deferred[] } {
  const writes: Deferred[] = []
  const io: RecordingIo = {
    ensureDir: async () => {},
    openDay: async (): Promise<DayHandle> => ({
      size,
      write: () => {
        const d = deferred()
        writes.push(d)
        return d.promise
      },
      close: async () => {}
    })
  }
  return { io, writes }
}

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-us008-qa-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

describe('AC6 (m1) edges', () => {
  it('the final write at the cap throws: fail-off only — no pause line, no onPause, no onWritten', async () => {
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const order: string[] = []
    const line = Buffer.byteLength(encodeRecord(rec(0)))
    const writer = createRecordingWriter({
      dir,
      logger,
      io,
      dayOf: () => DAY,
      dayCapBytes: 2 * line + 1,
      onWritten: () => order.push('written'),
      onPause: () => order.push('pause'),
      onDisable: () => order.push('disable')
    })
    for (let i = 0; i < 3; i++) writer.push(rec(i))
    const flushed = writer.flush()
    await new Promise((resolve) => setTimeout(resolve, 5))
    writes[0]!.reject(Object.assign(new Error(`ENOSPC ${dir}`), { code: 'ENOSPC' }))
    await flushed
    expect(order).toEqual(['disable'])
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'ENOSPC' }]])
    expect(writer.enabled).toBe(false)
    expect(JSON.stringify(logger.calls)).not.toContain(base)
  })

  it('nothing fits (file already at the cap): the pause fires once without a write', async () => {
    const logger = spyLogger()
    const line = Buffer.byteLength(encodeRecord(rec(0)))
    const { io, writes } = controlledIo(line)
    const order: string[] = []
    const writer = createRecordingWriter({
      dir,
      logger,
      io,
      dayOf: () => DAY,
      dayCapBytes: line + 1,
      onWritten: () => order.push('written'),
      onPause: (day) => order.push(`pause:${day}`)
    })
    writer.push(rec(1))
    writer.push(rec(2))
    await writer.flush()
    writer.push(rec(3))
    await writer.flush()
    expect(writes).toHaveLength(0)
    expect(order).toEqual([`pause:${DAY}`])
    expect(logger.calls).toEqual([['warn', PAUSED_MESSAGE, undefined]])
    expect(writer.stats()).toEqual({ written: 0, dropped: 0, capped: 3 })
  })
})

describe('AC4 stall watch edges', () => {
  it('flush() with an empty queue arms no stall timer', async () => {
    vi.useFakeTimers()
    const writer = createRecordingWriter({ dir, logger: spyLogger(), ...controlledIo() })
    await writer.flush()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pushes during a stalled flush add no lines; one pair per stall', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 1000 })
    writer.push(rec(0))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    for (let i = 1; i < 50; i++) writer.push(rec(i))
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(messages(logger.calls)).toEqual([STALLED_MESSAGE])
    writes[0]!.resolve()
    await flushed
    // The queued records flush next (normal, quick): no second stall pair.
    await vi.advanceTimersByTimeAsync(1000)
    writes[1]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(messages(logger.calls)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
  })

  it('disable() during a stalled write: no resumed, no timer left', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    const flushed = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writer.disable('retention-failed')
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await flushed
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['warn', DISABLED_MESSAGE, { reason: 'retention-failed' }]
    ])
  })

  it('disable() before the threshold: the stall line never comes', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    void writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    writer.disable('EIO')
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(messages(logger.calls)).toEqual([DISABLED_MESSAGE])
  })

  it('stats are logged after a stalled flush that completes within close()', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY })
    writer.push(rec(1))
    void writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const closed = writer.close(1000)
    writes[0]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await closed
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined],
      ['info', STATS_MESSAGE, { written: 1, dropped: 0, capped: 0 }]
    ])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('AC5: one-shot shared by the listing and the replay read', () => {
  it('store-refused from the listing, then from a replay read: one line; read-failed adds one', async () => {
    mkdirSync(join(base, 'elsewhere'))
    symlinkSync(join(base, 'elsewhere'), dir)
    const logger = spyLogger()
    const shared = createListFailureLog(logger)
    const reasons: string[] = []
    const log = (reason: Parameters<typeof shared>[0]): void => {
      reasons.push(reason)
      shared(reason)
    }
    const listing = createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false, logger }),
      recording: () => true,
      onListFailed: log
    })
    expect((await listing.list()).error).toBe('store-refused')
    const replay = (
      read: Parameters<typeof createReplayController>[0]['read']
    ): ReturnType<typeof createReplayController<{ name: string }>> =>
      createReplayController<{ name: string }>({
        dir,
        resolve: () => ({ sessionId: 's-1', days: [DAY], first: T0, last: T0, live: false }),
        output: { state: () => {}, ended: () => {} },
        read,
        onReadFailed: log
      })
    // The real reader on the symlinked store dir: refused.
    await replay(undefined).start(1, { name: 'w' })
    await replay(async () => {
      throw Object.assign(new Error(`EACCES ${dir}`), { code: 'EACCES' })
    }).start(2, { name: 'w' })
    await replay(async () => {
      throw new Error('again')
    }).start(3, { name: 'w' })
    // Every path reported (the replay read too), but only the first per reason is logged.
    expect(reasons).toEqual(['store-refused', 'store-refused', 'read-failed', 'read-failed'])
    expect(logger.calls).toEqual([
      ['warn', LIST_FAILED_MESSAGE, { reason: 'store-refused' }],
      ['warn', LIST_FAILED_MESSAGE, { reason: 'read-failed' }]
    ])
    const text = JSON.stringify(logger.calls)
    expect(text).not.toContain(base)
    expect(text).not.toContain('EACCES')
  })
})

describe('re-verify r1 (m1/m2) edges', () => {
  it('m1: stall reported, reset, abandoned flush settles; records pushed meanwhile flush and a new stall gets its own pair', async () => {
    // US-010 QA m4: the record pushed after the reset (recording on again) resumes the watch of
    // the abandoned write, so its stall reported before the reset now gets its resumed.
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const reset = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await reset
    // Recording back on (Delete All / toggle on): a record arrives while the abandoned write hangs.
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    // The queued record flushes after the abandoned one settled; this write hangs too.
    await vi.advanceTimersByTimeAsync(100)
    expect(writes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[1]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined],
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('m1 (US-010 r1-m1): an abandoned flush hung across a Delete All reset is still stall-watched', async () => {
    // Delete All calls reset({ keepStallWatch: true }) with recording on. The abandoned write
    // blocks new flushes, so it stays watched: one stalled, and resumed once it settles.
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    const reset = writer.reset(100, { keepStallWatch: true })
    await vi.advanceTimersByTimeAsync(100)
    await reset
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
  })

  it('m2: disable() after close() runs onDisable but logs nothing after the stats', async () => {
    const logger = spyLogger()
    const onDisable = vi.fn()
    const { io } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, onDisable })
    await writer.close(100)
    writer.disable('EIO')
    await writer.close(100)
    expect(logger.calls).toEqual([['info', STATS_MESSAGE, { written: 0, dropped: 0, capped: 0 }]])
    expect(onDisable).toHaveBeenCalledWith('EIO')
  })

  it('m2: lines before close are unchanged (overflow warn, stall, failure) and stats is last', async () => {
    vi.useFakeTimers()
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, queueMax: 1 })
    writer.push(rec(1))
    const flushed = writer.flush()
    writer.push(rec(2))
    writer.push(rec(3))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[0]!.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
    await flushed
    await writer.close(100)
    expect(messages(logger.calls)).toEqual([
      'recording queue overflow',
      STALLED_MESSAGE,
      DISABLED_MESSAGE,
      STATS_MESSAGE
    ])
    expect(logger.calls.at(-1)).toEqual([
      'info',
      STATS_MESSAGE,
      { written: 0, dropped: 1, capped: 0 }
    ])
  })
})
