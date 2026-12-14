// Replay records (replay US-001, ADR-012 decision 1): the allow-listed, compact form of an
// accepted IngestEvent that is written to the local store. Electron-free and pure.
//
// Privacy by allow-list: only the fields below are ever copied. `target` (file basename, Bash
// command head, URL host) is NOT recorded; nor is anything the IngestEvent never had (tool
// input, prompts, messages, cwd, tokens, run task text, approval previews or results).
import type { IngestEvent, KnownHookEvent } from '../../shared/types'
import { KNOWN_HOOK_EVENTS } from '../../shared/types'
import { LIMITS, sanitizeDisplay } from '../ingest/schema'

/** One stored record (one NDJSON line). Short keys keep the store small. */
export interface ReplayRecord {
  /** receivedAt: when main received the event, ms since the epoch. */
  t: number
  /** Event kind (never 'unknown': such events are not recorded). */
  k: KnownHookEvent
  /** Session id. */
  s: string
  /** Project basename ('' when the event had no cwd). */
  p: string
  /** Agent id (subagent events). */
  a?: string
  /** Agent type. */
  at?: string
  /** Tool name (tool events). */
  tool?: string
  /** Tool use id (pairs a tool start with its finish). */
  u?: string
  /** Notification type (e.g. permission_prompt). */
  n?: string
  /** Permission mode. */
  pm?: string
}

/** Longest line the reader accepts; a record built here is always far below it. */
export const RECORD_MAX_LINE_BYTES = 2048

/**
 * Ids (session, agent, tool use) are kept only when they look like ids. A value with a path
 * separator, whitespace or anything else unexpected is dropped, so a hostile id can never put a
 * path or free text on disk.
 */
const ID = /^[A-Za-z0-9._:@+-]{1,128}$/
/** Labels (tool, agent type, notification type, permission mode): same idea, ≤ 64 chars. */
const LABEL = /^[A-Za-z0-9._:@+-]{1,64}$/
/** A project basename never contains a path separator; anything left is display text. */
const SEPARATORS = /[/\\]/

const KNOWN = new Set<string>(KNOWN_HOOK_EVENTS)

function idOf(value: unknown): string | undefined {
  return typeof value === 'string' && ID.test(value) ? value : undefined
}

function labelOf(value: unknown): string | undefined {
  return typeof value === 'string' && LABEL.test(value) ? value : undefined
}

/**
 * Projects repeat on almost every record, and sanitising is the costliest part of reading one
 * (replay US-002: the session index reads the whole store). A bounded memo of this pure
 * function: when full, the oldest entry goes (one per miss, never a clear-all), so a store with
 * hundreds of interleaved projects still hits (QA-US002-m1). Keys are at most 256 characters.
 */
export const PROJECT_MEMO_MAX = 1024
const projectMemo = new Map<string, string>()

function projectOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const known = projectMemo.get(value)
  if (known !== undefined) return known
  const parts = value.split(SEPARATORS)
  const project = sanitizeDisplay(parts[parts.length - 1] ?? '', LIMITS.project)
  if (value.length <= 256) {
    if (projectMemo.size >= PROJECT_MEMO_MAX) {
      const oldest = projectMemo.keys().next()
      if (!oldest.done) projectMemo.delete(oldest.value)
    }
    projectMemo.set(value, project)
  }
  return project
}

/**
 * The record for an accepted event, or undefined when it is not recorded: kind 'unknown' (it
 * does not change the office state), a session id that does not look like an id, or a time that
 * is not a finite positive number. The IngestEvent is already sanitized by the schema; the
 * checks here are defence in depth for what goes to disk.
 */
export function recordFields(event: IngestEvent): ReplayRecord | undefined {
  if (!KNOWN.has(event.kind)) return undefined
  const s = idOf(event.sessionId)
  if (s === undefined) return undefined
  const t = event.receivedAt
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return undefined
  const record: ReplayRecord = {
    t: Math.floor(t),
    k: event.kind as KnownHookEvent,
    s,
    p: projectOf(event.project) ?? ''
  }
  const a = idOf(event.agentId)
  if (a !== undefined) record.a = a
  const at = labelOf(event.agentType)
  if (at !== undefined) record.at = at
  const tool = labelOf(event.tool)
  if (tool !== undefined) record.tool = tool
  const u = idOf(event.toolUseId)
  if (u !== undefined) record.u = u
  const n = labelOf(event.notificationType)
  if (n !== undefined) record.n = n
  const pm = labelOf(event.permissionMode)
  if (pm !== undefined) record.pm = pm
  return record
}

/** The NDJSON line for a record (with the trailing newline). Keys in a fixed order. */
export function encodeRecord(record: ReplayRecord): string {
  const out: Record<string, unknown> = { t: record.t, k: record.k, s: record.s, p: record.p }
  for (const key of ['a', 'at', 'tool', 'u', 'n', 'pm'] as const) {
    if (record[key] !== undefined) out[key] = record[key]
  }
  return `${JSON.stringify(out)}\n`
}

/**
 * A stored line back as a record, or undefined when it is not a valid one (torn, corrupt or
 * hand-edited). Only the allow-listed keys are copied; values go through the same checks as
 * when they were written. Never throws.
 */
export function parseRecord(line: string): ReplayRecord | undefined {
  if (line.length === 0 || line.length > RECORD_MAX_LINE_BYTES) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const own = (key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined)
  const t = own('t')
  const k = own('k')
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return undefined
  if (typeof k !== 'string' || !KNOWN.has(k)) return undefined
  const s = idOf(own('s'))
  if (s === undefined) return undefined
  const p = own('p')
  const project = typeof p === 'string' ? projectOf(p) : undefined
  const record: ReplayRecord = { t: Math.floor(t), k: k as KnownHookEvent, s, p: project ?? '' }
  const a = idOf(own('a'))
  if (a !== undefined) record.a = a
  const at = labelOf(own('at'))
  if (at !== undefined) record.at = at
  const tool = labelOf(own('tool'))
  if (tool !== undefined) record.tool = tool
  const u = idOf(own('u'))
  if (u !== undefined) record.u = u
  const n = labelOf(own('n'))
  if (n !== undefined) record.n = n
  const pm = labelOf(own('pm'))
  if (pm !== undefined) record.pm = pm
  return record
}
