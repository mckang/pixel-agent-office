// command-center US-001 AC4: `claude` discovery (login shell, then known dirs), the regular
// executable check, the version gate and the per-run cache. Logs carry no path.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  captureOutput,
  checkCli,
  CLI_MESSAGES,
  compareVersions,
  createCliResolver,
  discoverCli,
  knownCliPaths,
  MIN_CLI_VERSION,
  parseCliVersion,
  SHELL_LOOKUP_SCRIPT,
  SHELL_LOOKUP_TIMEOUT_MS,
  SHELL_PATH_MAX_CHARS,
  sanitizeShellPath,
  type CaptureFn,
  type CliDeps
} from '../../src/main/runs/cli'
import { createLogger, type LogSink } from '../../src/main/logger'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')
const HOME = '/Users/someone'

/** fs doubles: `files` are regular executables, `plain` are regular non-executables. */
function fsDeps(files: string[], plain: string[] = [], dirs: string[] = []): Partial<CliDeps> {
  return {
    stat: async (path) => {
      if (files.includes(path) || plain.includes(path)) return { isFile: () => true }
      if (dirs.includes(path)) return { isFile: () => false }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    access: async (path) => {
      if (!files.includes(path)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
  }
}

function captureLogs(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = []
  const sink: LogSink = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  const logger = createLogger({
    sink,
    file: {
      write: (line) => lines.push(line),
      path: '/dev/null',
      enabled: true,
      close: () => {}
    }
  })
  return { logger, lines }
}

describe('parseCliVersion / compareVersions', () => {
  it('reads the version from `claude --version` output', () => {
    expect(parseCliVersion('2.1.339 (Claude Code)\n')).toEqual([2, 1, 339])
    expect(parseCliVersion('v2.1.302')).toEqual([2, 1, 302])
    expect(parseCliVersion('Claude Code 3.0.0-beta.1')).toEqual([3, 0, 0])
  })
  it('refuses output without a version', () => {
    expect(parseCliVersion('')).toBeUndefined()
    expect(parseCliVersion('command not found')).toBeUndefined()
    expect(parseCliVersion('2.1')).toBeUndefined()
    expect(parseCliVersion('x2.1.3')).toBeUndefined()
  })
  it('compares numerically, not as strings', () => {
    expect(compareVersions([2, 1, 302], [2, 1, 302])).toBe(0)
    expect(compareVersions([2, 1, 339], [2, 1, 302])).toBeGreaterThan(0)
    expect(compareVersions([2, 1, 99], [2, 1, 302])).toBeLessThan(0)
    expect(compareVersions([2, 10, 0], [2, 9, 999])).toBeGreaterThan(0)
    expect(compareVersions([3, 0, 0], [2, 99, 99])).toBeGreaterThan(0)
  })
  it('the minimum is 2.1.302', () => {
    expect(MIN_CLI_VERSION).toBe('2.1.302')
  })
})

describe('discoverCli', () => {
  it('uses the login shell `command -v` first (last absolute line, banners ignored)', async () => {
    const capture = vi.fn<CaptureFn>(async () => 'Welcome!\nalias foo=bar\n/opt/custom/claude\n')
    const path = await discoverCli({
      shell: '/bin/zsh',
      home: HOME,
      capture,
      ...fsDeps(['/opt/custom/claude', '/usr/local/bin/claude'])
    })
    expect(path).toBe('/opt/custom/claude')
    expect(capture).toHaveBeenCalledWith('/bin/zsh', ['-lc', SHELL_LOOKUP_SCRIPT], {
      timeoutMs: SHELL_LOOKUP_TIMEOUT_MS,
      env: expect.any(Object),
      onFailure: expect.any(Function)
    })
  })

  it('falls back to the known dirs in order when the shell finds nothing', async () => {
    const capture: CaptureFn = async () => undefined // timed out / failed
    expect(knownCliPaths(HOME)).toEqual([
      `${HOME}/.local/bin/claude`,
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude'
    ])
    expect(
      await discoverCli({
        shell: '/bin/zsh',
        home: HOME,
        capture,
        ...fsDeps(['/opt/homebrew/bin/claude', '/usr/local/bin/claude'])
      })
    ).toBe('/opt/homebrew/bin/claude')
  })

  it('ignores an alias / function answer and a non-absolute $SHELL', async () => {
    const capture = vi.fn<CaptureFn>(async () => "alias claude='npx claude'\n")
    expect(
      await discoverCli({ shell: '/bin/zsh', home: HOME, capture, ...fsDeps([]) })
    ).toBeUndefined()
    const notCalled = vi.fn<CaptureFn>(async () => '/x/claude\n')
    expect(
      await discoverCli({
        shell: 'zsh',
        home: HOME,
        capture: notCalled,
        ...fsDeps([`${HOME}/.local/bin/claude`])
      })
    ).toBe(`${HOME}/.local/bin/claude`)
    expect(notCalled).not.toHaveBeenCalled()
  })

  it('requires a regular executable file', async () => {
    const capture: CaptureFn = async () => '/opt/custom/claude\n'
    expect(
      await discoverCli({
        shell: '/bin/zsh',
        home: HOME,
        capture,
        // shell's answer is not executable, ~/.local/bin/claude is a directory
        ...fsDeps(['/usr/local/bin/claude'], ['/opt/custom/claude'], [`${HOME}/.local/bin/claude`])
      })
    ).toBe('/usr/local/bin/claude')
  })
})

describe('checkCli', () => {
  const found = '/opt/homebrew/bin/claude'
  const deps = (version: string | undefined, logger?: CliDeps['logger']): CliDeps => ({
    home: HOME,
    capture: async (_file, args) => (args[0] === '--version' ? version : undefined),
    logger,
    ...fsDeps([found])
  })

  it('accepts the minimum and newer versions', async () => {
    expect(await checkCli(deps('2.1.302 (Claude Code)'))).toEqual({
      ok: true,
      path: found,
      version: '2.1.302'
    })
    expect(await checkCli(deps('2.1.339 (Claude Code)'))).toMatchObject({ ok: true })
  })

  it('refuses an older version as unsupported and an unreadable one as unreadable (CC-SRE-6)', async () => {
    expect(await checkCli(deps('2.1.301 (Claude Code)'))).toEqual({
      ok: false,
      reason: 'unsupported',
      version: '2.1.301'
    })
    expect(await checkCli(deps('garbage'))).toEqual({ ok: false, reason: 'unreadable' })
    expect(await checkCli(deps(undefined))).toEqual({ ok: false, reason: 'unreadable' })
  })

  it('reports not-found when no candidate exists', async () => {
    expect(await checkCli({ home: HOME, capture: async () => undefined, ...fsDeps([]) })).toEqual({
      ok: false,
      reason: 'not-found'
    })
  })

  it('logs the version only — never a path or the environment (AC4)', async () => {
    for (const version of ['2.1.339', '2.0.1', 'garbage']) {
      const { logger, lines } = captureLogs()
      await checkCli(deps(version, logger))
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        expect(line).not.toContain('/opt/homebrew')
        expect(line).not.toContain(HOME)
        expect(line).not.toMatch(/PATH|SHELL|HOME/)
      }
    }
    const { logger, lines } = captureLogs()
    await checkCli({ home: HOME, capture: async () => undefined, logger, ...fsDeps([]) })
    expect(lines.join('\n')).toContain('claude CLI not found')
    expect(lines.join('\n')).not.toContain(HOME)
  })

  it('has fixed, path-free messages', () => {
    expect(CLI_MESSAGES['not-found']).toMatch(/not found/)
    expect(CLI_MESSAGES.unsupported).toContain(MIN_CLI_VERSION)
  })
})

describe('createCliResolver', () => {
  it('caches a good result and shares a check in flight', async () => {
    const capture = vi.fn<CaptureFn>(async () => '2.1.339')
    const resolver = createCliResolver({ home: HOME, capture, ...fsDeps([knownCliPaths(HOME)[0]]) })
    const [a, b] = await Promise.all([resolver.resolve(), resolver.resolve()])
    expect(a).toEqual(b)
    expect(a.ok).toBe(true)
    await resolver.resolve()
    expect(capture).toHaveBeenCalledTimes(1)
    resolver.invalidate()
    await resolver.resolve()
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('checks again after a failure (e.g. installed meanwhile)', async () => {
    const files: string[] = []
    const resolver = createCliResolver({
      home: HOME,
      capture: async () => '2.1.339',
      ...fsDeps(files)
    })
    expect(await resolver.resolve()).toEqual({ ok: false, reason: 'not-found' })
    files.push('/usr/local/bin/claude')
    expect(await resolver.resolve()).toMatchObject({ ok: true, path: '/usr/local/bin/claude' })
  })
})

describe('captureOutput and the fake CLI (real processes)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-cli-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns stdout on exit 0, undefined on failure, timeout or missing file', async () => {
    expect(await captureOutput('/bin/echo', ['hi'], { timeoutMs: 2_000 })).toBe('hi\n')
    expect(await captureOutput('/usr/bin/false', [], { timeoutMs: 2_000 })).toBeUndefined()
    const started = Date.now()
    expect(await captureOutput('/bin/sleep', ['5'], { timeoutMs: 150 })).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await captureOutput(join(dir, 'missing'), [], { timeoutMs: 500 })).toBeUndefined()
  })

  it('finds the fake CLI in ~/.local/bin through a symlink and gates its version', async () => {
    mkdirSync(join(dir, '.local', 'bin'), { recursive: true })
    symlinkSync(FAKE_CLAUDE, join(dir, '.local', 'bin', 'claude'))
    expect(await checkCli({ home: dir })).toEqual({
      ok: true,
      path: join(dir, '.local', 'bin', 'claude'),
      version: '2.1.339'
    })
    expect(
      await checkCli({ home: dir, env: { ...process.env, FAKE_CLAUDE_VERSION: '2.0.77' } })
    ).toEqual({ ok: false, reason: 'unsupported', version: '2.0.77' })
  })

  it('skips a non-executable file at a known location', async () => {
    mkdirSync(join(dir, '.local', 'bin'), { recursive: true })
    writeFileSync(join(dir, '.local', 'bin', 'claude'), '#!/bin/sh\necho 2.1.339\n', {
      mode: 0o644
    })
    const path = await discoverCli({
      home: dir,
      stat: async (p) => {
        if (p.startsWith(dir)) return (await import('node:fs/promises')).stat(p)
        throw new Error('ENOENT')
      }
    })
    expect(path).toBeUndefined()
  })
})

describe('login shell PATH (QA F4: npm-installed `claude` from a Finder launch)', () => {
  it('sanitises the PATH: absolute entries only, no controls, de-duplicated, capped', () => {
    expect(sanitizeShellPath('/opt/homebrew/bin:/usr/bin:/bin')).toBe(
      '/opt/homebrew/bin:/usr/bin:/bin'
    )
    expect(sanitizeShellPath('.:bin:~/x::/usr/bin:/usr/bin:/a\u0007b:/ok dir')).toBe(
      '/usr/bin:/ok dir'
    )
    expect(sanitizeShellPath('relative:also')).toBeUndefined()
    expect(sanitizeShellPath('')).toBeUndefined()
    expect(sanitizeShellPath(`/${'x'.repeat(1100)}:/usr/bin`)).toBe('/usr/bin')
    const many = Array.from({ length: 200 }, (_, i) => `/p${i}`).join(':')
    expect(sanitizeShellPath(many)!.split(':')).toHaveLength(64)
    const long = Array.from({ length: 60 }, (_, i) => `/${String(i).padStart(500, 'd')}`).join(':')
    expect(sanitizeShellPath(long)!.length).toBeLessThanOrEqual(SHELL_PATH_MAX_CHARS)
  })

  it('one shell call gives the CLI path and PATH; PATH is used for --version and returned', async () => {
    const calls: Array<{ file: string; args: string[]; path?: string }> = []
    const capture: CaptureFn = async (file, args, { env }) => {
      calls.push({ file, args, path: env?.['PATH'] })
      if (args[0] === '-lc') {
        return 'motd\n/opt/custom/claude\n\n__PIXEL_OFFICE_PATH__=/opt/node/bin:relative:/usr/bin\n'
      }
      return '2.1.339 (Claude Code)\n'
    }
    const result = await checkCli({
      shell: '/bin/zsh',
      home: HOME,
      env: { PATH: '/usr/bin:/bin' },
      capture,
      ...fsDeps(['/opt/custom/claude'])
    })
    expect(result).toEqual({
      ok: true,
      path: '/opt/custom/claude',
      version: '2.1.339',
      envPath: '/opt/node/bin:/usr/bin'
    })
    expect(calls.filter((c) => c.args[0] === '-lc')).toHaveLength(1)
    expect(calls.find((c) => c.args[0] === '--version')!.path).toBe('/opt/node/bin:/usr/bin')
  })

  it('keeps the shell PATH when the CLI comes from a known dir; none when the shell failed', async () => {
    const known = '/opt/homebrew/bin/claude'
    const withPath = await checkCli({
      shell: '/bin/zsh',
      home: HOME,
      capture: async (_f, args) =>
        args[0] === '-lc' ? '\n__PIXEL_OFFICE_PATH__=/opt/homebrew/bin:/usr/bin\n' : '2.1.339',
      ...fsDeps([known])
    })
    expect(withPath).toMatchObject({ ok: true, path: known, envPath: '/opt/homebrew/bin:/usr/bin' })
    const versionEnv: Array<NodeJS.ProcessEnv | undefined> = []
    const without = await checkCli({
      shell: '/bin/zsh',
      home: HOME,
      env: { PATH: '/usr/bin:/bin' },
      capture: async (_f, args, { env }) => {
        if (args[0] === '-lc') return undefined
        versionEnv.push(env)
        return '2.1.339'
      },
      ...fsDeps([known])
    })
    expect(without).toEqual({ ok: true, path: known, version: '2.1.339' })
    expect(versionEnv[0]?.['PATH']).toBe('/usr/bin:/bin')
  })

  describe('real processes', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'pixel-cli-path-'))
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('an `#!/usr/bin/env node` claude passes --version with a minimal app PATH', async () => {
      // npm-style install: `node` and `claude` side by side, only on the login shell's PATH.
      const bin = join(dir, 'npm-bin')
      mkdirSync(bin)
      symlinkSync(process.execPath, join(bin, 'node'))
      writeFileSync(
        join(bin, 'claude'),
        "#!/usr/bin/env node\nprocess.stdout.write('2.1.339 (Claude Code)\\n')\n",
        { mode: 0o755 }
      )
      // A stand-in login shell: its rc puts the npm bin dir on PATH, then runs the script.
      const shell = join(dir, 'login-shell')
      writeFileSync(
        shell,
        `#!/bin/sh\nPATH='${bin}:/usr/bin:/bin'; export PATH\nexec /bin/sh -c "$2"\n`,
        { mode: 0o755 }
      )
      const finderEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir }
      // Without the shell's PATH (shell lookup skipped) the same file fails --version (unless
      // this machine has a system node in the minimal PATH).
      const systemNode = ['/usr/bin/node', '/bin/node', '/usr/sbin/node', '/sbin/node'].some((p) =>
        existsSync(p)
      )
      const plain = await checkCli({ home: dir, env: finderEnv, override: join(bin, 'claude') })
      if (!systemNode) expect(plain).toEqual({ ok: false, reason: 'unreadable' })
      const result = await checkCli({ shell, home: dir, env: finderEnv })
      expect(result).toEqual({
        ok: true,
        path: join(bin, 'claude'),
        version: '2.1.339',
        envPath: `${bin}:/usr/bin:/bin`
      })
    })
  })
})
