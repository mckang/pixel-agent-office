// QA perf (replay US-002 AC3): the FIRST cold listing (not best of two) and a store with many
// sessions (the index's trim path), plus the full listing step the IPC runs (handles + display
// sanitising). The 500 ms budget is only enforced with PIXEL_OFFICE_STRICT_PERF=1 and this file
// run alone; otherwise loose bounds (the suite runs files in parallel).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecordingsListing,
  createSessionIndex,
  INDEX_MAX_SESSIONS
} from '../../src/main/replay/sessionIndex'
import type { RecordingsListResult } from '../../src/shared/types'

const STRICT = process.env['PIXEL_OFFICE_STRICT_PERF'] === '1'
const SESSIONS_PER_DAY = 500
const stores: string[] = []

/** A ~63 MiB / 7-day store: 3500 sessions, `projects` distinct project names interleaved. */
function buildStore(projects: number): { dir: string; records: number } {
  const dir = join(mkdtempSync(join(tmpdir(), 'pixel-qa-perf-')), 'recordings')
  stores.push(dir)
  let records = 0
  mkdirSync(dir, { mode: 0o700 })
  const start = new Date(2026, 11, 7, 9).getTime()
  const perDay = Math.floor((63 * 1024 * 1024) / 7)
  for (let d = 0; d < 7; d++) {
    const t0 = start + d * 86_400_000
    const lines: string[] = []
    let size = 0
    let i = 0
    while (size < perDay) {
      // Many sessions (3500 in 7 days > INDEX_MAX_SESSIONS) with many distinct projects, so the
      // project memo is churned and the index trims while building.
      const s = `0b7e2f6c-1d2a-4c3e-9f00-${String(d * SESSIONS_PER_DAY + (i % SESSIONS_PER_DAY)).padStart(12, '0')}`
      const record: ReplayRecord = {
        t: t0 + i * 20,
        k: i % 50 === 0 ? 'Notification' : i % 2 === 0 ? 'PreToolUse' : 'PostToolUse',
        s,
        p: `some-longer-project-name-${i % projects}`,
        ...(i % 3 === 0 && { a: `agent-${i % 9}`, at: 'general-purpose' }),
        tool: i % 5 === 0 ? 'mcp__server__a_long_tool_name' : 'Read',
        u: `toolu_01ABCDEFGHIJKLMNOP${i}`,
        ...(i % 50 === 0 && { n: 'permission_prompt' }),
        pm: 'acceptEdits'
      }
      const line = encodeRecord(record)
      lines.push(line)
      size += line.length
      i++
    }
    writeFileSync(join(dir, `${localDay(t0)}.ndjson`), lines.join(''), { mode: 0o600 })
    records += i
  }
  return { dir, records }
}

afterAll(() => {
  for (const dir of stores) rmSync(join(dir, '..'), { recursive: true, force: true })
})

interface ColdResult {
  result: RecordingsListResult
  cold: number
  warm: number
  maxGap: number
}

async function coldList(dir: string, records: number, label: string): Promise<ColdResult> {
  const index = createSessionIndex({ dir, isLive: () => false })
  const listing = createRecordingsListing({ index, recording: () => true })
  let last = performance.now()
  let maxGap = 0
  const timer = setInterval(() => {
    const now = performance.now()
    maxGap = Math.max(maxGap, now - last)
    last = now
  }, 1)
  const started = performance.now()
  const result = await listing.list()
  const cold = performance.now() - started
  clearInterval(timer)
  const warmStart = performance.now()
  await listing.list()
  const warm = performance.now() - warmStart
  console.info(
    `QA cold list (${label}): ${records} records, total ${result.total}, rows ` +
      `${result.rows.length}, cold ${cold.toFixed(0)} ms, warm ${warm.toFixed(1)} ms, max loop ` +
      `gap ${maxGap.toFixed(1)} ms`
  )
  return { result, cold, warm, maxGap }
}

describe('QA session index perf (AC3)', () => {
  it('first cold listing (IPC step incl. handles): 63 MiB, 3500 sessions, 20 projects', async () => {
    const { dir, records } = buildStore(20)
    const { result, cold, warm, maxGap } = await coldList(dir, records, '20 projects')
    expect(result.rows).toHaveLength(200)
    // Trimmed to the cap (+ slack) but never below it.
    expect(result.total).toBeGreaterThanOrEqual(INDEX_MAX_SESSIONS)
    expect(result.total).toBeLessThanOrEqual(Math.ceil(INDEX_MAX_SESSIONS * 1.2))
    expect(cold).toBeLessThan(STRICT ? 500 : 5_000)
    expect(warm).toBeLessThan(STRICT ? 50 : 500)
    expect(maxGap).toBeLessThan(STRICT ? 50 : 500)
  }, 60_000)

  // QA-US002-m1 (fixed in US-002 T2): the project memo used to hold 256 entries and was cleared
  // when full, so > 256 interleaved project names defeated it (~800 ms). It now keeps 1024 and
  // drops the oldest entry only.
  it('QA-US002-m1: 300 interleaved projects still within 500 ms (memo thrash)', async () => {
    const { dir, records } = buildStore(300)
    const { cold } = await coldList(dir, records, '300 projects')
    expect(cold).toBeLessThan(STRICT ? 500 : 5_000)
  }, 60_000)
})
