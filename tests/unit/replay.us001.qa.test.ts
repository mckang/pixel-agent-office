// QA (replay US-001): edge cases beyond the SDE tests — flush on quit, midnight rollover across
// flushes, day cap carried over from an earlier run, today's file protected by the recorder's
// own prune, retention timer lifecycle, fail-off once across sources, torn tail round-trip.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { readDays } from '../../src/main/replay/read'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecorder,
  createRecordingWriter,
  DISABLED_MESSAGE,
  DROPPED_MESSAGE,
  PAUSED_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'
import type { IngestEvent } from '../../src/shared/types'

const DAY_MS = 24 * 3600_000
const T0 = new Date(2026, 11, 14, 23, 59, 59, 500).getTime()

function spyLogger(): Logger & { calls: Array<[string, string, unknown]> } {
  const calls: Array<[string, string, unknown]> = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

const rec = (i: number, t = T0): ReplayRecord => ({ t, k: 'Stop', s: `s-${i}`, p: 'proj' })

const event = (i: number, receivedAt = Date.now()): IngestEvent => ({
  kind: 'PreToolUse',
  name: 'PreToolUse',
  sessionId: `s-${i}`,
  project: 'proj',
  tool: 'Read',
  receivedAt
})

const lines = (file: string): string[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-qa-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

describe('flush on quit', () => {
  it('records pushed in the last second (no flush yet) are on disk after close()', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    for (let i = 0; i < 5; i++) writer.push(rec(i))
    expect(writer.queued).toBe(5)
    await writer.close()
    expect(lines(join(dir, `${localDay(T0)}.ndjson`))).toHaveLength(5)
  })

  it('records pushed while a flush is in flight are written by close()', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    for (let i = 0; i < 3; i++) writer.push(rec(i))
    const inflight = writer.flush()
    for (let i = 3; i < 7; i++) writer.push(rec(i))
    await writer.close()
    await inflight
    expect(lines(join(dir, `${localDay(T0)}.ndjson`))).toHaveLength(7)
  })

  it('recorder.stop() writes queued records and no info line when nothing was dropped', async () => {
    const logger = spyLogger()
    const recorder = createRecorder({ dir, logger })
    recorder.record(event(1))
    recorder.record(event(2))
    await recorder.stop()
    const names = readdirSync(dir)
    expect(names).toHaveLength(1)
    expect(lines(join(dir, names[0]!))).toHaveLength(2)
    expect(logger.calls.filter(([, m]) => m === DROPPED_MESSAGE)).toEqual([])
  })
})

describe('midnight rollover across flushes', () => {
  it('switches to the next day file and closes the old handle; a late record goes to its own day', async () => {
    const day1 = localDay(T0)
    const day2 = localDay(T0 + 1000)
    expect(day1).not.toBe(day2)
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    writer.push(rec(1, T0))
    await writer.flush()
    expect(writer.currentDay).toBe(day1)
    writer.push(rec(2, T0 + 1000))
    await writer.flush()
    expect(writer.currentDay).toBe(day2)
    // Clock stepped back (or a late arrival): the record keeps its own day.
    writer.push(rec(3, T0 - 10))
    await writer.flush()
    await writer.close()
    expect(lines(join(dir, `${day1}.ndjson`)).map((l) => JSON.parse(l).s)).toEqual(['s-1', 's-3'])
    expect(lines(join(dir, `${day2}.ndjson`)).map((l) => JSON.parse(l).s)).toEqual(['s-2'])
  })
})

describe('daily cap', () => {
  it('a day file already at the cap from an earlier run pauses at once (one warn) and the next day resumes', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const day1 = localDay(T0)
    const day2 = localDay(T0 + DAY_MS)
    writeFileSync(join(dir, `${day1}.ndjson`), `${encodeRecord(rec(0))}`.repeat(5), {
      mode: 0o600
    })
    const before = readFileSync(join(dir, `${day1}.ndjson`)).length
    const logger = spyLogger()
    const writer = createRecordingWriter({ dir, logger, dayCapBytes: before + 10 })
    writer.push(rec(1))
    writer.push(rec(2))
    await writer.flush()
    writer.push(rec(3))
    await writer.flush()
    expect(readFileSync(join(dir, `${day1}.ndjson`)).length).toBe(before)
    expect(writer.pausedDay).toBe(day1)
    writer.push(rec(4, T0 + DAY_MS))
    await writer.flush()
    await writer.close()
    expect(lines(join(dir, `${day2}.ndjson`))).toHaveLength(1)
    expect(logger.calls.filter(([, m]) => m === PAUSED_MESSAGE)).toHaveLength(1)
    expect(writer.stats()).toMatchObject({ written: 1, capped: 3 })
    expect(writer.enabled).toBe(true)
  })
})

describe('total cap via the recorder', () => {
  it("never deletes today's file, even before the writer opened it, when today alone is over the cap", async () => {
    mkdirSync(dir, { mode: 0o700 })
    const today = localDay(Date.now())
    const yesterday = localDay(Date.now() - DAY_MS)
    writeFileSync(join(dir, `${yesterday}.ndjson`), Buffer.alloc(400, 0x61), { mode: 0o600 })
    writeFileSync(join(dir, `${today}.ndjson`), Buffer.alloc(600, 0x61), { mode: 0o600 })
    const recorder = createRecorder({ dir, logger: spyLogger(), totalCapBytes: 500 })
    await recorder.prune()
    expect(readdirSync(dir)).toEqual([`${today}.ndjson`])
    expect(recorder.writer.enabled).toBe(true)
    await recorder.stop()
  })

  it('protects the day the writer has open', async () => {
    const recorder = createRecorder({ dir, logger: spyLogger(), totalCapBytes: 300 })
    for (let i = 0; i < 10; i++) recorder.record(event(i))
    await recorder.writer.flush()
    const open = recorder.writer.currentDay!
    expect(readFileSync(join(dir, `${open}.ndjson`)).length).toBeGreaterThan(300)
    await recorder.prune()
    expect(readdirSync(dir)).toEqual([`${open}.ndjson`])
    await recorder.stop()
  })
})

describe('retention timer lifecycle', () => {
  it('prunes again on the interval while running', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const recorder = createRecorder({ dir, logger: spyLogger(), retentionIntervalMs: 20 })
    recorder.start()
    await new Promise((r) => setTimeout(r, 30))
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]), { timeout: 500 })
    await recorder.stop()
  })

  it('stop() clears the interval: nothing is pruned after quit', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const recorder = createRecorder({ dir, logger: spyLogger(), retentionIntervalMs: 20 })
    recorder.start()
    await new Promise((r) => setTimeout(r, 10))
    await recorder.stop()
    expect(clear).toHaveBeenCalled()
    clear.mockRestore()
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    await new Promise((r) => setTimeout(r, 80))
    expect(readdirSync(dir)).toEqual(['2000-01-01.ndjson'])
  })

  it('fail-off also clears the interval', async () => {
    const io: RecordingIo = {
      ensureDir: async () => {
        throw Object.assign(new Error('x'), { code: 'EIO' })
      },
      openDay: () => new Promise(() => {})
    }
    mkdirSync(dir, { mode: 0o700 })
    const recorder = createRecorder({ dir, logger: spyLogger(), io, retentionIntervalMs: 20 })
    recorder.start()
    recorder.record(event(1))
    await recorder.writer.flush()
    expect(recorder.writer.enabled).toBe(false)
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    await new Promise((r) => setTimeout(r, 80))
    expect(readdirSync(dir)).toEqual(['2000-01-01.ndjson'])
    await recorder.stop()
  })
})

describe('fail-off once', () => {
  it('a write error followed by a retention error logs exactly one warn line', async () => {
    const logger = spyLogger()
    const io: RecordingIo = {
      ensureDir: async () => {
        throw Object.assign(new Error(`ENOSPC ${dir}`), { code: 'ENOSPC' })
      },
      openDay: () => new Promise(() => {})
    }
    const recorder = createRecorder({ dir, logger, io })
    recorder.record(event(1))
    await recorder.writer.flush()
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    await recorder.prune() // no-op once off
    recorder.writer.disable('EIO')
    await recorder.stop()
    // Plus the quit-time stats line (maintenance US-008).
    expect(logger.calls).toEqual([
      ['warn', DISABLED_MESSAGE, { reason: 'ENOSPC' }],
      ['info', 'recording stats', { written: 0, dropped: 0, capped: 0 }]
    ])
    expect(readdirSync(dir)).toEqual(['2000-01-01.ndjson'])
  })

  // QA-R1 (fixed): writeBatch re-checks `enabled` after the open, drops the batch and closes the
  // new handle.
  it('QA-R1: a disable that lands while the first open is pending writes nothing after it', async () => {
    let resolveOpen: ((h: DayHandle) => void) | undefined
    const writes: Buffer[] = []
    let closed = 0
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: () =>
        new Promise<DayHandle>((resolve) => {
          resolveOpen = resolve
        })
    }
    const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
    writer.push(rec(1))
    const flushing = writer.flush()
    await vi.waitFor(() => expect(resolveOpen).toBeDefined())
    writer.disable('EIO') // e.g. retention failed concurrently
    resolveOpen!({
      size: 0,
      write: async (data) => {
        writes.push(data)
      },
      close: async () => {
        closed++
      }
    })
    await flushing
    await writer.close()
    expect(writes).toEqual([])
    expect(closed).toBe(1)
  })
})

describe('torn tail round trip', () => {
  it('a crash-torn last line is skipped on read; records before and after it are kept', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const day = localDay(T0)
    writeFileSync(join(dir, `${day}.ndjson`), `${encodeRecord(rec(1))}{"t":2,"k":"Sto`, {
      mode: 0o600
    })
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    writer.push(rec(2))
    await writer.close()
    const seen: string[] = []
    const summary = await readDays(dir, [day], {
      onRecord: (r) => {
        seen.push(r.s)
      }
    })
    expect(seen).toEqual(['s-1', 's-2'])
    expect(summary).toMatchObject({ records: 2, skipped: 1, refused: 0 })
  })
})
