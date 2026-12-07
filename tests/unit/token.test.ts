import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadOrCreateToken, loadToken, TOKEN_FILE_NAME, TokenPathError } from '../../src/main/token'

const modeOf = (file: string): number => statSync(file).mode & 0o777

describe('loadOrCreateToken', () => {
  let dir: string
  let tokenFile: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-token-'))
    tokenFile = join(dir, TOKEN_FILE_NAME)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('creates a 256-bit hex token file with mode 0600 on first use', () => {
    const token = loadOrCreateToken(dir)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(token)
    expect(modeOf(tokenFile)).toBe(0o600)
  })

  it('leaves no temp files behind', () => {
    loadOrCreateToken(dir)
    expect(readdirSync(dir)).toEqual([TOKEN_FILE_NAME])
  })

  it('reuses the stored token on later calls', () => {
    const first = loadOrCreateToken(dir)
    expect(loadOrCreateToken(dir)).toBe(first)
    expect(loadOrCreateToken(dir)).toBe(first)
  })

  it('generates different tokens for different installs', () => {
    const other = mkdtempSync(join(tmpdir(), 'pixel-office-token-'))
    try {
      expect(loadOrCreateToken(dir)).not.toBe(loadOrCreateToken(other))
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('creates the directory when it does not exist', () => {
    const nested = join(dir, 'a', 'b')
    const token = loadOrCreateToken(nested)
    expect(readFileSync(join(nested, TOKEN_FILE_NAME), 'utf8').trim()).toBe(token)
  })

  it('regenerates a malformed token file', () => {
    for (const bad of ['', 'not-a-token', 'ab'.repeat(16), 'G'.repeat(64), `${'a'.repeat(64)}x`]) {
      writeFileSync(tokenFile, bad, { mode: 0o600 })
      const token = loadOrCreateToken(dir)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      expect(readFileSync(tokenFile, 'utf8').trim()).toBe(token)
      expect(modeOf(tokenFile)).toBe(0o600)
    }
  })

  it('accepts a valid token with surrounding whitespace', () => {
    const value = 'c'.repeat(64)
    writeFileSync(tokenFile, `  ${value}\n\n`, { mode: 0o600 })
    expect(loadOrCreateToken(dir)).toBe(value)
  })

  it('restores mode 0600 on an existing token file with looser permissions', () => {
    const token = loadOrCreateToken(dir)
    chmodSync(tokenFile, 0o644)
    expect(loadOrCreateToken(dir)).toBe(token)
    expect(modeOf(tokenFile)).toBe(0o600)
  })

  it('replaces a symlink instead of reading or writing through it', () => {
    const target = join(dir, 'elsewhere')
    writeFileSync(target, 'd'.repeat(64))
    symlinkSync(target, tokenFile)
    const token = loadOrCreateToken(dir)
    expect(token).not.toBe('d'.repeat(64))
    expect(readFileSync(target, 'utf8')).toBe('d'.repeat(64))
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(token)
    expect(modeOf(tokenFile)).toBe(0o600)
  })
})

describe('loadToken: regeneration reason (US-007 AC1)', () => {
  let dir: string
  let tokenFile: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-token-'))
    tokenFile = join(dir, TOKEN_FILE_NAME)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('missing → regenerated "missing"; a valid file → not regenerated', () => {
    const first = loadToken(dir)
    expect(first.regenerated).toBe('missing')
    expect(loadToken(dir)).toEqual({ token: first.token })
  })

  it('malformed → "malformed", with a fresh valid token', () => {
    writeFileSync(tokenFile, 'not-a-token\n')
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('malformed')
    expect(loaded.token).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(loaded.token)
  })

  it('a symlink → "not-regular" (the link is replaced, its target untouched)', () => {
    const target = join(dir, 'elsewhere')
    writeFileSync(target, `${'ab'.repeat(32)}\n`)
    symlinkSync(target, tokenFile)
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('not-regular')
    expect(readFileSync(target, 'utf8')).toBe(`${'ab'.repeat(32)}\n`)
    expect(loaded.token).not.toBe('ab'.repeat(32))
  })

  // QA-US007-F3: a directory (or FIFO, ...) at the token path is refused, never removed.
  it('a directory → TokenPathError ("not-regular"); the directory and its contents are kept', () => {
    mkdirSync(tokenFile)
    writeFileSync(join(tokenFile, 'keep.txt'), 'data')
    let caught: unknown
    try {
      loadToken(dir)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TokenPathError)
    expect(caught).toMatchObject({ reason: 'not-regular', kind: 'directory', file: tokenFile })
    expect((caught as Error).message).toBe(
      `the token path is a directory, not a file: ${tokenFile}; move it aside and restart Pixel Office`
    )
    expect(lstatSync(tokenFile).isDirectory()).toBe(true)
    expect(readFileSync(join(tokenFile, 'keep.txt'), 'utf8')).toBe('data')
    expect(readdirSync(dir)).toEqual([TOKEN_FILE_NAME]) // no temp file left
    expect(() => loadOrCreateToken(dir)).toThrow(TokenPathError)
  })

  it('a FIFO → TokenPathError; the FIFO is not opened or replaced', () => {
    execFileSync('mkfifo', [tokenFile])
    expect(() => loadToken(dir)).toThrow(/the token path is a FIFO, not a file/)
    expect(lstatSync(tokenFile).isFIFO()).toBe(true)
    expect(readdirSync(dir)).toEqual([TOKEN_FILE_NAME])
  })

  it('a wrong mode is repaired without counting as regeneration', () => {
    const { token } = loadToken(dir)
    chmodSync(tokenFile, 0o644)
    expect(loadToken(dir)).toEqual({ token })
    expect(modeOf(tokenFile)).toBe(0o600)
  })
})
