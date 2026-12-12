// tenx-board US-001 T3 (ADR-009): the project root of a session cwd is the nearest ancestor with
// a real `.10x` directory owned by us; bounded walk, never `$HOME` or `/`, lstat only.
import type { Stats } from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findProjectRoot, ROOT_WALK_MAX_LEVELS } from '../../src/main/tenx/root'

let base = ''
/** A fake home inside the temp dir (injected; the real home is never touched). */
let home = ''

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-tenx-root-')))
  home = join(base, 'home')
  mkdirSync(home)
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

const tenx = (dir: string): void => {
  mkdirSync(join(dir, '.10x'), { recursive: true })
}
const dir = (...parts: string[]): string => {
  const path = join(home, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

describe('findProjectRoot', () => {
  it('a cwd that holds .10x is its own root', async () => {
    const project = dir('proj')
    tenx(project)
    expect(await findProjectRoot(project, { home })).toBe(project)
  })

  it('a session started in a subfolder finds the project above it', async () => {
    const project = dir('proj')
    tenx(project)
    const deep = dir('proj', 'src', 'main')
    expect(await findProjectRoot(deep, { home })).toBe(project)
    expect(await findProjectRoot(dir('proj', 'docs'), { home })).toBe(project)
  })

  it('a 10x project nested inside another: the nearest wins', async () => {
    const outer = dir('outer')
    const inner = dir('outer', 'packages', 'inner')
    tenx(outer)
    tenx(inner)
    expect(await findProjectRoot(join(inner), { home })).toBe(inner)
    expect(await findProjectRoot(dir('outer', 'packages', 'inner', 'src'), { home })).toBe(inner)
    expect(await findProjectRoot(dir('outer', 'packages'), { home })).toBe(outer)
  })

  it('never takes $HOME as a root (its .10x is ignored) and never walks above it', async () => {
    tenx(home)
    tenx(base) // above home: must not be reached either
    expect(await findProjectRoot(dir('plain', 'src'), { home })).toBeUndefined()
    expect(await findProjectRoot(home, { home })).toBeUndefined()
    // A trailing slash on the home value changes nothing.
    expect(await findProjectRoot(dir('plain'), { home: `${home}/` })).toBeUndefined()
  })

  it('stops after ROOT_WALK_MAX_LEVELS directories (the cwd counts as the first)', async () => {
    const project = dir('proj')
    tenx(project)
    const levels = Array.from({ length: ROOT_WALK_MAX_LEVELS - 1 }, (_, i) => `d${i}`)
    // 7 levels below the project: the project is the 8th directory examined → found.
    expect(await findProjectRoot(dir('proj', ...levels), { home })).toBe(project)
    // One more level: out of reach.
    expect(await findProjectRoot(dir('proj', ...levels, 'deeper'), { home })).toBeUndefined()
    expect(ROOT_WALK_MAX_LEVELS).toBe(8)
  })

  it('ignores a symlinked .10x (and a .10x file) in an ancestor and keeps walking', async () => {
    const outer = dir('outer')
    tenx(outer)
    const linked = dir('outer', 'linked')
    const elsewhere = dir('elsewhere')
    tenx(elsewhere)
    symlinkSync(join(elsewhere, '.10x'), join(linked, '.10x'))
    const filed = dir('outer', 'linked', 'filed')
    writeFileSync(join(filed, '.10x'), 'not a dir')
    expect(await findProjectRoot(dir('outer', 'linked', 'filed', 'src'), { home })).toBe(outer)
  })

  it('refuses a .10x owned by another uid (foreign) and keeps walking', async () => {
    const project = dir('proj')
    tenx(project)
    const sub = dir('proj', 'sub')
    tenx(sub)
    // Real ownership cannot be changed without root: simulate the other uid on the nearer one.
    const real = (await import('node:fs/promises')).lstat
    const lstat = async (path: string): Promise<Stats> => {
      const stat = await real(path)
      if (path === join(sub, '.10x')) return Object.assign(stat, { uid: stat.uid + 1 })
      return stat
    }
    expect(await findProjectRoot(join(sub, 'src'), { home, lstat })).toBe(project)
    // Everything foreign (we pretend to be someone else): no root at all.
    const uid = (process.getuid?.() ?? 0) + 1
    expect(await findProjectRoot(join(sub, 'src'), { home, uid })).toBeUndefined()
  })

  it('never takes / as a root: a cwd outside $HOME stops before it', async () => {
    const seen: string[] = []
    const lstat = async (
      path: string
    ): Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'uid'>> => {
      seen.push(path)
      if (path === '/.10x') {
        return {
          isDirectory: () => true,
          isSymbolicLink: () => false,
          uid: process.getuid?.() ?? 0
        }
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    }
    expect(await findProjectRoot('/srv/work/x', { home: '/Users/someone', lstat })).toBeUndefined()
    expect(seen).toEqual(['/srv/work/x/.10x', '/srv/work/.10x', '/srv/.10x'])
    expect(await findProjectRoot('/', { home: '/Users/someone', lstat })).toBeUndefined()
    expect(seen).toHaveLength(3)
  })

  it('does at most ROOT_WALK_MAX_LEVELS lstat calls and survives lstat errors', async () => {
    let calls = 0
    const lstat = async (): Promise<Stats> => {
      calls++
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
    const cwd = '/a/b/c/d/e/f/g/h/i/j/k'
    expect(await findProjectRoot(cwd, { home: '/Users/someone', lstat })).toBeUndefined()
    expect(calls).toBe(ROOT_WALK_MAX_LEVELS)
  })

  it('a cwd that is gone (or a file) has no root unless an ancestor has one', async () => {
    const project = dir('proj')
    tenx(project)
    expect(await findProjectRoot(join(project, 'gone', 'deeper'), { home })).toBe(project)
    expect(await findProjectRoot(join(home, 'gone'), { home })).toBeUndefined()
  })
})
