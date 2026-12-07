// event-ingest US-004: settings.json installer on temp files only (AC3–AC7, F-EI-US003-1).
import * as fs from 'node:fs'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHookCommand, HOOK_EVENTS, HOOK_MARKER } from '../../src/main/hooks/command'
import {
  applyHooksChange,
  assertNotRealSettings,
  BACKUP_INFIX,
  BOM_MESSAGE,
  defaultClaudeSettingsPath,
  planHooksChange,
  readHooksStatus,
  REAL_SETTINGS_GUARD_ENV,
  resolveClaudeSettingsPath,
  SETTINGS_CHANGED_MESSAGE,
  SETTINGS_PATH_ENV,
  type ApplyResult,
  type InstallerFs,
  type InstallerOptions,
  type PlanResult
} from '../../src/main/hooks/installer'
import type { HooksAction } from '../../src/shared/types'

const HOOK = { tokenPath: "/data/Pixel Office/to'ken", socketPath: '/data/Pixel Office/pixel.sock' }
const NEW_HOOK = { ...HOOK, socketPath: '/other/pixel.sock' }
const TOKEN_VALUE = 'a'.repeat(64)
const modeOf = (file: string): number => statSync(file).mode & 0o777
const roundTrip = (text: string): string => JSON.stringify(JSON.parse(text))

const USER_HANDLER = { type: 'command', command: 'echo user-pre >> /tmp/log' }
const USER_SETTINGS = {
  model: 'opus',
  env: { FOO: 'bar' },
  permissions: { allow: ['Bash(npm test)'], deny: [] },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [USER_HANDLER] },
      // A user handler in the same group shape ours uses (no matcher).
      { hooks: [{ type: 'command', command: 'say hi', timeout: 3 }] }
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'afplay done.aiff', async: true }] }],
    PreCompact: [{ hooks: [{ type: 'command', command: 'echo compact' }] }]
  },
  statusLine: { type: 'command', command: 'echo status' }
}

describe('hooks installer', () => {
  let dir: string
  let settingsPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-installer-'))
    settingsPath = join(dir, 'settings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const options = (extra: Partial<InstallerOptions> = {}): InstallerOptions => ({
    settingsPath,
    hook: HOOK,
    now: () => new Date('2026-12-04T10:11:12.345Z'),
    ...extra
  })

  function run(
    action: HooksAction,
    extra: Partial<InstallerOptions> = {}
  ): { plan: Extract<PlanResult, { ok: true }>; result: ApplyResult } {
    const plan = planHooksChange(options(extra), action)
    if (!plan.ok) throw new Error(`plan failed: ${plan.message}`)
    return { plan, result: applyHooksChange(options(extra), action, plan.baseHash) }
  }

  function write(value: unknown, mode = 0o644): string {
    const text = `${JSON.stringify(value, null, 2)}\n`
    writeFileSync(settingsPath, text, { mode })
    chmodSync(settingsPath, mode)
    return text
  }

  const read = (): Record<string, unknown> =>
    JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  const backups = (): string[] => readdirSync(dir).filter((name) => name.includes(BACKUP_INFIX))
  const status = (extra: Partial<InstallerOptions> = {}): string => {
    const result = readHooksStatus(options(extra))
    return result.ok ? result.state : `error:${result.code}`
  }

  describe('settings path (AC6)', () => {
    it('uses PIXEL_OFFICE_CLAUDE_SETTINGS when set, else ~/.claude/settings.json', () => {
      expect(resolveClaudeSettingsPath({ [SETTINGS_PATH_ENV]: '/x/s.json' }, '/home/u')).toBe(
        '/x/s.json'
      )
      expect(resolveClaudeSettingsPath({ [SETTINGS_PATH_ENV]: '  ' }, '/home/u')).toBe(
        '/home/u/.claude/settings.json'
      )
      expect(resolveClaudeSettingsPath({}, '/home/u')).toBe('/home/u/.claude/settings.json')
      expect(resolveClaudeSettingsPath({ [SETTINGS_PATH_ENV]: 'rel.json' })).toBe(
        join(process.cwd(), 'rel.json')
      )
    })

    it('this test run is guarded and does not point at the real settings', () => {
      expect(process.env[REAL_SETTINGS_GUARD_ENV]).toBe('1')
      expect(resolveClaudeSettingsPath(process.env)).not.toBe(defaultClaudeSettingsPath())
    })

    it('the guard refuses the real settings path, before any read', () => {
      const real = defaultClaudeSettingsPath(homedir())
      expect(() => assertNotRealSettings(real)).toThrow(/refusing to use the real/)
      expect(() => readHooksStatus({ settingsPath: real, hook: HOOK })).toThrow(/refusing/)
      expect(() => planHooksChange({ settingsPath: real, hook: HOOK }, 'install')).toThrow(
        /refusing/
      )
      expect(() => applyHooksChange({ settingsPath: real, hook: HOOK }, 'install', 'x')).toThrow(
        /refusing/
      )
      expect(() => assertNotRealSettings(real, {})).not.toThrow()
      expect(() => assertNotRealSettings(settingsPath)).not.toThrow()
    })
  })

  describe('status (AC1)', () => {
    it('missing file → not installed', () => {
      expect(status()).toBe('not-installed')
    })

    it('user hooks only → not installed', () => {
      write(USER_SETTINGS)
      expect(status()).toBe('not-installed')
    })

    it('after install → current; another socket path → outdated', () => {
      run('install')
      expect(status()).toBe('installed-current')
      expect(status({ hook: NEW_HOOK })).toBe('installed-outdated')
    })

    it('a v0 marker or a missing event → outdated', () => {
      run('install')
      const settings = read()
      const hooks = settings.hooks as Record<string, unknown>
      delete hooks.Stop
      write(settings)
      expect(status()).toBe('installed-outdated')
      write({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x # pixel-office-hook v0' }] }] }
      })
      expect(status()).toBe('installed-outdated')
    })

    it('invalid JSON / non-object / bad hooks shape → error, message without file content', () => {
      writeFileSync(settingsPath, '{"env": {"SECRET": "Hunter2!"}, ')
      const result = readHooksStatus(options())
      expect(result).toMatchObject({ ok: false, code: 'INVALID_JSON' })
      expect(JSON.stringify(result)).not.toContain('Hunter2')
      writeFileSync(settingsPath, '[1, 2]')
      expect(status()).toBe('error:UNSUPPORTED')
      writeFileSync(settingsPath, '{"hooks": []}')
      expect(status()).toBe('error:UNSUPPORTED')
      writeFileSync(settingsPath, '{"hooks": {"PreToolUse": {}}}')
      expect(status()).toBe('error:UNSUPPORTED')
    })

    it('unreadable file → error', () => {
      write({})
      chmodSync(settingsPath, 0o000)
      expect(status()).toBe('error:IO')
    })
  })

  describe('plan (AC2)', () => {
    it('lists every event, shows the command with the token path, never a token value', () => {
      write(USER_SETTINGS)
      const plan = planHooksChange(options(), 'install')
      expect(plan.ok).toBe(true)
      if (!plan.ok) return
      expect(plan.changes).toEqual(HOOK_EVENTS.map((event) => ({ event, change: 'add' })))
      expect(plan.command).toBe(buildHookCommand(HOOK))
      expect(plan.command).toContain("to'\\''ken")
      expect(plan.command).not.toMatch(/[0-9a-f]{64}/)
      expect(plan.command).not.toContain(TOKEN_VALUE)
      expect(plan.noop).toBe(false)
    })

    it('reinstall over an old version → replace, plus remove for events we no longer use', () => {
      write({
        hooks: {
          PreToolUse: [{ hooks: [{ type: 'command', command: 'old # pixel-office-hook v0' }] }],
          PreCompact: [{ hooks: [{ type: 'command', command: 'old # pixel-office-hook v0' }] }]
        }
      })
      const plan = planHooksChange(options(), 'install')
      if (!plan.ok) throw new Error('plan failed')
      expect(plan.changes).toContainEqual({ event: 'PreToolUse', change: 'replace' })
      expect(plan.changes).toContainEqual({ event: 'Stop', change: 'add' })
      expect(plan.changes).toContainEqual({ event: 'PreCompact', change: 'remove' })
    })

    it('planning writes nothing', () => {
      const text = write(USER_SETTINGS)
      planHooksChange(options(), 'install')
      planHooksChange(options(), 'uninstall')
      expect(readFileSync(settingsPath, 'utf8')).toBe(text)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })

    it('uninstall plan: noop when nothing is ours, else one remove per event', () => {
      write(USER_SETTINGS)
      expect(planHooksChange(options(), 'uninstall')).toMatchObject({
        ok: true,
        noop: true,
        changes: []
      })
      run('install')
      const plan = planHooksChange(options(), 'uninstall')
      if (!plan.ok) throw new Error('plan failed')
      expect(plan.noop).toBe(false)
      expect(plan.changes.map((c) => c.event).sort()).toEqual([...HOOK_EVENTS].sort())
    })
  })

  describe('install (AC3)', () => {
    it('missing file → created from {} with mode 0600, no backup', () => {
      const { result } = run('install')
      expect(result).toEqual({ ok: true, changed: true, backupPath: undefined })
      const settings = read()
      expect(Object.keys(settings)).toEqual(['hooks'])
      expect(Object.keys(settings.hooks as object)).toEqual([...HOOK_EVENTS])
      expect(modeOf(settingsPath)).toBe(0o600)
      expect(backups()).toEqual([])
      expect(readFileSync(settingsPath, 'utf8')).toMatch(/^\{\n {2}"hooks": \{\n[\s\S]*\}\n$/)
    })

    it('missing parent directory is created (0700)', () => {
      settingsPath = join(dir, 'claude', 'settings.json')
      expect(run('install').result).toMatchObject({ ok: true, changed: true })
      expect(modeOf(join(dir, 'claude'))).toBe(0o700)
    })

    it.each([
      ['empty object', '{}\n'],
      ['zero-byte file', ''],
      ['whitespace only', '  \n']
    ])('%s → our hooks only', (_label, text) => {
      writeFileSync(settingsPath, text)
      expect(run('install').result).toMatchObject({ ok: true, changed: true })
      expect(Object.keys(read())).toEqual(['hooks'])
      expect(backups()).toHaveLength(1)
    })

    it('keeps every other key and hook, in order; ours is appended per event', () => {
      const original = write(USER_SETTINGS, 0o640)
      const { result } = run('install')
      expect(result.ok).toBe(true)
      const settings = read()
      expect(Object.keys(settings)).toEqual(Object.keys(USER_SETTINGS))
      for (const key of ['model', 'env', 'permissions', 'statusLine'] as const) {
        expect(settings[key]).toEqual(USER_SETTINGS[key])
      }
      const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>
      expect(Object.keys(hooks)).toEqual([
        'PreToolUse',
        'Stop',
        'PreCompact',
        ...HOOK_EVENTS.filter((e) => e !== 'PreToolUse' && e !== 'Stop')
      ])
      expect(hooks.PreToolUse!.slice(0, 2)).toEqual(USER_SETTINGS.hooks.PreToolUse)
      expect(hooks.PreToolUse!).toHaveLength(3)
      expect(hooks.PreToolUse![2]!.hooks[0]!.command.endsWith(HOOK_MARKER)).toBe(true)
      expect(hooks.Stop!.slice(0, 1)).toEqual(USER_SETTINGS.hooks.Stop)
      expect(hooks.PreCompact).toEqual(USER_SETTINGS.hooks.PreCompact)
      // backup = original bytes, owner-only (0640 & 0600); file keeps its mode
      expect(result.ok && result.backupPath).toBe(
        `${settingsPath}${BACKUP_INFIX}2026-12-04T10-11-12-345Z`
      )
      const backup = join(dir, backups()[0]!)
      expect(readFileSync(backup, 'utf8')).toBe(original)
      expect(modeOf(backup)).toBe(0o600)
      expect(modeOf(settingsPath)).toBe(0o640)
      // no temp files left
      expect(readdirSync(dir).sort()).toEqual(['settings.json', backups()[0]!].sort())
    })

    it('keeps the existing indent and a missing final newline', () => {
      writeFileSync(settingsPath, JSON.stringify({ model: 'opus' }, null, 4))
      run('install')
      const text = readFileSync(settingsPath, 'utf8')
      expect(text.startsWith('{\n    "model"')).toBe(true)
      expect(text.endsWith('}')).toBe(true)
    })

    it('a second backup in the same millisecond gets a suffix', () => {
      write({})
      run('install')
      run('install', { hook: NEW_HOOK })
      expect(backups().sort()).toEqual([
        `settings.json${BACKUP_INFIX}2026-12-04T10-11-12-345Z`,
        `settings.json${BACKUP_INFIX}2026-12-04T10-11-12-345Z-1`
      ])
    })

    it('invalid JSON → aborted, file untouched, no backup', () => {
      writeFileSync(settingsPath, '{ "model": "opus", }')
      const plan = planHooksChange(options(), 'install')
      expect(plan).toMatchObject({ ok: false, code: 'INVALID_JSON' })
      const forced = applyHooksChange(options(), 'install', 'whatever')
      expect(forced).toMatchObject({ ok: false, code: 'INVALID_JSON' })
      expect(readFileSync(settingsPath, 'utf8')).toBe('{ "model": "opus", }')
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })

    it('read-only file → refused, untouched, no backup', () => {
      const text = write(USER_SETTINGS, 0o444)
      const { result } = run('install')
      expect(result).toMatchObject({ ok: false, code: 'READ_ONLY' })
      expect(readFileSync(settingsPath, 'utf8')).toBe(text)
      expect(modeOf(settingsPath)).toBe(0o444)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })

    it('read-only directory → IO error, untouched, nothing left behind', () => {
      const text = write(USER_SETTINGS)
      chmodSync(dir, 0o555)
      try {
        const { result } = run('install')
        expect(result).toMatchObject({ ok: false, code: 'IO' })
        expect(readFileSync(settingsPath, 'utf8')).toBe(text)
        expect(readdirSync(dir)).toEqual(['settings.json'])
      } finally {
        chmodSync(dir, 0o755)
      }
    })

    it('a failing rename removes the temp file and the backup', () => {
      const text = write(USER_SETTINGS)
      const failing: InstallerFs = {
        ...fs,
        renameSync: () => {
          throw Object.assign(new Error('boom'), { code: 'EXDEV' })
        }
      }
      const { result } = run('install', { fs: failing })
      expect(result).toMatchObject({ ok: false, code: 'IO' })
      expect(result.ok || result.message).toContain('EXDEV')
      expect(readFileSync(settingsPath, 'utf8')).toBe(text)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })
  })

  describe('symlinked settings.json (AC7)', () => {
    it('writes through to the target; the link stays a link; backup next to the link', () => {
      const dotfiles = join(dir, 'dotfiles')
      mkdirSync(dotfiles)
      const target = join(dotfiles, 'claude-settings.json')
      writeFileSync(target, `${JSON.stringify(USER_SETTINGS, null, 2)}\n`, { mode: 0o600 })
      symlinkSync(target, settingsPath)
      const { result } = run('install')
      expect(result).toMatchObject({ ok: true, changed: true })
      expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true)
      expect(readlinkSync(settingsPath)).toBe(target)
      expect(status()).toBe('installed-current')
      expect(modeOf(target)).toBe(0o600)
      expect(backups()).toHaveLength(1)
      expect(readdirSync(dotfiles)).toEqual(['claude-settings.json'])
      expect(run('uninstall').result).toMatchObject({ ok: true, changed: true })
      expect(readFileSync(target, 'utf8')).toBe(`${JSON.stringify(USER_SETTINGS, null, 2)}\n`)
    })

    it('a dangling link → error, nothing created', () => {
      symlinkSync(join(dir, 'nowhere.json'), settingsPath)
      expect(status()).toBe('error:NOT_FILE')
      expect(planHooksChange(options(), 'install')).toMatchObject({ ok: false, code: 'NOT_FILE' })
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })

    it('a directory → error', () => {
      mkdirSync(settingsPath)
      expect(status()).toBe('error:NOT_FILE')
    })
  })

  describe('idempotence and uninstall (AC4, F-EI-US003-1)', () => {
    it('second install writes nothing, not even a backup', () => {
      write(USER_SETTINGS)
      run('install')
      const after = readFileSync(settingsPath, 'utf8')
      const mtime = statSync(settingsPath).mtimeMs
      const { plan, result } = run('install')
      expect(plan.noop).toBe(true)
      expect(result).toEqual({ ok: true, changed: false })
      expect(readFileSync(settingsPath, 'utf8')).toBe(after)
      expect(statSync(settingsPath).mtimeMs).toBe(mtime)
      expect(backups()).toHaveLength(1)
    })

    it('install → uninstall restores the original (JSON round-trip and bytes)', () => {
      const original = write(USER_SETTINGS)
      run('install')
      expect(run('uninstall').result).toMatchObject({ ok: true, changed: true })
      const text = readFileSync(settingsPath, 'utf8')
      expect(roundTrip(text)).toBe(roundTrip(original))
      expect(text).toBe(original)
    })

    it('uninstall drops `hooks` it emptied; an already-empty `hooks` is left alone', () => {
      const original = write({ model: 'opus' })
      run('install')
      run('uninstall')
      expect(readFileSync(settingsPath, 'utf8')).toBe(original)
      // Not touched by us → kept.
      write({ model: 'opus', hooks: {}, other: [] })
      expect(run('uninstall').result).toEqual({ ok: true, changed: false })
      expect(read()).toEqual({ model: 'opus', hooks: {}, other: [] })
    })

    it('known limit: an empty `hooks`/event array the user had is dropped after install + uninstall', () => {
      // Whether we created an emptied container is not recorded, so "drop only when our removal
      // emptied it" applies (equivalent settings for Claude Code).
      write({ model: 'opus', hooks: { Stop: [] } })
      run('install')
      run('uninstall')
      expect(read()).toEqual({ model: 'opus' })
    })

    it('a user handler added to our group survives uninstall; only ours goes', () => {
      write(USER_SETTINGS)
      run('install')
      const settings = read()
      const hooks = settings.hooks as Record<string, Array<{ hooks: unknown[] }>>
      const ourGroup = hooks.SessionStart![0]!
      ourGroup.hooks.unshift({ type: 'command', command: 'echo mine' })
      const userGroupOnly = hooks.Notification![0]!
      userGroupOnly.hooks.push({ type: 'command', command: 'echo also mine', async: true })
      write(settings)
      expect(run('uninstall').result).toMatchObject({ ok: true, changed: true })
      const after = read().hooks as Record<string, unknown>
      expect(after.SessionStart).toEqual([{ hooks: [{ type: 'command', command: 'echo mine' }] }])
      expect(after.Notification).toEqual([
        { hooks: [{ type: 'command', command: 'echo also mine', async: true }] }
      ])
      expect(after.PreToolUse).toEqual(USER_SETTINGS.hooks.PreToolUse)
      expect(JSON.stringify(after)).not.toContain('pixel-office-hook')
    })

    it('reinstall replaces only our handler and keeps a co-located user handler', () => {
      write(USER_SETTINGS)
      run('install')
      const settings = read()
      const hooks = settings.hooks as Record<string, Array<{ hooks: unknown[] }>>
      hooks.Stop![1]!.hooks.push({ type: 'command', command: 'echo keep me' })
      write(settings)
      expect(status({ hook: NEW_HOOK })).toBe('installed-outdated')
      run('install', { hook: NEW_HOOK })
      expect(status({ hook: NEW_HOOK })).toBe('installed-current')
      const stop = (read().hooks as Record<string, unknown>).Stop
      expect(stop).toEqual([
        USER_SETTINGS.hooks.Stop[0],
        { hooks: [{ type: 'command', command: 'echo keep me' }] },
        { hooks: [expect.objectContaining({ command: buildHookCommand(NEW_HOOK) })] }
      ])
    })

    it('a user command that merely mentions the marker is not removed', () => {
      const mention = { type: 'command', command: `echo "${HOOK_MARKER}" > /tmp/x` }
      const original = write({ hooks: { Stop: [{ hooks: [mention] }] } })
      expect(status()).toBe('not-installed')
      run('install')
      run('uninstall')
      expect(readFileSync(settingsPath, 'utf8')).toBe(original)
    })

    it('uninstall with nothing of ours → no write, no backup', () => {
      const original = write(USER_SETTINGS)
      expect(run('uninstall').result).toEqual({ ok: true, changed: false })
      expect(readFileSync(settingsPath, 'utf8')).toBe(original)
      expect(backups()).toEqual([])
    })

    it('uninstall on a missing file → no file created', () => {
      expect(run('uninstall').result).toEqual({ ok: true, changed: false })
      expect(readdirSync(dir)).toEqual([])
    })
  })

  describe('backup retention (EI-US004-L1)', () => {
    const stampAt = (minute: number): Date =>
      new Date(`2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`)
    const nameAt = (minute: number, suffix = ''): string =>
      `settings.json${BACKUP_INFIX}2026-12-04T10-${String(minute).padStart(2, '0')}-00-000Z${suffix}`

    /** Alternates install / uninstall so every apply writes (and backs up). */
    function applyAt(minute: number, extra: Partial<InstallerOptions> = {}): ApplyResult {
      const action: HooksAction = status() === 'installed-current' ? 'uninstall' : 'install'
      return run(action, { now: () => stampAt(minute), ...extra }).result
    }

    it('keeps only the newest 3 backups of this settings path', () => {
      write(USER_SETTINGS)
      for (let minute = 1; minute <= 5; minute++) {
        expect(applyAt(minute)).toMatchObject({ ok: true, changed: true })
      }
      expect(backups().sort()).toEqual([nameAt(3), nameAt(4), nameAt(5)])
    })

    it('orders by timestamp then collision suffix; the new backup is always kept', () => {
      write(USER_SETTINGS)
      for (const name of [nameAt(9), nameAt(9, '-1'), nameAt(9, '-2'), nameAt(8)]) {
        writeFileSync(join(dir, name), 'old')
      }
      // A clock that went backwards: the new backup (minute 1) is still kept.
      const result = applyAt(1)
      expect(result).toMatchObject({ ok: true, changed: true, backupPath: join(dir, nameAt(1)) })
      expect(result.ok && result.pruneError).toBeUndefined()
      expect(backups().sort()).toEqual([nameAt(1), nameAt(9, '-1'), nameAt(9, '-2')].sort())
    })

    it('ignores look-alike names, symlinks, directories and other owners', () => {
      write(USER_SETTINGS)
      const outside = join(dir, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'victim'), 'keep me')
      const lookAlikes = [
        `other.json${BACKUP_INFIX}2026-12-04T09-00-00-000Z`,
        `settings.json${BACKUP_INFIX}2026-12-04T09-00-00-000Z.bak`,
        `settings.json${BACKUP_INFIX}2026-12-04T09-00-00Z`,
        `settings.json${BACKUP_INFIX}2026-12-04T09-00-00-000Z-123`,
        `xsettings.json${BACKUP_INFIX}2026-12-04T09-00-00-000Z`,
        `settings.json.pixel-office-backup-latest`,
        `settings.json.pixel-office-12-abc.tmp`
      ]
      for (const name of lookAlikes) writeFileSync(join(dir, name), 'not ours')
      // Matching names that are not regular files of ours.
      symlinkSync(join(outside, 'victim'), join(dir, nameAt(0, '-1')))
      symlinkSync(outside, join(dir, nameAt(0, '-2')))
      mkdirSync(join(dir, nameAt(0, '-3')))
      for (let minute = 1; minute <= 5; minute++) applyAt(minute)
      const left = readdirSync(dir)
      for (const name of lookAlikes) expect(left).toContain(name)
      expect(lstatSync(join(dir, nameAt(0, '-1'))).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(dir, nameAt(0, '-2'))).isSymbolicLink()).toBe(true)
      expect(statSync(join(dir, nameAt(0, '-3'))).isDirectory()).toBe(true)
      expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('keep me')
      expect(readdirSync(outside)).toEqual(['victim'])
      // Our real backups are still pruned to 3.
      for (const minute of [1, 2]) expect(left).not.toContain(nameAt(minute))
      for (const minute of [3, 4, 5]) expect(left).toContain(nameAt(minute))
    })

    it('backups owned by another uid are neither counted nor deleted', () => {
      write(USER_SETTINGS)
      for (let minute = 1; minute <= 5; minute++) applyAt(minute, { uid: process.getuid!() + 1 })
      expect(backups()).toHaveLength(5)
    })

    it('prunes next to a symlinked settings path, not in the target directory', () => {
      const dotfiles = join(dir, 'dotfiles')
      mkdirSync(dotfiles)
      const target = join(dotfiles, 'settings.json')
      writeFileSync(target, `${JSON.stringify(USER_SETTINGS, null, 2)}\n`)
      writeFileSync(join(dotfiles, nameAt(0)), 'not next to the link')
      symlinkSync(target, settingsPath)
      for (let minute = 1; minute <= 5; minute++) applyAt(minute)
      expect(backups().sort()).toEqual([nameAt(3), nameAt(4), nameAt(5)])
      expect(readdirSync(dotfiles).sort()).toEqual([nameAt(0), 'settings.json'].sort())
    })

    it('a prune failure does not fail the change; only the errno is reported', () => {
      write(USER_SETTINGS)
      for (let minute = 1; minute <= 3; minute++) applyAt(minute)
      const failing: InstallerFs = {
        ...fs,
        unlinkSync: () => {
          throw Object.assign(new Error('nope /secret/path'), { code: 'EPERM' })
        }
      }
      const result = applyAt(4, { fs: failing })
      expect(result).toEqual({
        ok: true,
        changed: true,
        backupPath: join(dir, nameAt(4)),
        pruneError: 'EPERM'
      })
      expect(backups()).toHaveLength(4)
      expect(status()).toBe('not-installed')

      const unreadable: InstallerFs = {
        ...fs,
        readdirSync: (() => {
          throw Object.assign(new Error('x'), { code: 'EACCES' })
        }) as unknown as InstallerFs['readdirSync']
      }
      expect(applyAt(5, { fs: unreadable })).toMatchObject({
        ok: true,
        changed: true,
        pruneError: 'EACCES'
      })
      expect(status()).toBe('installed-current')
    })

    it('a new backup is owner-only even when settings.json is 0644', () => {
      write(USER_SETTINGS, 0o644)
      const { result } = run('install')
      expect(modeOf(result.ok ? result.backupPath! : '')).toBe(0o600)
      expect(modeOf(settingsPath)).toBe(0o644)
    })

    it('a new settings file (no backup) prunes nothing', () => {
      writeFileSync(join(dir, nameAt(0)), 'a')
      writeFileSync(join(dir, nameAt(0, '-1')), 'b')
      writeFileSync(join(dir, nameAt(0, '-2')), 'c')
      writeFileSync(join(dir, nameAt(0, '-3')), 'd')
      expect(run('install').result).toEqual({ ok: true, changed: true, backupPath: undefined })
      expect(backups()).toHaveLength(4)
    })
  })

  describe('UTF-8 BOM (QA-US004-L2)', () => {
    it('is refused with a specific message; the file is untouched', () => {
      const text = `\uFEFF${JSON.stringify(USER_SETTINGS, null, 2)}\n`
      writeFileSync(settingsPath, text)
      expect(readHooksStatus(options())).toEqual({
        ok: false,
        code: 'INVALID_JSON',
        message: BOM_MESSAGE
      })
      expect(BOM_MESSAGE).toBe('settings.json starts with a BOM — remove it and retry')
      expect(planHooksChange(options(), 'install')).toMatchObject({
        ok: false,
        message: BOM_MESSAGE
      })
      expect(applyHooksChange(options(), 'install', 'x')).toMatchObject({ message: BOM_MESSAGE })
      expect(readFileSync(settingsPath, 'utf8')).toBe(text)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })

    it('a BOM-less invalid file keeps the generic message', () => {
      writeFileSync(settingsPath, '{ nope')
      expect(readHooksStatus(options())).toMatchObject({
        message: 'settings.json is not valid JSON; nothing was changed'
      })
    })
  })

  describe('concurrent edit (AC5)', () => {
    it('an edit between preview and apply → "settings changed", untouched', () => {
      write(USER_SETTINGS)
      const plan = planHooksChange(options(), 'install')
      if (!plan.ok) throw new Error('plan failed')
      const edited = write({ ...USER_SETTINGS, model: 'sonnet' })
      const result = applyHooksChange(options(), 'install', plan.baseHash)
      expect(result).toEqual({ ok: false, code: 'CHANGED', message: SETTINGS_CHANGED_MESSAGE })
      expect(readFileSync(settingsPath, 'utf8')).toBe(edited)
      expect(backups()).toEqual([])
    })

    it('a file created between preview and apply → "settings changed"', () => {
      const plan = planHooksChange(options(), 'install')
      if (!plan.ok) throw new Error('plan failed')
      write({ model: 'x' })
      expect(applyHooksChange(options(), 'install', plan.baseHash)).toMatchObject({
        code: 'CHANGED'
      })
    })

    it('an edit while the temp file is written → aborted, edit kept, nothing left', () => {
      write(USER_SETTINGS)
      let edited = ''
      const racing: InstallerFs = {
        ...fs,
        writeSync: ((fd: number, data: never) => {
          const written = fs.writeSync(fd, data)
          if (!edited) edited = write({ ...USER_SETTINGS, model: 'edited elsewhere' })
          return written
        }) as InstallerFs['writeSync']
      }
      const { result } = run('install', { fs: racing })
      expect(result).toEqual({ ok: false, code: 'CHANGED', message: SETTINGS_CHANGED_MESSAGE })
      expect(readFileSync(settingsPath, 'utf8')).toBe(edited)
      expect(readdirSync(dir)).toEqual(['settings.json'])
    })
  })

  it('never writes the token value anywhere', () => {
    write(USER_SETTINGS)
    run('install')
    expect(readFileSync(settingsPath, 'utf8')).not.toMatch(/[0-9a-f]{64}/)
  })

  it('fixtures with oversized line formats survive a round trip (2-space default)', () => {
    writeFileSync(settingsPath, '{"model":"opus"}')
    run('install')
    run('uninstall')
    expect(roundTrip(readFileSync(settingsPath, 'utf8'))).toBe('{"model":"opus"}')
  })
})
