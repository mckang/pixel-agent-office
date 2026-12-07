// Rotating file sink (maintenance US-001 AC1, AC4, AC5).
import {
  chmodSync,
  fstatSync,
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
  LOG_MAX_LINE_BYTES,
  type LogSink
} from '../../src/main/logger'

const TOKEN = 'a'.repeat(32) + '0123456789abcdef'.repeat(2)

function quietConsole(): LogSink {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-office-logs-'))
  dir = join(base, 'logs')
})

afterEach(() => {
  chmodSync(base, 0o700)
  rmSync(base, { recursive: true, force: true })
})

function lines(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('createFileSink', () => {
  it('creates the dir 0700 and main.log 0600 and appends JSON lines', () => {
    const file = createFileSink({ dir })
    const logger = createLogger({ scope: 'main', sink: quietConsole(), file })
    logger.info('hello', { path: '/x' })
    logger.error('boom', { code: 'E1' })
    file.close()
    expect(file.enabled).toBe(true)
    expect(file.path).toBe(join(dir, LOG_FILE_NAME))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    const written = lines(file.path)
    expect(written).toHaveLength(2)
    expect(written[0]).toMatchObject({
      level: 'info',
      scope: 'main',
      msg: 'hello',
      meta: { path: '/x' }
    })
    expect(written[1]).toMatchObject({ level: 'error', msg: 'boom', meta: { code: 'E1' } })
    expect(Date.parse(written[0]!['time'] as string)).not.toBeNaN()
  })

  it('appends to an existing file and tightens its and the dir mode', () => {
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    writeFileSync(join(dir, LOG_FILE_NAME), '{"old":true}\n', { mode: 0o644 })
    chmodSync(join(dir, LOG_FILE_NAME), 0o644)
    const file = createFileSink({ dir })
    file.write('{"new":true}')
    file.close()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    expect(readFileSync(file.path, 'utf8')).toBe('{"old":true}\n{"new":true}\n')
  })

  it('writes info and above only, even when the console logger is at debug', () => {
    const file = createFileSink({ dir })
    const logger = createLogger({ level: 'debug', sink: quietConsole(), file })
    logger.debug('d')
    logger.info('i')
    logger.warn('w')
    file.close()
    expect(lines(file.path).map((l) => l['msg'])).toEqual(['i', 'w'])
  })

  it('leaves console output unchanged', () => {
    const consoleSink = quietConsole()
    const file = createFileSink({ dir })
    createLogger({ scope: 'server', sink: consoleSink, file }).info('hello', { a: 1 })
    file.close()
    expect(consoleSink.info).toHaveBeenCalledWith('[pixel-office:server]', 'hello', { a: 1 })
  })

  it('rotates to main.log.1 before a write would pass maxBytes, keeping 2 files', () => {
    const maxBytes = 100
    const file = createFileSink({ dir, maxBytes })
    const line = (c: string): string => c.repeat(39) // 40 bytes with the newline
    file.write(line('a'))
    file.write(line('b')) // 80 bytes: still fits
    expect(readFileSync(file.path, 'utf8')).toBe(`${line('a')}\n${line('b')}\n`)
    file.write(line('c')) // 120 > 100: rotate first
    expect(readFileSync(`${file.path}.1`, 'utf8')).toBe(`${line('a')}\n${line('b')}\n`)
    expect(readFileSync(file.path, 'utf8')).toBe(`${line('c')}\n`)
    file.write(line('d'))
    file.write(line('e')) // rotate again: the old .1 is replaced
    file.close()
    expect(readFileSync(`${file.path}.1`, 'utf8')).toBe(`${line('c')}\n${line('d')}\n`)
    expect(readFileSync(file.path, 'utf8')).toBe(`${line('e')}\n`)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    expect(statSync(`${file.path}.1`).mode & 0o777).toBe(0o600)
  })

  it('a line that fills exactly maxBytes does not rotate', () => {
    const file = createFileSink({ dir, maxBytes: 10 })
    file.write('123456789') // 10 bytes
    file.close()
    expect(readFileSync(file.path, 'utf8')).toBe('123456789\n')
    expect(() => lstatSync(`${file.path}.1`)).toThrow()
  })

  it('uses 1 MB by default and rotates at that boundary', () => {
    expect(LOG_MAX_BYTES).toBe(1024 * 1024)
    const file = createFileSink({ dir })
    const chunk = 'x'.repeat(1023) // 1 KiB per line
    for (let i = 0; i < 1024; i++) file.write(chunk)
    expect(statSync(file.path).size).toBe(LOG_MAX_BYTES)
    file.write(chunk)
    file.close()
    expect(statSync(`${file.path}.1`).size).toBe(LOG_MAX_BYTES)
    expect(statSync(file.path).size).toBe(1024)
  })

  it('refuses a symlinked main.log: target untouched, one warning, never throws', () => {
    mkdirSync(dir, { mode: 0o700 })
    const target = join(base, 'target.txt')
    writeFileSync(target, 'keep')
    symlinkSync(target, join(dir, LOG_FILE_NAME))
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    expect(file.enabled).toBe(false)
    expect(() => file.write('x')).not.toThrow()
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(readlinkSync(join(dir, LOG_FILE_NAME))).toBe(target)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(onDisable.mock.calls[0]![0]).toMatchObject({ code: 'ELOOP' })
  })

  it('refuses a symlinked logs dir', () => {
    const real = join(base, 'real')
    mkdirSync(real, { mode: 0o700 })
    symlinkSync(real, dir)
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    file.write('x')
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(() => lstatSync(join(real, LOG_FILE_NAME))).toThrow()
  })

  it('degrades on an unwritable dir with one console warning', () => {
    chmodSync(base, 0o500)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const file = createFileSink({ dir })
      const logger = createLogger({ sink: quietConsole(), file })
      expect(() => logger.error('a')).not.toThrow()
      logger.error('b')
      expect(file.enabled).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]).toEqual([
        '[pixel-office:main]',
        'file logging disabled',
        expect.objectContaining({ code: 'EACCES' })
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('disables itself when a write fails later (e.g. ENOSPC) and stays quiet after', () => {
    const onDisable = vi.fn()
    const file = createFileSink({ dir, maxBytes: 20, onDisable })
    file.write('first')
    // Rotation cannot rename when the dir became read-only: same path as a full disk.
    chmodSync(dir, 0o500)
    expect(() => file.write('x'.repeat(30))).not.toThrow()
    expect(() => file.write('more')).not.toThrow()
    chmodSync(dir, 0o700)
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(readFileSync(file.path, 'utf8')).toBe('first\n')
  })

  it('refuses a non-file at main.log', () => {
    mkdirSync(join(dir, LOG_FILE_NAME), { recursive: true })
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
  })

  it('a throwing onDisable does not escape', () => {
    chmodSync(base, 0o500)
    expect(() =>
      createFileSink({
        dir,
        onDisable: () => {
          throw new Error('x')
        }
      }).write('y')
    ).not.toThrow()
  })
})

describe('file redaction', () => {
  it('never writes the token, bodies, prompts or tool inputs', () => {
    const file = createFileSink({ dir })
    const logger = createLogger({ sink: quietConsole(), file })
    logger.warn(`odd value ${TOKEN}`, {
      token: TOKEN,
      'x-pixel-office-token': 'abc',
      authorization: 'Bearer z',
      body: '{"prompt":"secret plan"}',
      prompt: 'secret plan',
      tool_input: { command: 'rm -rf /' },
      nested: { message: `header was ${TOKEN.toUpperCase()}`, rawBody: 'b' },
      code: 'OK'
    })
    file.close()
    const text = readFileSync(file.path, 'utf8')
    for (const secret of [TOKEN, TOKEN.toUpperCase(), 'abc', 'Bearer', 'secret plan', 'rm -rf']) {
      expect(text).not.toContain(secret)
    }
    const [line] = lines(file.path)
    expect(line).toMatchObject({
      msg: 'odd value [redacted]',
      meta: {
        token: '[redacted]',
        body: '[redacted]',
        prompt: '[redacted]',
        tool_input: '[redacted]',
        nested: { message: 'header was [redacted]', rawBody: '[redacted]' },
        code: 'OK'
      }
    })
  })

  it('serializes errors as {name, message}, survives cycles and caps line length', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    expect(JSON.parse(formatLogLine('error', 'main', 'c', cyclic))).toMatchObject({
      meta: '[unserializable]'
    })
    expect(
      JSON.parse(formatLogLine('error', undefined, 'e', { error: new TypeError('bad') }))
    ).toMatchObject({ meta: { error: { name: 'TypeError', message: 'bad' } } })
    const long = formatLogLine('info', 'main', 'x'.repeat(LOG_MAX_LINE_BYTES * 2))
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(LOG_MAX_LINE_BYTES)
    expect(JSON.parse(long)).toMatchObject({ msg: '[line truncated]' })
  })
})

describe('createFileSink fix round 1 (MT-US001-L1, m1, m2)', () => {
  it('refuses an existing main.log with other hard links: no fchmod, no write (MT-US001-L1)', () => {
    mkdirSync(dir, { mode: 0o700 })
    const victim = join(base, 'victim.txt')
    writeFileSync(victim, 'keep', { mode: 0o644 })
    chmodSync(victim, 0o644)
    linkSync(victim, join(dir, LOG_FILE_NAME))
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    file.write('must not land')
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(onDisable.mock.calls[0]![0]).toMatchObject({ code: 'ENLINK' })
    expect(readFileSync(victim, 'utf8')).toBe('keep')
    expect(statSync(victim).mode & 0o777).toBe(0o644)
  })

  it('refuses an existing main.log owned by another uid: no fchmod, no write (MT-US001-L1)', () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, LOG_FILE_NAME), 'foreign\n', { mode: 0o644 })
    chmodSync(join(dir, LOG_FILE_NAME), 0o644)
    const onDisable = vi.fn()
    const foreignUid = (process.getuid?.() ?? 0) + 4242
    const file = createFileSink({
      dir,
      onDisable,
      // Only the file looks foreign; the dir check still sees the real owner.
      fstat: (fd) => Object.assign(fstatSync(fd), { uid: foreignUid })
    })
    file.write('must not land')
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(onDisable.mock.calls[0]![0]).toMatchObject({ code: 'EOWNER' })
    expect(readFileSync(join(dir, LOG_FILE_NAME), 'utf8')).toBe('foreign\n')
    expect(statSync(join(dir, LOG_FILE_NAME)).mode & 0o777).toBe(0o644)
  })

  it('applies the same owner/link checks when re-opening after rotation', () => {
    const onDisable = vi.fn()
    let opens = 0
    const file = createFileSink({
      dir,
      maxBytes: 20,
      onDisable,
      fstat: (fd) => {
        opens += 1
        const stat = fstatSync(fd)
        return opens > 1 ? Object.assign(stat, { nlink: 2 }) : stat
      }
    })
    file.write('a'.repeat(15))
    file.write('b'.repeat(15)) // rotates; the re-opened file looks hard-linked
    file.write('c')
    expect(opens).toBe(2)
    expect(file.enabled).toBe(false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(onDisable.mock.calls[0]![0]).toMatchObject({ code: 'ENLINK' })
    expect(readFileSync(file.path, 'utf8')).toBe('')
  })

  it('starts the first line on a new line when an existing main.log lacks a trailing newline (m1)', () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, LOG_FILE_NAME), '{"msg":"old"}\n{"msg":"part', { mode: 0o600 })
    const file = createFileSink({ dir })
    const logger = createLogger({ scope: 'main', sink: quietConsole(), file })
    logger.info('first')
    logger.info('second')
    file.close()
    const text = readFileSync(file.path, 'utf8').split('\n')
    expect(text[1]).toBe('{"msg":"part')
    expect(JSON.parse(text[2]!)).toMatchObject({ msg: 'first' })
    expect(JSON.parse(text[3]!)).toMatchObject({ msg: 'second' })
    expect(text[4]).toBe('')
  })

  it('adds no extra newline when the existing main.log already ends with one', () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, LOG_FILE_NAME), 'old\n', { mode: 0o600 })
    const file = createFileSink({ dir })
    file.write('new')
    file.close()
    expect(readFileSync(file.path, 'utf8')).toBe('old\nnew\n')
  })

  it('re-opens a fresh main.log when it is deleted mid-run, before any rotation is due (m2)', () => {
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    file.write('one')
    unlinkSync(file.path)
    file.write('two')
    file.close()
    expect(onDisable).not.toHaveBeenCalled()
    expect(readFileSync(file.path, 'utf8')).toBe('two\n')
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
  })

  it('re-creates the logs dir (0700) when it is deleted mid-run (m2)', () => {
    const onDisable = vi.fn()
    const file = createFileSink({ dir, onDisable })
    file.write('one')
    rmSync(dir, { recursive: true })
    file.write('two')
    file.close()
    expect(onDisable).not.toHaveBeenCalled()
    expect(readFileSync(file.path, 'utf8')).toBe('two\n')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('moves a replacement main.log aside and opens a fresh one when the inode changed (m2)', () => {
    const file = createFileSink({ dir, onDisable: vi.fn() })
    file.write('one')
    unlinkSync(file.path)
    writeFileSync(file.path, 'replacement\n', { mode: 0o600 })
    file.write('two')
    file.close()
    expect(readFileSync(`${file.path}.1`, 'utf8')).toBe('replacement\n')
    expect(readFileSync(file.path, 'utf8')).toBe('two\n')
  })

  it('disables once when the re-open after a deletion fails (logs dir swapped for a symlink)', () => {
    const onDisable = vi.fn()
    const outside = join(base, 'outside')
    mkdirSync(outside)
    const file = createFileSink({ dir, onDisable })
    file.write('one')
    rmSync(dir, { recursive: true })
    symlinkSync(outside, dir)
    file.write('two')
    file.write('three')
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(file.enabled).toBe(false)
    expect(readdirSync(outside)).toEqual([])
  })
})
