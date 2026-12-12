// Pure, tolerant parsing of a 10x project's `.10x/state.json` into display strings
// (tenx-board US-001, spec §2). Every string goes through `sanitizeDisplay` and is capped;
// anything that is not the expected shape gives `unknown` (never throws). Electron-free.
import { sanitizeDisplay } from '../ingest/schema'

/** Display caps (UTF-16 units), spec §2. */
export const TENX_LIMITS = {
  project: 64,
  epic: 48,
  storyId: 16,
  title: 80,
  status: 24
} as const

/** Shown for "none" (no active epic / story). */
export const NONE = '—'
/** Phase code and label of an unrecognised phase. */
export const UNKNOWN_PHASE = '?'

/** Readable labels of the workflow phases (spec §2). */
export const PHASE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  roadmap: 'roadmap',
  '0': 'P0 scope',
  '1': 'P1 stories',
  '2': 'P2 design',
  '3': 'P3 plan',
  '4': 'P4 build',
  '5': 'P5 verify',
  integration: 'integ',
  '6': 'P6 deliver',
  closing: 'closing'
})

export interface ParsedPhase {
  phase: string
  phaseLabel: string
}

export type ParsedState =
  | {
      ok: true
      epic: string
      phase: string
      phaseLabel: string
      story: string
      paused?: { epic: string; phaseLabel: string; story: string }
    }
  | { ok: false; reason: 'invalid-json' | 'wrong-types' }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined

/** Phase code + label; numbers 0–6 count like their string form; anything else → `?`. */
export function phaseOf(value: unknown): ParsedPhase {
  const code =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isInteger(value)
        ? String(value)
        : undefined
  if (code !== undefined && Object.hasOwn(PHASE_LABELS, code)) {
    return { phase: code, phaseLabel: PHASE_LABELS[code]! }
  }
  return { phase: UNKNOWN_PHASE, phaseLabel: UNKNOWN_PHASE }
}

/** A display string for an optional name: string → sanitised (empty → `—`), null/missing → `—`. */
function nameOf(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return NONE
  if (typeof value !== 'string') return undefined
  return sanitizeDisplay(value, max) || NONE
}

/** Valid types for the phase field (anything else is a wrong type, not an unknown phase). */
const phaseTypeOk = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === 'string' || typeof value === 'number'

/**
 * `{epic, phase, phaseLabel, story, paused?}` from the text of `state.json`, or a failure:
 * `invalid-json` (not JSON) or `wrong-types` (not an object, or a known key with the wrong
 * type). Missing / null epic and story → `—`; an unrecognised phase → `?` (still ok).
 */
export function parseState(text: string): ParsedState {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  if (!isRecord(raw)) return { ok: false, reason: 'wrong-types' }
  const epic = nameOf(own(raw, 'active_epic'), TENX_LIMITS.epic)
  const story = nameOf(own(raw, 'active_story'), TENX_LIMITS.storyId)
  const rawPhase = own(raw, 'phase')
  if (epic === undefined || story === undefined || !phaseTypeOk(rawPhase)) {
    return { ok: false, reason: 'wrong-types' }
  }
  const out: ParsedState = { ok: true, epic, story, ...phaseOf(rawPhase) }
  const rawPaused = own(raw, 'paused')
  if (rawPaused !== undefined && rawPaused !== null) {
    if (!isRecord(rawPaused)) return { ok: false, reason: 'wrong-types' }
    const pausedEpic = own(rawPaused, 'epic')
    const pausedStory = nameOf(own(rawPaused, 'story'), TENX_LIMITS.storyId)
    const pausedPhase = own(rawPaused, 'phase')
    if (typeof pausedEpic !== 'string' || pausedStory === undefined || !phaseTypeOk(pausedPhase)) {
      return { ok: false, reason: 'wrong-types' }
    }
    out.paused = {
      epic: sanitizeDisplay(pausedEpic, TENX_LIMITS.epic) || NONE,
      phaseLabel: phaseOf(pausedPhase).phaseLabel,
      story: pausedStory
    }
  }
  return out
}

// --- status.md story board (tenx-board US-003, spec §2) ----------------------------------------

/** Most story rows kept per project (spec §2); further rows are dropped. */
export const STORY_ROWS_MAX = 40

export interface ParsedStoryRow {
  id: string
  title: string
  status: string
}

/**
 * Prefix of a story-board heading, any case. Only the prefix is a regex: the optional
 * `— <name>` tail is parsed by hand (`headingName`), which keeps detection linear in the line
 * length (a single `(.*)$` regex backtracks quadratically on an interior U+2028; TX-US003-M1).
 */
const BOARD_HEADING_PREFIX = /^##[ \t]+story board/i
/** Longer lines are never a heading (defence in depth against hostile files). */
const HEADING_LINE_MAX = 512
/** Dashes allowed between `Story Board` and the name: em dash, en dash, hyphen. */
const HEADING_DASHES = '—–-'
/** Line terminators `.` never matched in the old heading regex: such a tail is not a heading. */
const LINE_TERMINATOR = /[\u2028\u2029]/
/** A cell of a markdown separator row (`---`, `:--`, `-:`, `:-:`). */
const SEPARATOR_CELL = /^:?-+:?$/

/** Whether the heading's name names `epic`: the name's first word (before space or `(`). */
function namesEpic(name: string | undefined, epic: string): boolean {
  if (name === undefined || epic === '' || epic === NONE) return false
  const first = name.trim().split(/[\s(]/, 1)[0]
  return first === epic
}

/** Splits one table line into trimmed cells; `\|` is a literal pipe. Outer pipes are optional. */
function cellsOf(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '\\' && line[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '|') {
      cells.push(cell)
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell)
  const trimmed = line.trim()
  if (trimmed.startsWith('|')) cells.shift()
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) cells.pop()
  return cells.map((c) => c.trim())
}

const isTableLine = (line: string): boolean => line.trimStart().startsWith('|')

const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'

/**
 * Whether `line` is a story-board heading: null when not; else the name after the dash, or
 * undefined for a bare `## Story Board`. Same grammar as
 * `^##[ \t]+story board(?:[ \t]*[—–-][ \t]*(.*))?$` (case-insensitive, on the trimmed line,
 * `.` excluding U+2028/U+2029), but linear in the line length.
 */
function headingName(line: string): string | undefined | null {
  if (line.length > HEADING_LINE_MAX) return null
  const trimmed = line.trim()
  const prefix = BOARD_HEADING_PREFIX.exec(trimmed)
  if (!prefix) return null
  const rest = trimmed.slice(prefix[0].length)
  if (rest === '') return undefined
  let j = 0
  while (isBlank(rest[j])) j++
  if (j >= rest.length || !HEADING_DASHES.includes(rest[j]!)) return null
  j++
  while (isBlank(rest[j])) j++
  const name = rest.slice(j)
  return LINE_TERMINATOR.test(name) ? null : name
}

/** Index of the heading line whose story board to use, or -1. */
function boardHeadingIndex(lines: string[], activeEpic: string): number {
  let fallback = -1
  for (let i = 0; i < lines.length; i++) {
    const name = headingName(lines[i]!)
    if (name === null) continue
    if (namesEpic(name, activeEpic)) return i
    if (fallback < 0) fallback = i
  }
  return fallback
}

/**
 * The story rows of the active epic's board in `status.md`: the first markdown table under
 * `## Story Board — <activeEpic>` (else under the first `## Story Board` heading) whose header has
 * `Story`, `Title` and `Status` columns (any case, any position). Rows run until the first
 * non-table line; the separator row is skipped; at most STORY_ROWS_MAX rows; every cell is
 * sanitised and capped. undefined when there is no such heading or table. Never throws.
 */
export function parseStoryBoard(md: string, activeEpic: string): ParsedStoryRow[] | undefined {
  try {
    const lines = md.split(/\r\n|\n|\r/)
    const heading = boardHeadingIndex(lines, activeEpic)
    if (heading < 0) return undefined
    let i = heading + 1
    // The table may follow prose or blank lines, but not another heading.
    while (i < lines.length && !isTableLine(lines[i]!)) {
      if (lines[i]!.trimStart().startsWith('#')) return undefined
      i++
    }
    if (i >= lines.length) return undefined
    const header = cellsOf(lines[i]!).map((cell) => cell.toLowerCase())
    const idCol = header.indexOf('story')
    const titleCol = header.indexOf('title')
    const statusCol = header.indexOf('status')
    if (idCol < 0 || titleCol < 0 || statusCol < 0) return undefined
    const rows: ParsedStoryRow[] = []
    for (i++; i < lines.length && isTableLine(lines[i]!); i++) {
      const cells = cellsOf(lines[i]!)
      if (cells.every((cell) => SEPARATOR_CELL.test(cell))) continue
      const id = sanitizeDisplay(cells[idCol] ?? '', TENX_LIMITS.storyId)
      if (id === '') continue
      rows.push({
        id,
        title: sanitizeDisplay(cells[titleCol] ?? '', TENX_LIMITS.title),
        status: sanitizeDisplay(cells[statusCol] ?? '', TENX_LIMITS.status)
      })
      if (rows.length >= STORY_ROWS_MAX) break
    }
    return rows
  } catch {
    return undefined
  }
}
