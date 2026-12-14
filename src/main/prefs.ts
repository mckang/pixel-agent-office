// UI preferences (glanceability US-003, ADR-004 §4): `<userData>/preferences.json`, validated on
// load (unknown keys dropped, a bad file → defaults + a warning), written atomically (temp file +
// rename) with mode 0600. Booleans, window bounds and (command-center ADR-011 / US-002) bounded
// lists of trusted and remembered run folders only. Electron-free: the dir is injected.
// A file that exists but is refused turns Hide targets on for the run (fail closed, maintenance
// US-004 / GL-SRE-4), as does a present but non-boolean `hideTargets` value in a valid file;
// only a missing file means a first run with the plain defaults.
// office-life US-007: `ambientLife` / `dayNight` (default on) and `sound` (default off) have no
// fail-closed rule: a refused file or an invalid value gives their defaults (sound stays off).
// replay US-005: `recordSessions` (default on) fails closed like `hideTargets`: a refused file or
// a present but non-boolean value turns recording off for the run; a missing file or a valid file
// without the key (0.7.0 and older) keeps it on.
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import { UI_PREF_KEYS, type UiPrefKey, type UiPrefs } from '../shared/types'
import { silentLogger, type Logger } from './logger'
import { readBoundedFile, type BoundedRead } from './tenx/read'

export const PREFS_FILE_NAME = 'preferences.json'
const PREFS_FILE_MODE = 0o600
/**
 * A preferences file larger than this is not read. It holds a few booleans, two rects, at most
 * TRUSTED_FOLDERS_MAX trusted folders (command-center ADR-011) and REMEMBERED_FOLDERS_MAX
 * remembered folders (US-002), each path ≤ TRUSTED_PATH_MAX_CHARS UTF-16 units and UTF-8 bytes.
 * JSON escaping at most doubles a path (`"` / `\`; control characters are refused), so the
 * worst case, pretty-printed, is 70 × (2 × 1024 + ~120) ≈ 152 KB: below this.
 */
export const PREFS_MAX_BYTES = 160 * 1024
/** Trusted run folders remembered (command-center ADR-011 decision 2). */
export const TRUSTED_FOLDERS_MAX = 50
/** Folders chosen in the folder dialog, remembered most recent first (command-center US-002). */
export const REMEMBERED_FOLDERS_MAX = 20
/** Longest stored folder path, in UTF-16 units and in UTF-8 bytes (macOS PATH_MAX). */
export const TRUSTED_PATH_MAX_CHARS = 1024
/** Bounds coordinates / sizes outside ±this are refused (no display is that large). */
const BOUNDS_LIMIT = 100_000

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * A folder the user trusted for app runs (command-center ADR-011): its real path plus the
 * device and inode it had then, so a replaced folder is not trusted. Main-only, never sent to
 * the renderer.
 */
export interface TrustedFolder {
  path: string
  dev: number
  ino: number
}

/**
 * A folder the user chose in the folder dialog (command-center US-002): real path plus device
 * and inode, so a replaced folder is dropped instead of offered. Main-only.
 */
export type RememberedFolder = TrustedFolder

/**
 * Everything stored in the file. `bounds` / `normalBounds` (US-007), `commandTrusted`
 * (command-center ADR-011) and `commandProjects` (US-002) are main-only.
 */
export interface Prefs extends UiPrefs {
  bounds?: Bounds
  normalBounds?: Bounds
  commandTrusted?: TrustedFolder[]
  /** Most recent first. */
  commandProjects?: RememberedFolder[]
}

export type PrefKey = keyof Prefs

export const DEFAULT_PREFS: Readonly<UiPrefs> = Object.freeze({
  notifications: true,
  alwaysOnTop: false,
  compact: false,
  hideTargets: false,
  // office-life US-007: ambience and day/night on, sound off (the quiet state).
  ambientLife: true,
  dayNight: true,
  sound: false,
  // replay US-005 (ADR-012 decision 8): local recording on by default.
  recordSessions: true
})

const BOOLEAN_KEYS = new Set<string>(UI_PREF_KEYS)
const BOUNDS_KEYS = new Set<string>(['bounds', 'normalBounds'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function isUiPrefKey(key: unknown): key is UiPrefKey {
  return typeof key === 'string' && BOOLEAN_KEYS.has(key)
}

/** A copy of `value` when it is a sane window rect (integers, positive size), else undefined. */
export function validBounds(value: unknown): Bounds | undefined {
  if (!isRecord(value)) return undefined
  const { x, y, width, height } = value
  const coord = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= BOUNDS_LIMIT
  const size = (n: unknown): n is number => coord(n) && n > 0
  if (!coord(x) || !coord(y) || !size(width) || !size(height)) return undefined
  return { x, y, width, height }
}

const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/**
 * Whether `path` can be stored as a trusted / remembered folder: absolute, no control characters
 * (a newline is legal in a macOS folder name but never stored), ≤ TRUSTED_PATH_MAX_CHARS UTF-16
 * units and UTF-8 bytes.
 */
export function storablePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith('/') &&
    path.length <= TRUSTED_PATH_MAX_CHARS &&
    Buffer.byteLength(path) <= TRUSTED_PATH_MAX_CHARS &&
    !/\p{Cc}/u.test(path)
  )
}

/** A copy of `entry` when it is a valid stored folder, else undefined. */
function validFolder(entry: unknown): TrustedFolder | undefined {
  if (!isRecord(entry)) return undefined
  const { path, dev, ino } = entry
  if (!storablePath(path) || !isCount(dev) || !isCount(ino)) return undefined
  return { path, dev, ino }
}

/** Valid entries of `entries`, in order. */
const validFolders = (entries: unknown[]): TrustedFolder[] =>
  entries.map(validFolder).filter((entry): entry is TrustedFolder => entry !== undefined)

/**
 * A copy of `value` when it is a valid trusted-folder list (absolute paths without control
 * characters, ≤ TRUSTED_PATH_MAX_CHARS units and bytes; integer dev/ino), else undefined.
 * Invalid entries are dropped; at most TRUSTED_FOLDERS_MAX (the newest, kept at the end) survive.
 */
export function validTrustedFolders(value: unknown): TrustedFolder[] | undefined {
  if (!Array.isArray(value)) return undefined
  return validFolders(value.slice(-TRUSTED_FOLDERS_MAX * 2)).slice(-TRUSTED_FOLDERS_MAX)
}

/**
 * A copy of `value` when it is a valid remembered-folder list (same entry rules as
 * `validTrustedFolders`), else undefined. Most recent first: at most REMEMBERED_FOLDERS_MAX
 * (the first ones) survive.
 */
export function validRememberedFolders(value: unknown): RememberedFolder[] | undefined {
  if (!Array.isArray(value)) return undefined
  return validFolders(value.slice(0, REMEMBERED_FOLDERS_MAX * 2)).slice(0, REMEMBERED_FOLDERS_MAX)
}

export interface ParsedPrefs {
  prefs: Prefs
  /** Keys that were present but unknown or invalid (dropped; names only, never values). */
  dropped: string[]
}

/** Builds valid preferences from untrusted parsed JSON: defaults for anything missing or bad. */
export function parsePrefs(raw: unknown): ParsedPrefs {
  const prefs: Prefs = { ...DEFAULT_PREFS }
  const dropped: string[] = []
  if (!isRecord(raw)) return { prefs, dropped: raw === undefined ? [] : ['(root)'] }
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    if (BOOLEAN_KEYS.has(key) && typeof value === 'boolean') {
      prefs[key as UiPrefKey] = value
    } else if (BOUNDS_KEYS.has(key) && validBounds(value)) {
      prefs[key as 'bounds' | 'normalBounds'] = validBounds(value)
    } else if (key === 'commandTrusted' && validTrustedFolders(value)) {
      prefs.commandTrusted = validTrustedFolders(value)
    } else if (key === 'commandProjects' && validRememberedFolders(value)) {
      prefs.commandProjects = validRememberedFolders(value)
    } else {
      // Capped: a hostile file must not flood the log with key names.
      if (dropped.length < 10) dropped.push(key.slice(0, 40))
    }
  }
  return { prefs, dropped }
}

/** The renderer-visible part (booleans only; bounds stay in main). */
export function uiPrefsOf(prefs: Prefs): UiPrefs {
  return {
    notifications: prefs.notifications,
    alwaysOnTop: prefs.alwaysOnTop,
    compact: prefs.compact,
    hideTargets: prefs.hideTargets,
    ambientLife: prefs.ambientLife,
    dayNight: prefs.dayNight,
    sound: prefs.sound,
    recordSessions: prefs.recordSessions
  }
}

export type PrefsListener = (prefs: Prefs, changed: PrefKey) => void

export interface PrefsStore {
  /** A copy of the current preferences. */
  get: () => Prefs
  /**
   * Validates and stores one key (booleans for the UI keys, a rect or undefined for bounds, a
   * list of at most TRUSTED_FOLDERS_MAX folders or undefined for `commandTrusted`, at most
   * REMEMBERED_FOLDERS_MAX for `commandProjects`) and writes the file. Throws `TypeError` for an unknown key or a bad value. A failed write is
   * logged and the value is kept for this run.
   */
  set: (key: PrefKey, value: Prefs[PrefKey]) => Prefs
  /** Called after every change (not for a set to the same value); returns an unsubscribe. */
  onChange: (listener: PrefsListener) => () => void
}

export interface PrefsStoreOptions {
  dir: string
  logger?: Logger
}

/**
 * The preferences used when the file exists but cannot be used: the defaults with Hide targets
 * on, so a corrupt or tampered file never reveals tool targets on a shared screen (GL-SRE-4),
 * and recording off, so it never starts keeping sessions the user may have turned off (replay
 * US-005).
 */
export const REFUSED_PREFS: Readonly<UiPrefs> = Object.freeze({
  ...DEFAULT_PREFS,
  hideTargets: true,
  recordSessions: false
})

/** Appended to every refusal warning (one line per refusal, never file content). */
const REFUSED_SUFFIX = 'using defaults, Hide targets on, recording off'

/**
 * Loads `<dir>/preferences.json` and returns the store: defaults if missing, the defaults with
 * Hide targets on and recording off if refused (bad JSON, not an object, symlink, non-regular, hard link, foreign
 * owner, oversized, read error). The refused file is left as it is until the next change, which
 * replaces it atomically.
 */
export function createPrefsStore({ dir, logger = silentLogger }: PrefsStoreOptions): PrefsStore {
  const file = join(dir, PREFS_FILE_NAME)
  let current = load(file, logger)
  const listeners = new Set<PrefsListener>()

  const copy = (prefs: Prefs): Prefs => ({
    ...prefs,
    ...(prefs.bounds && { bounds: { ...prefs.bounds } }),
    ...(prefs.normalBounds && { normalBounds: { ...prefs.normalBounds } }),
    ...(prefs.commandTrusted && {
      commandTrusted: prefs.commandTrusted.map((entry) => ({ ...entry }))
    }),
    ...(prefs.commandProjects && {
      commandProjects: prefs.commandProjects.map((entry) => ({ ...entry }))
    })
  })

  return {
    get: () => copy(current),
    set: (key, value) => {
      let next: Prefs
      if (isUiPrefKey(key)) {
        if (typeof value !== 'boolean') throw new TypeError(`preference ${key} must be a boolean`)
        if (current[key] === value) return copy(current)
        next = { ...current, [key]: value }
      } else if (key === 'bounds' || key === 'normalBounds') {
        next = { ...current }
        delete next[key]
        if (value !== undefined) {
          const bounds = validBounds(value)
          if (!bounds) throw new TypeError(`preference ${key} must be a window rect`)
          next[key] = bounds
        }
      } else if (key === 'commandTrusted') {
        next = { ...current }
        delete next.commandTrusted
        if (value !== undefined) {
          const list = validTrustedFolders(value)
          if (!list || list.length !== (value as unknown[]).length) {
            throw new TypeError('preference commandTrusted must be a trusted folder list')
          }
          next.commandTrusted = list
        }
      } else if (key === 'commandProjects') {
        next = { ...current }
        delete next.commandProjects
        if (value !== undefined) {
          const list = validRememberedFolders(value)
          if (!list || list.length !== (value as unknown[]).length) {
            throw new TypeError('preference commandProjects must be a remembered folder list')
          }
          next.commandProjects = list
        }
      } else {
        throw new TypeError('unknown preference')
      }
      current = next
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeAtomically(file, `${JSON.stringify(current, null, 2)}\n`)
      } catch (error) {
        logger.error('cannot write preferences; kept for this run', {
          message: error instanceof Error ? error.message : String(error)
        })
      }
      for (const listener of [...listeners]) {
        try {
          listener(copy(current), key)
        } catch (error) {
          logger.error('preferences listener failed', {
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
      return copy(current)
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/**
 * Reads the file through one descriptor (`readBoundedFile`: O_NOFOLLOW | O_NONBLOCK, fstat:
 * regular file, one link, our uid, ≤ PREFS_MAX_BYTES; at most PREFS_MAX_BYTES + 1 bytes read),
 * so a file swapped between the check and the read can neither hang startup nor be read in
 * full. A file of ours with a looser mode is tightened to 0600 (QA m1). `missing` → plain
 * defaults; `refused` → REFUSED_PREFS (the reason is logged here).
 */
function readPrefsText(file: string, logger: Logger): BoundedRead {
  const result = readBoundedFile(file, {
    maxBytes: PREFS_MAX_BYTES,
    // A hard link (nlink > 1) or a file owned by someone else is not ours to read or chmod
    // (security G-US004-L1); the next write's rename replaces the path entry anyway.
    singleLink: true,
    afterCheck: (fd, stat) => {
      if ((stat.mode & 0o777) === PREFS_FILE_MODE) return
      try {
        fchmodSync(fd, PREFS_FILE_MODE)
      } catch (error) {
        logger.warn('cannot restrict preferences file mode', {
          code: (error as NodeJS.ErrnoException).code
        })
      }
    }
  })
  if (result.kind !== 'refused') return result
  switch (result.reason) {
    // ELOOP: a symlink at the path. The next write replaces the link itself.
    case 'symlink':
    case 'not-regular':
    case 'hardlink':
    case 'foreign':
      logger.warn(`preferences path is not a regular file; ${REFUSED_SUFFIX}`)
      break
    case 'too-large':
      logger.warn(`preferences file too large; ${REFUSED_SUFFIX}`, { bytes: result.bytes })
      break
    case 'open-error':
    case 'read-error':
      logger.warn(`cannot read preferences; ${REFUSED_SUFFIX}`, { code: result.code })
      break
  }
  return result
}

function load(file: string, logger: Logger): Prefs {
  const read = readPrefsText(file, logger)
  if (read.kind === 'missing') return { ...DEFAULT_PREFS }
  if (read.kind === 'refused') return { ...REFUSED_PREFS }
  let raw: unknown
  try {
    raw = JSON.parse(read.text)
  } catch {
    logger.warn(`preferences file is not valid JSON; ${REFUSED_SUFFIX}`)
    return { ...REFUSED_PREFS }
  }
  // Valid JSON that is not an object (`[]`, `"x"`, `null`) holds no usable preference either.
  if (!isRecord(raw)) {
    logger.warn(`preferences file is not a JSON object; ${REFUSED_SUFFIX}`)
    return { ...REFUSED_PREFS }
  }
  const { prefs, dropped } = parsePrefs(raw)
  if (dropped.length > 0) logger.warn('preferences: dropped unknown or invalid keys', { dropped })
  // The privacy keys fail closed (QA m1 / security MT-US004-L1, replay US-005): a present but
  // non-boolean `hideTargets` means Hide targets on, `recordSessions` recording off, for this run;
  // other invalid keys keep their defaults.
  if (Object.hasOwn(raw, 'hideTargets') && typeof raw.hideTargets !== 'boolean') {
    logger.warn('preferences: hideTargets invalid; Hide targets on')
    prefs.hideTargets = true
  }
  if (Object.hasOwn(raw, 'recordSessions') && typeof raw.recordSessions !== 'boolean') {
    logger.warn('preferences: recordSessions invalid; recording off')
    prefs.recordSessions = false
  }
  return prefs
}

function writeAtomically(file: string, content: string): void {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  // 'wx' fails if the temp name exists; mode applies at creation (subject to umask, fixed below).
  const fd = openSync(temp, 'wx', PREFS_FILE_MODE)
  try {
    writeSync(fd, content)
    // On the descriptor, not the path (security G-US003-I1): no racer can swap the entry.
    fchmodSync(fd, PREFS_FILE_MODE)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    rmSync(temp, { force: true })
    throw error
  }
  closeSync(fd)
  try {
    renameSync(temp, file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}
