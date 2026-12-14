// glanceability US-003: preferences file (ADR-004 §4) and runtime mutes.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createMuteStore, isSessionId, MAX_MUTED_SESSIONS } from '../../src/main/mutes'
import {
  createPrefsStore,
  DEFAULT_PREFS,
  isUiPrefKey,
  parsePrefs,
  PREFS_FILE_NAME,
  PREFS_MAX_BYTES,
  REFUSED_PREFS,
  REMEMBERED_FOLDERS_MAX,
  TRUSTED_FOLDERS_MAX,
  TRUSTED_PATH_MAX_CHARS,
  uiPrefsOf,
  validBounds,
  type Prefs
} from '../../src/main/prefs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-prefs-'))
  dirs.push(dir)
  return dir
}

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      lines.push(`${level} ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`)
    }
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
}

const fileOf = (dir: string): string => join(dir, PREFS_FILE_NAME)
const modeOf = (path: string): number => lstatSync(path).mode & 0o777

describe('parsePrefs', () => {
  it('defaults: notifications, ambient life and day/night on, everything else off, no bounds', () => {
    expect(DEFAULT_PREFS).toEqual({
      notifications: true,
      alwaysOnTop: false,
      compact: false,
      hideTargets: false,
      ambientLife: true,
      dayNight: true,
      sound: false,
      // replay US-005: recording on by default.
      recordSessions: true
    })
    expect(parsePrefs(undefined)).toEqual({ prefs: { ...DEFAULT_PREFS }, dropped: [] })
  })

  it('keeps valid keys and drops unknown or mistyped ones by name', () => {
    const bounds = { x: -10, y: 20, width: 800, height: 600 }
    const { prefs, dropped } = parsePrefs({
      notifications: false,
      alwaysOnTop: true,
      compact: 'yes',
      hideTargets: 1,
      bounds,
      normalBounds: { x: 0, y: 0, width: 0, height: 10 },
      extra: { evil: true },
      __proto__: { polluted: true }
    })
    expect(prefs).toEqual({ ...DEFAULT_PREFS, notifications: false, alwaysOnTop: true, bounds })
    expect(dropped).toEqual(['compact', 'hideTargets', 'normalBounds', 'extra'])
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.getPrototypeOf(prefs)).toBe(Object.prototype)
  })

  it('a non-object root gives the defaults', () => {
    for (const raw of [null, [], 'x', 3, true]) {
      expect(parsePrefs(raw)).toEqual({ prefs: { ...DEFAULT_PREFS }, dropped: ['(root)'] })
    }
  })

  it('caps the dropped key list and each name', () => {
    const raw: Record<string, number> = {}
    for (let i = 0; i < 50; i++) raw[`${'k'.repeat(60)}${i}`] = i
    const { dropped } = parsePrefs(raw)
    expect(dropped).toHaveLength(10)
    for (const name of dropped) expect(name.length).toBeLessThanOrEqual(40)
  })

  it('validBounds: integers, positive size, within limits; returns a copy', () => {
    const rect = { x: 1, y: 2, width: 3, height: 4, extra: 'x' }
    expect(validBounds(rect)).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    for (const bad of [
      null,
      [],
      { x: 1, y: 2, width: 3 },
      { x: 1.5, y: 2, width: 3, height: 4 },
      { x: 1, y: 2, width: -3, height: 4 },
      { x: 1, y: 2, width: 3, height: 0 },
      { x: Infinity, y: 2, width: 3, height: 4 },
      { x: 1, y: 2, width: 3, height: 1e9 },
      { x: '1', y: 2, width: 3, height: 4 }
    ]) {
      expect(validBounds(bad)).toBeUndefined()
    }
  })

  it('isUiPrefKey / uiPrefsOf expose the seven booleans only', () => {
    const keys = [
      'notifications',
      'alwaysOnTop',
      'compact',
      'hideTargets',
      'ambientLife',
      'dayNight',
      'sound'
    ]
    expect(keys.every(isUiPrefKey)).toBe(true)
    for (const key of ['bounds', 'normalBounds', '__proto__', 'toString', '', 1, null]) {
      expect(isUiPrefKey(key)).toBe(false)
    }
    const prefs: Prefs = { ...DEFAULT_PREFS, bounds: { x: 0, y: 0, width: 1, height: 1 } }
    expect(uiPrefsOf(prefs)).toEqual(DEFAULT_PREFS)
  })
})

describe('createPrefsStore', () => {
  it('missing file → defaults, nothing written, no warning', () => {
    const dir = tempDir()
    const logger = fakeLogger()
    const store = createPrefsStore({ dir, logger })
    expect(store.get()).toEqual(DEFAULT_PREFS)
    expect(existsSync(fileOf(dir))).toBe(false)
    expect(logger.lines).toEqual([])
  })

  it('set writes the file atomically with mode 0600 and survives a reload', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('notifications', false)
    store.set('alwaysOnTop', true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
    expect(JSON.parse(readFileSync(fileOf(dir), 'utf8'))).toEqual({
      ...DEFAULT_PREFS,
      notifications: false,
      alwaysOnTop: true
    })
    // No temp files left behind.
    expect(readdirSync(dir)).toEqual([PREFS_FILE_NAME])
    expect(createPrefsStore({ dir }).get()).toMatchObject({
      notifications: false,
      alwaysOnTop: true
    })
  })

  it('fixes a looser mode on the next write', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ compact: true }), { mode: 0o644 })
    const store = createPrefsStore({ dir })
    expect(store.get().compact).toBe(true)
    store.set('hideTargets', true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
  })

  it('creates a missing userData dir on write', () => {
    const dir = join(tempDir(), 'nested', 'deeper')
    createPrefsStore({ dir }).set('compact', true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
  })

  it('bad JSON → defaults with Hide targets on + warning (no content logged)', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), '{"notifications": false, SECRET')
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get()).toEqual(REFUSED_PREFS)
    expect(logger.lines).toEqual([
      'warn preferences file is not valid JSON; using defaults, Hide targets on, recording off'
    ])
  })

  it('unknown keys are dropped with a warning naming them, and not written back', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ notifications: false, theme: 'dark' }))
    const logger = fakeLogger()
    const store = createPrefsStore({ dir, logger })
    expect(store.get()).toEqual({ ...DEFAULT_PREFS, notifications: false })
    expect(logger.lines).toEqual([
      'warn preferences: dropped unknown or invalid keys {"dropped":["theme"]}'
    ])
    store.set('compact', true)
    expect(Object.keys(JSON.parse(readFileSync(fileOf(dir), 'utf8'))).sort()).toEqual(
      [
        'alwaysOnTop',
        'compact',
        'hideTargets',
        'notifications',
        'ambientLife',
        'dayNight',
        'sound',
        'recordSessions'
      ].sort()
    )
  })

  it('an oversized file is not read', () => {
    const dir = tempDir()
    writeFileSync(
      fileOf(dir),
      JSON.stringify({ notifications: false, pad: 'x'.repeat(PREFS_MAX_BYTES) })
    )
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get()).toEqual(REFUSED_PREFS)
    expect(logger.lines[0]).toMatch(/^warn preferences file too large/)
  })

  it('a symlink is not followed; the next write replaces the link, not its target', () => {
    const dir = tempDir()
    const target = join(tempDir(), 'target.json')
    writeFileSync(target, JSON.stringify({ notifications: false }))
    symlinkSync(target, fileOf(dir))
    const logger = fakeLogger()
    const store = createPrefsStore({ dir, logger })
    expect(store.get()).toEqual(REFUSED_PREFS)
    expect(logger.lines).toEqual([
      'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
    ])
    store.set('compact', true)
    expect(lstatSync(fileOf(dir)).isFile()).toBe(true)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ notifications: false })
  })

  it('G-US003-L1: a FIFO at the path does not block startup (O_NONBLOCK + fstat)', () => {
    const dir = tempDir()
    execFileSync('mkfifo', [fileOf(dir)])
    const logger = fakeLogger()
    const started = Date.now()
    const store = createPrefsStore({ dir, logger })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(store.get()).toEqual(REFUSED_PREFS)
    expect(logger.lines).toEqual([
      'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
    ])
    // The next write replaces the FIFO entry with a regular 0600 file.
    store.set('compact', true)
    expect(lstatSync(fileOf(dir)).isFile()).toBe(true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
  })

  it('G-US003-L1: a symlink to a FIFO is refused without opening the FIFO', () => {
    const dir = tempDir()
    const fifo = join(tempDir(), 'fifo')
    execFileSync('mkfifo', [fifo])
    symlinkSync(fifo, fileOf(dir))
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get()).toEqual(REFUSED_PREFS)
    expect(logger.lines).toEqual([
      'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
    ])
  })

  it('G-US003-L1: a file of exactly PREFS_MAX_BYTES is read; one byte more is not', () => {
    const dir = tempDir()
    const json = JSON.stringify({ notifications: false })
    writeFileSync(fileOf(dir), json + ' '.repeat(PREFS_MAX_BYTES - json.length))
    expect(createPrefsStore({ dir }).get().notifications).toBe(false)
    writeFileSync(fileOf(dir), json + ' '.repeat(PREFS_MAX_BYTES - json.length + 1))
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get()).toEqual(REFUSED_PREFS)
    expect(logger.lines[0]).toMatch(/^warn preferences file too large/)
  })

  it('QA m1: an existing file with a looser mode is tightened to 0600 on load', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ alwaysOnTop: true }))
    chmodSync(fileOf(dir), 0o644)
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get().alwaysOnTop).toBe(true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
    expect(logger.lines).toEqual([])
    // Already 0600: left alone.
    expect(createPrefsStore({ dir }).get().alwaysOnTop).toBe(true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
  })

  it('G-US004-L1: a hard-linked file is neither read nor chmodded; the next write unlinks it', () => {
    const dir = tempDir()
    const other = join(tempDir(), 'shared.json')
    writeFileSync(other, JSON.stringify({ alwaysOnTop: true }))
    chmodSync(other, 0o644)
    linkSync(other, fileOf(dir))
    const logger = fakeLogger()
    const store = createPrefsStore({ dir, logger })
    expect(store.get()).toEqual(REFUSED_PREFS)
    expect(logger.lines).toEqual([
      'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
    ])
    expect(modeOf(other)).toBe(0o644)
    // The rename replaces the path entry; the other link keeps its content and mode.
    store.set('compact', true)
    expect(lstatSync(fileOf(dir)).nlink).toBe(1)
    expect(modeOf(fileOf(dir))).toBe(0o600)
    expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual({ alwaysOnTop: true })
    expect(modeOf(other)).toBe(0o644)
  })

  it('G-US004-L1: a file owned by another uid is neither read nor chmodded', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ alwaysOnTop: true }))
    chmodSync(fileOf(dir), 0o644)
    const realUid = process.getuid!()
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(realUid + 1)
    try {
      const logger = fakeLogger()
      expect(createPrefsStore({ dir, logger }).get()).toEqual(REFUSED_PREFS)
      expect(logger.lines).toEqual([
        'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
      ])
      expect(modeOf(fileOf(dir))).toBe(0o644)
    } finally {
      spy.mockRestore()
    }
    // Our own file again: read and tightened.
    expect(createPrefsStore({ dir }).get().alwaysOnTop).toBe(true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
  })

  it('G-US003-I1: the written file is 0600 even under a permissive umask', () => {
    const dir = tempDir()
    const previous = process.umask(0o000)
    try {
      createPrefsStore({ dir }).set('compact', true)
    } finally {
      process.umask(previous)
    }
    expect(modeOf(fileOf(dir))).toBe(0o600)
    expect(readdirSync(dir)).toEqual([PREFS_FILE_NAME])
  })

  it('a directory at the path: defaults, write fails → logged, value kept for the run', () => {
    const dir = tempDir()
    mkdirSync(fileOf(dir))
    const logger = fakeLogger()
    const store = createPrefsStore({ dir, logger })
    expect(store.get()).toEqual(REFUSED_PREFS)
    expect(store.set('compact', true).compact).toBe(true)
    expect(store.get().compact).toBe(true)
    expect(logger.lines.some((l) => l.startsWith('error cannot write preferences'))).toBe(true)
    expect(readdirSync(dir)).toEqual([PREFS_FILE_NAME])
  })

  it('set validates the key and value', () => {
    const store = createPrefsStore({ dir: tempDir() })
    expect(() => store.set('notifications', 'no' as unknown as boolean)).toThrow(TypeError)
    expect(() => store.set('nope' as 'compact', true)).toThrow(TypeError)
    expect(() => store.set('__proto__' as 'compact', true)).toThrow(TypeError)
    expect(() =>
      store.set('bounds', { x: 0, y: 0, width: -1, height: 1 } as Prefs['bounds'])
    ).toThrow(TypeError)
    expect(store.get()).toEqual(DEFAULT_PREFS)
  })

  it('bounds can be set and cleared', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('bounds', { x: 5, y: 6, width: 700, height: 500 })
    expect(createPrefsStore({ dir }).get().bounds).toEqual({ x: 5, y: 6, width: 700, height: 500 })
    store.set('bounds', undefined)
    expect('bounds' in store.get()).toBe(false)
  })

  it('get returns copies', () => {
    const store = createPrefsStore({ dir: tempDir() })
    store.set('bounds', { x: 5, y: 6, width: 700, height: 500 })
    const got = store.get()
    got.notifications = false
    got.bounds!.x = 999
    expect(store.get().notifications).toBe(true)
    expect(store.get().bounds!.x).toBe(5)
  })

  it('onChange fires once per real change with the key; unsubscribe and throwing listeners', () => {
    const logger = fakeLogger()
    const store = createPrefsStore({ dir: tempDir(), logger })
    const seen: string[] = []
    store.onChange(() => {
      throw new Error('boom')
    })
    const off = store.onChange((prefs, key) => seen.push(`${key}=${String(prefs[key])}`))
    store.set('hideTargets', true)
    store.set('hideTargets', true) // same value: no event, no write
    store.set('notifications', false)
    off()
    store.set('compact', true)
    expect(seen).toEqual(['hideTargets=true', 'notifications=false'])
    expect(
      logger.lines.filter((l) => l.startsWith('error preferences listener failed'))
    ).toHaveLength(3)
  })

  it('a same-value set does not touch the file', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('notifications', true)
    expect(existsSync(fileOf(dir))).toBe(false)
  })
})

describe('maintenance US-004: a refused preferences file keeps Hide targets on (GL-SRE-4)', () => {
  const refusals: [string, (dir: string) => void, RegExp][] = [
    [
      'bad JSON',
      (dir) => writeFileSync(fileOf(dir), '{"hideTargets": false, SECRET'),
      /^warn preferences file is not valid JSON; using defaults, Hide targets on, recording off$/
    ],
    [
      'valid JSON that is not an object',
      (dir) => writeFileSync(fileOf(dir), '["hideTargets", false]'),
      /^warn preferences file is not a JSON object; using defaults, Hide targets on, recording off$/
    ],
    [
      'empty file',
      (dir) => writeFileSync(fileOf(dir), ''),
      /^warn preferences file is not valid JSON; using defaults, Hide targets on, recording off$/
    ],
    [
      'symlink',
      (dir) => {
        const target = join(tempDir(), 'target.json')
        writeFileSync(target, JSON.stringify({ hideTargets: false }))
        symlinkSync(target, fileOf(dir))
      },
      /^warn preferences path is not a regular file; using defaults, Hide targets on, recording off$/
    ],
    [
      'directory (non-regular)',
      (dir) => mkdirSync(fileOf(dir)),
      /^warn preferences path is not a regular file; using defaults, Hide targets on, recording off$/
    ],
    [
      'FIFO (non-regular)',
      (dir) => execFileSync('mkfifo', [fileOf(dir)]),
      /^warn preferences path is not a regular file; using defaults, Hide targets on, recording off$/
    ],
    [
      'hard link (nlink > 1)',
      (dir) => {
        const other = join(tempDir(), 'shared.json')
        writeFileSync(other, JSON.stringify({ hideTargets: false }))
        linkSync(other, fileOf(dir))
      },
      /^warn preferences path is not a regular file; using defaults, Hide targets on, recording off$/
    ],
    [
      'oversized',
      (dir) =>
        writeFileSync(
          fileOf(dir),
          JSON.stringify({ hideTargets: false, pad: 'x'.repeat(PREFS_MAX_BYTES) })
        ),
      /^warn preferences file too large; using defaults, Hide targets on, recording off \{"bytes":\d+\}$/
    ],
    [
      'read error (EACCES)',
      (dir) => writeFileSync(fileOf(dir), JSON.stringify({ hideTargets: false }), { mode: 0o000 }),
      /^warn cannot read preferences; using defaults, Hide targets on, recording off \{"code":"EACCES"\}$/
    ]
  ]

  for (const [name, arrange, line] of refusals) {
    it(`${name} → hideTargets true, other keys default, one warn line, file untouched`, () => {
      const dir = tempDir()
      arrange(dir)
      const before = lstatSync(fileOf(dir))
      const logger = fakeLogger()
      const store = createPrefsStore({ dir, logger })
      expect(store.get()).toEqual({ ...DEFAULT_PREFS, hideTargets: true, recordSessions: false })
      expect(uiPrefsOf(store.get()).hideTargets).toBe(true)
      expect(logger.lines).toHaveLength(1)
      expect(logger.lines[0]).toMatch(line)
      expect(logger.lines[0]).not.toMatch(/SECRET|target\.json|shared|xxxx/)
      // Not rewritten at startup (a looser mode may be tightened, the content is kept).
      const after = lstatSync(fileOf(dir))
      expect([after.ino, after.mtimeMs, after.size]).toEqual([
        before.ino,
        before.mtimeMs,
        before.size
      ])
    })
  }

  it('a foreign owner → hideTargets true', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ hideTargets: false }))
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    try {
      const logger = fakeLogger()
      expect(createPrefsStore({ dir, logger }).get()).toEqual({
        ...DEFAULT_PREFS,
        hideTargets: true,
        recordSessions: false
      })
      expect(logger.lines).toEqual([
        'warn preferences path is not a regular file; using defaults, Hide targets on, recording off'
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it('a missing file (first run) keeps hideTargets false and logs nothing', () => {
    const logger = fakeLogger()
    expect(createPrefsStore({ dir: tempDir(), logger }).get().hideTargets).toBe(false)
    expect(logger.lines).toEqual([])
  })

  it('a later user change replaces the refused file atomically (0600, valid, Hide targets kept on)', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), 'not json', { mode: 0o644 })
    const store = createPrefsStore({ dir })
    store.set('alwaysOnTop', true)
    expect(modeOf(fileOf(dir))).toBe(0o600)
    expect(readdirSync(dir)).toEqual([PREFS_FILE_NAME])
    expect(JSON.parse(readFileSync(fileOf(dir), 'utf8'))).toEqual({
      ...DEFAULT_PREFS,
      alwaysOnTop: true,
      hideTargets: true,
      recordSessions: false
    })
    // The user can still turn them back; the next run reads the file normally.
    store.set('hideTargets', false)
    store.set('recordSessions', true)
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get()).toEqual({
      ...DEFAULT_PREFS,
      alwaysOnTop: true
    })
    expect(logger.lines).toEqual([])
  })

  it('dropped keys in an otherwise valid file are not a refusal (hideTargets from the file)', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ compact: true, theme: 'dark' }))
    expect(createPrefsStore({ dir }).get()).toEqual({ ...DEFAULT_PREFS, compact: true })
  })

  // QA m1 / security MT-US004-L1: the privacy key itself fails closed.
  for (const [name, value] of [
    ['"true"', 'true'],
    ['1', 1],
    ['null', null],
    ['{}', {}]
  ] as const) {
    it(`a present but invalid hideTargets value (${name}) → Hide targets on, other keys kept`, () => {
      const dir = tempDir()
      const text = JSON.stringify({ compact: true, hideTargets: value, theme: 'dark' })
      writeFileSync(fileOf(dir), text, { mode: 0o600 })
      const logger = fakeLogger()
      const store = createPrefsStore({ dir, logger })
      expect(store.get()).toEqual({ ...DEFAULT_PREFS, compact: true, hideTargets: true })
      expect(logger.lines).toEqual([
        'warn preferences: dropped unknown or invalid keys {"dropped":["hideTargets","theme"]}',
        'warn preferences: hideTargets invalid; Hide targets on'
      ])
      // Not a refusal: nothing is rewritten at load.
      expect(readFileSync(fileOf(dir), 'utf8')).toBe(text)
    })
  }

  it('a valid boolean hideTargets is used as stored and logs nothing', () => {
    for (const value of [true, false]) {
      const dir = tempDir()
      writeFileSync(fileOf(dir), JSON.stringify({ hideTargets: value }))
      const logger = fakeLogger()
      expect(createPrefsStore({ dir, logger }).get().hideTargets).toBe(value)
      expect(logger.lines).toEqual([])
    }
  })
})

describe('office-life US-007: ambientLife / dayNight / sound', () => {
  it('a missing file → ambience and day/night on, sound off, no warning', () => {
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir: tempDir(), logger }).get()
    expect(prefs).toMatchObject({ ambientLife: true, dayNight: true, sound: false })
    expect(prefs.hideTargets).toBe(false)
    expect(logger.lines).toEqual([])
  })

  it('stored values are used as is and survive a reload', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('ambientLife', false)
    store.set('dayNight', false)
    store.set('sound', true)
    expect(createPrefsStore({ dir }).get()).toMatchObject({
      ambientLife: false,
      dayNight: false,
      sound: true
    })
    expect(store.get().hideTargets).toBe(false)
  })

  for (const [name, value] of [
    ['"false"', 'false'],
    ['0', 0],
    ['1', 1],
    ['null', null],
    ['{}', {}],
    ['[]', []]
  ] as const) {
    it(`an invalid value (${name}) → that key's default, one warning naming the keys, others kept`, () => {
      const dir = tempDir()
      const text = JSON.stringify({
        compact: true,
        ambientLife: value,
        dayNight: value,
        sound: value
      })
      writeFileSync(fileOf(dir), text, { mode: 0o600 })
      const logger = fakeLogger()
      const prefs = createPrefsStore({ dir, logger }).get()
      expect(prefs).toEqual({ ...DEFAULT_PREFS, compact: true })
      // hideTargets is unaffected (not present → false; no fail-closed for these keys).
      expect(prefs.hideTargets).toBe(false)
      expect(logger.lines).toEqual([
        'warn preferences: dropped unknown or invalid keys {"dropped":["ambientLife","dayNight","sound"]}'
      ])
      // Not a refusal: nothing is rewritten at load.
      expect(readFileSync(fileOf(dir), 'utf8')).toBe(text)
    })
  }

  it('an invalid value never logs the value itself', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ sound: 'SECRET-VALUE' }), { mode: 0o600 })
    const logger = fakeLogger()
    expect(createPrefsStore({ dir, logger }).get().sound).toBe(false)
    expect(logger.lines.join('\n')).not.toContain('SECRET-VALUE')
  })

  it('a refused file → these keys at their defaults; Hide targets still on (unchanged)', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), '{not json', { mode: 0o600 })
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir, logger }).get()
    expect(prefs).toEqual({ ...DEFAULT_PREFS, hideTargets: true, recordSessions: false })
    expect(REFUSED_PREFS).toMatchObject({ ambientLife: true, dayNight: true, sound: false })
    expect(logger.lines).toHaveLength(1)
  })

  it('an invalid new key next to an invalid hideTargets: both handled, hideTargets fails closed', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ hideTargets: 'no', sound: 'yes' }), {
      mode: 0o600
    })
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir, logger }).get()
    expect(prefs).toEqual({ ...DEFAULT_PREFS, hideTargets: true })
    expect(logger.lines).toEqual([
      'warn preferences: dropped unknown or invalid keys {"dropped":["hideTargets","sound"]}',
      'warn preferences: hideTargets invalid; Hide targets on'
    ])
  })

  it('valid new keys do not change hideTargets', () => {
    const dir = tempDir()
    writeFileSync(fileOf(dir), JSON.stringify({ ambientLife: false, sound: true }))
    expect(createPrefsStore({ dir }).get().hideTargets).toBe(false)
  })

  it('set validates the new keys as booleans', () => {
    const store = createPrefsStore({ dir: tempDir() })
    for (const key of ['ambientLife', 'dayNight', 'sound'] as const) {
      expect(() => store.set(key, 'yes' as unknown as boolean)).toThrow(TypeError)
      expect(() => store.set(key, undefined)).toThrow(TypeError)
    }
  })
})

describe('command-center ADR-011: commandTrusted (main-only trusted run folders)', () => {
  const entry = (i: number): { path: string; dev: number; ino: number } => ({
    path: `/Users/me/p${i}`,
    dev: 16777231,
    ino: 1000 + i
  })

  it('is stored, survives a reload, and is copied (never shared) by get()', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('commandTrusted', [entry(1), entry(2)])
    const reloaded = createPrefsStore({ dir }).get()
    expect(reloaded.commandTrusted).toEqual([entry(1), entry(2)])
    reloaded.commandTrusted![0]!.path = '/x'
    expect(store.get().commandTrusted![0]!.path).toBe('/Users/me/p1')
    expect(modeOf(fileOf(dir))).toBe(0o600)
    store.set('commandTrusted', undefined)
    expect('commandTrusted' in createPrefsStore({ dir }).get()).toBe(false)
  })

  it('never reaches the renderer and is not a UI key', () => {
    expect(isUiPrefKey('commandTrusted')).toBe(false)
    expect(uiPrefsOf({ ...DEFAULT_PREFS, commandTrusted: [entry(1)] })).toEqual(DEFAULT_PREFS)
  })

  it('set refuses invalid lists', () => {
    const store = createPrefsStore({ dir: tempDir() })
    for (const bad of [
      'x',
      [{ path: 'relative', dev: 1, ino: 1 }],
      [{ path: '/a\nb', dev: 1, ino: 1 }],
      [{ path: '/a', dev: -1, ino: 1 }],
      [{ path: '/a', dev: 1, ino: 1.5 }],
      [{ path: `/${'x'.repeat(TRUSTED_PATH_MAX_CHARS)}`, dev: 1, ino: 1 }],
      Array.from({ length: TRUSTED_FOLDERS_MAX + 1 }, (_, i) => entry(i))
    ]) {
      expect(() => store.set('commandTrusted', bad as Prefs['commandTrusted'])).toThrow(TypeError)
    }
  })

  it('parse keeps valid entries only and at most the newest TRUSTED_FOLDERS_MAX', () => {
    const list = [
      { path: 'rel', dev: 1, ino: 1 },
      ...Array.from({ length: TRUSTED_FOLDERS_MAX + 5 }, (_, i) => entry(i))
    ]
    const { prefs, dropped } = parsePrefs({ commandTrusted: list })
    expect(prefs.commandTrusted).toHaveLength(TRUSTED_FOLDERS_MAX)
    expect(prefs.commandTrusted![0]).toEqual(entry(5))
    expect(dropped).toEqual([])
    expect(parsePrefs({ commandTrusted: 'x' }).dropped).toEqual(['commandTrusted'])
  })

  it('a full list of maximal paths still fits under PREFS_MAX_BYTES', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    const long = Array.from({ length: TRUSTED_FOLDERS_MAX }, (_, i) => ({
      path: `/${String(i).padStart(TRUSTED_PATH_MAX_CHARS - 1, 'd')}`,
      dev: Number.MAX_SAFE_INTEGER,
      ino: Number.MAX_SAFE_INTEGER
    }))
    store.set('commandTrusted', long)
    expect(readFileSync(fileOf(dir)).length).toBeLessThanOrEqual(PREFS_MAX_BYTES)
    expect(createPrefsStore({ dir }).get().commandTrusted).toHaveLength(TRUSTED_FOLDERS_MAX)
  })
})

describe('command-center US-002: commandProjects (main-only remembered folders)', () => {
  const entry = (i: number): { path: string; dev: number; ino: number } => ({
    path: `/Users/me/chosen${i}`,
    dev: 16777231,
    ino: 2000 + i
  })

  it('is stored most recent first, survives a reload, and is copied by get()', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    store.set('commandProjects', [entry(2), entry(1)])
    const reloaded = createPrefsStore({ dir }).get()
    expect(reloaded.commandProjects).toEqual([entry(2), entry(1)])
    reloaded.commandProjects![0]!.path = '/x'
    expect(store.get().commandProjects![0]!.path).toBe('/Users/me/chosen2')
    store.set('commandProjects', undefined)
    expect('commandProjects' in createPrefsStore({ dir }).get()).toBe(false)
  })

  it('never reaches the renderer and is not a UI key', () => {
    expect(isUiPrefKey('commandProjects')).toBe(false)
    expect(uiPrefsOf({ ...DEFAULT_PREFS, commandProjects: [entry(1)] })).toEqual(DEFAULT_PREFS)
  })

  it('set refuses invalid lists (also paths over the byte limit)', () => {
    const store = createPrefsStore({ dir: tempDir() })
    for (const bad of [
      'x',
      [{ path: 'relative', dev: 1, ino: 1 }],
      [{ path: '/a\u0000b', dev: 1, ino: 1 }],
      [{ path: '/a', dev: 1, ino: -2 }],
      [{ path: `/${'x'.repeat(TRUSTED_PATH_MAX_CHARS)}`, dev: 1, ino: 1 }],
      // 601 UTF-16 units but 1 201 UTF-8 bytes: longer than any macOS real path.
      [{ path: `/${'é'.repeat(600)}`, dev: 1, ino: 1 }],
      Array.from({ length: REMEMBERED_FOLDERS_MAX + 1 }, (_, i) => entry(i))
    ]) {
      expect(() => store.set('commandProjects', bad as Prefs['commandProjects'])).toThrow(TypeError)
    }
    expect(store.get().commandProjects).toBeUndefined()
  })

  it('parse of a hostile list keeps valid entries only, the first REMEMBERED_FOLDERS_MAX', () => {
    const list = [
      { path: 'rel', dev: 1, ino: 1 },
      null,
      'str',
      { path: '/ok', dev: 'x', ino: 1 },
      { path: '/p\u202e', dev: 1, ino: 1, extra: 'dropped' },
      ...Array.from({ length: REMEMBERED_FOLDERS_MAX + 5 }, (_, i) => entry(i))
    ]
    const { prefs, dropped } = parsePrefs({ commandProjects: list })
    expect(prefs.commandProjects).toHaveLength(REMEMBERED_FOLDERS_MAX)
    // Format characters are not control characters: kept, but never displayed raw (sanitised names).
    expect(prefs.commandProjects![0]).toEqual({ path: '/p\u202e', dev: 1, ino: 1 })
    expect(prefs.commandProjects![1]).toEqual(entry(0))
    expect(dropped).toEqual([])
    expect(parsePrefs({ commandProjects: { a: 1 } }).dropped).toEqual(['commandProjects'])
    // A huge hostile array is not walked in full.
    const huge = Array.from({ length: 100_000 }, (_, i) => entry(i))
    expect(parsePrefs({ commandProjects: huge }).prefs.commandProjects).toHaveLength(
      REMEMBERED_FOLDERS_MAX
    )
  })

  it('full trusted + remembered lists of worst-case paths still fit under PREFS_MAX_BYTES', () => {
    const dir = tempDir()
    const store = createPrefsStore({ dir })
    // `"` doubles in JSON: the most a valid path can grow (control characters are refused).
    const worst = (tag: string, i: number): { path: string; dev: number; ino: number } => ({
      path: `/${tag}${i}`.padEnd(TRUSTED_PATH_MAX_CHARS, '"'),
      dev: Number.MAX_SAFE_INTEGER,
      ino: Number.MAX_SAFE_INTEGER
    })
    store.set(
      'commandTrusted',
      Array.from({ length: TRUSTED_FOLDERS_MAX }, (_, i) => worst('t', i))
    )
    store.set(
      'commandProjects',
      Array.from({ length: REMEMBERED_FOLDERS_MAX }, (_, i) => worst('r', i))
    )
    store.set('bounds', { x: -99_999, y: -99_999, width: 99_999, height: 99_999 })
    store.set('normalBounds', { x: -99_999, y: -99_999, width: 99_999, height: 99_999 })
    const bytes = readFileSync(fileOf(dir)).length
    expect(bytes).toBeGreaterThan(140_000)
    expect(bytes).toBeLessThanOrEqual(PREFS_MAX_BYTES)
    const reloaded = createPrefsStore({ dir }).get()
    expect(reloaded.commandTrusted).toHaveLength(TRUSTED_FOLDERS_MAX)
    expect(reloaded.commandProjects).toHaveLength(REMEMBERED_FOLDERS_MAX)
    expect(reloaded.hideTargets).toBe(false)
  })
})

describe('mute store', () => {
  it('mutes, unmutes, clears', () => {
    const mutes = createMuteStore()
    expect(mutes.set('s1', true)).toBe(true)
    expect(mutes.isMuted('s1')).toBe(true)
    expect(mutes.set('s1', false)).toBe(false)
    expect(mutes.isMuted('s1')).toBe(false)
    mutes.set('s2', true)
    mutes.clear('s2')
    expect(mutes.size()).toBe(0)
  })

  it('validates the id and the flag', () => {
    const mutes = createMuteStore()
    for (const id of ['', 'x'.repeat(129), 3, null, undefined, {}]) {
      expect(() => mutes.set(id, true)).toThrow(TypeError)
      expect(isSessionId(id)).toBe(false)
    }
    expect(() => mutes.set('s', 'yes')).toThrow(TypeError)
    expect(isSessionId('x'.repeat(128))).toBe(true)
    expect(mutes.size()).toBe(0)
  })

  it('is bounded: the oldest mute is dropped', () => {
    const mutes = createMuteStore(3)
    for (const id of ['a', 'b', 'c', 'd']) mutes.set(id, true)
    expect(mutes.isMuted('a')).toBe(false)
    expect(['b', 'c', 'd'].every(mutes.isMuted)).toBe(true)
    expect(MAX_MUTED_SESSIONS).toBe(256)
    const big = createMuteStore()
    for (let i = 0; i < 1000; i++) big.set(`s${i}`, true)
    expect(big.size()).toBe(MAX_MUTED_SESSIONS)
  })

  it('a "__proto__" id is just a string', () => {
    const mutes = createMuteStore()
    mutes.set('__proto__', true)
    expect(mutes.isMuted('__proto__')).toBe(true)
    expect(mutes.isMuted('toString')).toBe(false)
  })
})
