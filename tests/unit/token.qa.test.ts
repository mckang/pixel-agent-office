// QA re-verify (event-ingest US-007 T2, F3): edges of the symlink-vs-other-entry split in
// `loadToken`. Symlinks of any kind (dangling, to a directory, to a FIFO) are still regenerated
// as "not-regular" with the link replaced and its target untouched; a Unix socket at the path is
// refused like a directory/FIFO; an empty regular file is "malformed".
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadToken, TOKEN_FILE_NAME, TokenPathError } from '../../src/main/token'

describe('loadToken (QA edges)', () => {
  let dir: string
  let tokenFile: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-token-qa-'))
    tokenFile = join(dir, TOKEN_FILE_NAME)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const expectRegularToken = (token: string): void => {
    expect(lstatSync(tokenFile).isFile()).toBe(true)
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(tokenFile, 'utf8')).toBe(`${token}\n`)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  }

  it('dangling symlink → "not-regular", link replaced by a regular 0600 file, nothing created at the target', () => {
    const target = join(dir, 'nowhere')
    symlinkSync(target, tokenFile)
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('not-regular')
    expectRegularToken(loaded.token)
    expect(existsSync(target)).toBe(false)
  })

  it('symlink to a directory → "not-regular", the directory and its contents untouched', () => {
    const target = join(dir, 'realdir')
    mkdirSync(target)
    writeFileSync(join(target, 'keep.txt'), 'data')
    symlinkSync(target, tokenFile)
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('not-regular')
    expectRegularToken(loaded.token)
    expect(readdirSync(target)).toEqual(['keep.txt'])
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('data')
  })

  it('symlink to a FIFO → "not-regular" without opening the FIFO (no hang), FIFO kept', () => {
    const fifo = join(dir, 'pipe')
    execFileSync('mkfifo', [fifo])
    symlinkSync(fifo, tokenFile)
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('not-regular')
    expectRegularToken(loaded.token)
    expect(lstatSync(fifo).isFIFO()).toBe(true)
  })

  it('a Unix socket at the token path → TokenPathError (kind "socket"), socket kept, no temp file', async () => {
    const server: Server = createServer()
    await new Promise<void>((done) => server.listen(tokenFile, done))
    try {
      let caught: unknown
      try {
        loadToken(dir)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TokenPathError)
      expect(caught).toMatchObject({ reason: 'not-regular', kind: 'socket', file: tokenFile })
      expect(lstatSync(tokenFile).isSocket()).toBe(true)
      expect(readdirSync(dir)).toEqual([TOKEN_FILE_NAME])
    } finally {
      await new Promise<void>((done) => server.close(() => done()))
    }
  })

  it('an empty regular file → "malformed" and replaced', () => {
    writeFileSync(tokenFile, '')
    const loaded = loadToken(dir)
    expect(loaded.regenerated).toBe('malformed')
    expectRegularToken(loaded.token)
  })

  it('TokenPathError message never carries a token value', () => {
    mkdirSync(tokenFile)
    expect(() => loadToken(dir)).toThrow(
      `the token path is a directory, not a file: ${tokenFile}; move it aside and restart Pixel Office`
    )
  })
})
