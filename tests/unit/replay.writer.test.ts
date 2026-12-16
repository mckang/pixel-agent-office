// Recording writer + recorder (replay US-001 AC1–AC5).
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import type { ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecorder,
  createRecordingIo,
  createRecordingWriter,
  DISABLED_MESSAGE,
  DROPPED_MESSAGE,
  FLUSH_BATCH,
  PAUSED_MESSAGE,
  QUEUE_MAX,
  type RecordingIo
} from '../../src/main/replay/writer'
import type { IngestEvent } from '../../src/shared/types'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)

function spyLogger(): Logger & { calls: Array<[string, string, unknown]> } {
  const calls: Array<[string, string, unknown]> = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

const rec = (i: number, t = T0 + i): ReplayRecord => ({ t, k: 'Stop', s: `s-${i}`, p: 'proj' })

const event = (i: number, extra: Partial<IngestEvent> = {}): IngestEvent => ({
  kind: 'PreToolUse',
  name: 'PreToolUse',
  sessionId: `s-${i}`,
  project: 'proj',
  tool: 'Read',
  target: 'secret.txt',
  receivedAt: T0 + i,
  ...extra
})

const never = <T>(): Promise<T> => new Promise<T>(() => {})

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

const lines = (file: string): string[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')

describe('writer: files and permissions (AC1, AC2)', () => {
  it('creates the dir 0700 and the day file 0600, one JSON line per record', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    writer.push(rec(1))
    writer.push(rec(2))
    await writer.flush()
    await writer.close()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const file = join(dir, `${DAY}.ndjson`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(lines(file).map((line) => JSON.parse(line))).toEqual([rec(1), rec(2)])
    expect(writer.stats()).toEqual({ written: 2, dropped: 0, capped: 0 })
  })

  it('tightens an existing loose dir and file and appends after a torn line', async () => {
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    const file = join(dir, `${DAY}.ndjson`)
    writeFileSync(file, '{"t":1,"k":"Stop","s":"old","p":""}\n{"t":2,"k":"St', { mode: 0o644 })
    chmodSync(file, 0o644)
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    writer.push(rec(1))
    await writer.flush()
    await writer.close()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const all = lines(file)
    expect(all[all.length - 1]).toBe(JSON.stringify(rec(1)))
    expect(all[1]).toBe('{"t":2,"k":"St')
  })

  it.each([
    ['a symlinked day file', 'ELOOP'],
    ['a hard-linked day file', 'ENLINK'],
    ['a directory at the day path', 'EISDIR'],
    ['a FIFO at the day path (never blocks)', 'ENXIO']
  ])('refuses %s and turns recording off once', async (label, code) => {
    mkdirSync(dir, { mode: 0o700 })
    const file = join(dir, `${DAY}.ndjson`)
    const victim = join(base, 'victim.txt')
    writeFileSync(victim, 'keep\n')
    if (label.includes('symlink')) symlinkSync(victim, file)
    else if (label.includes('hard')) linkSync(victim, file)
    else if (label.includes('FIFO')) execFileSync('mkfifo', [file])
    else mkdirSync(file)
    const logger = spyLogger()
    const writer = createRecordingWriter({ dir, logger })
    writer.push(rec(1))
    await writer.flush()
    expect(writer.enabled).toBe(false)
    expect(readFileSync(victim, 'utf8')).toBe('keep\n')
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: code }]])
    writer.push(rec(2))
    await writer.flush()
    expect(logger.calls).toHaveLength(1)
  })

  it('refuses a dir or file owned by another uid', async () => {
    const logger = spyLogger()
    const uid = (process.getuid?.() ?? 0) + 1
    const writer = createRecordingWriter({ dir, logger, io: createRecordingIo(uid) })
    writer.push(rec(1))
    await writer.flush()
    expect(writer.enabled).toBe(false)
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'EOWNER' }]])
  })

  it('refuses a symlinked store dir', async () => {
    const real = join(base, 'elsewhere')
    mkdirSync(real)
    symlinkSync(real, dir)
    const logger = spyLogger()
    const writer = createRecordingWriter({ dir, logger })
    writer.push(rec(1))
    await writer.flush()
    expect(writer.enabled).toBe(false)
    expect(readdirSync(real)).toEqual([])
    expect(logger.calls[0]![2]).toEqual({ reason: 'ESYMLINK' })
  })
})

describe('writer: batching and the bounded queue (AC3)', () => {
  it('flushes after 1 s, or at once when 128 records are queued', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const io: RecordingIo = { ensureDir: async () => {}, openDay: vi.fn(never<never>) }
    const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
    writer.push(rec(1))
    vi.advanceTimersByTime(999)
    expect(writer.queued).toBe(1)
    vi.advanceTimersByTime(1)
    expect(writer.queued).toBe(0)

    const writer2 = createRecordingWriter({ dir, logger: spyLogger(), io })
    for (let i = 0; i < FLUSH_BATCH - 1; i++) writer2.push(rec(i))
    vi.advanceTimersByTime(0)
    expect(writer2.queued).toBe(FLUSH_BATCH - 1)
    writer2.push(rec(999))
    // Never inside push itself.
    expect(writer2.queued).toBe(FLUSH_BATCH)
    vi.advanceTimersByTime(0)
    expect(writer2.queued).toBe(0)
  })

  it('bounds the queue at 2048 while the disk hangs, dropping and counting the oldest', async () => {
    const logger = spyLogger()
    const io: RecordingIo = { ensureDir: never, openDay: never }
    const writer = createRecordingWriter({ dir, logger, io })
    for (let i = 0; i < FLUSH_BATCH; i++) writer.push(rec(i))
    await new Promise((resolve) => setTimeout(resolve, 5)) // the first batch is now stuck
    expect(writer.queued).toBe(0)
    for (let i = 0; i < 3000; i++) writer.push(rec(1000 + i))
    expect(writer.queued).toBe(QUEUE_MAX)
    expect(writer.stats().dropped).toBe(3000 - QUEUE_MAX)
    await writer.close(20)
    // maintenance US-008: one overflow warn at the first drop, the count in the quit stats.
    expect(logger.calls.filter(([, m]) => m === DROPPED_MESSAGE)).toEqual([
      ['warn', DROPPED_MESSAGE, undefined]
    ])
    expect(logger.calls).toContainEqual([
      'info',
      'recording stats',
      { written: 0, dropped: 3000 - QUEUE_MAX, capped: 0 }
    ])
  })
})

describe('writer: after close', () => {
  it('ignores push() after close(): nothing queued, no timer armed, nothing written', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger(), flushMs: 10 })
    writer.push(rec(1))
    await writer.close()
    const file = join(dir, `${DAY}.ndjson`)
    expect(lines(file)).toHaveLength(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    writer.push(rec(2))
    for (let i = 0; i < FLUSH_BATCH; i++) writer.push(rec(10 + i))
    expect(writer.queued).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    await writer.flush()
    expect(lines(file)).toHaveLength(1)
  })

  it('a disable that lands while the dir check is pending opens and writes nothing', async () => {
    let resolveDir: (() => void) | undefined
    const openDay = vi.fn()
    const io: RecordingIo = {
      ensureDir: () =>
        new Promise<void>((resolve) => {
          resolveDir = resolve
        }),
      openDay
    }
    const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
    writer.push(rec(1))
    const flushing = writer.flush()
    await vi.waitFor(() => expect(resolveDir).toBeDefined())
    writer.disable('EIO')
    resolveDir!()
    await flushing
    expect(openDay).not.toHaveBeenCalled()
  })
})

describe('writer: fail-off (AC5)', () => {
  it('a write error turns recording off for the run with one fixed warn (no path, no data)', async () => {
    const logger = spyLogger()
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: async () => ({
        size: 0,
        write: async () => {
          throw Object.assign(new Error(`ENOSPC: no space, write '${dir}/x'`), { code: 'ENOSPC' })
        },
        close: async () => {}
      })
    }
    const writer = createRecordingWriter({ dir, logger, io })
    writer.push(rec(1))
    await writer.flush()
    writer.push(rec(2))
    await writer.flush()
    expect(writer.enabled).toBe(false)
    expect(writer.queued).toBe(0)
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'ENOSPC' }]])
    expect(JSON.stringify(logger.calls)).not.toContain(dir)
  })

  it('maps non-errno errors to a fixed reason', async () => {
    const logger = spyLogger()
    const io: RecordingIo = {
      ensureDir: async () => {
        throw new Error(`weird thing at ${dir}`)
      },
      openDay: never
    }
    const writer = createRecordingWriter({ dir, logger, io })
    writer.push(rec(1))
    await writer.flush()
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'ERROR' }]])
  })
})

describe('writer: daily cap and midnight (AC4)', () => {
  it('pauses a day at its cap with one warn and resumes on the next day', async () => {
    const logger = spyLogger()
    const writer = createRecordingWriter({ dir, logger, dayCapBytes: 200 })
    const day2 = localDay(T0 + 24 * 3600_000)
    for (let i = 0; i < 10; i++) writer.push(rec(i))
    await writer.flush()
    for (let i = 10; i < 15; i++) writer.push(rec(i))
    await writer.flush()
    writer.push(rec(20, T0 + 24 * 3600_000))
    await writer.flush()
    await writer.close()
    const first = readFileSync(join(dir, `${DAY}.ndjson`))
    expect(first.length).toBeLessThanOrEqual(200)
    expect(lines(join(dir, `${day2}.ndjson`))).toHaveLength(1)
    expect(logger.calls.filter(([, message]) => message === PAUSED_MESSAGE)).toHaveLength(1)
    expect(writer.enabled).toBe(true)
    const stats = writer.stats()
    expect(stats.written + stats.capped).toBe(16)
    expect(stats.capped).toBeGreaterThan(0)
  })

  it('splits one batch across midnight into both day files', async () => {
    const midnight = new Date(2026, 11, 15, 0, 0, 0).getTime()
    const writer = createRecordingWriter({ dir, logger: spyLogger() })
    writer.push(rec(1, midnight - 1))
    writer.push(rec(2, midnight))
    await writer.flush()
    await writer.close()
    expect(lines(join(dir, `${localDay(midnight - 1)}.ndjson`))).toHaveLength(1)
    expect(lines(join(dir, `${localDay(midnight)}.ndjson`))).toHaveLength(1)
  })
})

describe('recorder', () => {
  it('records allow-listed fields of accepted events and nothing when disabled', async () => {
    let on = true
    const recorder = createRecorder({ dir, logger: spyLogger(), enabled: () => on })
    recorder.record(event(1))
    on = false
    recorder.record(event(2))
    recorder.record({ ...event(3), kind: 'unknown' })
    expect(recorder.writer.queued).toBe(1)
    await recorder.stop()
    const text = readFileSync(join(dir, `${DAY}.ndjson`), 'utf8')
    expect(JSON.parse(text)).toEqual({
      t: T0 + 1,
      k: 'PreToolUse',
      s: 's-1',
      p: 'proj',
      tool: 'Read'
    })
    expect(text).not.toContain('secret')
  })

  it('a fake clock offset shifts the day key', async () => {
    const offset = 3 * 24 * 3600_000
    const recorder = createRecorder({ dir, logger: spyLogger(), clockOffsetMs: offset })
    recorder.record(event(1))
    await recorder.stop()
    expect(readdirSync(dir)).toEqual([`${localDay(T0 + 1 + offset)}.ndjson`])
  })

  it('retention failure turns recording off', async () => {
    mkdirSync(dir, { mode: 0o700 })
    const logger = spyLogger()
    // A file in the dir that looks old but cannot be unlinked: make the dir read-only.
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    chmodSync(dir, 0o500)
    try {
      const recorder = createRecorder({ dir, logger })
      await recorder.prune()
      expect(recorder.writer.enabled).toBe(false)
      expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'EACCES' }]])
      recorder.record(event(1))
      expect(recorder.writer.queued).toBe(0)
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('RP-US001-L1: a symlinked store dir turns recording off at start; nothing outside is deleted', async () => {
    const real = join(base, 'elsewhere')
    mkdirSync(real)
    writeFileSync(join(real, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    symlinkSync(real, dir)
    const logger = spyLogger()
    const recorder = createRecorder({ dir, logger })
    recorder.start()
    await vi.waitFor(() => expect(recorder.writer.enabled).toBe(false))
    expect(logger.calls).toEqual([['warn', DISABLED_MESSAGE, { reason: 'ESYMLINK' }]])
    expect(readdirSync(real)).toEqual(['2000-01-01.ndjson'])
    await recorder.stop()
  })

  it('start() prunes old files right away', async () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, '2000-01-01.ndjson'), 'x\n', { mode: 0o600 })
    const recorder = createRecorder({ dir, logger: spyLogger() })
    recorder.start()
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]))
    await recorder.stop()
  })
})
