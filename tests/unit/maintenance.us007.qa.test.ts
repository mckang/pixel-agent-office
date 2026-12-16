// maintenance US-007 (QA): edges beyond the SDE's tests — the pause on the recorder's own clock
// (fake-clock offset) across midnight, at-most-once pushes per transition across days / reset /
// pause-then-fail, a failed writer staying failed through reset(), and the listing a real
// recorder produces (wired like src/main/index.ts) never carrying the failure reason.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { localDay } from '../../src/main/replay/retention'
import { createRecordingsListing, createSessionIndex } from '../../src/main/replay/sessionIndex'
import {
  createRecorder,
  recordingStateOf,
  type Recorder,
  type RecordingIo
} from '../../src/main/replay/writer'
import { HISTORY_FAILED_TEXT, historyView } from '../../src/renderer/ui/historyModel'
import type { IngestEvent } from '../../src/shared/types'

const HOUR = 3600_000
const DAY_MS = 24 * HOUR
// Real "now": noon. The recorder's clock runs 13 h ahead (01:00 the next day).
const REAL = new Date(2026, 11, 14, 12, 0, 0).getTime()
const OFFSET = 13 * HOUR

const noop = (): void => undefined
const quiet = (): Logger => ({ debug: noop, info: noop, warn: noop, error: noop })

const event = (i: number, receivedAt: number): IngestEvent => ({
  kind: 'PreToolUse',
  name: 'PreToolUse',
  sessionId: `s-${i}`,
  project: 'proj',
  tool: 'Read',
  receivedAt
})

async function fill(recorder: Recorder, at: number, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < 5; i++) recorder.record(event(round * 10 + i, at + round * 10 + i))
    await recorder.writer.flush()
  }
}

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-us007-qa-'))
  dir = join(base, 'recordings')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(REAL)
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

describe('pause is per local day on the recorder clock (AC1, AC4)', () => {
  it('with a clock offset, paused follows the offset day, and clears after its midnight', async () => {
    const onStateChange = vi.fn()
    const recorder = createRecorder({
      dir,
      logger: quiet(),
      dayCapBytes: 256,
      clockOffsetMs: OFFSET,
      onStateChange
    })
    // Records carry the real receive time; the writer files them under the offset day.
    await fill(recorder, REAL)
    const offsetDay = localDay(REAL + OFFSET)
    expect(offsetDay).not.toBe(localDay(REAL))
    expect(recorder.writer.pausedDay).toBe(offsetDay)
    expect(recorder.pausedToday()).toBe(true)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    // 22:59 on the recorder clock (real 09:59 + 13 h is still the same offset day)...
    vi.setSystemTime(REAL + 10 * HOUR + 59 * 60_000)
    expect(recorder.pausedToday()).toBe(true)
    // ...and past the recorder's midnight: no longer paused, nothing reset the writer.
    vi.setSystemTime(REAL + 23 * HOUR + 1000)
    expect(recorder.pausedToday()).toBe(false)
    expect(
      recordingStateOf({ preference: true, failed: false, paused: recorder.pausedToday() })
    ).toBe('on')
    await recorder.stop()
  })
})

describe('at most one push per transition (AC4)', () => {
  it('pause day D, more records on D, then pause day D+1: two pushes in total', async () => {
    const onStateChange = vi.fn()
    const recorder = createRecorder({ dir, logger: quiet(), dayCapBytes: 256, onStateChange })
    await fill(recorder, REAL)
    await fill(recorder, REAL + 1000)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    vi.setSystemTime(REAL + DAY_MS)
    expect(recorder.pausedToday()).toBe(false)
    await fill(recorder, REAL + DAY_MS)
    expect(onStateChange).toHaveBeenCalledTimes(2)
    expect(recorder.writer.pausedDay).toBe(localDay(REAL + DAY_MS))
    expect(recorder.pausedToday()).toBe(true)
    await recorder.stop()
  })

  it('reset() clears the pause without a push; pausing again is a new transition', async () => {
    const onStateChange = vi.fn()
    const recorder = createRecorder({ dir, logger: quiet(), dayCapBytes: 256, onStateChange })
    await fill(recorder, REAL)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    await recorder.reset()
    expect(recorder.pausedToday()).toBe(false)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    // The day file is still at the cap: the next record pauses again.
    await fill(recorder, REAL + 5000, 1)
    expect(recorder.pausedToday()).toBe(true)
    expect(onStateChange).toHaveBeenCalledTimes(2)
    await recorder.stop()
  })

  it('pause then fail-off: two transitions, two pushes; the state reads failed', async () => {
    const onStateChange = vi.fn()
    const recorder = createRecorder({ dir, logger: quiet(), dayCapBytes: 256, onStateChange })
    await fill(recorder, REAL)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    recorder.writer.disable('EIO')
    recorder.writer.disable('EIO')
    expect(onStateChange).toHaveBeenCalledTimes(2)
    expect(
      recordingStateOf({
        preference: true,
        failed: !recorder.writer.enabled,
        paused: recorder.pausedToday()
      })
    ).toBe('failed')
    await recorder.stop()
  })

  it('a failed writer stays failed through reset() and pushes nothing more', async () => {
    const onStateChange = vi.fn()
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: async () => {
        throw Object.assign(new Error(`EACCES: open '${dir}/x.ndjson'`), { code: 'EACCES' })
      }
    }
    const recorder = createRecorder({ dir, logger: quiet(), io, onStateChange })
    recorder.record(event(1, REAL))
    await recorder.writer.flush()
    expect(onStateChange).toHaveBeenCalledTimes(1)
    await recorder.reset()
    recorder.record(event(2, REAL + 1))
    await recorder.writer.flush()
    await recorder.prune()
    expect(recorder.writer.enabled).toBe(false)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    await recorder.stop()
  })
})

describe('listing from a real recorder, wired like main (AC1, AC2)', () => {
  it('failed: recording false, state failed, no errno or path anywhere in the result', async () => {
    let recordSessions = true
    const pushes: string[] = []
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: async (path) => {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${path}'`), {
          code: 'EISDIR'
        })
      }
    }
    const recorder = createRecorder({
      dir,
      logger: quiet(),
      io,
      enabled: () => recordSessions,
      onStateChange: () => pushes.push('changed')
    })
    const listing = createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false }),
      recording: () => recordSessions && recorder.writer.enabled,
      recordingState: () =>
        recordingStateOf({
          preference: recordSessions,
          failed: !recorder.writer.enabled,
          paused: recorder.pausedToday()
        })
    })
    expect(await listing.list()).toMatchObject({ recording: true, recordingState: 'on' })
    recorder.record(event(1, REAL))
    await recorder.writer.flush()
    expect(pushes).toEqual(['changed'])
    const failed = await listing.list()
    expect(failed).toMatchObject({ recording: false, recordingState: 'failed' })
    const json = JSON.stringify(failed)
    expect(json).not.toMatch(/EISDIR|EACCES|illegal|\//)
    expect(historyView(failed, REAL).empty).toBe(HISTORY_FAILED_TEXT)
    // Preference off wins over failed; back on, still failed (only a relaunch resumes).
    recordSessions = false
    expect((await listing.list()).recordingState).toBe('off')
    recordSessions = true
    expect((await listing.list()).recordingState).toBe('failed')
    expect(pushes).toEqual(['changed'])
    await recorder.stop()
  })
})
