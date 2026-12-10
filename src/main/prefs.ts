// UI preferences (glanceability US-003, ADR-004 §4): `<userData>/preferences.json`, validated on
// load (unknown keys dropped, a bad file → defaults + a warning), written atomically (temp file +
// rename) with mode 0600. Booleans and window bounds only. Electron-free: the dir is injected.
// A file that exists but is refused turns Hide targets on for the run (fail closed, maintenance
// US-004 / GL-SRE-4), as does a present but non-boolean `hideTargets` value in a valid file;
// only a missing file means a first run with the plain defaults.
// office-life US-007: `ambientLife` / `dayNight` (default on) and `sound` (default off) have no
// fail-closed rule: a refused file or an invalid value gives their defaults (sound stays off).
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import { UI_PREF_KEYS, type UiPrefKey, type UiPrefs } from '../shared/types'
import { silentLogger, type Logger } from './logger'

export const PREFS_FILE_NAME = 'preferences.json'
const PREFS_FILE_MODE = 0o600
/** A preferences file larger than this is not read (it holds a few booleans and two rects). */
export const PREFS_MAX_BYTES = 16 * 1024
/** Bounds coordinates / sizes outside ±this are refused (no display is that large). */
const BOUNDS_LIMIT = 100_000

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

/** Everything stored in the file. `bounds` / `normalBounds` are main-only (US-007). */
export interface Prefs extends UiPrefs {
  bounds?: Bounds
  normalBounds?: Bounds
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
  sound: false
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
    sound: prefs.sound
  }
}

export type PrefsListener = (prefs: Prefs, changed: PrefKey) => void

export interface PrefsStore {
  /** A copy of the current preferences. */
  get: () => Prefs
  /**
   * Validates and stores one key (booleans for the UI keys, a rect or undefined for bounds) and
   * writes the file. Throws `TypeError` for an unknown key or a bad value. A failed write is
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
 * on, so a corrupt or tampered file never reveals tool targets on a shared screen (GL-SRE-4).
 */
export const REFUSED_PREFS: Readonly<UiPrefs> = Object.freeze({
  ...DEFAULT_PREFS,
  hideTargets: true
})

/** Appended to every refusal warning (one line per refusal, never file content). */
const REFUSED_SUFFIX = 'using defaults, Hide targets on'

/**
 * Loads `<dir>/preferences.json` and returns the store: defaults if missing, the defaults with
 * Hide targets on if refused (bad JSON, not an object, symlink, non-regular, hard link, foreign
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
    ...(prefs.normalBounds && { normalBounds: { ...prefs.normalBounds } })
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

type PrefsText = { kind: 'missing' } | { kind: 'refused' } | { kind: 'text'; text: string }
const MISSING: PrefsText = { kind: 'missing' }
const REFUSED: PrefsText = { kind: 'refused' }

/** Opened without following a symlink and without blocking on a FIFO (security G-US003-L1). */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * Reads the file through one descriptor: opened with O_NOFOLLOW | O_NONBLOCK, checked with
 * fstat (regular file, one link, our uid, ≤ PREFS_MAX_BYTES) and read for at most
 * PREFS_MAX_BYTES + 1 bytes, so a file swapped between the check and the read can neither hang
 * startup nor be read in full. A file of ours with a looser mode is tightened to 0600 (QA m1).
 * `missing` → plain defaults; `refused` → REFUSED_PREFS (the reason is logged here).
 */
function readPrefsText(file: string, logger: Logger): PrefsText {
  let fd: number
  try {
    fd = openSync(file, READ_FLAGS)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return MISSING
    // ELOOP: a symlink at the path. The next write replaces the link itself.
    if (code === 'ELOOP') logger.warn(`preferences path is not a regular file; ${REFUSED_SUFFIX}`)
    else logger.warn(`cannot read preferences; ${REFUSED_SUFFIX}`, { code })
    return REFUSED
  }
  try {
    const stat = fstatSync(fd)
    // A hard link (nlink > 1) or a file owned by someone else is not ours to read or chmod
    // (security G-US004-L1); the next write's rename replaces the path entry anyway.
    const uid = process.getuid?.()
    const foreign = uid !== undefined && stat.uid !== uid
    if (!stat.isFile() || stat.nlink !== 1 || foreign) {
      logger.warn(`preferences path is not a regular file; ${REFUSED_SUFFIX}`)
      return REFUSED
    }
    if (stat.size > PREFS_MAX_BYTES) {
      logger.warn(`preferences file too large; ${REFUSED_SUFFIX}`, { bytes: stat.size })
      return REFUSED
    }
    if ((stat.mode & 0o777) !== PREFS_FILE_MODE) {
      try {
        fchmodSync(fd, PREFS_FILE_MODE)
      } catch (error) {
        logger.warn('cannot restrict preferences file mode', {
          code: (error as NodeJS.ErrnoException).code
        })
      }
    }
    const buffer = Buffer.alloc(PREFS_MAX_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length > PREFS_MAX_BYTES) {
      logger.warn(`preferences file too large; ${REFUSED_SUFFIX}`, { bytes: length })
      return REFUSED
    }
    return { kind: 'text', text: buffer.toString('utf8', 0, length) }
  } catch (error) {
    logger.warn(`cannot read preferences; ${REFUSED_SUFFIX}`, {
      code: (error as NodeJS.ErrnoException).code
    })
    return REFUSED
  } finally {
    closeSync(fd)
  }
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
  // The privacy key fails closed (QA m1 / security MT-US004-L1): a present but non-boolean
  // `hideTargets` means Hide targets on for this run; other invalid keys keep their defaults.
  if (Object.hasOwn(raw, 'hideTargets') && typeof raw.hideTargets !== 'boolean') {
    logger.warn('preferences: hideTargets invalid; Hide targets on')
    prefs.hideTargets = true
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
