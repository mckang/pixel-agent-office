// Locates the user's installed `claude` CLI and checks its version (command-center, ADR-010
// decision 2). Resolved once per app run: the login shell's `command -v claude` (3 s cap), then
// the known install dirs. The file must be a regular executable and `claude --version` at least
// MIN_CLI_VERSION. The same login-shell call also prints the shell's PATH (QA F4): sanitised, it
// is the PATH of the `--version` check and of the run, so an npm-installed `claude`
// (`#!/usr/bin/env node`) works when the app was launched from Finder (launchd's minimal PATH).
// A good result is cached; a failed one is checked again on the next run. Logs carry the version
// only, never a path or the environment. Electron-free; I/O is injectable.
import { spawn } from 'node:child_process'
import { constants, type Stats } from 'node:fs'
import { access as fsAccess, stat as fsStat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { silentLogger, type Logger } from '../logger'

/** Oldest supported CLI: Manual-mode default for `-p` and PermissionRequest decisions (ADR-010). */
export const MIN_CLI_VERSION = '2.1.302'
/** Cap on the login-shell lookup (slow or noisy rc files). */
export const SHELL_LOOKUP_TIMEOUT_MS = 3_000
/** Cap on `claude --version`. */
export const VERSION_TIMEOUT_MS = 5_000
/** Output kept from a helper process; the rest is dropped. */
const CAPTURE_MAX_BYTES = 64 * 1024

/** Marks the PATH line in the login-shell output. */
const PATH_MARKER = '__PIXEL_OFFICE_PATH__='
/**
 * Login-shell script: the CLI's path (`command -v`), then the shell's PATH on its own line after
 * PATH_MARKER. printf runs last, so the script exits 0 even when `claude` is not on the PATH.
 */
export const SHELL_LOOKUP_SCRIPT = `command -v claude; printf '\\n${PATH_MARKER}%s\\n' "$PATH"`
/** Bounds of a PATH taken from the login shell. */
const SHELL_PATH_MAX_ENTRIES = 64
const SHELL_PATH_ENTRY_MAX_CHARS = 1024
export const SHELL_PATH_MAX_CHARS = 8 * 1024

export type CliCheck =
  | {
      ok: true
      path: string
      version: string
      /** The login shell's PATH (sanitised), when it was captured: the run's PATH. */
      envPath?: string
    }
  | { ok: false; reason: CliFailure; version?: string }

/**
 * Why the CLI cannot be used: none found, too old, or `claude --version` failed, timed out or
 * printed no version (`unreadable`, SRE CC-SRE-6; e.g. an npm `claude` without `node` on PATH).
 */
export type CliFailure = 'not-found' | 'unsupported' | 'unreadable'

/** Fixed messages for the panel; they never include a path. */
export const CLI_MESSAGES = {
  'not-found': 'Claude Code (`claude`) was not found. Install it, then try again.',
  unsupported: `This version of Claude Code is not supported. Update to ${MIN_CLI_VERSION} or newer.`,
  unreadable:
    'Could not run `claude --version`. Check that Claude Code works in Terminal, then try again.'
} as const satisfies Record<CliFailure, string>

/** Why a helper process gave no output: killed at its time cap, or it exited non-zero / failed. */
export type CaptureFailure = 'timeout' | 'exit'

/**
 * Stdout of a helper process, or undefined when it failed, timed out or could not start (then
 * `onFailure`, if given, is told which).
 */
export type CaptureFn = (
  file: string,
  args: string[],
  options: {
    timeoutMs: number
    env?: NodeJS.ProcessEnv
    onFailure?: (reason: CaptureFailure) => void
  }
) => Promise<string | undefined>

export interface CliDeps {
  /** The user's login shell (`$SHELL`); skipped unless it is an absolute path. */
  shell?: string
  home: string
  env?: NodeJS.ProcessEnv
  capture?: CaptureFn
  stat?: (path: string) => Promise<Pick<Stats, 'isFile'>>
  /** Resolves when `path` is executable by us (X_OK); rejects otherwise. */
  access?: (path: string, mode: number) => Promise<void>
  logger?: Logger
  /**
   * E2E only (`testClaudePathFor`, never in a packaged app): the one candidate checked; the login
   * shell and the known dirs are skipped. The usual file, executable and version checks apply.
   */
  override?: string
}

/** `x.y.z` as numbers from `claude --version` output (`2.1.339 (Claude Code)`). */
export function parseCliVersion(output: string): [number, number, number] | undefined {
  const match = /(?:^|\s)v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?=$|[\s(-])/m.exec(output)
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Negative, zero or positive like a sort comparator. */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** Known install locations, after the login shell (ADR-010 decision 2). */
export function knownCliPaths(home: string): string[] {
  return [join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
}

/**
 * Runs `file args` without a shell, stdin closed, and returns its stdout (capped) when it exits
 * 0 within the timeout. Never rejects.
 */
export const captureOutput: CaptureFn = (file, args, { timeoutMs, env, onFailure }) =>
  new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (value: string | undefined, failure: CaptureFailure = 'exit'): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (value === undefined) onFailure?.(failure)
      resolve(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], env, shell: false })
    } catch {
      onFailure?.('exit')
      resolve(undefined)
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(undefined, 'timeout')
    }, timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (out.length < CAPTURE_MAX_BYTES) out += chunk.slice(0, CAPTURE_MAX_BYTES - out.length)
    })
    child.on('error', () => finish(undefined))
    child.on('close', (code) => finish(code === 0 ? out : undefined))
  })

/**
 * A PATH value from the login shell, made safe to hand to a child: absolute entries only, no
 * control characters, each ≤ 1024 chars, de-duplicated, at most 64 entries and
 * SHELL_PATH_MAX_CHARS in total. Undefined when nothing usable is left.
 */
export function sanitizeShellPath(raw: string): string | undefined {
  const kept: string[] = []
  let length = 0
  for (const entry of raw.split(':')) {
    if (kept.length >= SHELL_PATH_MAX_ENTRIES) break
    if (
      entry.length === 0 ||
      entry.length > SHELL_PATH_ENTRY_MAX_CHARS ||
      !isAbsolute(entry) ||
      /\p{Cc}/u.test(entry) ||
      kept.includes(entry)
    ) {
      continue
    }
    const added = entry.length + (kept.length > 0 ? 1 : 0)
    if (length + added > SHELL_PATH_MAX_CHARS) break
    kept.push(entry)
    length += added
  }
  return kept.length > 0 ? kept.join(':') : undefined
}

/** The PATH after the last marker line of SHELL_LOOKUP_SCRIPT's output, sanitised. */
function shellPathOf(output: string): string | undefined {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith(PATH_MARKER))
  const last = lines.at(-1)
  return last === undefined ? undefined : sanitizeShellPath(last.slice(PATH_MARKER.length))
}

/** The last absolute path printed by `command -v` (login shells may print banners first). */
function lastAbsoluteLine(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= 1024 && isAbsolute(line))
  return lines.at(-1)
}

async function isRegularExecutable(
  path: string,
  deps: Required<Omit<CliDeps, 'override'>>
): Promise<boolean> {
  try {
    if (!(await deps.stat(path)).isFile()) return false
    await deps.access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function withDefaults(deps: CliDeps): Required<Omit<CliDeps, 'override'>> & CliDeps {
  return {
    ...(deps.override !== undefined && { override: deps.override }),
    shell: deps.shell ?? '',
    home: deps.home,
    env: deps.env ?? process.env,
    capture: deps.capture ?? captureOutput,
    stat: deps.stat ?? fsStat,
    access: deps.access ?? fsAccess,
    logger: deps.logger ?? silentLogger
  }
}

/** Discovery result: the CLI path, and the login shell's PATH when it was captured. */
async function discover(input: CliDeps): Promise<{ path?: string; envPath?: string }> {
  const deps = withDefaults(input)
  if (deps.override !== undefined) {
    return (await isRegularExecutable(deps.override, deps)) ? { path: deps.override } : {}
  }
  const candidates: string[] = []
  let envPath: string | undefined
  if (deps.shell && isAbsolute(deps.shell)) {
    let failure: CaptureFailure = 'exit'
    const out = await deps.capture(deps.shell, ['-lc', SHELL_LOOKUP_SCRIPT], {
      timeoutMs: SHELL_LOOKUP_TIMEOUT_MS,
      env: deps.env,
      onFailure: (reason) => {
        failure = reason
      }
    })
    const found = out === undefined ? undefined : lastAbsoluteLine(out)
    if (found) candidates.push(found)
    envPath = out === undefined ? undefined : shellPathOf(out)
    // SRE CC-SRE-6: once per discovery, a fixed reason only (never the shell, its output or PATH).
    // Without the shell's PATH the run gets the app's own PATH (launchd's minimal one from Finder).
    if (out === undefined || envPath === undefined) {
      deps.logger.warn('login shell lookup failed', {
        reason: out === undefined ? failure : 'no-path'
      })
    }
  }
  candidates.push(...knownCliPaths(deps.home))
  for (const candidate of candidates) {
    if (await isRegularExecutable(candidate, deps)) {
      return { path: candidate, ...(envPath !== undefined && { envPath }) }
    }
  }
  return {}
}

/** The first usable `claude`: login shell lookup, then the known dirs. */
export async function discoverCli(input: CliDeps): Promise<string | undefined> {
  return (await discover(input)).path
}

/** Discovery plus the version gate. Never throws. */
export async function checkCli(input: CliDeps): Promise<CliCheck> {
  const deps = withDefaults(input)
  const { path, envPath } = await discover(deps)
  if (!path) {
    deps.logger.warn('claude CLI not found')
    return { ok: false, reason: 'not-found' }
  }
  // The login shell's PATH (if captured), as the run will have it.
  const out = await deps.capture(path, ['--version'], {
    timeoutMs: VERSION_TIMEOUT_MS,
    env: envPath === undefined ? deps.env : { ...deps.env, PATH: envPath }
  })
  const parsed = out === undefined ? undefined : parseCliVersion(out)
  if (!parsed) {
    deps.logger.warn('claude CLI version unreadable')
    return { ok: false, reason: 'unreadable' }
  }
  const version = parsed.join('.')
  const minimum = parseCliVersion(MIN_CLI_VERSION)!
  if (compareVersions(parsed, minimum) < 0) {
    deps.logger.warn('claude CLI version unsupported', { version, minimum: MIN_CLI_VERSION })
    return { ok: false, reason: 'unsupported', version }
  }
  deps.logger.info('claude CLI found', { version })
  return { ok: true, path, version, ...(envPath !== undefined && { envPath }) }
}

export interface CliResolver {
  /** The cached good result, or a fresh check (concurrent calls share one check). */
  resolve: () => Promise<CliCheck>
  /** Drops the cached result (e.g. the spawn of a cached path failed), so the next run re-checks. */
  invalidate: () => void
}

export function createCliResolver(deps: CliDeps): CliResolver {
  let cached: CliCheck | undefined
  let inFlight: Promise<CliCheck> | undefined
  return {
    resolve() {
      if (cached?.ok) return Promise.resolve(cached)
      inFlight ??= checkCli(deps).then((result) => {
        cached = result
        inFlight = undefined
        return result
      })
      return inFlight
    },
    invalidate() {
      cached = undefined
    }
  }
}
