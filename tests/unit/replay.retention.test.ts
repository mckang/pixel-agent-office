// Recording retention + bounded reader (replay US-001 AC4, AC5).
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readDays } from '../../src/main/replay/read'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import {
  checkStoreDir,
  DAY_FILE_PATTERN,
  daysSpanning,
  listDayFiles,
  localDay,
  pruneRecordings
} from '../../src/main/replay/retention'

const DAY_MS = 24 * 3600_000
const NOW = new Date(2026, 11, 14, 9, 30).getTime()

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixel-retention-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const put = (name: string, content: string | number = 'x\n'): void =>
  writeFileSync(
    join(dir, name),
    typeof content === 'number' ? Buffer.alloc(content, 0x61) : content,
    { mode: 0o600 }
  )

const dayAgo = (n: number): string => localDay(NOW - n * DAY_MS)

describe('retention', () => {
  it('deletes day files older than 7 days at start', async () => {
    for (const n of [0, 1, 6, 7, 8, 30]) put(`${dayAgo(n)}.ndjson`)
    const result = await pruneRecordings(dir, { now: NOW })
    expect(result).toEqual({ deleted: 2 })
    expect(readdirSync(dir).sort()).toEqual([7, 6, 1, 0].map((n) => `${dayAgo(n)}.ndjson`))
  })

  it('only ever touches names matching the strict pattern', async () => {
    const others = [
      '2000-01-01.ndjson.bak',
      '2000-1-01.ndjson',
      'x2000-01-01.ndjson',
      '2000-01-01.json',
      'notes.txt',
      '.2000-01-01.ndjson'
    ]
    for (const name of others) put(name)
    mkdirSync(join(dir, '2000-01-02.ndjson'))
    symlinkSync(join(dir, 'notes.txt'), join(dir, '2000-01-03.ndjson'))
    expect(DAY_FILE_PATTERN.test('2000-01-01.ndjson')).toBe(true)
    const result = await pruneRecordings(dir, { now: NOW })
    expect(result).toEqual({ deleted: 0 })
    expect(readdirSync(dir).sort()).toEqual(
      [...others, '2000-01-02.ndjson', '2000-01-03.ndjson'].sort()
    )
  })

  it('deletes the oldest files first while over the total cap, never the protected day', async () => {
    put(`${dayAgo(3)}.ndjson`, 400)
    put(`${dayAgo(2)}.ndjson`, 400)
    put(`${dayAgo(1)}.ndjson`, 400)
    put(`${dayAgo(0)}.ndjson`, 400)
    const result = await pruneRecordings(dir, {
      now: NOW,
      totalCapBytes: 900,
      protectDay: dayAgo(0)
    })
    expect(result).toEqual({ deleted: 2 })
    expect(readdirSync(dir).sort()).toEqual([`${dayAgo(1)}.ndjson`, `${dayAgo(0)}.ndjson`])
  })

  it('refuses a store dir of another uid (nothing deleted) and reports a missing dir as empty', async () => {
    put(`${dayAgo(30)}.ndjson`)
    const uid = (process.getuid?.() ?? 0) + 1
    expect(await listDayFiles(dir, uid)).toEqual({ files: [], error: 'EOWNER' })
    expect(await pruneRecordings(dir, { now: NOW, uid })).toEqual({ deleted: 0, error: 'EOWNER' })
    expect(readdirSync(dir)).toEqual([`${dayAgo(30)}.ndjson`])
    expect(await listDayFiles(join(dir, 'nope'))).toEqual({ files: [] })
  })

  it('RP-US001-L1: a symlinked store dir is refused; nothing outside it is deleted', async () => {
    const target = join(dir, 'elsewhere')
    mkdirSync(target)
    for (const n of [0, 8, 30]) writeFileSync(join(target, `${dayAgo(n)}.ndjson`), 'x\n')
    const link = join(dir, 'recordings')
    symlinkSync(target, link)
    expect(await checkStoreDir(link)).toBe('ESYMLINK')
    expect(await listDayFiles(link)).toEqual({ files: [], error: 'ESYMLINK' })
    expect(await pruneRecordings(link, { now: NOW, totalCapBytes: 0 })).toEqual({
      deleted: 0,
      error: 'ESYMLINK'
    })
    expect(readdirSync(target).sort()).toEqual([30, 8, 0].map((n) => `${dayAgo(n)}.ndjson`))
  })

  it('refuses a store path that is not a dir', async () => {
    put('file')
    expect(await checkStoreDir(join(dir, 'file'))).toBe('ENOTDIR')
    expect(await pruneRecordings(join(dir, 'file'), { now: NOW })).toEqual({
      deleted: 0,
      error: 'ENOTDIR'
    })
    expect(await checkStoreDir(dir)).toBeUndefined()
    expect(await checkStoreDir(join(dir, 'nope'))).toBe('ENOENT')
  })

  it('daysSpanning walks local days inclusive', () => {
    const midnight = new Date(2026, 11, 15).getTime()
    expect(daysSpanning(midnight - 10, midnight + 10)).toEqual(['2026-12-14', '2026-12-15'])
    expect(daysSpanning(midnight, midnight)).toEqual(['2026-12-15'])
    expect(daysSpanning(midnight + 10, midnight)).toEqual([])
    expect(daysSpanning(new Date(2026, 11, 30).getTime(), new Date(2027, 0, 2).getTime())).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02'
    ])
  })
})

const r = (t: number, s = 'sess'): ReplayRecord => ({
  t,
  k: 'PreToolUse',
  s,
  p: 'proj',
  tool: 'Read'
})

describe('readDays', () => {
  it('reads a session across midnight in order', async () => {
    const midnight = new Date(2026, 11, 15).getTime()
    put(
      `${localDay(midnight - 1)}.ndjson`,
      encodeRecord(r(midnight - 2)) + encodeRecord(r(midnight - 1))
    )
    put(`${localDay(midnight)}.ndjson`, encodeRecord(r(midnight + 1)))
    const seen: Array<[number, string]> = []
    const summary = await readDays(dir, daysSpanning(midnight - 2, midnight + 1), {
      onRecord: (record, day) => {
        seen.push([record.t, day])
      }
    })
    expect(seen).toEqual([
      [midnight - 2, '2026-12-14'],
      [midnight - 1, '2026-12-14'],
      [midnight + 1, '2026-12-15']
    ])
    expect(summary).toEqual({ files: 2, records: 3, skipped: 0, refused: 0 })
  })

  it('skips torn, corrupt and oversize (> 2 KiB) lines and blank lines', async () => {
    const oversize = `{"t":1,"k":"Stop","s":"a","p":"${'y'.repeat(70_000)}"}\n`
    put(
      `${dayAgo(0)}.ndjson`,
      encodeRecord(r(1)) +
        '\n' +
        'not json\n' +
        oversize +
        `{"t":1,"k":"Stop","s":"a","p":"${'z'.repeat(2100)}"}\n` +
        encodeRecord(r(2)) +
        '{"t":3,"k":"PreTo'
    )
    const seen: number[] = []
    const summary = await readDays(dir, [dayAgo(0)], {
      onRecord: (record) => void seen.push(record.t)
    })
    expect(seen).toEqual([1, 2])
    expect(summary).toEqual({ files: 1, records: 2, skipped: 4, refused: 0 })
  })

  it('refuses symlinks, hard links and files over the size bound; skips missing days', async () => {
    const target = join(dir, 'other.txt')
    writeFileSync(target, encodeRecord(r(1)))
    symlinkSync(target, join(dir, `${dayAgo(1)}.ndjson`))
    linkSync(target, join(dir, `${dayAgo(2)}.ndjson`))
    put(`${dayAgo(3)}.ndjson`, encodeRecord(r(1)) + encodeRecord(r(2)))
    const seen: number[] = []
    const summary = await readDays(dir, [dayAgo(1), dayAgo(2), dayAgo(3), dayAgo(4)], {
      maxFileBytes: 64,
      onRecord: (record) => void seen.push(record.t)
    })
    expect(seen).toEqual([])
    expect(summary).toEqual({ files: 0, records: 0, skipped: 0, refused: 3 })
  })

  it('RP-US001-L1: reads nothing through a symlinked or foreign store dir; missing dir is empty', async () => {
    const target = join(dir, 'elsewhere')
    mkdirSync(target)
    writeFileSync(join(target, `${dayAgo(0)}.ndjson`), encodeRecord(r(1)))
    const link = join(dir, 'recordings')
    symlinkSync(target, link)
    const seen: number[] = []
    const onRecord = (record: ReplayRecord): void => void seen.push(record.t)
    const empty = { files: 0, records: 0, skipped: 0, refused: 0 }
    await expect(readDays(link, [dayAgo(0)], { onRecord })).resolves.toEqual({
      ...empty,
      error: 'ESYMLINK'
    })
    const foreign = (process.getuid?.() ?? 0) + 1
    await expect(readDays(target, [dayAgo(0)], { onRecord, uid: foreign })).resolves.toEqual({
      ...empty,
      error: 'EOWNER'
    })
    await expect(readDays(join(dir, 'nope'), [dayAgo(0)], { onRecord })).resolves.toEqual(empty)
    expect(seen).toEqual([])
    // The real dir itself still reads.
    await readDays(target, [dayAgo(0)], { onRecord })
    expect(seen).toEqual([1])
  })

  it('stops when the callback returns false and never opens non-day names', async () => {
    put(`${dayAgo(0)}.ndjson`, encodeRecord(r(1)) + encodeRecord(r(2)) + encodeRecord(r(3)))
    put(`${dayAgo(1)}.ndjson`, encodeRecord(r(4)))
    const seen: number[] = []
    await readDays(dir, ['../etc/passwd', dayAgo(0), dayAgo(1)], {
      onRecord: (record) => {
        seen.push(record.t)
        return seen.length < 2
      }
    })
    expect(seen).toEqual([1, 2])
  })

  it('reads lines that straddle the 64 KiB chunk boundary', async () => {
    let text = ''
    let n = 0
    while (text.length < 200 * 1024) text += encodeRecord(r(++n))
    put(`${dayAgo(0)}.ndjson`, text)
    let count = 0
    const summary = await readDays(dir, [dayAgo(0)], { onRecord: () => void count++ })
    expect(count).toBe(n)
    expect(summary.skipped).toBe(0)
  })
})
