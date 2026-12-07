// Allowlist schema for Claude Code hook events (ADR-002 §4): untrusted JSON → IngestEvent.
// The output is a fresh object built field by field; nothing from the input is spread or kept
// by reference. Electron-free.
import { posix } from 'node:path'
import { KNOWN_HOOK_EVENTS, type IngestEvent, type KnownHookEvent } from '../../shared/types'

/** Display caps in UTF-16 code units (never splitting a surrogate pair). */
export const LIMITS = {
  name: 64,
  target: 120,
  project: 64,
  id: 128,
  /** tool name, agent type, notification type, permission mode */
  label: 64,
  /** Bash command head inside `target` */
  commandHead: 40
} as const

export type SchemaResult = { ok: true; event: IngestEvent } | { ok: false; error: string }

const KNOWN = new Set<string>(KNOWN_HOOK_EVENTS)
const TOOL_EVENTS = new Set<string>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])

/**
 * Builds an IngestEvent from a parsed hook payload. Rejects (→ 400) a payload without a usable
 * `session_id` or `hook_event_name`; an unknown event name is accepted as kind 'unknown' with
 * no optional fields. Prompts, messages, tool inputs/responses, transcript paths and every
 * other field are dropped.
 */
export function toIngestEvent(raw: unknown, receivedAt: number): SchemaResult {
  if (!isPlainRecord(raw)) return { ok: false, error: 'body must be a JSON object' }

  const rawName = ownString(raw, 'hook_event_name')
  const name = rawName === undefined ? '' : sanitizeDisplay(rawName, LIMITS.name)
  if (name === '') return { ok: false, error: 'missing hook_event_name' }

  const rawSession = ownString(raw, 'session_id')
  const sessionId = rawSession === undefined ? '' : sanitizeDisplay(rawSession, LIMITS.id)
  if (sessionId === '') return { ok: false, error: 'missing session_id' }

  const kind: IngestEvent['kind'] = KNOWN.has(rawName!) ? (rawName as KnownHookEvent) : 'unknown'
  const cwd = ownString(raw, 'cwd')
  const event: IngestEvent = {
    kind,
    name,
    sessionId,
    project: cwd === undefined ? '' : sanitizeDisplay(basenameOf(cwd), LIMITS.project),
    receivedAt
  }
  // Forward compatible: an unknown event is kept by name only.
  if (kind === 'unknown') return { ok: true, event }

  setIf(event, 'agentId', ownString(raw, 'agent_id'), LIMITS.id)
  setIf(event, 'agentType', ownString(raw, 'agent_type'), LIMITS.label)
  setIf(event, 'permissionMode', ownString(raw, 'permission_mode'), LIMITS.label)
  if (TOOL_EVENTS.has(kind)) {
    setIf(event, 'tool', ownString(raw, 'tool_name'), LIMITS.label)
    setIf(event, 'toolUseId', ownString(raw, 'tool_use_id'), LIMITS.id)
    // The target follows the tool name as displayed (sanitized).
    if (event.tool !== undefined) {
      setIf(event, 'target', targetOf(event.tool, ownValue(raw, 'tool_input')), LIMITS.target)
    }
  }
  if (kind === 'Notification') {
    setIf(event, 'notificationType', ownString(raw, 'notification_type'), LIMITS.label)
  }
  return { ok: true, event }
}

/**
 * A short, display-only summary of what a tool works on. Never the full input, and never text
 * that may be a literal secret: file tools give the file's basename, Grep/Glob the basename of
 * `path` or a `(pattern)` placeholder (the pattern itself is not kept), Bash the command head
 * (see `commandHead`), WebFetch the URL host, WebSearch a placeholder (the query is not kept),
 * Task/Agent the subagent type. Other tools → undefined. Not yet sanitized.
 */
export function targetOf(tool: string, toolInput: unknown): string | undefined {
  if (!isPlainRecord(toolInput)) return tool === 'WebSearch' ? '(search)' : undefined
  switch (tool) {
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit': {
      const path = ownString(toolInput, 'file_path') ?? ownString(toolInput, 'notebook_path')
      return path === undefined ? undefined : basenameOf(path)
    }
    case 'Grep':
    case 'Glob': {
      // A search pattern may be the very secret being hunted (`grep -r "AKIA…"`): never shown.
      const path = ownString(toolInput, 'path')
      const base = path === undefined ? '' : sanitizeDisplay(basenameOf(path), LIMITS.target)
      return base === '' ? PATTERN_PLACEHOLDER : base
    }
    case 'Bash': {
      const command = ownString(toolInput, 'command')
      return command === undefined ? undefined : commandHead(command)
    }
    case 'WebFetch': {
      const url = ownString(toolInput, 'url')
      return url === undefined ? undefined : urlHost(url)
    }
    case 'WebSearch':
      return '(search)'
    case 'Task':
    case 'Agent':
      return ownString(toolInput, 'subagent_type')
    default:
      return undefined
  }
}

/**
 * Code points removed outright: C0/C1 controls, format chars (incl. ZWJ, BOM), bidi controls,
 * lone surrogates, and letters that render blank (Hangul fillers U+115F/U+1160/U+3164/U+FFA0,
 * Braille blank U+2800).
 */
const REMOVED = /[\p{Cc}\p{Cf}\p{Bidi_Control}\p{Cs}\u115f\u1160\u3164\uffa0\u2800]/u
/** Combining marks: at most MAX_MARKS in a row are kept (no "Zalgo" floods). */
const MARK = /\p{M}/u
const MAX_MARKS = 2
/** Whitespace, including the control chars that act as whitespace (tab, newlines, NEL). */
const WHITESPACE = /[\s\x85]/u

/**
 * Display-safe copy of `text`: whitespace runs collapse to one space (trimmed at both ends);
 * C0/C1 controls, `\p{Cf}` (zero-width chars, BOM, …), `\p{Bidi_Control}`, lone surrogates and
 * blank-rendering letters are removed; at most two combining marks follow a base character;
 * a result of combining marks only is empty (so callers treat it as missing). The result is at
 * most `max` UTF-16 units and never ends inside a surrogate pair. Stops reading once `max` is
 * reached, and always returns a freshly built string (it never shares memory with a huge input).
 */
export function sanitizeDisplay(text: string, max: number): string {
  let out = ''
  let units = 0
  let pendingSpace = false
  let marks = 0
  let hasBase = false
  for (const ch of text) {
    if (WHITESPACE.test(ch) && ch !== '\ufeff') {
      pendingSpace = units > 0
      continue
    }
    if (REMOVED.test(ch)) continue
    const isMark = MARK.test(ch)
    // A pending space is a new base character, so it resets the mark run.
    if (isMark && (pendingSpace ? 0 : marks) >= MAX_MARKS) continue
    const add = (pendingSpace ? 1 : 0) + ch.length
    if (units + add > max) break
    if (pendingSpace) {
      out += ' '
      marks = 0
    }
    out += ch
    units += add
    pendingSpace = false
    if (isMark) {
      marks++
    } else {
      marks = 0
      hasBase = true
    }
  }
  return hasBase ? out : ''
}

/** Shown instead of a command head that may carry a secret. */
const COMMAND_PLACEHOLDER = '(command)'
/** Shown for Grep/Glob without a `path`; the pattern itself is never kept. */
const PATTERN_PLACEHOLDER = '(pattern)'
/** Longest first word shown; longer ones (inline tokens, long paths) become the placeholder. */
const MAX_FIRST_WORD = 24
/** A second word is shown only when it looks like a short subcommand (`run`, `install`, `status`). */
const SUBCOMMAND = /^[a-z][a-z-]{0,15}$/
/** Commands whose second word is data (possibly a secret), never a subcommand. */
const DATA_COMMANDS = new Set(['echo', 'printf', 'export', 'set', 'env', 'eval'])
/** Well-known credential prefixes (Anthropic/OpenAI/Stripe, AWS, GitHub, GitLab, Slack, Google). */
const TOKEN_PREFIX = /^(?:sk[-_]|rk_|pk_|AKIA|ASIA|gh[pousr]_|github_pat_|glpat-|xox[a-z]?-|AIza)/
const TOKEN_RUN = /[A-Za-z0-9_-]{20,}/g
/** Shell metacharacters and quotes; one inside the first word hides what actually runs. */
const SHELL_SPECIAL = /[;&|<>'"`\\(){}]/

/**
 * Display head of a shell command: the first word, plus the second when it is a short lowercase
 * subcommand (`npm run`, `git status`). Leading `VAR=value` words are skipped. Anything that may
 * be a literal secret gives `(command)` instead: a quoted, escaped, substituted or
 * metacharacter-glued assignment value, a first word that starts with `$` or is long or
 * token-like. A first word with a glued metacharacter or quote
 * is cut before it, with no second word. Echo-like commands never show their argument.
 */
function commandHead(command: string): string | undefined {
  const words = command.trim().split(/\s+/)
  let i = 0
  // Prefix assignments: `NAME=v`, `NAME+=v` and `name[i]=v` (EI-US003-L3).
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(words[i]!)) {
    // A quoted, escaped or expanded value can span words (`PGPASSWORD='a b' psql`,
    // `A=a\ b cmd`, `A=${X:-a b} cmd`), and a glued metacharacter (`A=1;echo pw`) starts another
    // command, so the next "word" is not the command (and may be a literal argument).
    if (SHELL_SPECIAL.test(words[i]!) || /\$[({]/.test(words[i]!)) return COMMAND_PLACEHOLDER
    i++
  }
  if (!words[i]) return undefined
  // A metacharacter or quote glued to the first word (`true;echo x`, `"echo" x`) hides the real
  // command: keep only the text before it, and never a second word.
  const raw = words[i]!
  const cut = raw.search(SHELL_SPECIAL)
  // A leading `$` (`${HOME}/bin/tool`, `$EDITOR`) is an expansion: what runs is not shown.
  if (cut === 0 || raw.startsWith('$')) return COMMAND_PLACEHOLDER
  // A command name almost never contains `=`; an unrecognised assignment shape may hold a value.
  if (raw.includes('=')) return COMMAND_PLACEHOLDER
  // Capped one past the limit so an over-long word is detected without copying all of it.
  const first = sanitizeDisplay(cut > 0 ? raw.slice(0, cut) : raw, MAX_FIRST_WORD + 1)
  if (first === '') return cut > 0 ? COMMAND_PLACEHOLDER : undefined
  if (first.length > MAX_FIRST_WORD || looksLikeToken(first)) return COMMAND_PLACEHOLDER
  const second = words[i + 1]
  const keepSecond =
    cut < 0 &&
    second !== undefined &&
    !DATA_COMMANDS.has(basenameOf(first)) &&
    SUBCOMMAND.test(second) &&
    !looksLikeToken(second)
  return sanitizeDisplay(keepSecond ? `${first} ${second}` : first, LIMITS.commandHead)
}

/** A known credential prefix, or a 20+ char run of token characters mixing letter cases/digits. */
function looksLikeToken(word: string): boolean {
  if (TOKEN_PREFIX.test(word)) return true
  for (const run of word.match(TOKEN_RUN) ?? []) {
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(run)).length
    if (classes >= 2) return true
  }
  return false
}

function urlHost(url: string): string | undefined {
  try {
    return new URL(url).host || undefined
  } catch {
    return undefined
  }
}

/** Last path segment (`/a/b/` → `b`); the input itself for a bare name. */
function basenameOf(path: string): string {
  return posix.basename(path) || path
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Own property only, so inherited keys such as `constructor` never count as input. */
function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function ownString(record: Record<string, unknown>, key: string): string | undefined {
  const value = ownValue(record, key)
  return typeof value === 'string' ? value : undefined
}

/** Sets an optional field only when the sanitized value is non-empty. */
function setIf(
  event: IngestEvent,
  field:
    | 'agentId'
    | 'agentType'
    | 'tool'
    | 'toolUseId'
    | 'target'
    | 'notificationType'
    | 'permissionMode',
  value: string | undefined,
  max: number
): void {
  if (value === undefined) return
  const clean = sanitizeDisplay(value, max)
  if (clean !== '') event[field] = clean
}
