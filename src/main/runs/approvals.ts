// Pending permission requests of app-started runs (command-center US-003, ADR-010 decision 4).
// The server route `/runs/permission` hands over an authenticated request (token, live run id,
// run secret already checked) together with a `respond` callback; the request is held until the
// user decides through trusted IPC (`pixel:runs-decide`), the timeout passes, the run is stopped
// or ends, or the app quits. Every path except the user's Allow is a denial.
// - The decision never comes from the request body: main builds the response JSON. It never holds
//   `updatedPermissions` (no "allow all") or `updatedInput`; tools that need `updatedInput`
//   (AskUserQuestion, ExitPlanMode) are denied at once, with no card.
// - At most MAX_PENDING_PER_RUN pending per run (the rest are denied), and one per tool-use id
//   when the request carries one. The real CLI (2.1.339) sends no `tool_use_id` in
//   PermissionRequest (INT-3/INT-4, real-CLI M2): such requests are never deduplicated, each gets
//   its own card, and the per-run cap alone bounds the queue.
// - The card model holds the tool name and a sanitised, capped preview of the tool input; neither
//   the input nor the preview is ever logged. Logs: decision kind (allow / deny / timeout), tool
//   name and run id only.
// Electron-free; clock, timers and ids are injectable.
import { randomUUID } from 'node:crypto'
import {
  APPROVAL_PREVIEW_MAX_CHARS,
  type ApprovalView,
  type RunDecideResult
} from '../../shared/types'
import { LIMITS, sanitizeDisplay } from '../ingest/schema'
import { silentLogger, type Logger } from '../logger'
import { APPROVAL_TIMEOUT_MS } from './settings'

export const MAX_PENDING_PER_RUN = 8

/** Fixed denial messages shown to Claude (never user or tool text). */
export const DENY_MESSAGES = {
  user: 'Denied in Pixel Office',
  timeout: 'No answer in Pixel Office (timed out)',
  stopped: 'The run was stopped in Pixel Office',
  ended: 'The run ended before an answer in Pixel Office',
  quit: 'Pixel Office closed before an answer',
  'too-many': 'Too many approvals are waiting in Pixel Office',
  duplicate: 'This tool call is already waiting for an answer in Pixel Office',
  unsupported: 'This tool cannot be answered from Pixel Office'
} as const

export type DenyReason = keyof typeof DENY_MESSAGES

/** Tools whose permission answer needs `updatedInput`, which the app never returns. */
const NEEDS_UPDATED_INPUT = new Set(['AskUserQuestion', 'ExitPlanMode'])
/** tool_input fields previewed, first string wins. */
const PREVIEW_FIELDS = ['command', 'file_path', 'url', 'pattern'] as const

export interface PermissionDecision {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest'
    decision: { behavior: 'allow' } | { behavior: 'deny'; message: string }
  }
}

export const allowResponse = (): PermissionDecision => ({
  hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
})

export const denyResponse = (reason: DenyReason): PermissionDecision => ({
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: { behavior: 'deny', message: DENY_MESSAGES[reason] }
  }
})

/** Shown instead of a preview whose value is not empty but has nothing printable (QA F1). */
export const UNPRINTABLE_PREVIEW = '(unprintable input)'
/** A cut preview keeps this many UTF-16 units of the end (sec L1: the tail is never hidden). */
export const PREVIEW_TAIL_CHARS = 100
/** Joins the head and the tail of a cut preview. */
export const PREVIEW_CUT = ' … '
/** Marks a cut tool name. */
export const CUT_MARK = '…'

/** `end` moved back by one when it would split a surrogate pair. */
function pairSafeEnd(text: string, end: number): number {
  const code = text.charCodeAt(end - 1)
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end
}

/** `start` moved forward by one when it would split a surrogate pair. */
function pairSafeStart(text: string, start: number): number {
  const code = text.charCodeAt(start)
  return code >= 0xdc00 && code <= 0xdfff ? start + 1 : start
}

/** `text`, or its first `max - 1` units and `…` when longer (never splits a pair). */
export function capWithMark(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, pairSafeEnd(text, max - 1))}${CUT_MARK}`
}

/**
 * Tool name for the card and logs: sanitised, at most 64 units with `…` marking a cut (QA F5),
 * or '' when missing.
 */
export function toolNameOf(payload: Record<string, unknown>): string {
  const raw = Object.hasOwn(payload, 'tool_name') ? payload.tool_name : undefined
  return typeof raw === 'string' ? capWithMark(sanitizeDisplay(raw, raw.length), LIMITS.label) : ''
}

/**
 * `text` when it fits in `max` UTF-16 units; else its head and its last PREVIEW_TAIL_CHARS units
 * joined by ` … `, followed by `(N chars)` (N = code points of the whole text), in at most `max`
 * units. Never splits a surrogate pair.
 */
export function capPreview(text: string, max = APPROVAL_PREVIEW_MAX_CHARS): string {
  if (text.length <= max) return text
  const marker = ` (${Array.from(text).length} chars)`
  const headUnits = max - PREVIEW_CUT.length - PREVIEW_TAIL_CHARS - marker.length
  const head = text.slice(0, pairSafeEnd(text, headUnits)).trimEnd()
  const tail = text.slice(pairSafeStart(text, text.length - PREVIEW_TAIL_CHARS)).trimStart()
  return `${head}${PREVIEW_CUT}${tail}${marker}`
}

/**
 * Display preview of the tool input: the first non-empty string among command / file_path / url
 * / pattern, cleaned as a whole (control, format, bidi and zero-width characters removed,
 * whitespace runs — newlines included — collapsed to one space; the body is already ≤ 64 KiB, so
 * nothing is cut before cleaning), then capped by `capPreview` (head + tail + length marker
 * whenever anything is left out, sec L1 / QA F1). A value with nothing printable shows
 * UNPRINTABLE_PREVIEW. '' when there is no such field.
 */
export function previewOf(payload: Record<string, unknown>): string {
  const input = Object.hasOwn(payload, 'tool_input') ? payload.tool_input : undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return ''
  const record = input as Record<string, unknown>
  for (const field of PREVIEW_FIELDS) {
    const value = Object.hasOwn(record, field) ? record[field] : undefined
    if (typeof value !== 'string' || value === '') continue
    const text = sanitizeDisplay(value, value.length)
    return text === '' ? UNPRINTABLE_PREVIEW : capPreview(text)
  }
  return ''
}

/** The request's tool-use id, if it has a usable one (absent in the real CLI's PermissionRequest). */
function toolUseIdOf(payload: Record<string, unknown>): string | undefined {
  const raw = Object.hasOwn(payload, 'tool_use_id') ? payload.tool_use_id : undefined
  return typeof raw === 'string' && raw.length > 0 && raw.length <= LIMITS.id ? raw : undefined
}

interface ApprovalTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultTimers: ApprovalTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

export interface ApprovalsOptions {
  timeoutMs?: number
  maxPendingPerRun?: number
  now?: () => number
  timers?: ApprovalTimers
  newRequestId?: () => string
  logger?: Logger
}

/** Handle the server keeps for a held request: `cancel` when the client went away. */
export interface PendingHandle {
  cancel: () => void
}

export interface Approvals {
  /**
   * An authenticated PermissionRequest of a live run. `respond` is called exactly once with the
   * decision (possibly synchronously, for an immediate denial).
   */
  submit: (
    runId: string,
    payload: Record<string, unknown>,
    respond: (decision: PermissionDecision) => void
  ) => PendingHandle
  /** The user's answer (trusted IPC). False when no such pending request exists (no-op). */
  decide: (runId: string, requestId: string, allow: boolean) => boolean
  /** Denies every pending request of a run (stopped or ended). */
  denyRun: (runId: string, reason: 'stopped' | 'ended') => void
  /** App quit: denies everything pending, and any later request at once. */
  closeAll: () => void
  /** Card models of a run's pending requests, oldest first (plain copies). */
  pendingFor: (runId: string) => ApprovalView[]
  pendingCount: () => number
  /** Called after any pending change; returns an unsubscribe function. */
  onChange: (listener: () => void) => () => void
}

interface PendingRecord {
  runId: string
  view: ApprovalView
  toolUseId?: string
  timer: unknown
  respond: (decision: PermissionDecision) => void
}

export function createApprovals(options: ApprovalsOptions = {}): Approvals {
  const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS
  const maxPending = options.maxPendingPerRun ?? MAX_PENDING_PER_RUN
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  const newRequestId = options.newRequestId ?? randomUUID
  const logger = options.logger ?? silentLogger
  /** Insertion order = arrival order. */
  const pending = new Map<string, PendingRecord>()
  const listeners = new Set<() => void>()
  let closed = false

  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        logger.error('approval listener failed')
      }
    }
  }

  const log = (runId: string, decision: 'allow' | 'deny' | 'timeout', tool: string): void => {
    logger.info('approval decided', { runId, decision, tool: tool || 'unknown' })
  }

  /** Sends a decision; a throwing responder (client gone) never escapes. */
  const send = (respond: (decision: PermissionDecision) => void, d: PermissionDecision): void => {
    try {
      respond(d)
    } catch {
      logger.warn('approval response failed')
    }
  }

  /** Removes a pending record and answers it; false if it was already settled. */
  const settle = (
    record: PendingRecord,
    decision: PermissionDecision | undefined,
    kind: 'allow' | 'deny' | 'timeout'
  ): boolean => {
    if (pending.get(record.view.requestId) !== record) return false
    pending.delete(record.view.requestId)
    timers.clearTimeout(record.timer)
    log(record.runId, kind, record.view.tool)
    if (decision) send(record.respond, decision)
    return true
  }

  const immediate = (
    runId: string,
    tool: string,
    reason: DenyReason,
    respond: (decision: PermissionDecision) => void
  ): PendingHandle => {
    log(runId, 'deny', tool)
    send(respond, denyResponse(reason))
    return { cancel: () => {} }
  }

  return {
    submit(runId, payload, respond) {
      const tool = toolNameOf(payload)
      if (closed) return immediate(runId, tool, 'quit', respond)
      const rawTool = Object.hasOwn(payload, 'tool_name') ? payload.tool_name : undefined
      if (typeof rawTool === 'string' && NEEDS_UPDATED_INPUT.has(rawTool)) {
        return immediate(runId, tool, 'unsupported', respond)
      }
      const ofRun = [...pending.values()].filter((record) => record.runId === runId)
      if (ofRun.length >= maxPending) return immediate(runId, tool, 'too-many', respond)
      const toolUseId = toolUseIdOf(payload)
      if (toolUseId !== undefined && ofRun.some((record) => record.toolUseId === toolUseId)) {
        return immediate(runId, tool, 'duplicate', respond)
      }
      const requestId = newRequestId()
      const record: PendingRecord = {
        runId,
        view: {
          requestId,
          tool: tool || 'unknown',
          preview: previewOf(payload),
          deadline: now() + timeoutMs
        },
        ...(toolUseId !== undefined && { toolUseId }),
        timer: undefined,
        respond
      }
      record.timer = timers.setTimeout(() => {
        if (settle(record, denyResponse('timeout'), 'timeout')) emit()
      }, timeoutMs)
      pending.set(requestId, record)
      emit()
      return {
        // Client gone (CLI stopped, curl gave up): nobody to answer, the CLI has denied.
        cancel: () => {
          if (settle(record, undefined, 'deny')) emit()
        }
      }
    },
    decide(runId, requestId, allow) {
      const record = pending.get(requestId)
      if (!record || record.runId !== runId) return false
      const done = allow
        ? settle(record, allowResponse(), 'allow')
        : settle(record, denyResponse('user'), 'deny')
      if (done) emit()
      return done
    },
    denyRun(runId, reason) {
      let changed = false
      for (const record of [...pending.values()]) {
        if (record.runId === runId)
          changed = settle(record, denyResponse(reason), 'deny') || changed
      }
      if (changed) emit()
    },
    closeAll() {
      closed = true
      let changed = false
      for (const record of [...pending.values()]) {
        changed = settle(record, denyResponse('quit'), 'deny') || changed
      }
      if (changed) emit()
    },
    pendingFor(runId) {
      const out: ApprovalView[] = []
      for (const record of pending.values()) {
        if (record.runId === runId) out.push({ ...record.view })
      }
      return out
    },
    pendingCount: () => pending.size,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/** Request ids are UUIDs from main; run ids too (see handleStopRequest). */
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

/**
 * `runs:decide` (trusted IPC): `{runId, requestId, decision: 'allow' | 'deny'}`. Anything else is
 * refused unseen; an unknown, already answered or other run's request is a no-op (`ok: false`).
 */
export function handleDecideRequest(
  raw: unknown,
  deps: { approvals: Pick<Approvals, 'decide'> }
): RunDecideResult {
  if (typeof raw !== 'object' || raw === null) return { ok: false }
  const request = raw as Partial<Record<'runId' | 'requestId' | 'decision', unknown>>
  const { runId, requestId, decision } = request
  if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) return { ok: false }
  if (typeof requestId !== 'string' || !ID_PATTERN.test(requestId)) return { ok: false }
  if (decision !== 'allow' && decision !== 'deny') return { ok: false }
  return { ok: deps.approvals.decide(runId, requestId, decision === 'allow') }
}
