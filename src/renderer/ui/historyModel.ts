// History list model (replay US-002): display text for the recorded-session rows main sends.
// Pure; the panel renders everything as React text.
import type { RecordingRow, RecordingsListResult } from '../../shared/types'

export const HISTORY_EMPTY_TEXT =
  'No recorded sessions yet. While "Record Sessions" is on (app menu View, or the tray), ' +
  'Claude Code sessions on this Mac are recorded locally (project, tool and time only, kept ' +
  '7 days) so you can replay them here.'

export const HISTORY_OFF_TEXT =
  'Recording is off, so new sessions are not recorded. Turn on "Record Sessions" in the app ' +
  'menu (View) or the tray to record sessions locally for replay.'

export const HISTORY_ERROR_TEXT = 'Recordings could not be read.'

export const HISTORY_DELETE_FAILED_TEXT = 'Not all recordings could be deleted.'

export const UNAVAILABLE_TAG = 'unavailable'

export interface HistoryRowView {
  handle: number
  project: string
  start: string
  duration: string
  agents: string
  waits: string
  /** `live` / `quiet` tag (ended sessions have none). */
  tag?: 'live' | 'quiet'
  /** Some records were pruned. */
  unavailable: boolean
  /** One line for screen readers. */
  label: string
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number): string => String(n).padStart(2, '0')

/** `14:05` today, `Dec 13 14:05` on another day (local time). */
export function startText(at: number, now: number): string {
  if (!Number.isFinite(at)) return '—'
  const date = new Date(at)
  const today = new Date(now)
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  return sameDay ? time : `${MONTHS[date.getMonth()]} ${date.getDate()} ${time}`
}

/** `<1m`, `12m`, `1h 05m`. */
export function durationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return '<1m'
  const minutes = Math.floor(ms / 60_000)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h > 0 ? `${h}h ${pad(m)}m` : `${m}m`
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export function historyRow(row: RecordingRow, now: number): HistoryRowView {
  const project = row.project === '' ? '(no project)' : row.project
  const start = startText(row.startedAt, now)
  const duration = durationLabel(row.durationMs)
  const agents = plural(row.agents, 'agent')
  const waits = `⏳${row.waits}`
  const tag = row.state === 'ended' ? undefined : row.state
  const unavailable = row.unavailable === true
  return {
    handle: row.handle,
    project,
    start,
    duration,
    agents,
    waits,
    ...(tag && { tag }),
    unavailable,
    label: [
      project,
      `started ${start}`,
      duration,
      agents,
      plural(row.waits, 'approval wait'),
      ...(tag ? [tag] : []),
      ...(unavailable ? [UNAVAILABLE_TAG] : [])
    ].join(', ')
  }
}

export interface HistoryView {
  rows: HistoryRowView[]
  /** Empty-state text when there is nothing to list. */
  empty?: string
  /** A note above the rows (recording off while rows exist, or the cap). */
  note?: string
  error?: string
}

/** The panel's content for a listing (undefined while the first one is loading). */
export function historyView(result: RecordingsListResult | undefined, now: number): HistoryView {
  if (!result) return { rows: [] }
  if (result.error) return { rows: [], error: HISTORY_ERROR_TEXT }
  const rows = (Array.isArray(result.rows) ? result.rows : []).map((row) => historyRow(row, now))
  if (rows.length === 0) {
    return { rows, empty: result.recording ? HISTORY_EMPTY_TEXT : HISTORY_OFF_TEXT }
  }
  const notes: string[] = []
  if (!result.recording) notes.push('Recording is off.')
  if (result.total > rows.length) notes.push(`Newest ${rows.length} of ${result.total} sessions.`)
  return notes.length > 0 ? { rows, note: notes.join(' ') } : { rows }
}
