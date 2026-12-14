// Command panel model (command-center US-001, US-004): whether Run is allowed, and the run list
// rows (with Stop for live runs and the possibly-stuck hint).
// Pure: no DOM, no React. Every string from main (project names, summaries) is sanitised and
// capped again here before it becomes React text; the panel never sees a path or the task.
import {
  MAX_CONCURRENT_RUNS,
  RUN_IDLE_LIMIT_MINUTES,
  RUN_SUMMARY_MAX_CHARS,
  RUN_TASK_MAX_CHARS,
  type ProjectOption,
  type RunStatus,
  type RunView
} from '../../shared/types'
import { sanitizeLabel } from '../engine/text'

/** Longest project display name shown (code points). */
export const PROJECT_NAME_MAX_CHARS = 80

/** Controls (except the line break), format chars, bidi controls and lone surrogates. */
const REMOVED_MULTILINE = /[\p{Cf}\p{Bidi_Control}\p{Cs}]|(?![\n])\p{Cc}/gu

/** Live runs (they count towards MAX_CONCURRENT_RUNS). */
export function isLiveRun(status: RunStatus): boolean {
  return status === 'starting' || status === 'running'
}

export function liveRunCount(runs: readonly RunView[] | undefined): number {
  return (runs ?? []).filter((run) => isLiveRun(run.status)).length
}

export interface RunGate {
  /** Run may be pressed. */
  enabled: boolean
  /** Shown under the form when set (over-length task, run cap); never for an empty form. */
  message?: string
}

/** Shown (and Run disabled) while MAX_CONCURRENT_RUNS runs are live (main refuses the same way). */
export const CAP_MESSAGE = `${MAX_CONCURRENT_RUNS} runs at most. Wait for one to finish or stop it.`

/** Shown on a live run main flagged `stuck` (US-004 AC3); the user decides, nothing is killed. */
export const STUCK_HINT = `No output for ${RUN_IDLE_LIMIT_MINUTES} min — Stop?`

/** Shown (and Run disabled) when the task holds a NUL character (QA F2; main refuses it too). */
export const TASK_NUL_MESSAGE = 'The task contains a NUL character. Remove it and try again.'

/**
 * Run is disabled for a blank task, no (or an unlisted) project, a task holding NUL or over
 * RUN_TASK_MAX_CHARS (with a message) and while MAX_CONCURRENT_RUNS runs are live (with a
 * message). Main checks all of it again (`handleStartRequest`).
 */
export function runGate(input: {
  task: string
  projectKey: string
  projects: readonly ProjectOption[]
  runs: readonly RunView[] | undefined
  /** A start request is in flight. */
  starting?: boolean
}): RunGate {
  const length = input.task.trim().length
  if (input.task.includes('\0')) return { enabled: false, message: TASK_NUL_MESSAGE }
  if (length > RUN_TASK_MAX_CHARS) {
    return {
      enabled: false,
      message: `The task is too long (${length} / ${RUN_TASK_MAX_CHARS} characters).`
    }
  }
  if (liveRunCount(input.runs) >= MAX_CONCURRENT_RUNS) {
    return {
      enabled: false,
      message: CAP_MESSAGE
    }
  }
  const listed = input.projects.some((p) => p.key === input.projectKey)
  return { enabled: length > 0 && listed && input.starting !== true }
}

/** Display copy of a project option (sanitised, capped). */
export function projectLabel(option: ProjectOption): string {
  return sanitizeLabel(option.name, PROJECT_NAME_MAX_CHARS) || '—'
}

/**
 * Display-safe multi-line copy of a run summary: line breaks kept (the panel shows them with
 * `white-space: pre-wrap`), every other control, format or bidi character removed, at most
 * RUN_SUMMARY_MAX_CHARS (an ellipsis marks a cut, never inside a surrogate pair).
 */
export function summaryText(text: unknown): string {
  if (typeof text !== 'string') return ''
  const max = RUN_SUMMARY_MAX_CHARS
  const cleaned = text
    .slice(0, max * 2)
    .replace(/\r\n?/g, '\n')
    .replace(REMOVED_MULTILINE, '')
    .trim()
  if (cleaned.length <= max) return cleaned
  let cut = max - 1
  const code = cleaned.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut--
  return `${cleaned.slice(0, cut)}…`
}

/** `0:42`, `3:05`, `1:02:03` for a duration in ms (negative or non-finite → undefined). */
export function durationText(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined
  const total = Math.floor(ms / 1000)
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

export interface RunRow {
  id: string
  project: string
  status: RunStatus
  /** `running`, `done`, `failed (exit 1)`, … */
  statusText: string
  /** Run time once it has ended. */
  duration?: string
  summary: string
  /** Live: the row offers Stop (US-004 AC1). */
  canStop?: true
  /** Live and flagged by main's idle watchdog (US-004 AC3): show STUCK_HINT. */
  stuck?: true
}

const STATUS_LABELS: Record<RunStatus, string> = {
  starting: 'starting',
  running: 'running',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped'
}

/** Rows for the run list, newest first. */
export function runRows(runs: readonly RunView[] | undefined): RunRow[] {
  return [...(runs ?? [])].reverse().map((run) => {
    const status: RunStatus = run.status in STATUS_LABELS ? run.status : 'failed'
    const exit =
      status === 'failed' && typeof run.exitCode === 'number' && Number.isInteger(run.exitCode)
        ? ` (exit ${run.exitCode})`
        : ''
    const duration =
      typeof run.endedAt === 'number' ? durationText(run.endedAt - run.startedAt) : undefined
    return {
      id: sanitizeLabel(run.id, 64),
      project: sanitizeLabel(run.projectName, PROJECT_NAME_MAX_CHARS) || '—',
      status,
      statusText: `${STATUS_LABELS[status]}${exit}`,
      ...(duration !== undefined && { duration }),
      summary: summaryText(run.summary),
      ...(isLiveRun(status) && { canStop: true as const }),
      ...(isLiveRun(status) && run.stuck === true && { stuck: true as const })
    }
  })
}
