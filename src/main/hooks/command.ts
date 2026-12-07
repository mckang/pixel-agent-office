// Claude Code hook command generator (ADR-002 §1–2, event-ingest US-003). Electron-free and pure:
// builds the `hooks` fragment for ~/.claude/settings.json; writing it is the installer's job.
//
// The command must never slow down, block or influence Claude Code:
// - `async: true` command hooks cannot block or decide; their stdout could still reach Claude as
//   additionalContext/systemMessage, so all output is discarded and the exit status is always 0.
// - Never `type: "http"` (its response body is parsed as a hook decision) and never
//   `onFailure: "block"`.
// - The token is read from the token file at run time. It is never a literal in settings.json,
//   and never in any process's argv: `printf` is a shell builtin and hands the header line to curl
//   on fd 4 (`-H @/dev/fd/4`), while curl reads the event body from the original stdin (fd 3).
// - Shell-neutral: tested with sh (Claude Code runs hooks with `sh -c`), bash, dash and zsh.
import { KNOWN_HOOK_EVENTS, type KnownHookEvent } from '../../shared/types'

/** Identifies our entries in settings.json so they can be found, updated and removed later. */
export const HOOK_MARKER = '# pixel-office-hook v1'
/** Any version of the marker, at the end of a command. */
const MARKER_PATTERN = /(?:^|\s)# pixel-office-hook v\d+\s*$/

/** Events we register for: exactly the events the ingest schema knows (US-002 AC2). */
export const HOOK_EVENTS: readonly KnownHookEvent[] = KNOWN_HOOK_EVENTS

/** Seconds Claude Code allows the hook; curl gives up after 1 s on its own (`-m 1`). */
export const HOOK_TIMEOUT_SECONDS = 5

export interface HookCommandOptions {
  /** `<userData>/token`, read by the hook at run time. */
  tokenPath: string
  /** The app's Unix socket (see socketPath.ts). */
  socketPath: string
}

export interface HookHandler {
  type: 'command'
  command: string
  async: true
  timeout: number
}

/** A settings.json matcher group; no `matcher`, so it applies to every tool / source. */
export interface HookMatcherGroup {
  hooks: HookHandler[]
}

export type HookEntries = Record<KnownHookEvent, HookMatcherGroup[]>

/**
 * POSIX single-quoting: `it's` → `'it'\''s'`. Refuses NUL (cannot be passed through argv) and
 * line breaks (the command must stay one line, and the marker must stay on that line).
 */
export function shellQuote(value: string): string {
  if (/[\0\n\r]/.test(value)) throw new Error('path contains NUL or a line break')
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * One-line `sh` command that POSTs the hook's stdin to the app. Exits 0 silently when the token
 * file is missing/empty/unreadable, the app is closed (no socket) or hung (curl `-m 1`).
 */
export function buildHookCommand(options: HookCommandOptions): string {
  const token = shellQuote(options.tokenPath)
  const socket = shellQuote(options.socketPath)
  return [
    // An inherited SHELLOPTS (bash) can turn on xtrace/allexport, which would print the token to
    // stderr or export it to curl's environment; switch both off before the token is read.
    `set +xa`,
    // `t=` so an inherited environment variable is never sent. `read` is a builtin (no extra
    // process); 2>/dev/null comes first so a failed open is quiet. Its status is ignored so a
    // file without a final newline still works; an empty `t` means no usable token.
    `t=`,
    `read -r t 2>/dev/null <${token}`,
    `[ -n "$t" ] || exit 0`,
    // With fd 0 not open at all, `exec 3<&0` is a fatal, noisy redirection error (exit 1/2);
    // `[ -e /dev/fd/0 ]` is a quiet check in sh, bash, dash and zsh. On a loaded macOS machine it
    // is rarely false although fd 0 is an open pipe (seen ~1 in 6000 runs: the event was dropped,
    // US-007 M2), so a false result is confirmed by dup-ing fd 0 in a subshell (no filesystem
    // lookup; fails quietly only when fd 0 is really closed). The subshell costs a fork, on that
    // rare path only.
    `[ -e /dev/fd/0 ] || (exec 3<&0) 2>/dev/null || exit 0`,
    // Keep the event body (stdin) on fd 3; the pipe from printf becomes fd 4 for the header.
    // The fd swap sits inside `{ …; }` so it is curl's only stdin redirection: zsh (MULTIOS)
    // would otherwise concatenate the pipe and fd 3 into curl's stdin.
    // `/usr/bin/curl` (no PATH lookup) with `-q` first, so no user .curlrc is read (it could
    // add retries or write a trace file holding the token and the event body).
    `exec 3<&0`,
    `printf 'X-Pixel-Office-Token: %s\\n' "$t" | { /usr/bin/curl -q -s -m 1 --connect-timeout 0.25` +
      ` --unix-socket ${socket} --data-binary @- -H 'Content-Type: application/json'` +
      ` -H @/dev/fd/4 http://localhost/events 4<&0 <&3 >/dev/null 2>&1; }`,
    `exit 0 ${HOOK_MARKER}`
  ].join('; ')
}

/** The `hooks` fragment: one async command handler per event, no matcher. */
export function buildHookEntries(options: HookCommandOptions): HookEntries {
  const command = buildHookCommand(options)
  const entries = {} as HookEntries
  for (const event of HOOK_EVENTS) {
    entries[event] = [
      { hooks: [{ type: 'command', command, async: true, timeout: HOOK_TIMEOUT_SECONDS }] }
    ]
  }
  return entries
}

/**
 * True for a handler (`{ type, command }`) or matcher group (`{ hooks: [...] }`) that we wrote,
 * recognised by the marker at the end of its command (any marker version).
 */
export function isPixelOfficeHook(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
  const record = entry as Record<string, unknown>
  if (typeof record.command === 'string') {
    return record.type === 'command' && MARKER_PATTERN.test(record.command)
  }
  if (Array.isArray(record.hooks)) return record.hooks.some((hook) => isPixelOfficeHook(hook))
  return false
}
