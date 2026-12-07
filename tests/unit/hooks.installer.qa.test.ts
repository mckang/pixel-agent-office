// event-ingest US-004 (QA): installer edge cases beyond the SDE suite, on temp files only.
// Realistic Claude Code user settings (4-space indent, no final newline, non-ASCII text,
// permissions/env/statusLine, user handlers on the same events), mode and inode behaviour of the
// atomic write, symlink chains, stale plans, odd-but-valid JSON and user entries we must not touch.
import {
  chmodSync,
  linkSync,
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HOOK_EVENTS, HOOK_MARKER } from '../../src/main/hooks/command'
import {
  applyHooksChange,
  BACKUP_INFIX,
  planHooksChange,
  readHooksStatus,
  SETTINGS_CHANGED_MESSAGE,
  type ApplyResult,
  type InstallerOptions
} from '../../src/main/hooks/installer'
import type { HooksAction } from '../../src/shared/types'

const HOOK = { tokenPath: '/qa/Pixel Office/token', socketPath: '/qa/Pixel Office/pixel.sock' }

/** A realistic ~/.claude/settings.json: 4-space indent, no final newline, non-ASCII. */
const REALISTIC = JSON.stringify(
  {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    model: 'opus',
    permissions: {
      allow: ['Bash(npm run test:*)', 'Read(~/.zshrc)'],
      deny: ['Read(./.env)', 'Bash(curl:*)'],
      defaultMode: 'acceptEdits'
    },
    env: { CLAUDE_CODE_ENABLE_TELEMETRY: '0', GREETING: '안녕하세요 ✨' },
    statusLine: { type: 'command', command: '~/.claude/statusline.sh', padding: 0 },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: '~/.claude/hooks/guard.sh', timeout: 10 }]
        },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'prettier --check "$f"' }] }
      ],
      Notification: [{ hooks: [{ type: 'command', command: "osascript -e 'beep'" }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff' }] }]
    },
    includeCoAuthoredBy: false,
    cleanupPeriodDays: 30
  },
  null,
  4
)

describe('hooks installer (QA)', () => {
  let dir: string
  let settingsPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-installer-qa-'))
    settingsPath = join(dir, 'settings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const options = (extra: Partial<InstallerOptions> = {}): InstallerOptions => ({
    settingsPath,
    hook: HOOK,
    ...extra
  })

  function run(action: HooksAction, extra: Partial<InstallerOptions> = {}): ApplyResult {
    const plan = planHooksChange(options(extra), action)
    if (!plan.ok) throw new Error(`plan failed: ${plan.message}`)
    return applyHooksChange(options(extra), action, plan.baseHash)
  }

  const backups = (where = dir): string[] =>
    readdirSync(where).filter((name) => name.includes(BACKUP_INFIX))
  const leftovers = (where = dir): string[] =>
    readdirSync(where).filter((name) => name.endsWith('.tmp'))
  const state = (): string => {
    const result = readHooksStatus(options())
    return result.ok ? result.state : `error:${result.code}`
  }

  it('realistic settings (4-space, no final newline, non-ASCII): install keeps style, uninstall is byte-identical', () => {
    writeFileSync(settingsPath, REALISTIC)
    chmodSync(settingsPath, 0o640)
    const inodeBefore = statSync(settingsPath).ino

    expect(run('install')).toMatchObject({ ok: true, changed: true })
    const installed = readFileSync(settingsPath, 'utf8')
    expect(installed.startsWith('{\n    "$schema"')).toBe(true)
    expect(installed.endsWith('}')).toBe(true)
    expect(installed).toContain('안녕하세요 ✨')
    // Atomic replace (new inode) with the mode kept.
    expect(statSync(settingsPath).ino).not.toBe(inodeBefore)
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
    const parsed = JSON.parse(installed) as Record<string, Record<string, unknown[]>>
    const original = JSON.parse(REALISTIC) as Record<string, Record<string, unknown[]>>
    for (const key of Object.keys(original).filter((k) => k !== 'hooks'))
      expect(parsed[key]).toEqual(original[key])
    // User groups first, unchanged; ours appended.
    for (const event of Object.keys(original.hooks!))
      expect(parsed.hooks![event]!.slice(0, original.hooks![event]!.length)).toEqual(
        original.hooks![event]
      )
    expect(Object.keys(parsed.hooks!).sort()).toEqual(
      [...new Set([...Object.keys(original.hooks!), ...HOOK_EVENTS])].sort()
    )
    expect(state()).toBe('installed-current')

    const [backup] = backups()
    expect(readFileSync(join(dir, backup!), 'utf8')).toBe(REALISTIC)
    // Backups are owner-only (0640 & 0600, security EI-US004-L1).
    expect(statSync(join(dir, backup!)).mode & 0o777).toBe(0o600)

    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(settingsPath, 'utf8')).toBe(REALISTIC)
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
    expect(leftovers()).toEqual([])
    expect(state()).toBe('not-installed')
  })

  it('a user handler the user later put into our group survives uninstall and a reinstall', () => {
    writeFileSync(settingsPath, REALISTIC)
    run('install')
    const doc = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>
    }
    const ourStop = doc.hooks.Stop!.find((g) =>
      g.hooks.some((h) => h.command.endsWith(HOOK_MARKER))
    )!
    ourStop.hooks.push({ type: 'command', command: 'say done' } as never)
    writeFileSync(settingsPath, JSON.stringify(doc, null, 4))
    expect(state()).toBe('installed-current')

    expect(run('install')).toMatchObject({ ok: true, changed: false })
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    const after = JSON.parse(readFileSync(settingsPath, 'utf8')) as typeof doc
    expect(readFileSync(settingsPath, 'utf8')).not.toContain(HOOK_MARKER)
    expect(after.hooks.Stop!.at(-1)!.hooks).toEqual([{ type: 'command', command: 'say done' }])
  })

  it('two previews from the same file: the second confirm is refused after the first wrote', () => {
    writeFileSync(settingsPath, REALISTIC)
    const first = planHooksChange(options(), 'install')
    const second = planHooksChange(options(), 'install')
    if (!first.ok || !second.ok) throw new Error('plan failed')
    expect(applyHooksChange(options(), 'install', first.baseHash)).toMatchObject({
      ok: true,
      changed: true
    })
    const written = readFileSync(settingsPath, 'utf8')
    expect(applyHooksChange(options(), 'install', second.baseHash)).toEqual({
      ok: false,
      code: 'CHANGED',
      message: SETTINGS_CHANGED_MESSAGE
    })
    expect(readFileSync(settingsPath, 'utf8')).toBe(written)
    expect(backups()).toHaveLength(1)
  })

  it('the file deleted between preview and confirm → "settings changed", nothing created', () => {
    writeFileSync(settingsPath, REALISTIC)
    const plan = planHooksChange(options(), 'install')
    if (!plan.ok) throw new Error('plan failed')
    rmSync(settingsPath)
    expect(applyHooksChange(options(), 'install', plan.baseHash)).toMatchObject({
      ok: false,
      code: 'CHANGED'
    })
    expect(readdirSync(dir)).toEqual([])
  })

  it('a touch (mtime only, same bytes) between preview and confirm does not block install', () => {
    writeFileSync(settingsPath, REALISTIC)
    const plan = planHooksChange(options(), 'install')
    if (!plan.ok) throw new Error('plan failed')
    writeFileSync(settingsPath, REALISTIC)
    expect(applyHooksChange(options(), 'install', plan.baseHash)).toMatchObject({
      ok: true,
      changed: true
    })
  })

  it('a chain of relative symlinks is written through to the final file; every link is kept', () => {
    const dotfiles = join(dir, 'dotfiles', 'claude')
    mkdirSync(dotfiles, { recursive: true })
    const realFile = join(dotfiles, 'settings.json')
    writeFileSync(realFile, REALISTIC)
    chmodSync(realFile, 0o600)
    const middle = join(dir, 'middle.json')
    symlinkSync('dotfiles/claude/settings.json', middle)
    symlinkSync('middle.json', settingsPath)

    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(settingsPath)).toBe('middle.json')
    expect(readlinkSync(middle)).toBe('dotfiles/claude/settings.json')
    expect(readFileSync(realFile, 'utf8')).toContain(HOOK_MARKER)
    expect(statSync(realFile).mode & 0o777).toBe(0o600)
    expect(leftovers(dotfiles)).toEqual([])
    expect(backups()).toHaveLength(1)

    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(realFile, 'utf8')).toBe(REALISTIC)
  })

  it('a settings dir that is itself a symlink (~/.claude → dotfiles) works', () => {
    const realDir = join(dir, 'real-claude')
    mkdirSync(realDir)
    writeFileSync(join(realDir, 'settings.json'), REALISTIC)
    const linkDir = join(dir, 'dot-claude')
    symlinkSync(realDir, linkDir)
    settingsPath = join(linkDir, 'settings.json')
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(lstatSync(linkDir).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(realDir, 'settings.json'), 'utf8')).toContain(HOOK_MARKER)
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(join(realDir, 'settings.json'), 'utf8')).toBe(REALISTIC)
  })

  it('unknown/odd user entries in our event arrays are kept as they are', () => {
    const odd = {
      hooks: {
        PreToolUse: [null, 'legacy-string', { matcher: '*' }, { hooks: 'not-an-array' }, 42],
        SomeFutureEvent: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }]
      },
      __proto__x: 1
    }
    const text = JSON.stringify(odd, null, 2)
    writeFileSync(settingsPath, text)
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(settingsPath, 'utf8')).toBe(text)
  })

  it('a top-level "__proto__" key in the user file survives install + uninstall', () => {
    const text = '{\n  "__proto__": {\n    "polluted": true\n  },\n  "model": "opus"\n}\n'
    writeFileSync(settingsPath, text)
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(settingsPath, 'utf8')).toBe(text)
  })

  it('a hard-linked settings file: the link is broken by the atomic rename (documented behaviour)', () => {
    const other = join(dir, 'hardlink.json')
    writeFileSync(settingsPath, REALISTIC)
    linkSync(settingsPath, other)
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    // The other name still holds the original bytes; settings.json is a new file.
    expect(readFileSync(other, 'utf8')).toBe(REALISTIC)
    expect(statSync(settingsPath).nlink).toBe(1)
  })

  it('a UTF-8 BOM file is refused as invalid JSON and left untouched', () => {
    const text = `${String.fromCharCode(0xfeff)}${REALISTIC}`
    writeFileSync(settingsPath, text)
    expect(state()).toBe('error:INVALID_JSON')
    const plan = planHooksChange(options(), 'install')
    expect(plan.ok).toBe(false)
    expect(readFileSync(settingsPath, 'utf8')).toBe(text)
    expect(backups()).toEqual([])
  })

  it('CRLF line endings: round-trip equal as JSON (bytes normalised to LF)', () => {
    const text = REALISTIC.replace(/\n/g, '\r\n') + '\r\n'
    writeFileSync(settingsPath, text)
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    const after = readFileSync(settingsPath, 'utf8')
    expect(JSON.stringify(JSON.parse(after))).toBe(JSON.stringify(JSON.parse(text)))
    // Indent detection handles \r\n.
    expect(after.startsWith('{\n    "$schema"')).toBe(true)
  })

  it('a file whose only problem is an unrelated non-array event is still installable', () => {
    const text = JSON.stringify({ hooks: { SomeFutureEvent: { not: 'an array' } } }, null, 2)
    writeFileSync(settingsPath, text)
    expect(run('install')).toMatchObject({ ok: true, changed: true })
    expect(run('uninstall')).toMatchObject({ ok: true, changed: true })
    expect(readFileSync(settingsPath, 'utf8')).toBe(text)
  })

  it('one of our events with a non-array value → error, untouched', () => {
    const text = JSON.stringify({ hooks: { PreToolUse: { matcher: 'Bash' } } }, null, 2)
    writeFileSync(settingsPath, text)
    expect(state()).toBe('error:UNSUPPORTED')
    expect(planHooksChange(options(), 'install').ok).toBe(false)
    expect(readFileSync(settingsPath, 'utf8')).toBe(text)
  })
})
