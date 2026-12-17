// maintenance US-010 / T3 (US-008 re-verify r1-m1, AC6): Delete All calls the writer's reset()
// with recording still on. The flush it abandons still blocks new flushes, so it stays
// stall-watched (`reset(…, { keepStallWatch: true })`); turning the preference off (plain reset)
// still stops the watch (US-008 T2 m1).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
