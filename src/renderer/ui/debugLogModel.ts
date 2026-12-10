// Pure helpers for the Debug event log (no DOM, no React) so they can be unit-tested.
import type { IngestEvent } from '../../shared/types'

/** Rows kept in the Debug event log (US-003 AC2). */
export const DEBUG_LOG_MAX_ROWS = 200
/** Shown in place of an empty cell. */
export const EMPTY_CELL = '—'
/** Shown in place of a target while targets are hidden (glanceability US-008 toggle). */
export const HIDDEN_TARGET = 'hidden'

export interface DebugLogRow {
  /** Unique within the session; React key. */
  id: number
  time: string
  /** Hook event name (as sent; sanitized in main). */
  name: string
  /**
   * The name is not a known hook event (kind 'unknown'). Shown with a visible marker so a
   * look-alike such as "Pre\u200bToolUse" (displayed as "PreToolUse") cannot pass as known.
   */
  unknown: boolean
  project: string
  /** Agent type (or id) for events from a subagent; "main" otherwise. */
  agent: string
  /** "tool · target" for tool events, the notification type for notifications. */
  detail: string
  /** `detail` with the target replaced by `hidden` (shown while targets are hidden, US-008). */
  hiddenDetail: string
}

/** Local wall-clock time as HH:MM:SS. */
export function formatTime(epochMs: number): string {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * `tool · target`, the tool alone, or the notification type; empty when none applies.
 * `hideTargets`: `tool · hidden`.
 */
export function detailOf(event: IngestEvent, hideTargets = false): string {
  if (event.tool !== undefined) {
    const target = hideTargets ? HIDDEN_TARGET : event.target
    // An empty target shows the tool alone (as the detail panel does; QA US-008 m2).
    return event.target !== undefined && target ? `${event.tool} · ${target}` : event.tool
  }
  return event.notificationType ?? ''
}

/** Display row for a validated event. Strings are already sanitized and capped by main. */
export function toRow(event: IngestEvent, id: number): DebugLogRow {
  return {
    id,
    time: formatTime(event.receivedAt),
    name: event.name || EMPTY_CELL,
    unknown: event.kind === 'unknown',
    project: event.project || EMPTY_CELL,
    agent: event.agentType ?? event.agentId ?? 'main',
    detail: detailOf(event) || EMPTY_CELL,
    hiddenDetail: detailOf(event, true) || EMPTY_CELL
  }
}

/** Puts the row first and keeps at most DEBUG_LOG_MAX_ROWS (the oldest fall off). */
export function prependRow(rows: DebugLogRow[], row: DebugLogRow): DebugLogRow[] {
  return [row, ...rows.slice(0, DEBUG_LOG_MAX_ROWS - 1)]
}

/**
 * Puts `added` (oldest first) before `rows`, newest first, keeping at most DEBUG_LOG_MAX_ROWS.
 * Rows received while the window was hidden are added in one update on show (office-life US-001).
 */
export function prependRows(rows: DebugLogRow[], added: readonly DebugLogRow[]): DebugLogRow[] {
  if (added.length === 0) return rows
  const newest = added.slice(-DEBUG_LOG_MAX_ROWS).reverse()
  return [...newest, ...rows.slice(0, DEBUG_LOG_MAX_ROWS - newest.length)]
}

/** Appends a row held while hidden, keeping only the newest DEBUG_LOG_MAX_ROWS. */
export function holdRow(held: DebugLogRow[], row: DebugLogRow): DebugLogRow[] {
  held.push(row)
  if (held.length > DEBUG_LOG_MAX_ROWS) held.shift()
  return held
}
