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
