// tenx-board US-001 T1: bounded no-follow reads (shared with the preferences file) and the
// `.10x` lstat helper — the refusal matrix of ADR-008 decision 3.
import { execFileSync } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readBoundedFile,
  readBoundedFileAsync,
  readTenxState,
  STATE_MAX_BYTES,
  statTenx,
  type BoundedRead
} from '../../src/main/tenx/read'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-tenx-read-'))
  dirs.push(dir)
  return dir
}

const MAX = 64

/** Both variants must agree on every case. */
async function readBoth(file: string, singleLink = false): Promise<BoundedRead> {
  const sync = readBoundedFile(file, { maxBytes: MAX, singleLink })
  const async = await readBoundedFileAsync(file, { maxBytes: MAX, singleLink })
  expect(async).toEqual(sync)
  return sync
}

describe('readBoundedFile / readBoundedFileAsync', () => {
  it('reads a small regular file', async () => {
    const file = join(tempDir(), 'f.json')
    writeFileSync(file, '{"a":1}')
    expect(await readBoth(file)).toEqual({ kind: 'text', text: '{"a":1}' })
  })

  it('reads a file of exactly maxBytes', async () => {
    const file = join(tempDir(), 'f.json')
    writeFileSync(file, 'x'.repeat(MAX))
    expect(await readBoth(file)).toEqual({ kind: 'text', text: 'x'.repeat(MAX) })
  })

  it('reports a missing file (and a missing parent) as missing', async () => {
    const dir = tempDir()
    expect(await readBoth(join(dir, 'nope.json'))).toEqual({ kind: 'missing' })
    expect(await readBoth(join(dir, 'no-dir', 'nope.json'))).toEqual({ kind: 'missing' })
  })

  it('refuses a symlinked file, even one pointing at a readable file', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'real.json'), '{}')
    symlinkSync(join(dir, 'real.json'), join(dir, 'link.json'))
    expect(await readBoth(join(dir, 'link.json'))).toEqual({ kind: 'refused', reason: 'symlink' })
  })

  it('refuses a directory and a FIFO without blocking', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'sub'))
    const sub = await readBoth(join(dir, 'sub'))
    expect(sub.kind).toBe('refused')
    const fifo = join(dir, 'fifo')
    execFileSync('mkfifo', [fifo])
    expect(await readBoth(fifo)).toEqual({ kind: 'refused', reason: 'not-regular' })
  })

  it('refuses an oversized file', async () => {
    const file = join(tempDir(), 'big.json')
    writeFileSync(file, 'x'.repeat(MAX + 1))
    expect(await readBoth(file)).toEqual({ kind: 'refused', reason: 'too-large', bytes: MAX + 1 })
  })

  it('refuses a hard-linked file only when singleLink is asked for', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.json'), '{}')
    linkSync(join(dir, 'a.json'), join(dir, 'b.json'))
    expect(await readBoth(join(dir, 'b.json'), true)).toEqual({
      kind: 'refused',
      reason: 'hardlink'
    })
    expect(await readBoth(join(dir, 'b.json'), false)).toEqual({ kind: 'text', text: '{}' })
  })

  it('reports an unreadable file as an open error', async () => {
    if (process.getuid?.() === 0) return
    const file = join(tempDir(), 'locked.json')
    writeFileSync(file, '{}', { mode: 0o000 })
    expect(await readBoth(file)).toEqual({ kind: 'refused', reason: 'open-error', code: 'EACCES' })
  })
})

describe('statTenx', () => {
  function project(): string {
    const cwd = tempDir()
    mkdirSync(join(cwd, '.10x'))
    return cwd
  }

  it('reports a cwd without .10x (or a cwd that is gone) as absent', async () => {
    const cwd = tempDir()
    expect(await statTenx(cwd)).toEqual({ kind: 'absent' })
    expect(await statTenx(join(cwd, 'gone'))).toEqual({ kind: 'absent' })
  })

  it('gives the state.json signature of a real .10x dir', async () => {
    const cwd = project()
    writeFileSync(join(cwd, '.10x', 'state.json'), '{}')
    const first = await statTenx(cwd)
    expect(first.kind).toBe('dir')
    if (first.kind !== 'dir' || first.state.kind !== 'file') throw new Error('no signature')
    expect(first.state.signature.size).toBe(2)
    utimesSync(join(cwd, '.10x', 'state.json'), new Date(), new Date(Date.now() + 5_000))
    const second = await statTenx(cwd)
    if (second.kind !== 'dir' || second.state.kind !== 'file') throw new Error('no signature')
    expect(second.state.signature.mtimeMs).not.toBe(first.state.signature.mtimeMs)
  })

  it('refuses a .10x symlink and a .10x that is not a directory', async () => {
    const elsewhere = project()
    writeFileSync(join(elsewhere, '.10x', 'state.json'), '{}')
    const linked = tempDir()
    symlinkSync(join(elsewhere, '.10x'), join(linked, '.10x'))
    expect(await statTenx(linked)).toEqual({ kind: 'refused', reason: 'tenx-symlink' })
    const file = tempDir()
    writeFileSync(join(file, '.10x'), 'not a dir')
    expect(await statTenx(file)).toEqual({ kind: 'refused', reason: 'tenx-not-dir' })
  })

  it('classifies state.json: missing, symlink, non-regular', async () => {
    const cwd = project()
    expect(await statTenx(cwd)).toEqual({ kind: 'dir', state: { kind: 'missing' } })
    writeFileSync(join(cwd, 'outside.json'), '{}')
    symlinkSync(join(cwd, 'outside.json'), join(cwd, '.10x', 'state.json'))
    expect(await statTenx(cwd)).toEqual({ kind: 'dir', state: { kind: 'symlink' } })
    rmSync(join(cwd, '.10x', 'state.json'))
    execFileSync('mkfifo', [join(cwd, '.10x', 'state.json')])
    expect(await statTenx(cwd)).toEqual({ kind: 'dir', state: { kind: 'not-regular' } })
  })

  it('caps state.json at 64 KiB', () => {
    expect(STATE_MAX_BYTES).toBe(64 * 1024)
  })
  it('refuses a .10x owned by another uid (security L2)', async () => {
    const cwd = project()
    writeFileSync(join(cwd, '.10x', 'state.json'), '{}')
    const other = (process.getuid?.() ?? 0) + 1
    expect(await statTenx(cwd, other)).toEqual({ kind: 'refused', reason: 'tenx-foreign' })
    expect((await statTenx(cwd)).kind).toBe('dir')
  })
})

describe('readTenxState (security L2)', () => {
  function project(text = '{"phase":"4"}'): string {
    const root = tempDir()
    mkdirSync(join(root, '.10x'))
    writeFileSync(join(root, '.10x', 'state.json'), text)
    return root
  }

  it('reads state.json of a real .10x', async () => {
    expect(await readTenxState(project())).toEqual({ kind: 'text', text: '{"phase":"4"}' })
  })

  it('refuses a hard-linked state.json (singleLink), a missing one is missing', async () => {
    const root = project()
    linkSync(join(root, '.10x', 'state.json'), join(root, 'other-name.json'))
    expect(await readTenxState(root)).toEqual({ kind: 'refused', reason: 'hardlink' })
    const empty = tempDir()
    mkdirSync(join(empty, '.10x'))
    expect(await readTenxState(empty)).toEqual({ kind: 'missing' })
  })

  it('drops the text when .10x is swapped for another directory during the read', async () => {
    const root = project()
    const result = await readTenxState(root, {
      read: async (file, options) => {
        const text = await readBoundedFileAsync(file, options)
        renameSync(join(root, '.10x'), join(root, 'old-10x'))
        mkdirSync(join(root, '.10x'))
        return text
      }
    })
    expect(result).toEqual({ kind: 'changed' })
  })

  it('drops the text when .10x became a symlink or vanished during the read', async () => {
    const root = project()
    const elsewhere = project('{"phase":"2"}')
    expect(
      await readTenxState(root, {
        read: async (file, options) => {
          const text = await readBoundedFileAsync(file, options)
          renameSync(join(root, '.10x'), join(root, 'old-10x'))
          symlinkSync(join(elsewhere, '.10x'), join(root, '.10x'))
          return text
        }
      })
    ).toEqual({ kind: 'changed' })
    const gone = project()
    expect(
      await readTenxState(gone, {
        read: async (file, options) => {
          const text = await readBoundedFileAsync(file, options)
          rmSync(join(gone, '.10x'), { recursive: true })
          return text
        }
      })
    ).toEqual({ kind: 'changed' })
  })

  it('reports changed (no read at all) when .10x is not a real directory of ours before the read', async () => {
    let reads = 0
    const read: typeof readBoundedFileAsync = async (file, options) => {
      reads++
      return readBoundedFileAsync(file, options)
    }
    const linked = tempDir()
    symlinkSync(join(project(), '.10x'), join(linked, '.10x'))
    expect(await readTenxState(linked, { read })).toEqual({ kind: 'changed' })
    const other = (process.getuid?.() ?? 0) + 1
    expect(await readTenxState(project(), { read, uid: other })).toEqual({ kind: 'changed' })
    expect(reads).toBe(0)
  })
})
