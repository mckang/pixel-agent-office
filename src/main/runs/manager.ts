// The run registry for app-started `claude -p` runs (command-center US-001, ADR-010 decisions 1,
// 5 and 6). `start` spawns the user's CLI with an argv array (no shell; the task is one argv
// element after `--`) in its own process group, parses its stream-json stdout line by line
// (bounded lines; `system/init` → session id, `result` → summary) and tracks the lifecycle
// `starting → running → done / failed / stopped`. At most MAX_CONCURRENT_RUNS are live. `stop`
// sends SIGTERM to the group and SIGKILL to the group after RUN_KILL_GRACE_MS, even when the
// leader has already exited; a group that outlives its run's leader (a background job) is
// tracked until it is gone and signalled on quit. The environment is the app's plus
// PIXEL_OFFICE_RUN_ID, with PATH from the login shell when discovery captured one (QA F4);
// no bypass / accept-edits / allow-all flag is ever passed.
// Supervision (US-004): `stop` is idempotent and a no-op for an unknown or ended run; a stopped
// run is finalised within 2 s. An idle watchdog flags a live run `stuck` after RUN_IDLE_LIMIT_MS
// without stdout output or a hook event for its session (never kills it); it holds one timer only
// while a live, not-stuck run exists. Right before `spawn` the folder is re-checked synchronously
// (`verifyCwd`, security CC-US001-L3).
// Approvals (US-003): each run gets a random secret (PIXEL_OFFICE_RUN_SECRET, never logged, never
// in a view or argv) and, when the app's socket is up, a `--settings` JSON holding the per-run
// PermissionRequest hook (runs/settings.ts). `verifyRunSecret` binds a `/runs/permission` request
// to a live run (constant time). `onStop` / `onEnded` let the approvals deny what is pending.
// Once `stopAll` ran (quit), no new run is spawned (QA US-004 m1).
// Logs: run id, status, exit code and duration only — never the task, a path, stdout or stderr.
// Electron-free; spawn, signals, clock and timers are injectable.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'
import {
  MAX_CONCURRENT_RUNS,
  PROJECT_TRUST_WARNING,
  RUN_IDLE_LIMIT_MINUTES,
  RUN_SUMMARY_MAX_CHARS,
  RUN_TASK_MAX_CHARS,
  type ProjectTrustResult,
  type RunStartError,
  type RunStartResult,
  type RunStatus,
  type RunStopResult,
  type RunView
} from '../../shared/types'
import { LIMITS, sanitizeDisplay } from '../ingest/schema'
import { silentLogger, type Logger } from '../logger'
import { CLI_MESSAGES, type CliFailure, type CliResolver } from './cli'
import { RUN_SECRET_ENV } from './settings'

/** Env var naming the run in its process (and, through it, in its hooks). */
export const RUN_ID_ENV = 'PIXEL_OFFICE_RUN_ID'
/** SIGTERM → SIGKILL delay on stop (ADR-010 decision 6). */
export const RUN_KILL_GRACE_MS = 1_500
/** After `exit`, how long to wait for the pipes to close before the run is finalised anyway. */
export const RUN_CLOSE_WAIT_MS = 2_000
/** Ended runs kept in the list (the panel shows them; their sessions keep the app cue). */
export const ENDED_RUNS_KEPT = 10
/** Longest stream-json line parsed; longer ones are skipped (a big tool result, not init/result). */
export const STREAM_LINE_MAX_CHARS = 4 * 1024 * 1024
/** How often a process group left behind by an ended run is checked for being gone. */
export const LINGER_PROBE_MS = 5_000
/** Leftover process groups tracked at most (oldest dropped from tracking first). */
export const LINGERING_GROUPS_MAX = 10
/** No stream output and no hook event for this long → the run is flagged `stuck` (ADR-010 d6). */
export const RUN_IDLE_LIMIT_MS = RUN_IDLE_LIMIT_MINUTES * 60_000
/**
 * After a stopped run's leader exited, how long to wait for the pipes to close before the run is
 * finalised anyway (a descendant may hold them until the group SIGKILL), so `stopped` shows
 * within 2 s of Stop.
 */
export const STOP_CLOSE_WAIT_MS = 400

/** Fixed messages for refusals and missing summaries; none holds a path or the task. */
export const RUN_MESSAGES = {
  'invalid-task': 'Type a task first.',
  'task-nul': 'The task contains a NUL character. Remove it and try again.',
  'task-too-long': `The task is too long (at most ${RUN_TASK_MAX_CHARS} characters).`,
  'invalid-project': 'Pick a project folder from the list.',
  'not-owned': 'Folder not owned by you',
  'needs-trust': PROJECT_TRUST_WARNING,
  busy: `${MAX_CONCURRENT_RUNS} runs at most. Wait for one to finish or stop it.`,
  'cli-not-found': CLI_MESSAGES['not-found'],
  'cli-unsupported': CLI_MESSAGES.unsupported,
  'cli-unreadable': CLI_MESSAGES.unreadable,
  'spawn-failed': 'Claude Code could not be started.',
  'folder-changed': 'The folder changed after it was checked. Pick it again and retry.',
  closing: 'Pixel Office is quitting; no new run was started.'
} as const satisfies Record<RunStartError, string>

/** CLI check failure → refusal. */
const CLI_REFUSALS = {
  'not-found': 'cli-not-found',
  unsupported: 'cli-unsupported',
  unreadable: 'cli-unreadable'
} as const satisfies Record<CliFailure, RunStartError>

const SUMMARY_NO_RESULT = 'Finished. No result summary was available.'
const SUMMARY_STOPPED = 'Stopped.'
const failedSummary = (code: number | undefined): string =>
  code === undefined ? 'Claude Code ended unexpectedly.' : `Claude Code exited with code ${code}.`

/**
 * The CLI argv for a run (ADR-010 decision 1). `--` ends option parsing, so a task that starts
 * with `-` is still the prompt and can never become a flag. `settings` (US-003: the per-run
 * PermissionRequest hook JSON) is one argv element, placed before the `--`.
 */
export function buildRunArgs(task: string, settings?: string): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...(settings !== undefined ? ['--settings', settings] : []),
    '--',
    task
  ]
}

/** A run's secret: 32 random bytes, hex (ADR-010 decision 1). */
export function newRunSecret(): string {
  return randomBytes(32).toString('hex')
}

const RUN_SECRET_PATTERN = /^[0-9a-f]{64}$/

/** Constant-time compare of two run secrets (hashed first, so lengths never leak). */
export function sameRunSecret(expected: string, given: string): boolean {
  const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()
  return timingSafeEqual(digest(expected), digest(given)) && RUN_SECRET_PATTERN.test(given)
}

/**
 * The run's environment: the app's own plus PIXEL_OFFICE_RUN_ID and (US-003)
 * PIXEL_OFFICE_RUN_SECRET, and PATH replaced by the login shell's (`path`, already sanitised by
 * discovery) when there is one, so an npm-installed `claude` (`#!/usr/bin/env node`) finds node
 * in a Finder-launched app. Nothing else.
 */
export function buildRunEnv(
  base: NodeJS.ProcessEnv,
  runId: string,
  path?: string,
  secret?: string
): NodeJS.ProcessEnv {
  return {
    ...base,
    ...(path !== undefined && { PATH: path }),
    [RUN_ID_ENV]: runId,
    ...(secret !== undefined && { [RUN_SECRET_ENV]: secret })
  }
}

export type TaskCheck =
  { ok: true; task: string } | { ok: false; error: 'invalid-task' | 'task-nul' | 'task-too-long' }

/** Trimmed task text, refused when empty, holding NUL (own message) or over RUN_TASK_MAX_CHARS. */
export function validateTask(task: unknown): TaskCheck {
  if (typeof task !== 'string') return { ok: false, error: 'invalid-task' }
  const trimmed = task.trim()
  if (trimmed.includes('\0')) return { ok: false, error: 'task-nul' }
  if (trimmed.length === 0) return { ok: false, error: 'invalid-task' }
  if (trimmed.length > RUN_TASK_MAX_CHARS) return { ok: false, error: 'task-too-long' }
  return { ok: true, task: trimmed }
}

/**
 * Display-safe result summary: each line through `sanitizeDisplay` (controls, bidi and
 * zero-width characters removed), blank-line runs collapsed to one, at most
 * RUN_SUMMARY_MAX_CHARS (an ellipsis marks a cut, never inside a surrogate pair).
 */
export function sanitizeSummary(text: string): string {
  const max = RUN_SUMMARY_MAX_CHARS
  const lines = text
    .slice(0, max * 4)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => sanitizeDisplay(line, max))
  const kept: string[] = []
  for (const line of lines) {
    if (line === '' && (kept.length === 0 || kept.at(-1) === '')) continue
    kept.push(line)
  }
  while (kept.at(-1) === '') kept.pop()
  let out = kept.join('\n')
  if (out.length > max || text.length > max * 4) {
    let cut = Math.min(out.length, max - 1)
    const code = out.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut--
    out = `${out.slice(0, cut)}…`
  }
  return out
}

export type StreamMessage =
  | { kind: 'init'; sessionId: string }
  | { kind: 'result'; text?: string; isError: boolean }
  /** A valid stream-json message the manager does not use (assistant, user, hook, …). */
  | { kind: 'other' }

/**
 * The stream-json messages the manager uses (init, result); any other JSON object → `other`;
 * a line that is not a JSON object, or an init without a usable session id → undefined (counted
 * as unparsable).
 */
export function parseStreamLine(line: string): StreamMessage | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.type === 'system' && record.subtype === 'init') {
    if (typeof record.session_id !== 'string') return undefined
    // Same cleaning as the ingest schema, so the id matches the hook events' session id.
    const sessionId = sanitizeDisplay(record.session_id, LIMITS.id)
    return sessionId ? { kind: 'init', sessionId } : undefined
  }
  if (record.type === 'result') {
    return {
      kind: 'result',
      ...(typeof record.result === 'string' && { text: record.result }),
      isError: record.is_error === true
    }
  }
  return { kind: 'other' }
}

export interface LineSplitter {
  push: (chunk: string) => void
  /** Flushes a final line without a newline. */
  end: () => void
}

/**
 * Splits a text stream into lines. A line longer than `maxChars` is dropped (`onSkip` once)
 * without being buffered past the cap.
 */
export function createLineSplitter(
  maxChars: number,
  onLine: (line: string) => void,
  onSkip: () => void
): LineSplitter {
  let buffer = ''
  let discarding = false
  return {
    push(chunk) {
      let start = 0
      for (;;) {
        const newline = chunk.indexOf('\n', start)
        if (newline < 0) break
        const part = chunk.slice(start, newline)
        if (discarding) discarding = false
        else if (buffer.length + part.length > maxChars) onSkip()
        else onLine(buffer + part)
        buffer = ''
        start = newline + 1
      }
      if (discarding) return
      const rest = chunk.slice(start)
      if (buffer.length + rest.length > maxChars) {
        buffer = ''
        discarding = true
        onSkip()
      } else {
        buffer += rest
      }
    },
    end() {
      if (!discarding && buffer.length > 0) onLine(buffer)
      buffer = ''
      discarding = false
    }
  }
}

export type SpawnFn = (file: string, args: string[], options: SpawnOptions) => ChildProcess

interface ManagerTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultTimers: ManagerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

/**
 * SIGTERM / SIGKILL to the whole process group; falls back to the child alone (a no-op once it
 * has exited). Also used after the leader exited: the group id cannot be reused while any member
 * is alive, and ESRCH (group gone) is ignored. Never throws.
 */
export function killProcessGroup(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  signal: NodeJS.Signals
): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
    return
  } catch {
    // ESRCH (group gone) or EPERM: try the child itself.
  }
  try {
    child.kill(signal)
  } catch {
    // Already gone.
  }
}

export interface RunManagerOptions {
  cli: Pick<CliResolver, 'resolve' | 'invalidate'>
  spawn?: SpawnFn
  /** Signals a run's process group (default: `killProcessGroup`). */
  kill?: (child: ChildProcess, signal: NodeJS.Signals) => void
  /**
   * True while the process group `pgid` still has a member we may signal (default:
   * `process.kill(-pgid, 0)`; ESRCH / EPERM → false).
   */
  groupAlive?: (pgid: number) => boolean
  /** Base environment of a run (default: `process.env`). */
  env?: NodeJS.ProcessEnv
  now?: () => number
  newRunId?: () => string
  timers?: ManagerTimers
  logger?: Logger
  maxConcurrent?: number
  killGraceMs?: number
  /** Idle limit before a live run is flagged `stuck` (default RUN_IDLE_LIMIT_MS). */
  idleLimitMs?: number
  /**
   * Called once when a stop of a live run is requested (Stop button or quit), before its group
   * is signalled. Hook point for US-003: deny the run's pending approvals.
   */
  onStop?: (runId: string) => void
  /** Called once when a run has ended (any status), after its view is final (US-003). */
  onEnded?: (runId: string) => void
  /**
   * The per-run `--settings` JSON (US-003), read at each spawn; undefined (the app's socket is
   * not listening) starts the run without the approval hook, so every prompt is denied.
   */
  settings?: () => string | undefined
  /** A run's secret (default `newRunSecret`). */
  newSecret?: () => string
}

export interface RunStartInput {
  /** Absolute, already validated folder (never logged, never in the model). */
  cwd: string
  task: string
  /**
   * Synchronous re-check of the folder (real path, owner, trusted dev/ino), called right before
   * `spawn`, after the async CLI check; false refuses with `folder-changed` (CC-US001-L3).
   * `handleStartRequest` always passes it.
   */
  verifyCwd?: () => boolean
}

export interface RunManager {
  start: (input: RunStartInput) => Promise<RunStartResult>
  /**
   * SIGTERM to a live run's group, SIGKILL after the grace period; false if not live (unknown
   * or ended: a no-op). Idempotent: a second call while stopping changes nothing.
   */
  stop: (runId: string) => boolean
  /**
   * A hook event arrived for `sessionId`: activity for the idle watchdog of its live run (clears
   * `stuck`).
   */
  noteSessionActivity: (sessionId: string) => void
  /**
   * Stops every live run and sends SIGTERM to the groups ended runs left behind; resolves once
   * the live runs have ended (or after the grace period + 0.5 s).
   */
  stopAll: () => Promise<void>
  /**
   * Last resort on process exit: SIGKILL, synchronously, to every live group, every stopped run
   * whose SIGKILL deadline is still pending and every group an ended run left behind.
   */
  killAllNow: () => void
  /** Live and recently ended runs, oldest first (plain copies). */
  list: () => RunView[]
  /**
   * True when `runId` is a live run of this manager and `secret` is its secret (constant time).
   * Never logs either value.
   */
  verifyRunSecret: (runId: string, secret: string) => boolean
  /** True when `sessionId` is the session of a listed run (ADR-010 decision 5). */
  isAppRun: (sessionId: string) => boolean
  liveCount: () => number
  /** Called after any run change; returns an unsubscribe function. */
  onChange: (listener: () => void) => () => void
}

interface RunRecord {
  view: RunView
  /** PIXEL_OFFICE_RUN_SECRET of this run; main-only. */
  secret: string
  child?: ChildProcess
  sessionId?: string
  summaryText?: string
  stopRequested: boolean
  exitCode: number | null
  exited: boolean
  finalised: boolean
  /** Stream lines dropped: over STREAM_LINE_MAX_CHARS, or not a stream-json object. */
  skipped: number
  killTimer?: unknown
  closeTimer?: unknown
  /** Main clock of the last stdout chunk or hook event (idle watchdog). */
  lastActivityAt: number
  /** Ends the stream and finalises (set once the child's handlers are wired). */
  finish?: () => void
  ended: Promise<void>
  resolveEnded: () => void
}

const isLive = (status: RunStatus): boolean => status === 'starting' || status === 'running'

/** `process.kill(-pgid, 0)`: the group exists and is ours to signal. */
export function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    // ESRCH: gone. EPERM: not ours (never signalled).
    return false
  }
}

export function createRunManager(options: RunManagerOptions): RunManager {
  const spawn = options.spawn ?? (nodeSpawn as SpawnFn)
  const kill = options.kill ?? killProcessGroup
  const now = options.now ?? Date.now
  const newRunId = options.newRunId ?? randomUUID
  const timers = options.timers ?? defaultTimers
  const logger = options.logger ?? silentLogger
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_RUNS
  const killGraceMs = options.killGraceMs ?? RUN_KILL_GRACE_MS
  const groupAlive = options.groupAlive ?? processGroupAlive
  const idleLimitMs = options.idleLimitMs ?? RUN_IDLE_LIMIT_MS
  const runs = new Map<string, RunRecord>()
  /**
   * Process groups that outlived their run's leader (background jobs, TERM-proof tools), by run
   * id, until they are gone. Signalled on quit (security CC-US001-L1 / QA F1).
   */
  const lingering = new Map<string, { child: ChildProcess; probe?: unknown }>()
  const listeners = new Set<() => void>()
  /** Starts past the cap check but not yet in `runs` (CLI check in flight). */
  let reserved = 0
  /** The idle watchdog's single timer and its due time; armed only while it can fire. */
  let idleTimer: unknown
  let idleDue = Number.POSITIVE_INFINITY
  /** Set by `stopAll` (quit): no new run is spawned afterwards (QA US-004 m1). */
  let closing = false
  const newSecret = options.newSecret ?? newRunSecret

  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        logger.error('run listener failed', {
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  const liveCount = (): number => {
    let n = 0
    for (const record of runs.values()) if (isLive(record.view.status)) n++
    return n
  }

  const refuse = (error: RunStartError): RunStartResult => {
    logger.info('run refused', { reason: error })
    return { ok: false, error, message: RUN_MESSAGES[error] }
  }

  /**
   * (Re)arms the idle watchdog for the earliest deadline among live, not-stuck runs; no timer at
   * all when there is none (no idle ticks without a live run).
   */
  const armIdle = (): void => {
    let due = Number.POSITIVE_INFINITY
    for (const record of runs.values()) {
      if (isLive(record.view.status) && record.view.stuck !== true) {
        due = Math.min(due, record.lastActivityAt + idleLimitMs)
      }
    }
    if (idleTimer !== undefined && due === idleDue) return
    if (idleTimer !== undefined) timers.clearTimeout(idleTimer)
    idleTimer = undefined
    idleDue = Number.POSITIVE_INFINITY
    if (due === Number.POSITIVE_INFINITY) return
    idleDue = due
    idleTimer = timers.setTimeout(onIdleTimer, Math.max(0, due - now()))
  }

  const onIdleTimer = (): void => {
    idleTimer = undefined
    idleDue = Number.POSITIVE_INFINITY
    const at = now()
    let changed = false
    for (const record of runs.values()) {
      if (!isLive(record.view.status) || record.view.stuck === true) continue
      if (at - record.lastActivityAt < idleLimitMs) continue
      // Flag only: the user decides (ADR-010 decision 6, no auto-kill).
      record.view.stuck = true
      changed = true
      logger.info('run idle', { runId: record.view.id })
    }
    armIdle()
    if (changed) emit()
  }

  /** Stream output or a hook event: the run is not idle (a `stuck` flag is cleared). */
  const noteActivity = (record: RunRecord): void => {
    record.lastActivityAt = now()
    if (record.view.stuck !== true) return
    delete record.view.stuck
    armIdle()
    emit()
  }

  /** Drops the oldest ended runs beyond ENDED_RUNS_KEPT. */
  const prune = (): void => {
    const ended = [...runs.values()].filter((record) => !isLive(record.view.status))
    for (const record of ended.slice(0, Math.max(0, ended.length - ENDED_RUNS_KEPT))) {
      runs.delete(record.view.id)
    }
  }

  /** Stops following a run's leftover group: it is `gone`, or `dropped` past the cap. */
  const untrack = (runId: string, why: 'gone' | 'dropped'): void => {
    const entry = lingering.get(runId)
    if (!entry) return
    if (entry.probe !== undefined) timers.clearTimeout(entry.probe)
    lingering.delete(runId)
    // SRE CC-SRE-4: run id only (never a command or pid).
    if (why === 'gone') logger.info('run leftover processes gone', { runId })
    else logger.warn('run leftover processes no longer tracked', { runId })
  }

  /** Follows a group left behind by an ended run until it is gone (probe every LINGER_PROBE_MS). */
  const trackLingering = (runId: string, child: ChildProcess): void => {
    const pid = child.pid
    if (pid === undefined || !groupAlive(pid)) return
    const entry: { child: ChildProcess; probe?: unknown } = { child }
    const schedule = (): void => {
      entry.probe = timers.setTimeout(() => {
        entry.probe = undefined
        if (groupAlive(pid)) schedule()
        else untrack(runId, 'gone')
      }, LINGER_PROBE_MS)
    }
    lingering.set(runId, entry)
    logger.info('run left processes behind', { runId })
    schedule()
    while (lingering.size > LINGERING_GROUPS_MAX) {
      untrack(lingering.keys().next().value!, 'dropped')
    }
  }

  const finalise = (record: RunRecord, spawnFailed = false): void => {
    if (record.finalised) return
    record.finalised = true
    // A stop's SIGKILL deadline stays armed: it goes to the whole group even though the leader
    // has exited, so a TERM-proof descendant does not survive Stop (security CC-US001-L1).
    if (record.killTimer !== undefined && !record.stopRequested) {
      timers.clearTimeout(record.killTimer)
      record.killTimer = undefined
    }
    if (record.closeTimer !== undefined) timers.clearTimeout(record.closeTimer)
    const view = record.view
    const code = record.exitCode ?? undefined
    delete view.stuck
    view.endedAt = now()
    if (code !== undefined) view.exitCode = code
    if (record.stopRequested) {
      view.status = 'stopped'
      view.summary = record.summaryText ?? SUMMARY_STOPPED
    } else if (spawnFailed) {
      view.status = 'failed'
      view.summary = RUN_MESSAGES['spawn-failed']
    } else if (code === 0) {
      view.status = 'done'
      view.summary = record.summaryText ?? SUMMARY_NO_RESULT
    } else {
      view.status = 'failed'
      view.summary = record.summaryText ?? failedSummary(code)
    }
    logger.info('run ended', {
      runId: view.id,
      status: view.status,
      exitCode: code ?? null,
      durationMs: view.endedAt - view.startedAt
    })
    // Only lines that were too long or not stream-json (INT-4, real-CLI M3); the assistant,
    // user and hook messages the manager simply does not use are not counted.
    if (record.skipped > 0) {
      logger.info('run stream lines skipped', { runId: view.id, skipped: record.skipped })
    }
    if (!spawnFailed && record.child) trackLingering(view.id, record.child)
    try {
      options.onEnded?.(view.id)
    } catch {
      // Fixed text: the hook's error may name a path or tool input (security CC-US004-I2).
      logger.error('run end hook failed', { runId: view.id })
    }
    record.resolveEnded()
    prune()
    armIdle()
    emit()
  }

  const onLine = (record: RunRecord, line: string): void => {
    const message = parseStreamLine(line)
    if (!message) {
      if (line.trim() !== '') record.skipped++
      return
    }
    if (message.kind === 'other') return
    if (message.kind === 'init') {
      if (record.sessionId !== undefined) return
      record.sessionId = message.sessionId
      emit()
      return
    }
    if (message.text !== undefined) {
      const summary = sanitizeSummary(message.text)
      if (summary) record.summaryText = summary
    }
  }

  const stop = (runId: string): boolean => {
    const record = runs.get(runId)
    if (!record || !isLive(record.view.status) || !record.child) return false
    if (record.stopRequested) return true
    record.stopRequested = true
    try {
      options.onStop?.(runId)
    } catch {
      // Fixed text: the hook's error may name a path or tool input (security CC-US004-I2).
      logger.error('run stop hook failed', { runId })
    }
    kill(record.child, 'SIGTERM')
    record.killTimer = timers.setTimeout(() => {
      record.killTimer = undefined
      // Whether or not the leader already exited: the rest of its group goes too.
      if (record.child) kill(record.child, 'SIGKILL')
    }, killGraceMs)
    // The leader already exited and a descendant holds the pipes: don't wait the full close
    // wait, so `stopped` shows within 2 s.
    if (record.exited && record.closeTimer !== undefined && record.finish) {
      timers.clearTimeout(record.closeTimer)
      record.closeTimer = timers.setTimeout(record.finish, STOP_CLOSE_WAIT_MS)
    }
    return true
  }

  return {
    async start(input) {
      const task = validateTask(input.task)
      if (!task.ok) return refuse(task.error)
      if (closing) return refuse('closing')
      if (liveCount() + reserved >= maxConcurrent) return refuse('busy')
      reserved++
      let cli
      try {
        cli = await options.cli.resolve()
      } finally {
        reserved--
      }
      // Quit started during the CLI check (QA US-004 m1): stopAll already ran, so a run spawned
      // now would skip the graceful stop and the approvals' denial.
      if (closing) return refuse('closing')
      if (!cli.ok) return refuse(CLI_REFUSALS[cli.reason])
      // The CLI check is async: another start may have taken the slot meanwhile.
      if (liveCount() >= maxConcurrent) return refuse('busy')
      // CC-US001-L3: the folder may have been swapped during the CLI check. Re-checked
      // synchronously, so no I/O wait separates this check from the spawn below.
      let folderOk: boolean
      try {
        folderOk = input.verifyCwd ? input.verifyCwd() === true : true
      } catch {
        folderOk = false
      }
      if (!folderOk) return refuse('folder-changed')

      const id = newRunId()
      const secret = newSecret()
      let settings: string | undefined
      try {
        settings = options.settings?.()
      } catch {
        settings = undefined
      }
      if (options.settings && settings === undefined) {
        logger.warn('run started without the approval hook', { runId: id })
      }
      let child: ChildProcess
      try {
        child = spawn(cli.path, buildRunArgs(task.task, settings), {
          cwd: input.cwd,
          env: buildRunEnv(options.env ?? process.env, id, cli.envPath, secret),
          // Own process group, so stop reaches every descendant; never unref'd.
          detached: true,
          shell: false,
          // stdin is /dev/null (the task is the argv prompt); stdout/stderr are pipes, so an app
          // crash closes them and the CLI ends on its next write (ADR-010 risks).
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
      } catch (error) {
        logger.warn('run spawn failed', { runId: id, code: errorCode(error) })
        options.cli.invalidate()
        return refuse('spawn-failed')
      }

      let resolveEnded = (): void => {}
      const ended = new Promise<void>((resolve) => {
        resolveEnded = resolve
      })
      const record: RunRecord = {
        view: {
          id,
          projectName: sanitizeDisplay(basename(input.cwd), LIMITS.project) || '—',
          status: 'starting',
          startedAt: now()
        },
        secret,
        child,
        stopRequested: false,
        exitCode: null,
        exited: false,
        finalised: false,
        skipped: 0,
        lastActivityAt: now(),
        ended,
        resolveEnded
      }
      runs.set(id, record)
      logger.info('run started', { runId: id })

      const lines = createLineSplitter(
        STREAM_LINE_MAX_CHARS,
        (line) => onLine(record, line),
        () => record.skipped++
      )
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        noteActivity(record)
        lines.push(chunk)
      })
      child.stdout?.on('end', () => lines.end())
      // stderr may hold paths or task text: drained, never shown or logged.
      child.stderr?.resume()
      child.once('spawn', () => {
        if (record.view.status !== 'starting') return
        record.view.status = 'running'
        emit()
      })
      child.on('error', (error) => {
        if (record.view.status === 'starting' && !record.exited) {
          logger.warn('run spawn failed', { runId: id, code: errorCode(error) })
          options.cli.invalidate()
          record.exited = true
          finalise(record, true)
        }
      })
      record.finish = () => {
        lines.end()
        finalise(record)
      }
      child.once('exit', (code) => {
        record.exited = true
        record.exitCode = typeof code === 'number' ? code : null
        // A descendant may keep the pipes open: finalise anyway after a short wait (shorter
        // after a stop).
        record.closeTimer = timers.setTimeout(
          record.finish!,
          record.stopRequested ? STOP_CLOSE_WAIT_MS : RUN_CLOSE_WAIT_MS
        )
      })
      child.once('close', (code) => {
        if (!record.exited) {
          record.exited = true
          record.exitCode = typeof code === 'number' ? code : null
        }
        lines.end()
        finalise(record)
      })
      armIdle()
      emit()
      return { ok: true, runId: id }
    },
    stop,
    noteSessionActivity(sessionId) {
      for (const record of runs.values()) {
        if (record.sessionId === sessionId && isLive(record.view.status)) noteActivity(record)
      }
    },
    async stopAll() {
      closing = true
      // Background jobs of ended runs: TERM now; killAllNow (process exit) sends the KILL.
      for (const entry of lingering.values()) kill(entry.child, 'SIGTERM')
      const live = [...runs.values()].filter((record) => isLive(record.view.status))
      if (live.length === 0) return
      for (const record of live) stop(record.view.id)
      await new Promise<void>((resolve) => {
        const timer = timers.setTimeout(resolve, killGraceMs + 500)
        void Promise.all(live.map((record) => record.ended)).then(() => {
          timers.clearTimeout(timer)
          resolve()
        })
      })
    },
    killAllNow() {
      const killed = new Set<ChildProcess>()
      const killNow = (child: ChildProcess): void => {
        if (killed.has(child)) return
        killed.add(child)
        kill(child, 'SIGKILL')
      }
      for (const record of runs.values()) {
        if (!record.child) continue
        const liveLeader = isLive(record.view.status) && !record.exited
        if (liveLeader || record.killTimer !== undefined) killNow(record.child)
      }
      for (const entry of lingering.values()) killNow(entry.child)
    },
    list: () =>
      [...runs.values()].map((record) =>
        record.sessionId !== undefined
          ? { ...record.view, sessionId: record.sessionId }
          : { ...record.view }
      ),
    verifyRunSecret(runId, secret) {
      if (typeof runId !== 'string' || typeof secret !== 'string') return false
      const record = runs.get(runId)
      if (!record || !isLive(record.view.status) || !record.child || record.stopRequested) {
        return false
      }
      return sameRunSecret(record.secret, secret)
    },
    isAppRun(sessionId) {
      for (const record of runs.values()) if (record.sessionId === sessionId) return true
      return false
    },
    liveCount,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown'
}

/**
 * A listed project key resolved in main: its real path and whether the user trusted it for app
 * runs (ADR-011), or a refusal (`not-owned`: another user's folder) that never names the path.
 */
export type ProjectResolution =
  | {
      ok: true
      path: string
      trusted: boolean
      /**
       * Synchronous re-check right before spawn (CC-US001-L3): same real path, still a
       * directory owned by us, same dev/ino as resolved, and still trusted.
       */
      recheck: () => boolean
    }
  | { ok: false; reason?: 'not-owned' }

export interface ProjectResolver {
  /** The folder behind a listed key, re-validated now (owner included). */
  resolve: (key: string) => Promise<ProjectResolution>
}

const validKey = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && key.length <= 64

/**
 * `runs:start` (IPC): checks the request shape and the task, resolves the project key to its
 * folder (main-only) and starts the run. Refusals come back as results, never as throws.
 */
export async function handleStartRequest(
  raw: unknown,
  deps: { projects: ProjectResolver; manager: Pick<RunManager, 'start'> }
): Promise<RunStartResult> {
  const request = raw as Partial<Record<'projectKey' | 'task', unknown>> | null
  const task = validateTask(
    typeof request === 'object' && request !== null ? request.task : undefined
  )
  if (!task.ok) return { ok: false, error: task.error, message: RUN_MESSAGES[task.error] }
  const key = request?.projectKey
  if (!validKey(key)) {
    return { ok: false, error: 'invalid-project', message: RUN_MESSAGES['invalid-project'] }
  }
  const project = await deps.projects.resolve(key)
  if (!project.ok) {
    const error = project.reason === 'not-owned' ? 'not-owned' : 'invalid-project'
    return { ok: false, error, message: RUN_MESSAGES[error] }
  }
  // ADR-011: the first run in a folder waits for the user's explicit trust (renderer confirm →
  // `projects:trust`); only `trusted === true` passes.
  if (project.trusted !== true) {
    return { ok: false, error: 'needs-trust', message: RUN_MESSAGES['needs-trust'] }
  }
  // Fail closed: a resolver without the pre-spawn re-check never starts a run.
  if (typeof project.recheck !== 'function') {
    return { ok: false, error: 'invalid-project', message: RUN_MESSAGES['invalid-project'] }
  }
  return deps.manager.start({ cwd: project.path, task: task.task, verifyCwd: project.recheck })
}

/** Run ids are UUIDs from main; anything that does not look like an id is refused unseen. */
const RUN_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

/**
 * `runs:stop` (IPC): checks the request shape and stops the run. Unknown, ended or already
 * stopping runs are no-ops (`ok: false` for the first two); never throws.
 */
export function handleStopRequest(
  raw: unknown,
  deps: { manager: Pick<RunManager, 'stop'> }
): RunStopResult {
  const request = raw as Partial<Record<'runId', unknown>> | null
  const runId = typeof request === 'object' && request !== null ? request.runId : undefined
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) return { ok: false }
  return { ok: deps.manager.stop(runId) }
}

/**
 * `projects:trust` (IPC, ADR-011): the user confirmed the trust prompt for a listed key; main
 * re-validates the folder (owner included) and records it. Refusals come back as results.
 */
export async function handleTrustRequest(
  raw: unknown,
  deps: {
    projects: {
      trust: (key: string) => Promise<{ ok: true } | { ok: false; reason?: 'not-owned' }>
    }
  }
): Promise<ProjectTrustResult> {
  const request = raw as Partial<Record<'projectKey', unknown>> | null
  const key = typeof request === 'object' && request !== null ? request.projectKey : undefined
  if (!validKey(key)) {
    return { ok: false, error: 'invalid-project', message: RUN_MESSAGES['invalid-project'] }
  }
  const result = await deps.projects.trust(key)
  if (result.ok) return { ok: true }
  const error = result.reason === 'not-owned' ? 'not-owned' : 'invalid-project'
  return { ok: false, error, message: RUN_MESSAGES[error] }
}
