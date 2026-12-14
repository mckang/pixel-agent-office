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
/** Why a request was not allowed, as logged (SRE CC-SRE-2): a fixed enum, never request text. */
export type DecisionReason = DenyReason | 'client-gone'

/** Tools whose permission answer needs `updatedInput`, which the app never returns. */
const NEEDS_UPDATED_INPUT = new Set(['AskUserQuestion', 'ExitPlanMode'])
/** tool_input fields previewed for the tools that have one, first string wins. */
const PREVIEW_FIELDS = ['command', 'file_path', 'url', 'pattern'] as const
/** Tools whose PREVIEW_FIELDS value is what the user needs to see (sec CC-EPIC-L2). */
const FIELD_TOOLS = new Set([
  'Bash',
  'Read',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'NotebookRead',
  'BashOutput',
  'KillShell'
])
/** Longest file path part of a Write / Edit preview; the rest of the budget shows the content. */
const PREVIEW_PATH_MAX_CHARS = 120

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
 * (fewer when `max` is small: at most half of what is left after the marker) joined by ` … `,
 * followed by `(N chars)` (N = code points of the whole text), in at most `max` units. Never
 * splits a surrogate pair.
 */
export function capPreview(text: string, max = APPROVAL_PREVIEW_MAX_CHARS): string {
  return capLayout(text, max).out
}

/**
 * capPreview's result plus where it cut: `text[headEnd, tailStart)` is the part left out
 * (headEnd = tailStart = text.length when nothing was cut).
 */
function capLayout(text: string, max: number): { out: string; headEnd: number; tailStart: number } {
  if (text.length <= max) return { out: text, headEnd: text.length, tailStart: text.length }
  const marker = ` (${Array.from(text).length} chars)`
  const room = Math.max(0, max - PREVIEW_CUT.length - marker.length)
  const tailUnits = Math.min(PREVIEW_TAIL_CHARS, Math.floor(room / 2))
  const headUnits = room - tailUnits
  const headEnd = pairSafeEnd(text, headUnits)
  const tailStart = pairSafeStart(text, text.length - tailUnits)
  const head = text.slice(0, headEnd).trimEnd()
  const tail = text.slice(tailStart).trimStart()
  return { out: `${head}${PREVIEW_CUT}${tail}${marker}`, headEnd, tailStart }
}

/** Shown when a tool's input has nothing the card can show (sec CC-EPIC-L2). */
export const INPUT_NOT_SHOWN = 'Input not shown — Deny if unsure'
/** Shown for a Write / Edit whose new text is empty. */
export const EMPTY_TEXT = '(empty)'
/** Joins the `key: value` pairs of a generic preview. */
export const PAIR_SEPARATOR = ' · '

/** A whole value cleaned for display (nothing cut before cleaning; the body is ≤ 64 KiB). */
const clean = (value: string): string => sanitizeDisplay(value, value.length)

/** `record[field]` when it is a string, else undefined. */
function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = Object.hasOwn(record, field) ? record[field] : undefined
  return typeof value === 'string' ? value : undefined
}

/** Lines of a file body as written: 0 for '', a final newline does not start another line. */
function lineCountOf(content: string): number {
  if (content === '') return 0
  let lines = 1
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) lines++
  return content.endsWith('\n') ? lines - 1 : lines
}

/** The first non-empty PREVIEW_FIELDS value (cleaned and capped), or undefined when none. */
function fieldPreview(record: Record<string, unknown>): string | undefined {
  for (const field of PREVIEW_FIELDS) {
    const value = stringField(record, field)
    if (value === undefined || value === '') continue
    const text = clean(value)
    return text === '' ? UNPRINTABLE_PREVIEW : capPreview(text)
  }
  return undefined
}

/**
 * `<path><label>: <text>` in at most APPROVAL_PREVIEW_MAX_CHARS: the path (≤ 120, head + tail
 * when longer) and label first, the text head + tail in the rest. Undefined without a path.
 */
function pathAndText(path: string | undefined, label: string, text: string): string | undefined {
  if (path === undefined) return undefined
  const cleanPath = clean(path)
  if (cleanPath === '') return undefined
  const head = `${capPreview(cleanPath, PREVIEW_PATH_MAX_CHARS)}${label}`
  const body = clean(text)
  const shown = text === '' ? EMPTY_TEXT : body === '' ? UNPRINTABLE_PREVIEW : body
  return `${head}: ${capPreview(shown, APPROVAL_PREVIEW_MAX_CHARS - head.length - 2)}`
}

/** Write: path, `(N lines)` and the content's head + tail. */
function writePreview(record: Record<string, unknown>): string | undefined {
  const content = stringField(record, 'content') ?? ''
  const lines = lineCountOf(content)
  return pathAndText(
    stringField(record, 'file_path'),
    ` (${lines} ${lines === 1 ? 'line' : 'lines'})`,
    content
  )
}

/** Edit: path and the new text's head + tail. */
function editPreview(record: Record<string, unknown>): string | undefined {
  return pathAndText(stringField(record, 'file_path'), '', stringField(record, 'new_string') ?? '')
}

/** MultiEdit: path, `(N edits)` and every edit's new text, joined, head + tail. */
function multiEditPreview(record: Record<string, unknown>): string | undefined {
  const edits = Object.hasOwn(record, 'edits') ? record.edits : undefined
  if (!Array.isArray(edits)) return editPreview(record)
  const texts = edits.map((edit) =>
    typeof edit === 'object' && edit !== null && !Array.isArray(edit)
      ? (stringField(edit as Record<string, unknown>, 'new_string') ?? '')
      : ''
  )
  const label = ` (${edits.length} ${edits.length === 1 ? 'edit' : 'edits'})`
  return pathAndText(
    stringField(record, 'file_path'),
    label,
    texts.every((t) => t === '') ? '' : texts.join(PAIR_SEPARATOR)
  )
}

/** Deepest nesting a non-string field is serialised to; deeper counts as not shown. */
const PREVIEW_JSON_MAX_DEPTH = 32
/** Longest serialisation of one field (the body is ≤ 64 KiB); longer counts as not shown. */
const PREVIEW_JSON_MAX_UNITS = 128 * 1024

/** Thrown when a value cannot be shown as compact JSON within the guards. */
class NotSerialisable extends Error {}

/**
 * Compact JSON of a JSON-like value with object keys in code-unit order (stable whatever order
 * the payload used). Throws NotSerialisable on a cycle, a non-JSON value (undefined, function,
 * symbol, bigint), nesting deeper than PREVIEW_JSON_MAX_DEPTH or output longer than
 * PREVIEW_JSON_MAX_UNITS — such a field is never shown half-serialised.
 */
function compactJson(value: unknown): string {
  const parts: string[] = []
  let units = 0
  const seen = new Set<object>()
  const emit = (part: string): void => {
    units += part.length
    if (units > PREVIEW_JSON_MAX_UNITS) throw new NotSerialisable()
    parts.push(part)
  }
  const walk = (node: unknown, depth: number): void => {
    if (node === null) return emit('null')
    switch (typeof node) {
      case 'string':
        return emit(JSON.stringify(node))
      case 'boolean':
        return emit(node ? 'true' : 'false')
      case 'number':
        return emit(Number.isFinite(node) ? JSON.stringify(node) : 'null')
      case 'object':
        break
      default:
        throw new NotSerialisable()
    }
    const object = node as object
    if (depth >= PREVIEW_JSON_MAX_DEPTH || seen.has(object)) throw new NotSerialisable()
    seen.add(object)
    if (Array.isArray(object)) {
      emit('[')
      object.forEach((item: unknown, index) => {
        if (index > 0) emit(',')
        walk(item, depth + 1)
      })
      emit(']')
    } else {
      const record = object as Record<string, unknown>
      emit('{')
      Object.keys(record)
        .sort()
        .forEach((key, index) => {
          if (index > 0) emit(',')
          emit(`${JSON.stringify(key)}:`)
          walk(record[key], depth + 1)
        })
      emit('}')
    }
    seen.delete(object)
  }
  walk(value, 0)
  return parts.join('')
}

/** `(+N field(s) not shown)`, appended to a generic preview that left whole fields out. */
export const fieldsNotShown = (count: number): string =>
  `(+${count} ${count === 1 ? 'field' : 'fields'} not shown)`

/**
 * Any other tool (MCP tools included): `key: value` for each field with something printable —
 * strings as they are, every other value as compact JSON (sec CC-EPIC-L3: arrays, objects,
 * numbers, booleans and null are never dropped silently) — keys in code-unit order, cleaned,
 * joined and capped as one text (head + tail + length marker). When a whole field is left out
 * (not serialisable, or entirely inside the cut middle), ` (+N fields not shown)` is appended;
 * its length is reserved before capping, so the cap never cuts it and the total stays ≤ 300.
 * Undefined when no field is printable.
 */
function pairsPreview(record: Record<string, unknown>): string | undefined {
  const pairs: string[] = []
  const keys = Object.keys(record).sort()
  let omitted = 0
  for (const key of keys) {
    const value = record[key]
    let raw: string
    if (typeof value === 'string') {
      raw = value
    } else {
      try {
        raw = compactJson(value)
      } catch {
        omitted++
        continue
      }
    }
    const name = clean(key)
    const text = clean(raw)
    if (text === '') continue
    pairs.push(`${name === '' ? '?' : name}: ${text}`)
  }
  if (pairs.length === 0) return undefined
  const joined = pairs.join(PAIR_SEPARATOR)
  if (omitted === 0 && joined.length <= APPROVAL_PREVIEW_MAX_CHARS) return joined
  // Reserve the longest note this record can need (N ≤ number of keys).
  const reserved = 1 + fieldsNotShown(keys.length).length
  const { out, headEnd, tailStart } = capLayout(joined, APPROVAL_PREVIEW_MAX_CHARS - reserved)
  let hidden = 0
  let start = 0
  for (const pair of pairs) {
    const end = start + pair.length
    if (start >= headEnd && end <= tailStart) hidden++
    start = end + PAIR_SEPARATOR.length
  }
  const notShown = omitted + hidden
  // Nothing left out whole: the cut (if any) is marked by capPreview alone, with the full budget.
  if (notShown === 0) return capPreview(joined)
  return `${out} ${fieldsNotShown(notShown)}`
}

/** Preview builders of the tools that need more than PREVIEW_FIELDS (sec CC-EPIC-L2). */
const TOOL_PREVIEWS: Record<string, (record: Record<string, unknown>) => string | undefined> = {
  Write: writePreview,
  Edit: editPreview,
  MultiEdit: multiEditPreview
}

/**
 * Display preview of the tool input, one line of at most APPROVAL_PREVIEW_MAX_CHARS (sec L1 /
 * QA F1, per tool since sec CC-EPIC-L2). Every value is cleaned as a whole (control, format, bidi
 * and zero-width characters removed, whitespace runs — newlines included — collapsed to one
 * space; the body is already ≤ 64 KiB, so nothing is cut before cleaning), then capped with
 * head + tail + length marker whenever anything is left out.
 * - Write: `<file_path> (N lines): <content>`; Edit: `<file_path>: <new_string>`; MultiEdit:
 *   `<file_path> (N edits): <new_string> · …`.
 * - Bash, Read, Glob, Grep, WebFetch and the like: the first non-empty command / file_path / url
 *   / pattern; a value with nothing printable shows UNPRINTABLE_PREVIEW.
 * - Any other tool, or one of the above without its fields: `key: value` pairs, non-string
 *   values as compact JSON, `(+N fields not shown)` when whole fields are left out.
 * - Nothing printable at all: INPUT_NOT_SHOWN, so the card never looks complete when it is not.
 * Never logged.
 */
export function previewOf(payload: Record<string, unknown>): string {
  const input = Object.hasOwn(payload, 'tool_input') ? payload.tool_input : undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return INPUT_NOT_SHOWN
  const record = input as Record<string, unknown>
  const tool = Object.hasOwn(payload, 'tool_name') ? payload.tool_name : undefined
  const name = typeof tool === 'string' ? tool : ''
  const special = Object.hasOwn(TOOL_PREVIEWS, name) ? TOOL_PREVIEWS[name] : undefined
  const preview =
    (special ? special(record) : FIELD_TOOLS.has(name) ? fieldPreview(record) : undefined) ??
    pairsPreview(record)
  return preview ?? INPUT_NOT_SHOWN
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

  const log = (
    runId: string,
    decision: 'allow' | 'deny' | 'timeout',
    tool: string,
    reason?: DecisionReason
  ): void => {
    logger.info('approval decided', {
      runId,
      decision,
      tool: tool || 'unknown',
      ...(reason !== undefined && { reason })
    })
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
    kind: 'allow' | 'deny' | 'timeout',
    reason?: DecisionReason
  ): boolean => {
    if (pending.get(record.view.requestId) !== record) return false
    pending.delete(record.view.requestId)
    timers.clearTimeout(record.timer)
    log(record.runId, kind, record.view.tool, reason)
    if (decision) send(record.respond, decision)
    return true
  }

  const immediate = (
    runId: string,
    tool: string,
    reason: DenyReason,
    respond: (decision: PermissionDecision) => void
  ): PendingHandle => {
    log(runId, 'deny', tool, reason)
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
        if (settle(record, denyResponse('timeout'), 'timeout', 'timeout')) emit()
      }, timeoutMs)
      pending.set(requestId, record)
      emit()
      return {
        // Client gone (CLI stopped, curl gave up): nobody to answer, the CLI has denied.
        cancel: () => {
          if (settle(record, undefined, 'deny', 'client-gone')) emit()
        }
      }
    },
    decide(runId, requestId, allow) {
      const record = pending.get(requestId)
      if (!record || record.runId !== runId) return false
      const done = allow
        ? settle(record, allowResponse(), 'allow')
        : settle(record, denyResponse('user'), 'deny', 'user')
      if (done) emit()
      return done
    },
    denyRun(runId, reason) {
      let changed = false
      for (const record of [...pending.values()]) {
        if (record.runId === runId)
          changed = settle(record, denyResponse(reason), 'deny', reason) || changed
      }
      if (changed) emit()
    },
    closeAll() {
      closed = true
      let changed = false
      for (const record of [...pending.values()]) {
        changed = settle(record, denyResponse('quit'), 'deny', 'quit') || changed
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
