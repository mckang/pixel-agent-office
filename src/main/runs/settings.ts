// Per-run `--settings` JSON for app-started runs (command-center US-003, ADR-010 decision 3).
// Electron-free and pure. The JSON holds exactly one synchronous `PermissionRequest` command hook;
// Claude Code merges it with the user's own settings for this run only, so terminal sessions never
// load it and never wait on the app (SLO-4). The global ADR-002 hooks (hooks/command.ts) are not
// touched and stay async.
//
// The command is a sibling of `buildHookCommand` with the same hardening (`set +xa`, the token
// read from its file at run time, `/usr/bin/curl -q` so no .curlrc is read, header lines handed
// to curl on fd 4 by the builtin `printf`, so neither the token nor the run secret is ever in an
// argv). It POSTs the hook's stdin to `/runs/permission` with the token, run id and run secret
// headers (the last two from the run's environment) and waits for the user's answer. The
// response body is printed only when the app answered HTTP 200 with a JSON object; every failure
// (no token, no run env, app closed or hung, refused, timed out, malformed) prints nothing and
// exits 0, and the `-p` run then denies the call because nobody approved it.
import { shellQuote } from '../hooks/command'

/** How long a pending approval waits for the user before it is denied (ADR-010 decision 4). */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000
/** Claude Code's timeout for the hook: the approval timeout + 30 s (ADR-010 decision 3). */
export const PERMISSION_HOOK_EXTRA_SECONDS = 30
/**
 * curl's own limit past the approval timeout, so the app's timeout denial (sent at the approval
 * timeout) arrives before curl gives up, and curl still gives up before Claude Code's hook timeout.
 */
export const PERMISSION_CURL_EXTRA_SECONDS = 15

/** Env var holding the run's secret (32 random bytes, hex); only in the run's environment. */
export const RUN_SECRET_ENV = 'PIXEL_OFFICE_RUN_SECRET'
/** Request headers of `/runs/permission` (lower case, as Node exposes them). */
export const RUN_HEADER = 'x-pixel-office-run'
export const RUN_SECRET_HEADER = 'x-pixel-office-run-secret'
export const PERMISSION_PATH = '/runs/permission'
/** Identifies the per-run hook command (never written to settings.json). */
export const RUN_HOOK_MARKER = '# pixel-office-run-hook v1'

export interface PermissionHookOptions {
  /** `<userData>/token`, read by the hook at run time. */
  tokenPath: string
  /** The app's Unix socket (see socketPath.ts). */
  socketPath: string
  /** Approval timeout in ms (default APPROVAL_TIMEOUT_MS). */
  approvalTimeoutMs?: number
}

const approvalSeconds = (options: PermissionHookOptions): number =>
  Math.max(1, Math.ceil((options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS) / 1000))

/** Claude Code's `timeout` (seconds) for the per-run hook. */
export function permissionHookTimeoutSeconds(options: PermissionHookOptions): number {
  return approvalSeconds(options) + PERMISSION_HOOK_EXTRA_SECONDS
}

/**
 * One-line `sh` command for the per-run PermissionRequest hook. Prints the app's decision JSON
 * on HTTP 200 only; otherwise prints nothing. Always exits 0.
 */
export function buildPermissionHookCommand(options: PermissionHookOptions): string {
  const token = shellQuote(options.tokenPath)
  const socket = shellQuote(options.socketPath)
  const curlSeconds = approvalSeconds(options) + PERMISSION_CURL_EXTRA_SECONDS
  return [
    // As in buildHookCommand: xtrace / allexport off before anything secret is read.
    `set +xa`,
    `t=`,
    `o=`,
    `read -r t 2>/dev/null <${token}`,
    `[ -n "$t" ] || exit 0`,
    // Not an app-started run (or a broken env): nothing to ask, the CLI denies.
    `[ -n "$PIXEL_OFFICE_RUN_ID" ] || exit 0`,
    `[ -n "$PIXEL_OFFICE_RUN_SECRET" ] || exit 0`,
    `[ -e /dev/fd/0 ] || (exec 3<&0) 2>/dev/null || exit 0`,
    `exec 3<&0`,
    // `-w '%{http_code}'` appends the status after the body, so only a 200 whose body is a JSON
    // object (ends in `}`) is printed; `-f` also drops the body of any 4xx / 5xx. stderr and
    // curl's exit status are ignored: a failure leaves `o` without the `}200` ending.
    `o=$(printf 'X-Pixel-Office-Token: %s\\nX-Pixel-Office-Run: %s\\nX-Pixel-Office-Run-Secret: %s\\n'` +
      ` "$t" "$PIXEL_OFFICE_RUN_ID" "$PIXEL_OFFICE_RUN_SECRET" | { /usr/bin/curl -q -s -f` +
      ` -m ${curlSeconds} --connect-timeout 1 --unix-socket ${socket} --data-binary @-` +
      ` -H 'Content-Type: application/json' -H @/dev/fd/4 -w '%{http_code}'` +
      ` http://localhost${PERMISSION_PATH} 4<&0 <&3 2>/dev/null; })`,
    `case "$o" in *'}200') printf '%s\\n' "\${o%200}" ;; esac`,
    `exit 0 ${RUN_HOOK_MARKER}`
  ].join('; ')
}

/** The `--settings` value: one synchronous PermissionRequest command hook (no matcher). */
export function buildRunSettings(options: PermissionHookOptions): string {
  return JSON.stringify({
    hooks: {
      PermissionRequest: [
        {
          hooks: [
            {
              type: 'command',
              command: buildPermissionHookCommand(options),
              timeout: permissionHookTimeoutSeconds(options)
            }
          ]
        }
      ]
    }
  })
}
