// maintenance US-007: the listing says why nothing new is recorded (on / off / failed / paused),
// History shows a fixed text for each, and main pushes "recordings changed" once per transition.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { localDay } from '../../src/main/replay/retention'
import { createRecordingsListing, createSessionIndex } from '../../src/main/replay/sessionIndex'
import {
  createRecorder,
  DISABLED_MESSAGE,
  PAUSED_MESSAGE,
  recordingStateOf,
  type RecordingIo
} from '../../src/main/replay/writer'
import {
  HISTORY_EMPTY_TEXT,
  HISTORY_ERROR_TEXT,
  HISTORY_FAILED_TEXT,
  HISTORY_OFF_TEXT,
  HISTORY_PAUSED_TEXT,
  historyView
} from '../../src/renderer/ui/historyModel'
import type {
  IngestEvent,
  RecordingRow,
  RecordingsListResult,
  RecordingState
} from '../../src/shared/types'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY_MS = 24 * 3600_000

function spyLogger(): Logger & { calls: Array<[string, string, unknown]> } {
  const calls: Array<[string, string, unknown]> = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

const event = (i: number, receivedAt = T0 + i): IngestEvent => ({
  kind: 'PreToolUse',
  name: 'PreToolUse',
  sessionId: `s-${i}`,
  project: 'proj',
  tool: 'Read',
  receivedAt
})

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-us007-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

describe('main state derivation (AC1)', () => {
  it('off > failed > paused > on, for every combination', () => {
    const cases: Array<[boolean, boolean, boolean, RecordingState]> = [
      [false, false, false, 'off'],
      [false, true, false, 'off'],
      [false, false, true, 'off'],
      [false, true, true, 'off'],
      [true, true, false, 'failed'],
      [true, true, true, 'failed'],
      [true, false, true, 'paused'],
      [true, false, false, 'on']
    ]
    for (const [preference, failed, paused, expected] of cases) {
      expect(recordingStateOf({ preference, failed, paused })).toBe(expected)
    }
  })

  it('the listing carries recordingState next to the unchanged recording boolean', async () => {
    let state: RecordingState = 'failed'
    const listing = createRecordingsListing({
      index: createSessionIndex({ dir, isLive: () => false }),
      recording: () => false,
      recordingState: () => state
    })
    expect(await listing.list()).toMatchObject({ recording: false, recordingState: 'failed' })
    state = 'paused'
    expect((await listing.list()).recordingState).toBe('paused')
  })

  it('without a state getter, a throwing one or an unknown value, the state follows recording', async () => {
    const index = createSessionIndex({ dir, isLive: () => false })
    const plain = createRecordingsListing({ index, recording: () => true })
    expect((await plain.list()).recordingState).toBe('on')
    const throwing = createRecordingsListing({
      index,
      recording: () => false,
      recordingState: () => {
        throw new Error('x')
      }
    })
    expect((await throwing.list()).recordingState).toBe('off')
    const odd = createRecordingsListing({
      index,
      recording: () => true,
      recordingState: () => 'weird' as RecordingState
    })
    expect((await odd.list()).recordingState).toBe('on')
  })
})

describe('recorder: transitions push once (AC4)', () => {
  it('a fail-off calls onStateChange once, however often the disk keeps failing', async () => {
    const onStateChange = vi.fn()
    const logger = spyLogger()
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: async () => {
        throw Object.assign(new Error(`ENOSPC at ${dir}`), { code: 'ENOSPC' })
      }
    }
    const recorder = createRecorder({ dir, logger, io, onStateChange })
    for (let round = 0; round < 3; round++) {
      recorder.record(event(round))
      await recorder.writer.flush()
    }
    recorder.writer.disable('EIO')
    await recorder.prune()
    expect(recorder.writer.enabled).toBe(false)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    expect(logger.calls.filter(([, m]) => m === DISABLED_MESSAGE)).toHaveLength(1)
    // Main's derivation for a failed writer with the preference on.
    expect(
      recordingStateOf({
        preference: true,
        failed: !recorder.writer.enabled,
        paused: recorder.pausedToday()
      })
    ).toBe('failed')
    await recorder.stop()
  })

  it('a retention failure (fail-off outside the write path) pushes once too', async () => {
    const onStateChange = vi.fn()
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      io: { ensureDir: async () => {}, openDay: () => new Promise(() => {}) },
      onStateChange,
      uid: -42
    })
    // A store dir owned by "another uid" is refused by retention.
    mkdirSync(dir, { mode: 0o700 })
    await recorder.prune()
    await recorder.prune()
    expect(recorder.writer.enabled).toBe(false)
    expect(onStateChange).toHaveBeenCalledTimes(1)
  })

  it('the first pause of a day pushes once; it reads as paused today only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0 + 1000)
    const onStateChange = vi.fn()
    const logger = spyLogger()
    const recorder = createRecorder({ dir, logger, dayCapBytes: 256, onStateChange })
    expect(recorder.pausedToday()).toBe(false)
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 5; i++) recorder.record(event(round * 10 + i))
      await recorder.writer.flush()
    }
    expect(recorder.writer.pausedDay).toBe(localDay(T0))
    expect(recorder.pausedToday()).toBe(true)
    expect(onStateChange).toHaveBeenCalledTimes(1)
    expect(logger.calls.filter(([, m]) => m === PAUSED_MESSAGE)).toHaveLength(1)
    expect(recordingStateOf({ preference: true, failed: false, paused: true })).toBe('paused')
    // Next local day: no longer paused, even though nothing reset the writer.
    vi.setSystemTime(T0 + DAY_MS)
    expect(recorder.pausedToday()).toBe(false)
    expect(recorder.writer.enabled).toBe(true)
    await recorder.stop()
  })

  it('a throwing state listener breaks neither the writer nor recording', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0 + 1000)
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      dayCapBytes: 256,
      onStateChange: () => {
        throw new Error('boom')
      }
    })
    for (let i = 0; i < 10; i++) recorder.record(event(i))
    await recorder.writer.flush()
    expect(recorder.pausedToday()).toBe(true)
    expect(recorder.writer.enabled).toBe(true)
    recorder.record(event(50, T0 + DAY_MS))
    await recorder.writer.flush()
    expect(recorder.writer.stats().written).toBeGreaterThan(1)
    await recorder.stop()
  })
})

const NOW = new Date(2026, 11, 14, 15, 30).getTime()
const row: RecordingRow = {
  handle: 1,
  project: 'alpha',
  startedAt: NOW - 60_000,
  durationMs: 60_000,
  agents: 1,
  waits: 0,
  state: 'ended',
  events: 3
}
const result = (
  recordingState: RecordingState | undefined,
  rows: RecordingRow[] = [],
  recording = recordingState === 'on' || recordingState === 'paused'
): RecordingsListResult => ({
  rows,
  total: rows.length,
  recording,
  ...(recordingState && { recordingState })
})

describe('History texts (AC2, AC3, AC5)', () => {
  it('empty list: on / off / failed / paused', () => {
    expect(historyView(result('on'), NOW).empty).toBe(HISTORY_EMPTY_TEXT)
    expect(historyView(result('off'), NOW).empty).toBe(HISTORY_OFF_TEXT)
    expect(historyView(result('failed'), NOW).empty).toBe(HISTORY_FAILED_TEXT)
    expect(historyView(result('paused'), NOW).empty).toBe(HISTORY_PAUSED_TEXT)
  })

  it('with rows: the note says why; rows still list', () => {
    expect(historyView(result('on', [row]), NOW).note).toBeUndefined()
    expect(historyView(result('off', [row]), NOW).note).toBe('Recording is off.')
    const failed = historyView(result('failed', [row]), NOW)
    expect(failed.note).toBe(HISTORY_FAILED_TEXT)
    expect(failed.rows).toHaveLength(1)
    const paused = historyView({ ...result('paused', [row]), total: 250 }, NOW)
    expect(paused.note).toBe(`${HISTORY_PAUSED_TEXT} Newest 1 of 250 sessions.`)
    expect(paused.rows).toHaveLength(1)
  })

  it('missing or unknown recordingState falls back to the boolean', () => {
    expect(historyView(result(undefined, [], true), NOW).empty).toBe(HISTORY_EMPTY_TEXT)
    expect(historyView(result(undefined, [], false), NOW).empty).toBe(HISTORY_OFF_TEXT)
    expect(historyView(result(undefined, [row], false), NOW).note).toBe('Recording is off.')
    const odd = {
      ...result(undefined, [], false),
      recordingState: 'x'
    } as unknown as RecordingsListResult
    expect(historyView(odd, NOW).empty).toBe(HISTORY_OFF_TEXT)
  })

  it('a read error still wins', () => {
    expect(historyView({ ...result('failed'), error: 'read-failed' }, NOW)).toEqual({
      rows: [],
      error: HISTORY_ERROR_TEXT
    })
  })

  it('fixed texts: failed says relaunch, paused says tomorrow; neither points to the toggle', () => {
    expect(HISTORY_FAILED_TEXT).toMatch(/after an error/)
    expect(HISTORY_FAILED_TEXT).toMatch(/Quit and reopen Pixel Office/)
    expect(HISTORY_PAUSED_TEXT).toMatch(/limit was reached/)
    expect(HISTORY_PAUSED_TEXT).toMatch(/resumes tomorrow/)
    for (const text of [HISTORY_FAILED_TEXT, HISTORY_PAUSED_TEXT]) {
      expect(text).not.toContain('Record Sessions')
      expect(text).not.toMatch(/E[A-Z]{3,}|\//)
    }
  })
})
