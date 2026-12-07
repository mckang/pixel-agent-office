// QA (maintenance US-001): rotating file sink edges beyond the SDE tests: symlinks planted at
// rotation time, sustained volume, a deleted log, a foreign owner, and redaction bypass attempts.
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
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFileSink,
  createLogger,
  formatLogLine,
  LOG_FILE_NAME,
  LOG_MAX_BYTES,
  type LogSink
} from '../../src/main/logger'

const TOKEN = '0123456789abcdef'.repeat(4) // the token's shape: 64 hex

function quietConsole(): LogSink {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-office-logs-qa-'))
  dir = join(base, 'logs')
})

afterEach(() => {
  try {
    chmodSync(dir, 0o700)
  } catch {
    // dir may not exist
  }
  rmSync(base, { recursive: true, force: true })
})

describe('rotation edges (QA)', () => {
  it('a symlink planted at main.log.1 is replaced on rotation, never followed', () => {
    const target = join(base, 'victim.txt')
    writeFileSync(target, 'keep')
    const file = createFileSink({ dir, maxBytes: 20, onDisable: vi.fn() })
    symlinkSync(target, join(dir, `${LOG_FILE_NAME}.1`))
    file.write('a'.repeat(15))
    file.write('b'.repeat(15)) // rotates
    file.close()
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(lstatSync(`${file.path}.1`).isSymbolicLink()).toBe(false)
    expect(readFileSync(`${file.path}.1`, 'utf8')).toBe(`${'a'.repeat(15)}\n`)
    expect(file.enabled).toBe(true)
  })

  it('a symlink swapped in at main.log before re-open is refused at rotation; target untouched', () => {
    const target = join(base, 'victim.txt')
    writeFileSync(target, 'keep')
    const onDisable = vi.fn()
    const file = createFileSink({ dir, maxBytes: 20, onDisable })
    file.write('a'.repeat(15))
    // main.log replaced by a symlink mid-run, then a rotation: rename moves the link itself
    // (never its target) to .1 and the re-open creates a fresh regular main.log.
    unlinkSync(file.path)
    symlinkSync(target, file.path)
    expect(() => file.write('b'.repeat(15))).not.toThrow()
    // rename moved the link to .1; the fresh open creates a regular main.log
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(lstatSync(file.path).isSymbolicLink()).toBe(false)
    expect(readlinkSync(`${file.path}.1`)).toBe(target)
    file.close()
  })

  it('sustained volume (3.5 MB) keeps exactly main.log + main.log.1, each <= 1 MB, 0600, no lost line at the boundary', () => {
    const file = createFileSink({ dir })
    const logger = createLogger({ scope: 'server', sink: quietConsole(), file })
    const total = 3500
    for (let i = 0; i < total; i++) logger.info('volume', { i, pad: 'p'.repeat(1000) })
    file.close()
    expect(readdirSync(dir).sort()).toEqual([LOG_FILE_NAME, `${LOG_FILE_NAME}.1`])
    const parse = (p: string): number[] =>
      readFileSync(p, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { meta: { i: number } }).meta.i)
    const older = parse(`${file.path}.1`)
    const current = parse(file.path)
    for (const p of [file.path, `${file.path}.1`]) {
      expect(statSync(p).size).toBeLessThanOrEqual(LOG_MAX_BYTES)
      expect(statSync(p).mode & 0o777).toBe(0o600)
    }
    // contiguous: .1 ends right before main.log starts, and main.log ends with the last line
    expect(current[current.length - 1]).toBe(total - 1)
    expect(older[older.length - 1]! + 1).toBe(current[0])
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('a pre-existing log near the limit rotates on the first write after startup', () => {
    mkdirSync(dir, { mode: 0o755 })
    writeFileSync(join(dir, LOG_FILE_NAME), 'x'.repeat(LOG_MAX_BYTES - 5), { mode: 0o644 })
    writeFileSync(join(dir, `${LOG_FILE_NAME}.1`), 'OLD', { mode: 0o600 })
    const file = createFileSink({ dir })
    file.write('first line of this run')
    file.close()
    expect(statSync(`${file.path}.1`).size).toBe(LOG_MAX_BYTES - 5)
    expect(readFileSync(file.path, 'utf8')).toBe('first line of this run\n')
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    expect(statSync(`${file.path}.1`).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('main.log deleted during the run: no throw; a fresh main.log is opened and logging continues (m2)', () => {
    const onDisable = vi.fn()
    const file = createFileSink({ dir, maxBytes: 20, onDisable })
    file.write('a'.repeat(15))
    unlinkSync(file.path)
    expect(() => file.write('b'.repeat(15))).not.toThrow()
    expect(() => file.write('c')).not.toThrow()
    file.close()
    expect(onDisable).not.toHaveBeenCalled()
    expect(file.enabled).toBe(true)
    expect(readFileSync(file.path, 'utf8')).toBe(`${'b'.repeat(15)}\nc\n`)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
  })

  it('refuses a logs dir owned by someone else (uid mismatch)', () => {
    mkdirSync(dir, { mode: 0o700 })
    const onDisable = vi.fn()
    const file = createFileSink({ dir, uid: (process.getuid?.() ?? 0) + 4242, onDisable })
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(() => lstatSync(join(dir, LOG_FILE_NAME))).toThrow()
  })

  it('a logs path that is a regular file disables the sink without throwing', () => {
    writeFileSync(dir, 'not a dir')
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    expect(file.enabled).toBe(false)
    expect(() => createLogger({ sink: quietConsole(), file }).error('x')).not.toThrow()
    expect(onDisable).toHaveBeenCalledTimes(1)
  })
})

describe('redaction bypass attempts (QA)', () => {
  const text = (meta: Record<string, unknown>, msg = 'm'): string =>
    formatLogLine('info', 'server', msg, meta)

  it('masks a token placed in the message, in a non-secret key, in arrays and in error messages', () => {
    const out = [
      formatLogLine('error', 'main', `bad header ${TOKEN}`),
      text({ path: `/tmp/${TOKEN}` }),
      text({ list: ['x', TOKEN.toUpperCase()] }),
      text({ err: new Error(`failed with ${TOKEN}`) }),
      text({ nested: { deeper: { value: `Bearer ${TOKEN}` } } })
    ].join('\n')
    expect(out.toLowerCase()).not.toContain(TOKEN)
  })

  it('redacts header-style and snake/camel secret keys at any depth', () => {
    const out = text({
      headers: { 'x-pixel-token': 'h1', Authorization: 'h2', cookie: 'h3' },
      req: { rawBody: 'b1', tool_input: { command: 'b2' }, userPrompt: 'b3' },
      PASSWORD: 'b4',
      clientSecret: 'b5'
    })
    for (const v of ['h1', 'h2', 'h3', 'b1', 'b2', 'b3', 'b4', 'b5']) {
      expect(out).not.toContain(`"${v}"`)
    }
  })

  it('a value whose toJSON returns a secret object still has secret keys redacted', () => {
    const sneaky = { toJSON: () => ({ prompt: 'leak-prompt', body: 'leak-body' }) }
    const out = text({ sneaky })
    expect(out).not.toContain('leak-prompt')
    expect(out).not.toContain('leak-body')
  })

  it('a getter that throws does not escape formatLogLine', () => {
    const bad = {
      get boom(): string {
        throw new Error('getter')
      }
    }
    expect(() => text({ bad })).not.toThrow()
  })

  it('every written line is valid JSON, also after truncation of multi-byte text', () => {
    const line = text({ big: '한'.repeat(20_000) })
    expect(() => JSON.parse(line)).not.toThrow()
  })
})
