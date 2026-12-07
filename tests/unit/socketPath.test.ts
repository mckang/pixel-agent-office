import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertPrivateParent,
  ensurePrivateDir,
  MAX_SOCKET_PATH_BYTES,
  prepareSocketPath,
  resolveSocketPath
} from '../../src/main/socketPath'

const UID = process.getuid!()
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'po-sp-'))
  dirs.push(dir)
  return dir
}

/** A userData path whose `<dir>/pixel.sock` is exactly `bytes` long. */
function userDataOfLength(base: string, bytes: number): string {
  const fill = bytes - Buffer.byteLength(join(base, 'x', 'pixel.sock')) + 1
  return join(base, 'd'.repeat(fill))
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resolveSocketPath', () => {
  it('uses <userData>/pixel.sock when it fits', () => {
    expect(
      resolveSocketPath('/Users/me/Library/Application Support/Pixel Office', {
        tmpDir: '/tmp',
        uid: 501
      })
    ).toEqual({
      path: '/Users/me/Library/Application Support/Pixel Office/pixel.sock',
      dir: '/Users/me/Library/Application Support/Pixel Office',
      fallback: false
    })
  })

  it('accepts exactly 103 bytes and falls back at 104 (macOS sun_path incl. NUL)', () => {
    const base = '/u'
    const at = userDataOfLength(base, MAX_SOCKET_PATH_BYTES)
    const over = userDataOfLength(base, MAX_SOCKET_PATH_BYTES + 1)
    const fits = resolveSocketPath(at, { tmpDir: '/tmp', uid: 501 })
    expect(Buffer.byteLength(fits.path)).toBe(103)
    expect(fits.fallback).toBe(false)
    const falls = resolveSocketPath(over, { tmpDir: '/var/tmp/', uid: 501 })
    expect(falls).toEqual({
      path: '/var/tmp/pixel-office-501/pixel.sock',
      dir: '/var/tmp/pixel-office-501',
      fallback: true
    })
  })

  it('counts bytes, not characters (multi-byte names)', () => {
    // 40 × "é" = 80 bytes but 40 characters.
    const userData = `/Users/${'é'.repeat(40)}/Pixel Office`
    expect(userData.length + '/pixel.sock'.length).toBeLessThan(104)
    expect(resolveSocketPath(userData, { tmpDir: '/tmp', uid: 7 }).fallback).toBe(true)
  })
})

describe('ensurePrivateDir', () => {
  it('creates a missing dir (and parents) with mode 0700', () => {
    const dir = join(tempDir(), 'a', 'b')
    ensurePrivateDir(dir, UID)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('tightens an existing dir to 0700', () => {
    const dir = join(tempDir(), 'open')
    mkdirSync(dir)
    chmodSync(dir, 0o755)
    ensurePrivateDir(dir, UID)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('refuses a symlink (even to a private dir it owns) and leaves the target as is', () => {
    const root = tempDir()
    const target = join(root, 'target')
    mkdirSync(target, { mode: 0o755 })
    chmodSync(target, 0o755)
    const link = join(root, 'link')
    symlinkSync(target, link)
    expect(() => ensurePrivateDir(link, UID)).toThrow(/symlink/)
    expect(statSync(target).mode & 0o777).toBe(0o755)
  })

  it('refuses a regular file', () => {
    const file = join(tempDir(), 'file')
    writeFileSync(file, '')
    expect(() => ensurePrivateDir(file, UID)).toThrow()
  })

  it('refuses a dir owned by another uid', () => {
    const dir = tempDir()
    expect(() => ensurePrivateDir(dir, UID + 1)).toThrow(/not owned/)
  })
})

describe('prepareSocketPath', () => {
  it('makes userData 0700 and uses it when the path fits', () => {
    const userData = join(tempDir(), 'ud')
    mkdirSync(userData, { mode: 0o755 })
    chmodSync(userData, 0o755)
    const result = prepareSocketPath(userData, { tmpDir: tempDir(), uid: UID })
    expect(result).toEqual({ path: join(userData, 'pixel.sock'), dir: userData, fallback: false })
    expect(statSync(userData).mode & 0o777).toBe(0o700)
  })

  it('creates the 0700 fallback dir under tmpDir when userData is too long', () => {
    const userData = userDataOfLength(tempDir(), 140)
    const tmp = tempDir()
    const result = prepareSocketPath(userData, { tmpDir: tmp, uid: UID })
    expect(result.error).toBeUndefined()
    expect(result.fallback).toBe(true)
    expect(result.path).toBe(join(tmp, `pixel-office-${UID}`, 'pixel.sock'))
    expect(statSync(result.dir).mode & 0o777).toBe(0o700)
    expect(statSync(userData).mode & 0o777).toBe(0o700)
  })

  it('returns an error instead of throwing when the fallback dir is a symlink', () => {
    const userData = userDataOfLength(tempDir(), 140)
    const tmp = tempDir()
    const elsewhere = tempDir()
    symlinkSync(elsewhere, join(tmp, `pixel-office-${UID}`))
    const result = prepareSocketPath(userData, { tmpDir: tmp, uid: UID })
    expect(result.error).toMatch(/symlink/)
    expect(result.fallback).toBe(true)
  })
})

describe('fallback parent (tmpDir) privacy (EI-US001-L2)', () => {
  it.each([0o777, 0o1777, 0o775, 0o757, 0o720, 0o702])(
    'refuses a tmpDir with mode %o and creates nothing in it',
    (mode) => {
      const userData = userDataOfLength(tempDir(), 140)
      const tmp = tempDir()
      chmodSync(tmp, mode)
      const result = prepareSocketPath(userData, { tmpDir: tmp, uid: UID })
      expect(result.fallback).toBe(true)
      expect(result.error).toMatch(/writable by other users/)
      expect(existsSync(join(tmp, `pixel-office-${UID}`))).toBe(false)
    }
  )

  it.each([0o700, 0o755, 0o750, 0o711])('accepts a tmpDir with mode %o', (mode) => {
    const userData = userDataOfLength(tempDir(), 140)
    const tmp = tempDir()
    chmodSync(tmp, mode)
    expect(prepareSocketPath(userData, { tmpDir: tmp, uid: UID }).error).toBeUndefined()
  })

  it('refuses a tmpDir owned by another uid', () => {
    const tmp = tempDir()
    expect(() => assertPrivateParent(tmp, UID + 1)).toThrow(/not owned/)
  })

  it.each([false, true])('refuses a symlinked tmpDir (trailing slash: %s)', (slash) => {
    const root = tempDir()
    const real = join(root, 'real')
    mkdirSync(real, { mode: 0o700 })
    const link = join(root, 'link')
    symlinkSync(real, link)
    const userData = userDataOfLength(tempDir(), 140)
    const result = prepareSocketPath(userData, { tmpDir: slash ? `${link}/` : link, uid: UID })
    expect(result.error).toMatch(/symlink/)
    expect(existsSync(join(real, `pixel-office-${UID}`))).toBe(false)
  })

  it('refuses a tmpDir that is a file or missing', () => {
    const file = join(tempDir(), 'file')
    writeFileSync(file, '')
    expect(() => assertPrivateParent(file, UID)).toThrow(/not a directory/)
    expect(() => assertPrivateParent(join(tempDir(), 'missing'), UID)).toThrow(/ENOENT/)
  })

  it('does not check tmpDir when the primary path is used', () => {
    const userData = join(tempDir(), 'ud')
    const tmp = tempDir()
    chmodSync(tmp, 0o777)
    expect(prepareSocketPath(userData, { tmpDir: tmp, uid: UID }).error).toBeUndefined()
  })
})
