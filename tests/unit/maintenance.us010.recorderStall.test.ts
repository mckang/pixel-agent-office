// maintenance US-010 / T3 (US-008 re-verify r1-m1, AC6): Delete All calls the writer's reset()
// with recording still on. The flush it abandons still blocks new flushes, so it stays
// stall-watched (`reset(…, { keepStallWatch: true })`); turning the preference off (plain reset)
// still stops the watch (US-008 T2 m1).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IngestEvent } from '../../src/shared/types'
import type { Logger } from '../../src/main/logger'
import { createRecordingsControl } from '../../src/main/replay/control'
import type { ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecorder,
  createRecordingWriter,
  RESUMED_MESSAGE,
  STALL_AFTER_MS,
  STALLED_MESSAGE,
  STATS_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'

const T0 = new Date(2026, 11, 17, 12, 0, 0).getTime()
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

const rec = (i: number): ReplayRecord => ({ t: T0 + i, k: 'Stop', s: `s-${i}`, p: 'proj' })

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

/** An in-memory day file whose writes wait for the test. */
function controlledIo(): { io: RecordingIo; writes: Deferred[] } {
  const writes: Deferred[] = []
  const io: RecordingIo = {
    ensureDir: async () => {},
    openDay: async (): Promise<DayHandle> => ({
      size: 0,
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

let dir: string
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'pixel-us010-')), 'recordings')
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

/** A writer with one flush hung on its write, then reset (bounded) with `keep`. */
async function hungThenReset(
  keep: boolean,
  before = 10
): Promise<{
  logger: ReturnType<typeof spyLogger>
  writes: Deferred[]
  writer: ReturnType<typeof createRecordingWriter>
  first: Promise<void>
}> {
  const logger = spyLogger()
  const { io, writes } = controlledIo()
  const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
  writer.push(rec(1))
  const first = writer.flush()
  await vi.advanceTimersByTimeAsync(before)
  const reset = writer.reset(100, keep ? { keepStallWatch: true } : undefined)
  await vi.advanceTimersByTimeAsync(100)
  await reset
  return { logger, writes, writer, first }
}

describe('writer reset({ keepStallWatch }) — Delete All while recording stays on', () => {
  it('a write hung before the reset logs stalled once at the threshold, resumed when it settles', async () => {
    vi.useFakeTimers()
    const { logger, writes, first } = await hungThenReset(true)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    // Once per stall: no further line while it keeps hanging.
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a stall already reported before the reset gets its resumed (no second stalled)', async () => {
    vi.useFakeTimers()
    const { logger, writes, first } = await hungThenReset(true, STALL_AFTER_MS)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
  })

  it('the abandoned write failing on its closed handle is not a disk error: resumed, still on', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(true)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[0]!.reject(Object.assign(new Error('closed'), { code: 'EBADF' }))
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
    expect(writer.enabled).toBe(true)
  })

  it('settling before the threshold logs nothing and leaves no stall timer', async () => {
    vi.useFakeTimers()
    const { logger, writes, first } = await hungThenReset(true)
    writes[0]!.resolve()
    await first
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([])
  })

  it('records pushed after the reset flush once the abandoned write settles; their own stall gets its own pair', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(true)
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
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

  it('turning the preference off after the Delete All reset still stops the watch (US-008 T2 m1)', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(true)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    // Preference off: plain reset.
    const off = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await off
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
  })

  it('a plain reset (preference off) before the threshold: no stall line ever (US-008 T2 kept)', async () => {
    vi.useFakeTimers()
    const { logger, writes, first } = await hungThenReset(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([])
  })

  it('quit while the kept write still hangs: stats is the last line, no resumed after it', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(true)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const closing = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closing
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await first
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, STATS_MESSAGE])
  })
})

describe('recorder and Delete All wiring', () => {
  it('recorder.reset passes keepStallWatch to the writer; the default stops the watch', async () => {
    const recorder = createRecorder({ dir, logger: spyLogger() })
    const spy = vi.spyOn(recorder.writer, 'reset')
    await recorder.reset({ keepStallWatch: true })
    await recorder.reset()
    expect(spy.mock.calls).toEqual([
      [undefined, { keepStallWatch: true }],
      [undefined, undefined]
    ])
    await recorder.stop()
  })

  it('Delete All resets the recorder with keepStallWatch', async () => {
    const reset = vi.fn(async () => {})
    const control = createRecordingsControl({
      dir,
      recorder: { reset },
      confirm: async () => true,
      logger: spyLogger()
    })
    await control.deleteAll()
    expect(reset).toHaveBeenCalledWith({ keepStallWatch: true })
  })
})

// US-010 / T5 (QA-US010-m4): preference off (plain reset) and back on while the abandoned write
// still hangs. While off nothing is logged (US-008 T2 m1); the first record pushed after it is
// back on resumes the watch. The threshold counts from the write's start (not from re-enable);
// one `stalled` per write, `resumed` when it settles if still on.
describe('writer: preference off → on while the abandoned write still hangs (US-010 T5)', () => {
  it('re-enabled before the threshold: stalled at the threshold from the write start, then resumed', async () => {
    vi.useFakeTimers()
    // Flush started at 0, reset at 10, done at 110.
    const { logger, writes, writer, first } = await hungThenReset(false)
    await vi.advanceTimersByTimeAsync(10_000 - 110)
    writer.push(rec(2))
    // 30 s from the write start = 20 s after re-enable.
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS - 10_000 - 1)
    expect(logger.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
  })

  it('re-enabled after the threshold passed: stalled right away, once, however many records arrive', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([])
    writer.push(rec(2))
    // Not inside push() (the ingest path): on the next timer turn.
    expect(logger.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    for (let i = 3; i < 10; i++) writer.push(rec(i))
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    writes[0]!.resolve()
    await first
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
  })

  it('a stall reported before the toggle off gets its resumed after re-enable, no second stalled', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false, STALL_AFTER_MS)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([
      ['warn', STALLED_MESSAGE, undefined],
      ['info', RESUMED_MESSAGE, undefined]
    ])
  })

  it('off again before the threshold: the watch stops again, no line at all', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    writer.push(rec(2))
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    const off = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await off
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([])
  })

  it('stalled after re-enable, then off again: no resumed for it (US-008 T2 m1)', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const off = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await off
    writes[0]!.resolve()
    await first
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
  })

  it('the queued records flush after the old write settles; their own stall gets its own pair', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(100)
    expect(writes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writes[1]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls.map(([, m]) => m)).toEqual([
      STALLED_MESSAGE,
      RESUMED_MESSAGE,
      STALLED_MESSAGE,
      RESUMED_MESSAGE
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('quit while the re-watched write still hangs: stats is the last line', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const closing = writer.close(100)
    await vi.advanceTimersByTimeAsync(100)
    await closing
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, STATS_MESSAGE])
  })

  it('Delete All (keep) after the re-enable keeps the resumed watch: one pair', async () => {
    vi.useFakeTimers()
    const { logger, writes, writer, first } = await hungThenReset(false)
    writer.push(rec(2))
    const del = writer.reset(100, { keepStallWatch: true })
    await vi.advanceTimersByTimeAsync(100)
    await del
    writer.push(rec(3))
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
  })
})

describe('recorder: preference off → on while a write hangs (US-010 T5)', () => {
  const event = (i: number): IngestEvent => ({
    kind: 'PreToolUse',
    name: 'PreToolUse',
    sessionId: `s-${i}`,
    project: 'proj',
    tool: 'Read',
    receivedAt: T0 + i
  })

  it('events while off do not resume the watch; the first event after on does', async () => {
    vi.useFakeTimers({ now: T0 })
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    let on = true
    const recorder = createRecorder({ dir, logger, io, flushMs: 50, enabled: () => on })
    recorder.record(event(1))
    const first = recorder.writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    // Preference off (index.ts: `recorder.reset()`), events keep arriving.
    on = false
    const off = recorder.reset()
    await vi.advanceTimersByTimeAsync(1000)
    await off
    for (let i = 2; i < 6; i++) recorder.record(event(i))
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    expect(logger.calls).toEqual([])
    // Back on: the next event resumes the watch of the still hung write.
    on = true
    recorder.record(event(6))
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls).toEqual([['warn', STALLED_MESSAGE, undefined]])
    writes[0]!.resolve()
    await first
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
    const stopping = recorder.stop()
    await vi.advanceTimersByTimeAsync(1000)
    writes[1]?.resolve()
    await stopping
    expect(logger.calls.at(-1)?.[1]).toBe(STATS_MESSAGE)
  })
})
