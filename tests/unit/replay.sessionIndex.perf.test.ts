// Perf (replay US-002 AC3): the History list from a cold index over a full store (~64 MiB of
// records in 7 day files) stays within the 500 ms budget and never blocks the event loop long.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import { createSessionIndex } from '../../src/main/replay/sessionIndex'

const KINDS: ReplayRecord['k'][] = ['PreToolUse', 'PostToolUse', 'PreToolUse', 'PostToolUse']
let dir: string
let bytes = 0
let records = 0

beforeAll(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'pixel-index-perf-')), 'recordings')
  mkdirSync(dir, { mode: 0o700 })
  const start = new Date(2026, 11, 7, 9).getTime()
  const perDay = Math.floor((63 * 1024 * 1024) / 7)
  for (let d = 0; d < 7; d++) {
    const t0 = start + d * 86_400_000
    const lines: string[] = []
    let size = 0
    let i = 0
    while (size < perDay) {
      // ~40 sessions a day, a few subagents each, realistic ids and tool names.
      const s = `sess-${d}-${i % 40}-0b7e2f6c-1d2a-4c3e-9f00-${String(i % 40).padStart(12, '0')}`
      const record: ReplayRecord = {
        t: t0 + i * 20,
        k: i % 97 === 0 ? 'Notification' : KINDS[i % 4]!,
        s,
        p: `project-${i % 7}`,
        ...(i % 3 === 0 && { a: `agent-${i % 5}`, at: 'general-purpose' }),
        tool: 'Bash',
        u: `toolu_01ABCDEFGHIJ${i}`,
        ...(i % 97 === 0 && { n: 'permission_prompt' }),
        pm: 'default'
      }
      const line = encodeRecord(record)
      lines.push(line)
      size += line.length
      i++
    }
    writeFileSync(join(dir, `${localDay(t0)}.ndjson`), lines.join(''), { mode: 0o600 })
    bytes += size
    records += i
  }
})

afterAll(() => rmSync(join(dir, '..'), { recursive: true, force: true }))

/** A raw pass over the same files (read + split + JSON.parse): the floor any reader pays. */
function rawPassMs(): number {
  const started = performance.now()
  for (const name of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (line !== '') JSON.parse(line)
    }
  }
  return performance.now() - started
}

// The 500 ms budget is a wall-clock number for an idle machine. Other test files run in
// parallel with this one and stretch every timing, so the always-on checks are relative (the
// index build against a raw JSON pass measured right next to it) plus a loose absolute bound;
// `PIXEL_OFFICE_STRICT_PERF=1` (run this file alone) enforces the budget itself.
const STRICT = process.env['PIXEL_OFFICE_STRICT_PERF'] === '1'

describe('session index perf (AC3)', () => {
  it('lists a cold ~64 MiB store within budget without blocking the loop for long', async () => {
    const raw = Math.min(rawPassMs(), rawPassMs())
    let best = Infinity
    let maxGap = 0
    let total = 0
    let shown = 0
    // Best of two cold builds (a fresh index each time).
    for (let run = 0; run < 2; run++) {
      const index = createSessionIndex({ dir, isLive: () => false })
      let last = performance.now()
      const timer = setInterval(() => {
        const now = performance.now()
        maxGap = Math.max(maxGap, now - last)
        last = now
      }, 1)
      const started = performance.now()
      const listing = await index.list()
      best = Math.min(best, performance.now() - started)
      clearInterval(timer)
      total = listing.total
      shown = listing.sessions.length
      if (run === 1) {
        // A warm listing (index built) is far cheaper.
        const warm = performance.now()
        await index.list()
        expect(performance.now() - warm).toBeLessThan(50)
      }
    }
    console.info(
      `index build: ${(bytes / 1048576).toFixed(1)} MiB, ${records} records, ${total} ` +
        `sessions, best ${best.toFixed(0)} ms (raw JSON pass ${raw.toFixed(0)} ms), ` +
        `max loop gap ${maxGap.toFixed(1)} ms`
    )
    expect(total).toBe(7 * 40)
    expect(shown).toBe(200)
    expect(best).toBeLessThan(Math.max(5 * raw, 500))
    expect(best).toBeLessThan(STRICT ? 500 : 3_000)
    expect(maxGap).toBeLessThan(STRICT ? 50 : 250)
  }, 60_000)
})
