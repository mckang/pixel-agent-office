// QA (replay US-002): independent checks of the session index beyond the SDE's tests.
// - Merge correctness with a REAL writer appending while a build streams the files (no synthetic
//   offsets): the built index must equal a fresh rebuild from disk (no lost / doubled records).
// - Row state after an app restart (live store empty): never "live"; recent ones read "quiet".
// - A refused day file (hard link / foreign owner) only drops its own rows, never the list.
// - Approval waits: only Notification permission_prompt (main or subagent), never other types.
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecordingsListing,
  createSessionIndex,
  QUIET_AFTER_MS,
  type SessionSummary
} from '../../src/main/replay/sessionIndex'
import { createRecordingWriter } from '../../src/main/replay/writer'

const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
const MIN = 60_000
const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)
const PREV = localDay(T0 - 86_400_000)
const PREV2 = localDay(T0 - 2 * 86_400_000)

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-qa-index-'))
  dir = join(base, 'recordings')
  mkdirSync(dir, { mode: 0o700 })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

const rec = (
  s: string,
  t: number,
  k: ReplayRecord['k'],
  extra: Partial<ReplayRecord> = {}
): ReplayRecord => ({ t, k, s, p: 'alpha', ...extra })

function writeDay(day: string, records: ReplayRecord[], extra = ''): void {
  writeFileSync(join(dir, `${day}.ndjson`), records.map(encodeRecord).join('') + extra, {
    mode: 0o600
  })
}

/** Comparable shape of a listing (everything but the live/quiet clock-dependent flags). */
const shape = (sessions: SessionSummary[]): unknown =>
  sessions
    .map((s) => ({
      id: s.sessionId,
      first: s.first,
      last: s.last,
      events: s.events,
      waits: s.waits,
      agents: s.agents,
      ended: s.ended,
      days: s.days
    }))
    .sort((x, y) => (x.id < y.id ? -1 : 1))

describe('QA merge: real writer appending while the index builds', () => {
  for (const torn of [false, true]) {
    it(`index after a concurrent build equals a fresh rebuild (torn tail before: ${torn})`, async () => {
      // Big enough that the build spans many chunks and yields between files.
      for (const [d, day] of [PREV2, PREV].entries()) {
        writeDay(
          day,
          Array.from({ length: 20_000 }, (_, i) =>
            rec(`old-${d}-${i % 13}`, T0 - (2 - d) * 86_400_000 + i, 'PreToolUse', {
              tool: 'Bash'
            })
          )
        )
      }
      writeDay(
        DAY,
        Array.from({ length: 20_000 }, (_, i) => rec(`today-${i % 11}`, T0 + i, 'PostToolUse')),
        torn ? '{"t":1765000000000,"k":"Sto' : ''
      )
      const idx = createSessionIndex({ dir, isLive: () => false, now: () => T0 + 120 * MIN })
      /** Records the writer reported while the build was still running (the merge path). */
      let duringBuild = 0
      const writer = createRecordingWriter({
        dir,
        logger: quiet,
        flushMs: 60_000,
        dayOf: () => DAY,
        onWritten: (records, day, ends) => {
          if (!idx.built) duringBuild += records.length
          idx.add(records, day, ends)
        }
      })
      let stop = false
      let n = 0
      // Writes small batches continuously until the build is done, then a few more.
      const writing = (async () => {
        while (!stop) {
          for (let i = 0; i < 7; i++) {
            const k = n % 50 === 0 ? 'Notification' : 'PreToolUse'
            writer.push(
              rec(`today-${n % 11}`, T0 + 30_000 + n, k, {
                ...(k === 'Notification' && { n: 'permission_prompt' }),
                ...(n % 3 === 0 && { a: `sub-${n % 4}` })
              })
            )
            n++
          }
          await writer.flush()
          await new Promise((r) => setImmediate(r))
        }
      })()
      const during = await idx.list()
      expect(during.error).toBeUndefined()
      stop = true
      await writing
      await writer.flush()
      const built = await idx.list()
      await writer.close()
      expect(n).toBeGreaterThan(0)
      // The interleaving really happened: records reached disk while the build was running.
      expect(duringBuild).toBeGreaterThan(0)
      const fresh = await createSessionIndex({
        dir,
        isLive: () => false,
        now: () => T0 + 120 * MIN
      }).list()
      expect(shape(built.sessions)).toEqual(shape(fresh.sessions))
      const todayEvents = built.sessions
        .filter((s) => s.sessionId.startsWith('today-'))
        .reduce((sum, s) => sum + s.events, 0)
      expect(todayEvents).toBe(20_000 + n)
    })
  }
})

describe('QA row state after an app restart (AC1)', () => {
  it('a non-ended session not in the (empty) live store is never "live"; recent reads "quiet"', async () => {
    writeDay(DAY, [
      rec('was-live-recent', T0, 'UserPromptSubmit'),
      rec('was-live-recent', T0 + 58 * MIN, 'PreToolUse'),
      rec('was-live-old', T0 + 10 * MIN, 'UserPromptSubmit'),
      rec('done', T0 + 20 * MIN, 'SessionEnd')
    ])
    // Restart: a fresh index, nothing in the live store.
    const idx = createSessionIndex({ dir, isLive: () => false, now: () => T0 + 60 * MIN })
    const listing = createRecordingsListing({ index: idx, recording: () => true })
    const result = await listing.list()
    expect(result.rows.map((r) => r.state)).toEqual(['quiet', 'ended', 'quiet'])
    const summaries = (await idx.list()).sessions
    expect(summaries.find((s) => s.sessionId === 'was-live-old')!.quiet).toBe(true)
    // Idle 2 min, not in the store: listed (as quiet), but the 10-min "quiet" flag stays false.
    expect(summaries.find((s) => s.sessionId === 'was-live-recent')).toMatchObject({
      live: false,
      quiet: false
    })
    expect(QUIET_AFTER_MS).toBe(10 * MIN)
  })

  it('in the live store: "live" even when idle ≥ 10 min; SessionEnd wins over the store', async () => {
    writeDay(DAY, [
      rec('idle-live', T0, 'UserPromptSubmit'),
      rec('ended-in-store', T0 + MIN, 'SessionStart'),
      rec('ended-in-store', T0 + 2 * MIN, 'SessionEnd')
    ])
    const idx = createSessionIndex({
      dir,
      isLive: () => true,
      now: () => T0 + 60 * MIN
    })
    const rows = (await createRecordingsListing({ index: idx, recording: () => true }).list()).rows
    expect(rows.map((r) => r.state)).toEqual(['ended', 'live'])
  })

  it('newest first by last activity: a long session still active sorts above a newer short one', async () => {
    writeDay(DAY, [
      rec('long', T0, 'SessionStart'),
      rec('short', T0 + 10 * MIN, 'SessionStart'),
      rec('short', T0 + 11 * MIN, 'SessionEnd'),
      rec('long', T0 + 30 * MIN, 'PreToolUse')
    ])
    const idx = createSessionIndex({ dir, isLive: () => false, now: () => T0 + 31 * MIN })
    const rows = (await createRecordingsListing({ index: idx, recording: () => true }).list()).rows
    expect(rows.map((r) => [r.startedAt, r.durationMs])).toEqual([
      [T0, 30 * MIN],
      [T0 + 10 * MIN, MIN]
    ])
  })
})

describe('QA approval-wait count (AC1)', () => {
  it('counts permission_prompt from main and subagents only', async () => {
    writeDay(DAY, [
      rec('s', T0, 'Notification', { n: 'permission_prompt' }),
      rec('s', T0 + 1, 'Notification', { n: 'permission_prompt', a: 'sub' }),
      rec('s', T0 + 2, 'Notification', { n: 'idle_prompt' }),
      rec('s', T0 + 3, 'Notification'),
      rec('s', T0 + 4, 'Notification', { n: 'auth_success' })
    ])
    const [session] = (await createSessionIndex({ dir, isLive: () => false, now: () => T0 }).list())
      .sessions
    expect(session).toMatchObject({ waits: 2, agents: 2, events: 5 })
  })
})

describe('QA refused / corrupt day files (AC5)', () => {
  it('a hard-linked day file is skipped; other days still list without an error', async () => {
    writeDay(PREV, [rec('in-linked', T0 - 86_400_000, 'Stop')])
    linkSync(join(dir, `${PREV}.ndjson`), join(base, 'outside-link'))
    writeDay(DAY, [rec('fine', T0, 'Stop')])
    const result = await createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false, now: () => T0 }),
      recording: () => true
    }).list()
    expect(result.error).toBeUndefined()
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]!.project).toBe('alpha')
  })

  it('a day file owned by another uid (as the index sees it) is skipped, never an error', async () => {
    writeDay(DAY, [rec('mine', T0, 'Stop')])
    // Pretend we are another uid: every file and the dir are "foreign" → the store is refused
    // with a fixed reason, not thrown.
    const result = await createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false, uid: 999_999 }),
      recording: () => true
    }).list()
    expect(result).toEqual({
      rows: [],
      total: 0,
      recording: true,
      recordingState: 'on',
      error: 'store-refused'
    })
  })

  it('a file of only garbage and a binary blob list nothing and no error', async () => {
    writeFileSync(join(dir, `${PREV}.ndjson`), Buffer.from([0, 255, 10, 254, 10, 0x7b, 10]), {
      mode: 0o600
    })
    writeDay(DAY, [], '\n\n\n{}\n[]\nnull\n')
    const result = await createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false }),
      recording: () => true
    }).list()
    expect(result).toEqual({ rows: [], total: 0, recording: true, recordingState: 'on' })
  })
})

describe('QA delete all → handles and index (US-005 AC2 / AC4)', () => {
  it('after reset, the old handles never resolve and the next listing reflects the disk', async () => {
    writeDay(DAY, [rec('s1', T0, 'Stop'), rec('s2', T0 + 1, 'Stop')])
    const idx = createSessionIndex({ dir, isLive: () => false, now: () => T0 })
    const listing = createRecordingsListing({ index: idx, recording: () => true })
    const first = await listing.list()
    const handles = first.rows.map((r) => r.handle)
    expect(handles.every((h) => listing.resolve(h) !== undefined)).toBe(true)
    rmSync(join(dir, `${DAY}.ndjson`))
    listing.reset()
    for (const h of handles) expect(listing.resolve(h)).toBeUndefined()
    const after = await listing.list()
    expect(after.rows).toEqual([])
    // Handles never repeat: a stale one cannot map to a new row.
    writeDay(DAY, [rec('s3', T0 + 2, 'Stop')])
    listing.reset()
    const again = await listing.list()
    expect(handles).not.toContain(again.rows[0]!.handle)
    // Non-integer / string forms of a valid handle do not resolve.
    const h = again.rows[0]!.handle
    for (const bad of [String(h), h + 0.5, -h, [h], { h }, null, undefined, Number.NaN]) {
      expect(listing.resolve(bad)).toBeUndefined()
    }
    expect(listing.resolve(h)).toMatchObject({ sessionId: 's3', days: [DAY] })
  })
})
