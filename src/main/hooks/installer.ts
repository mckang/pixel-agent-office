// Claude Code user-settings installer for the Pixel Office hooks (ADR-002 §6, event-ingest
// US-004). Electron-free; the settings path and the fs are injected so tests run on temp files.
//
// Rules (AC3–AC5, security F-EI-US003-1):
// - Missing settings file → start from `{}`. Invalid JSON, a non-object, or a `hooks` shape we
//   cannot merge into → abort; the file is never touched.
// - Only handlers whose command carries our marker are added, replaced or removed, one handler at
//   a time: a user handler that shares a matcher group with ours stays. A group, an event array
//   or `hooks` is dropped only when our removal emptied it.
// - Before writing: a backup `<name>.pixel-office-backup-<timestamp>`, owner-only (the file's
//   mode & 0600: it may hold env secrets); then a temp file in the target's directory (same
//   mode) renamed over the target. After a successful rename only the newest HOOKS_BACKUPS_KEPT
//   backups of this path are kept (security EI-US004-L1); pruning never fails the change. The file is
//   hashed at plan time and again just before the rename; any difference → "settings changed,
//   try again" and nothing is written.
// - A symlinked settings.json (dotfiles repos) is written through: the link stays a link and its
//   target file is replaced atomically. A dangling link or a non-regular target → error.
// - A read-only settings file is respected (error, untouched), although a rename could replace it.
// - Never logs or returns file contents; JSON parse messages are not passed on (they quote input).
// - A UTF-8 BOM is refused (file untouched) with its own message; we do not strip it on write.
import { createHash, randomBytes } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HOOKS_BACKUPS_KEPT, type HooksAction, type HooksPlanChange } from '../../shared/types'
import {
  buildHookCommand,
  buildHookEntries,
  HOOK_EVENTS,
  isPixelOfficeHook,
  type HookCommandOptions,
  type HookMatcherGroup
} from './command'

/** Overrides the settings path (tests, E2E). Blank = unset. */
export const SETTINGS_PATH_ENV = 'PIXEL_OFFICE_CLAUDE_SETTINGS'
/** Set to `1` by the test runners: any use of the real ~/.claude/settings.json then throws. */
export const REAL_SETTINGS_GUARD_ENV = 'PIXEL_OFFICE_FORBID_REAL_CLAUDE_SETTINGS'
export const BACKUP_INFIX = '.pixel-office-backup-'
export const SETTINGS_CHANGED_MESSAGE = 'settings changed, try again'
export const BOM_MESSAGE = 'settings.json starts with a BOM — remove it and retry'
/** Backups are owner-only whatever the settings file's mode (they may hold env secrets). */
const BACKUP_MODE_MASK = 0o600
/** Mode of a settings file the installer creates (it may hold env secrets). */
const NEW_FILE_MODE = 0o600
const MISSING_HASH = 'missing'

export type Env = Record<string, string | undefined>

export type InstallerFs = Pick<
  typeof nodeFs,
  | 'accessSync'
  | 'chmodSync'
  | 'closeSync'
  | 'fsyncSync'
  | 'lstatSync'
  | 'mkdirSync'
  | 'openSync'
  | 'readdirSync'
  | 'readFileSync'
  | 'realpathSync'
  | 'renameSync'
  | 'rmSync'
  | 'statSync'
  | 'unlinkSync'
  | 'writeSync'
>

export interface InstallerOptions {
  /** settings.json path (see `resolveClaudeSettingsPath`). */
  settingsPath: string
  /** Where the hook command reads the token and sends events. */
  hook: HookCommandOptions
  fs?: InstallerFs
  /** Clock for the backup name. */
  now?: () => Date
  /** Environment checked for the test guard; defaults to process.env. */
  env?: Env
  /** Owner a backup must have to be pruned; defaults to process.getuid() (no uid → no pruning). */
  uid?: number
}

export type InstallerErrorCode =
  'INVALID_JSON' | 'UNSUPPORTED' | 'NOT_FILE' | 'READ_ONLY' | 'CHANGED' | 'IO'

export interface InstallerError {
  ok: false
  code: InstallerErrorCode
  message: string
}

export type InstalledState = 'not-installed' | 'installed-current' | 'installed-outdated'

export type StatusResult = { ok: true; state: InstalledState; hash: string } | InstallerError

export type PlanResult =
  | {
      ok: true
      action: HooksAction
      changes: HooksPlanChange[]
      command: string
      noop: boolean
      /** Hash of the file the plan was made from; `apply` refuses if it no longer matches. */
      baseHash: string
    }
  | InstallerError

export type ApplyResult =
  | {
      ok: true
      changed: boolean
      backupPath?: string
      /** errno code of a failed backup prune (the change itself succeeded). */
      pruneError?: string
    }
  | InstallerError

/** `~/.claude/settings.json`, Claude Code's user settings. */
export function defaultClaudeSettingsPath(home: string = homedir()): string {
  return join(home, '.claude', 'settings.json')
}

/** `PIXEL_OFFICE_CLAUDE_SETTINGS` (absolute, or resolved against cwd), else the default path. */
export function resolveClaudeSettingsPath(env: Env, home: string = homedir()): string {
  const raw = env[SETTINGS_PATH_ENV]?.trim()
  if (raw) return isAbsolute(raw) ? raw : resolve(raw)
  return defaultClaudeSettingsPath(home)
}

/**
 * Throws when the guard env var is `1` and `path` is (or resolves to) the real user settings.
 * Test runners set the guard, so a test that forgot the override fails loudly instead of
 * editing the developer's Claude Code configuration.
 */
export function assertNotRealSettings(path: string, env: Env = process.env): void {
  if (env[REAL_SETTINGS_GUARD_ENV] !== '1') return
  const homes = new Set([homedir(), userInfo().homedir])
  const real = new Set<string>()
  for (const home of homes) {
    const candidate = defaultClaudeSettingsPath(home)
    real.add(resolve(candidate))
    real.add(canonical(candidate))
  }
  if (real.has(resolve(path)) || real.has(canonical(path))) {
    throw new Error(
      `refusing to use the real Claude Code settings (${path}) while ${REAL_SETTINGS_GUARD_ENV}=1; set ${SETTINGS_PATH_ENV} to a temp file`
    )
  }
}

/** realpath of the path, or of its directory when the file itself does not exist. */
function canonical(path: string): string {
  try {
    return nodeFs.realpathSync(path)
  } catch {
    try {
      return join(nodeFs.realpathSync(dirname(path)), basename(path))
    } catch {
      return resolve(path)
    }
  }
}

/** The settings as read, with what is needed to write them back the same way. */
interface Snapshot {
  /** The file that is read and replaced (the symlink target when the path is a link). */
  target: string
  exists: boolean
  hash: string
  mode: number
  settings: Record<string, unknown>
  indent: string
  trailingNewline: boolean
}

/** Current hook state of the settings file. Never writes. */
export function readHooksStatus(options: InstallerOptions): StatusResult {
  const read = readSnapshot(options)
  if (!read.ok) return read
  return {
    ok: true,
    state: classify(read.snapshot.settings, options.hook),
    hash: read.snapshot.hash
  }
}

/** What `applyHooksChange(action)` would do, for the preview. Never writes. */
export function planHooksChange(options: InstallerOptions, action: HooksAction): PlanResult {
  const read = readSnapshot(options)
  if (!read.ok) return read
  const { settings, hash } = read.snapshot
  const state = classify(settings, options.hook)
  const ours = eventsWithOurHandlers(settings)
  const command = buildHookCommand(options.hook)
  if (action === 'install') {
    const changes: HooksPlanChange[] = HOOK_EVENTS.map((event) => ({
      event,
      change: ours.has(event) ? 'replace' : 'add'
    }))
    for (const event of ours) {
      if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
        changes.push({ event, change: 'remove' })
      }
    }
    return {
      ok: true,
      action,
      changes,
      command,
      noop: state === 'installed-current',
      baseHash: hash
    }
  }
  const changes: HooksPlanChange[] = [...ours].map((event) => ({ event, change: 'remove' }))
  return { ok: true, action, changes, command, noop: changes.length === 0, baseHash: hash }
}

/**
 * Installs or uninstalls, provided the file still has `baseHash` (from `planHooksChange`).
 * A no-op (already current / nothing to remove) writes nothing, not even a backup.
 */
export function applyHooksChange(
  options: InstallerOptions,
  action: HooksAction,
  baseHash: string
): ApplyResult {
  const fs = options.fs ?? nodeFs
  const read = readSnapshot(options)
  if (!read.ok) return read
  const snapshot = read.snapshot
  if (snapshot.hash !== baseHash) return fail('CHANGED', SETTINGS_CHANGED_MESSAGE)

  const settings = snapshot.settings
  if (action === 'install') {
    if (classify(settings, options.hook) === 'installed-current')
      return { ok: true, changed: false }
    removeOurHandlers(settings)
    addOurHandlers(settings, options.hook)
  } else if (removeOurHandlers(settings).length === 0) {
    return { ok: true, changed: false }
  }
  const text = `${JSON.stringify(settings, null, snapshot.indent)}${snapshot.trailingNewline ? '\n' : ''}`

  try {
    if (snapshot.exists) {
      try {
        fs.accessSync(snapshot.target, nodeFs.constants.W_OK)
      } catch {
        return fail('READ_ONLY', 'settings.json is read-only; nothing was changed')
      }
    } else {
      fs.mkdirSync(dirname(snapshot.target), { recursive: true, mode: 0o700 })
    }
    const backupPath = snapshot.exists ? writeBackup(fs, options, snapshot) : undefined
    const temp = `${snapshot.target}.pixel-office-${process.pid}-${randomBytes(6).toString('hex')}.tmp`
    try {
      writeNew(fs, temp, Buffer.from(text, 'utf8'), snapshot.mode)
      // Last check before the rename: an edit made since the plan (or during this write) wins.
      if (currentHash(fs, snapshot.target) !== snapshot.hash) {
        fs.rmSync(temp, { force: true })
        if (backupPath) fs.rmSync(backupPath, { force: true })
        return fail('CHANGED', SETTINGS_CHANGED_MESSAGE)
      }
      fs.renameSync(temp, snapshot.target)
    } catch (error) {
      fs.rmSync(temp, { force: true })
      if (backupPath) fs.rmSync(backupPath, { force: true })
      throw error
    }
    const pruneError = backupPath ? pruneBackups(fs, options, backupPath) : undefined
    return pruneError
      ? { ok: true, changed: true, backupPath, pruneError }
      : { ok: true, changed: true, backupPath }
  } catch (error) {
    if (errorCode(error) === 'CHANGED') return fail('CHANGED', SETTINGS_CHANGED_MESSAGE)
    return fail('IO', `cannot write settings.json (${errorCode(error)}); nothing was changed`)
  }
}

function readSnapshot(
  options: InstallerOptions
): { ok: true; snapshot: Snapshot } | InstallerError {
  assertNotRealSettings(options.settingsPath, options.env)
  const fs = options.fs ?? nodeFs
  const path = options.settingsPath
  let target = path
  try {
    let link
    try {
      link = fs.lstatSync(path)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
      return { ok: true, snapshot: emptySnapshot(path) }
    }
    if (link.isSymbolicLink()) {
      try {
        target = fs.realpathSync(path)
      } catch {
        return fail('NOT_FILE', 'settings.json is a symlink to a missing file')
      }
    }
    const stat = fs.statSync(target)
    if (!stat.isFile()) return fail('NOT_FILE', 'settings.json is not a regular file')
    const bytes = fs.readFileSync(target)
    const text = bytes.toString('utf8')
    if (text.startsWith('\uFEFF')) return fail('INVALID_JSON', BOM_MESSAGE)
    let parsed: unknown
    if (text.trim() === '') {
      parsed = {}
    } else {
      try {
        parsed = JSON.parse(text)
      } catch {
        return fail('INVALID_JSON', 'settings.json is not valid JSON; nothing was changed')
      }
    }
    const problem = unsupportedShape(parsed)
    if (problem) return fail('UNSUPPORTED', problem)
    return {
      ok: true,
      snapshot: {
        target,
        exists: true,
        hash: hashOf(bytes),
        mode: stat.mode & 0o7777,
        settings: parsed as Record<string, unknown>,
        indent: /^\{\r?\n([ \t]+)\S/.exec(text)?.[1] ?? '  ',
        trailingNewline: text === '' || text.endsWith('\n')
      }
    }
  } catch (error) {
    return fail('IO', `cannot read settings.json (${errorCode(error)})`)
  }
}

function emptySnapshot(path: string): Snapshot {
  return {
    target: path,
    exists: false,
    hash: MISSING_HASH,
    mode: NEW_FILE_MODE,
    settings: {},
    indent: '  ',
    trailingNewline: true
  }
}

/** Why the parsed settings cannot be merged into, or undefined when they can. */
function unsupportedShape(parsed: unknown): string | undefined {
  if (!isPlainRecord(parsed)) return 'settings.json is not a JSON object'
  if (!Object.hasOwn(parsed, 'hooks')) return undefined
  const hooks = parsed.hooks
  if (!isPlainRecord(hooks)) return 'settings.json "hooks" is not an object'
  for (const event of HOOK_EVENTS) {
    if (Object.hasOwn(hooks, event) && !Array.isArray(hooks[event])) {
      return `settings.json "hooks.${event}" is not an array`
    }
  }
  return undefined
}

function classify(settings: Record<string, unknown>, hook: HookCommandOptions): InstalledState {
  const found = ourHandlers(settings)
  if (found.size === 0) return 'not-installed'
  const expected = buildHookEntries(hook)
  const current =
    found.size === HOOK_EVENTS.length &&
    HOOK_EVENTS.every((event) => {
      const handlers = found.get(event)
      return handlers?.length === 1 && isDeepStrictEqual(handlers[0], expected[event][0]!.hooks[0])
    })
  return current ? 'installed-current' : 'installed-outdated'
}

/** Our handlers per event (any event key, so entries of an older version are found too). */
function ourHandlers(settings: Record<string, unknown>): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>()
  const hooks = settings.hooks
  if (!isPlainRecord(hooks)) return found
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event]
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      if (!isPlainRecord(group) || !Array.isArray(group.hooks)) continue
      for (const handler of group.hooks) {
        if (isOurHandler(handler)) found.set(event, [...(found.get(event) ?? []), handler])
      }
    }
  }
  return found
}

function eventsWithOurHandlers(settings: Record<string, unknown>): Set<string> {
  return new Set(ourHandlers(settings).keys())
}

/**
 * Removes our handlers one by one (F-EI-US003-1); drops a group, an event array or `hooks`
 * only when this removal left it empty. Returns the events that changed.
 */
function removeOurHandlers(settings: Record<string, unknown>): string[] {
  const hooks = settings.hooks
  if (!isPlainRecord(hooks)) return []
  const touched: string[] = []
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event]
    if (!Array.isArray(groups)) continue
    let changed = false
    const kept: unknown[] = []
    for (const group of groups) {
      if (isPlainRecord(group) && Array.isArray(group.hooks)) {
        const handlers = group.hooks.filter((handler) => !isOurHandler(handler))
        if (handlers.length !== group.hooks.length) {
          changed = true
          if (handlers.length === 0) continue
          group.hooks = handlers
        }
      }
      kept.push(group)
    }
    if (!changed) continue
    touched.push(event)
    if (kept.length === 0) delete hooks[event]
    else hooks[event] = kept
  }
  if (touched.length > 0 && Object.keys(hooks).length === 0) delete settings.hooks
  return touched
}

/** Appends one group with our handler to every event (after the user's own groups). */
function addOurHandlers(settings: Record<string, unknown>, hook: HookCommandOptions): void {
  if (!isPlainRecord(settings.hooks)) settings.hooks = {}
  const hooks = settings.hooks as Record<string, unknown>
  const entries = buildHookEntries(hook)
  for (const event of HOOK_EVENTS) {
    const existing = hooks[event]
    const group: HookMatcherGroup = entries[event][0]!
    hooks[event] = Array.isArray(existing) ? [...existing, group] : [group]
  }
}

/** A handler (not a group) whose command ends with our marker. */
function isOurHandler(handler: unknown): boolean {
  return isPlainRecord(handler) && typeof handler.command === 'string' && isPixelOfficeHook(handler)
}

function writeBackup(fs: InstallerFs, options: InstallerOptions, snapshot: Snapshot): string {
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-')
  // Next to the configured path (the link, when settings.json is a symlink).
  const base = `${options.settingsPath}${BACKUP_INFIX}${stamp}`
  const bytes = fs.readFileSync(snapshot.target)
  if (hashOf(bytes) !== snapshot.hash)
    throw Object.assign(new Error('changed'), { code: 'CHANGED' })
  for (let attempt = 0; attempt < 100; attempt++) {
    const path = attempt === 0 ? base : `${base}-${attempt}`
    try {
      writeNew(fs, path, bytes, snapshot.mode & BACKUP_MODE_MASK)
      return path
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
  }
  throw Object.assign(new Error('no free backup name'), { code: 'EEXIST' })
}

/** `<settings name>.pixel-office-backup-<ISO stamp>[-n]`, exactly as `writeBackup` names them. */
function backupNamePattern(settingsPath: string): RegExp {
  const prefix = escapeRegExp(`${basename(settingsPath)}${BACKUP_INFIX}`)
  return new RegExp(
    `^${prefix}(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z)(?:-(\\d{1,2}))?$`
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Keeps the newest HOOKS_BACKUPS_KEPT backups of this settings path (the one just written always
 * among them) and deletes the rest. Only names matching our pattern exactly, regular files per
 * lstat (never a symlink, never followed) and owned by the current uid are counted or deleted.
 * Never throws: returns the first errno code on failure, undefined on success.
 */
function pruneBackups(
  fs: InstallerFs,
  options: InstallerOptions,
  keepPath: string
): string | undefined {
  const uid = options.uid ?? process.getuid?.()
  if (uid === undefined) return undefined
  const dir = dirname(options.settingsPath)
  const pattern = backupNamePattern(options.settingsPath)
  const keepName = basename(keepPath)
  let firstError: string | undefined
  try {
    const candidates: Array<{ name: string; stamp: string; n: number }> = []
    for (const name of fs.readdirSync(dir)) {
      const match = pattern.exec(name)
      if (!match || name === keepName) continue
      try {
        const stat = fs.lstatSync(join(dir, name))
        if (!stat.isFile() || stat.uid !== uid) continue
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') firstError ??= errorCode(error)
        continue
      }
      candidates.push({ name, stamp: match[1]!, n: Number(match[2] ?? 0) })
    }
    // Newest first: by timestamp, then by collision suffix.
    candidates.sort((a, b) => (a.stamp === b.stamp ? b.n - a.n : a.stamp < b.stamp ? 1 : -1))
    for (const old of candidates.slice(HOOKS_BACKUPS_KEPT - 1)) {
      try {
        fs.unlinkSync(join(dir, old.name))
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') firstError ??= errorCode(error)
      }
    }
  } catch (error) {
    firstError ??= errorCode(error)
  }
  return firstError
}

/** Creates `path` (fails if it exists), writes and fsyncs it, then sets `mode` exactly. */
function writeNew(fs: InstallerFs, path: string, bytes: Buffer, mode: number): void {
  const fd = fs.openSync(path, 'wx', mode & 0o777)
  try {
    try {
      fs.writeSync(fd, bytes)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.chmodSync(path, mode)
  } catch (error) {
    fs.rmSync(path, { force: true })
    throw error
  }
}

function currentHash(fs: InstallerFs, target: string): string {
  try {
    return hashOf(fs.readFileSync(target))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return MISSING_HASH
    throw error
  }
}

function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function fail(code: InstallerErrorCode, message: string): InstallerError {
  return { ok: false, code, message }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : 'unknown error'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
