// replay US-002: the History list's display model (rows, tags, empty states, notes).
import { describe, expect, it } from 'vitest'
import {
  durationLabel,
  HISTORY_EMPTY_TEXT,
  HISTORY_ERROR_TEXT,
  HISTORY_OFF_TEXT,
  historyRow,
  historyView,
  startText
} from '../../src/renderer/ui/historyModel'
import type { RecordingRow } from '../../src/shared/types'

const NOW = new Date(2026, 11, 14, 15, 30).getTime()

const row = (extra: Partial<RecordingRow> = {}): RecordingRow => ({
  handle: 7,
  project: 'alpha',
  startedAt: new Date(2026, 11, 14, 9, 5).getTime(),
  durationMs: 65 * 60_000,
  agents: 3,
  waits: 2,
  state: 'ended',
  events: 120,
  ...extra
})

describe('history rows', () => {
  it('project · start · duration · agents · waits; no tag for ended sessions', () => {
    expect(historyRow(row(), NOW)).toEqual({
      handle: 7,
      project: 'alpha',
      start: '09:05',
      duration: '1h 05m',
      agents: '3 agents',
      waits: '⏳2',
      unavailable: false,
      label: 'alpha, started 09:05, 1h 05m, 3 agents, 2 approval waits'
    })
  })

  it('live / quiet tags, unavailable, empty project, singulars', () => {
    const live = historyRow(row({ state: 'live', agents: 1, waits: 1, project: '' }), NOW)
    expect(live).toMatchObject({ tag: 'live', project: '(no project)', agents: '1 agent' })
    expect(live.label).toContain('1 approval wait,')
    expect(live.label.endsWith('live')).toBe(true)
    const quiet = historyRow(row({ state: 'quiet', unavailable: true }), NOW)
    expect(quiet).toMatchObject({ tag: 'quiet', unavailable: true })
    expect(quiet.label.endsWith('quiet, unavailable')).toBe(true)
  })

  it('start time shows the date when not today; durations round down to minutes', () => {
    expect(startText(new Date(2026, 11, 13, 23, 59).getTime(), NOW)).toBe('Dec 13 23:59')
    expect(startText(NaN, NOW)).toBe('—')
    expect(durationLabel(0)).toBe('<1m')
    expect(durationLabel(59_999)).toBe('<1m')
    expect(durationLabel(12 * 60_000 + 59_000)).toBe('12m')
    expect(durationLabel(NaN)).toBe('<1m')
  })
})

describe('history view (AC2)', () => {
  it('nothing while loading', () => {
    expect(historyView(undefined, NOW)).toEqual({ rows: [] })
  })

  it('empty state explains recording and points to the setting; recording off says so', () => {
    expect(historyView({ rows: [], total: 0, recording: true }, NOW)).toEqual({
      rows: [],
      empty: HISTORY_EMPTY_TEXT
    })
    expect(historyView({ rows: [], total: 0, recording: false }, NOW)).toEqual({
      rows: [],
      empty: HISTORY_OFF_TEXT
    })
    expect(HISTORY_EMPTY_TEXT).toContain('Record Sessions')
    expect(HISTORY_OFF_TEXT).toContain('Record Sessions')
  })

  it('rows with recording off or past the cap get a note; a fixed error text', () => {
    expect(historyView({ rows: [row()], total: 1, recording: true }, NOW).note).toBeUndefined()
    expect(historyView({ rows: [row()], total: 250, recording: false }, NOW).note).toBe(
      'Recording is off. Newest 1 of 250 sessions.'
    )
    expect(
      historyView({ rows: [row()], total: 1, recording: true, error: 'store-refused' }, NOW)
    ).toEqual({ rows: [], error: HISTORY_ERROR_TEXT })
  })
})
