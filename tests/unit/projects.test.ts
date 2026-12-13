// command-center US-001 (AC1 picker source, AC5 main validation): recent session folders →
// project roots, refusals ($HOME, /, system folders, missing, non-directories), real-path
// de-duplication, opaque keys and `~/…/name` display names. Paths never leave main.
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createProjectList,
  DISPLAY_NAME_MAX_CHARS,
  displayNameOf,
  displayNamesOf,
  RECENT_PROJECTS_MAX,
  refusalOf
} from '../../src/main/projects'
import type { TrustedFolder } from '../../src/main/prefs'
import { createTrustStore, type TrustStore } from '../../src/main/runs/trust'

describe('refusalOf', () => {
  const home = '/Users/me'
  it('refuses $HOME, / and system folders', () => {
    for (const path of [
      '/',
      '/Users/me',
      '/Users/me/',
      '/users/ME',
      '/System',
      '/System/Library/CoreServices',
      '/Library',
      '/Library/Application Support/x',
      '/Applications',
      '/Applications/Foo.app',
      '/usr',
      '/usr/local/src/proj',
      '/private',
      '/private/tmp',
      '/private/var',
      '/Volumes',
      '/tmp',
      '/var'
    ]) {
      expect(refusalOf(path, home), path).toBeDefined()
    }
  })
  it('accepts project folders, including under /Volumes and /private/tmp', () => {
    for (const path of [
      '/Users/me/work/pixel',
      '/Users/me/Library/proj',
      '/Volumes/External/proj',
      '/private/tmp/scratch',
      '/private/var/folders/x/y',
      '/opt/src/thing'
    ]) {
      expect(refusalOf(path, home), path).toBeUndefined()
    }
  })
})

describe('displayNameOf', () => {
  const home = '/Users/me'
  it('abbreviates the parent', () => {
    expect(displayNameOf('/Users/me/pixel', home)).toBe('~/pixel')
    expect(displayNameOf('/Users/me/work/auto/pixel', home)).toBe('~/…/pixel')
    expect(displayNameOf('/Volumes/Ext/proj', home)).toBe('…/proj')
  })
  it('sanitises the folder name', () => {
    expect(displayNameOf('/Users/me/a‮b\u0007c', home)).toBe('~/abc')
    expect(displayNameOf(`/Users/me/${'n'.repeat(200)}`, home)).toBe(`~/${'n'.repeat(64)}`)
  })
})

describe('displayNamesOf (security CC-US001-L2: colliding names)', () => {
  const home = '/Users/me'
  it('leaves distinct names alone', () => {
    expect(displayNamesOf(['/Users/me/a/app', '/Users/me/b/web'], home)).toEqual([
      '~/…/app',
      '~/…/web'
    ])
  })
  it('adds the nearest differing parent to colliding names', () => {
    expect(displayNamesOf(['/Users/me/work/app', '/Users/me/Downloads/app'], home)).toEqual([
      '~/work/app',
      '~/Downloads/app'
    ])
    expect(
      displayNamesOf(['/Users/me/code/work/app', '/Users/me/code/Downloads/app'], home)
    ).toEqual(['~/…/work/app', '~/…/Downloads/app'])
    // Same direct parent: the first differing one further up, intermediates abbreviated.
    expect(displayNamesOf(['/Users/me/x/src/app', '/Users/me/y/src/app'], home)).toEqual([
      '~/x/…/app',
      '~/y/…/app'
    ])
    // Outside home.
    expect(displayNamesOf(['/Volumes/A/app', '/Volumes/B/app', '/opt/app'], home)).toEqual([
      '…/A/app',
      '…/B/app',
      '/opt/app'
    ])
  })
  it('three-way collisions all end up distinct', () => {
    const names = displayNamesOf(
      ['/Users/me/x/a/app', '/Users/me/y/a/app', '/Users/me/x/b/app'],
      home
    )
    expect(new Set(names).size).toBe(3)
  })
  it('sanitises and caps the added parent; still-equal names get a counter', () => {
    const [a, b] = displayNamesOf(
      [`/Users/me/${'p'.repeat(100)}‮\u0007/app`, '/Users/me/other/app'],
      home
    )
    expect(a).toBe(`~/${'p'.repeat(24)}/app`)
    expect(b).toBe('~/other/app')
    // Names that differ only by removed control characters, same parents.
    expect(displayNamesOf(['/Users/me/w/app\u0007', '/Users/me/w/app'], home)).toEqual([
      '~/…/app',
      '~/…/app (2)'
    ])
    const long = displayNamesOf(
      [`/Users/me/${'q'.repeat(30)}/${'n'.repeat(64)}`, `/Users/me/r/${'n'.repeat(64)}`],
      home
    )
    for (const name of long) expect(name.length).toBeLessThanOrEqual(DISPLAY_NAME_MAX_CHARS)
    expect(long[0]!.startsWith(`~/${'q'.repeat(24)}/`)).toBe(true)
  })
})

describe('createProjectList (real folders)', () => {
  let base: string
  let home: string
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-projects-')))
    home = join(base, 'home')
    mkdirSync(join(home, 'work', 'alpha', 'src', 'deep'), { recursive: true })
    mkdirSync(join(home, 'work', 'beta'), { recursive: true })
    mkdirSync(join(home, 'work', 'alpha', '.10x'))
    writeFileSync(join(home, 'work', 'file.txt'), 'x')
    symlinkSync(join(home, 'work', 'beta'), join(home, 'beta-link'))
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  const rootOf = async (cwd: string): Promise<string | undefined> =>
    cwd.startsWith(join(home, 'work', 'alpha')) ? join(home, 'work', 'alpha') : undefined

  it('lists usable folders most recent first, mapped to roots and deduped by real path', async () => {
    const projects = createProjectList({ home, findRoot: rootOf })
    projects.noteSessionCwd(join(home, 'work', 'alpha', 'src', 'deep'))
    projects.noteSessionCwd(join(home, 'work', 'beta'))
    projects.noteSessionCwd(join(home, 'work', 'alpha')) // same root as the first
    projects.noteSessionCwd(join(home, 'beta-link')) // same real path as beta
    projects.noteSessionCwd(join(home, 'work', 'file.txt')) // not a directory
    projects.noteSessionCwd(join(home, 'missing')) // gone
    projects.noteSessionCwd(home) // $HOME
    projects.noteSessionCwd('/') // root
    projects.noteSessionCwd('/System/Library') // system
    const list = await projects.list()
    expect(list.map((entry) => entry.name)).toEqual(['~/…/beta', '~/…/alpha'])
    // Keys are opaque: no path, no folder name.
    for (const entry of list) {
      expect(entry.key).toMatch(/^f\d+$/)
      expect(Object.keys(entry).sort()).toEqual(['key', 'name'])
    }
    expect(JSON.stringify(list)).not.toContain(base)
  })

  it('keeps keys stable while listed and resolves them to the real path', async () => {
    const projects = createProjectList({ home, findRoot: rootOf })
    projects.noteSessionCwd(join(home, 'beta-link'))
    projects.noteSessionCwd(join(home, 'work', 'alpha', 'src'))
    const first = await projects.list()
    projects.noteSessionCwd(join(home, 'beta-link')) // moves to the front
    const second = await projects.list()
    expect(second.map((entry) => entry.key)).toEqual([...first.map((entry) => entry.key)].reverse())
    const beta = second.find((entry) => entry.name.endsWith('beta'))!
    expect(await projects.resolve(beta.key)).toMatchObject({
      ok: true,
      path: join(home, 'work', 'beta'),
      trusted: false
    })
    const alpha = second.find((entry) => entry.name.endsWith('alpha'))!
    expect(await projects.resolve(alpha.key)).toMatchObject({
      ok: true,
      path: join(home, 'work', 'alpha'),
      trusted: false
    })
  })

  it('refuses unknown keys and folders that went away since listing', async () => {
    const projects = createProjectList({ home })
    projects.noteSessionCwd(join(home, 'work', 'beta'))
    const [beta] = await projects.list()
    expect(await projects.resolve('f999')).toEqual({ ok: false })
    expect(await projects.resolve('__proto__')).toEqual({ ok: false })
    rmSync(join(home, 'work', 'beta'), { recursive: true })
    expect(await projects.resolve(beta.key)).toEqual({ ok: false })
    expect(await projects.list()).toEqual([])
  })

  it('a folder replaced by a symlink to a system folder is refused at resolve time', async () => {
    const projects = createProjectList({ home })
    projects.noteSessionCwd(join(home, 'work', 'beta'))
    const [beta] = await projects.list()
    rmSync(join(home, 'work', 'beta'), { recursive: true })
    symlinkSync('/usr', join(home, 'work', 'beta'))
    expect(await projects.resolve(beta.key)).toEqual({ ok: false })
  })

  it(`remembers at most ${RECENT_PROJECTS_MAX} session folders`, async () => {
    const projects = createProjectList({ home })
    for (let i = 0; i < RECENT_PROJECTS_MAX + 5; i++) {
      mkdirSync(join(home, 'many', `p${i}`), { recursive: true })
      projects.noteSessionCwd(join(home, 'many', `p${i}`))
    }
    const list = await projects.list()
    expect(list).toHaveLength(RECENT_PROJECTS_MAX)
    expect(list[0].name).toBe(`~/…/p${RECENT_PROJECTS_MAX + 4}`)
    expect(list.at(-1)!.name).toBe('~/…/p5')
  })

  it('a findRoot failure falls back to the cwd itself', async () => {
    const projects = createProjectList({
      home,
      findRoot: async () => {
        throw new Error('boom')
      }
    })
    projects.noteSessionCwd(join(home, 'work', 'beta'))
    expect((await projects.list()).map((entry) => entry.name)).toEqual(['~/…/beta'])
  })
})

describe('createProjectList: owner check and workspace trust (ADR-011)', () => {
  let base: string
  let home: string
  let stored: TrustedFolder[] | undefined
  let trust: TrustStore
  const uid = process.getuid!()
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-trust-')))
    home = join(base, 'home')
    mkdirSync(join(home, 'work', 'app'), { recursive: true })
    mkdirSync(join(home, 'Downloads', 'app'), { recursive: true })
    stored = undefined
    trust = createTrustStore({ load: () => stored, save: (entries) => (stored = entries) })
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('a folder owned by another uid is not listed; at run time it is refused as not-owned', async () => {
    const mine = createProjectList({ home, uid, trust })
    mine.noteSessionCwd(join(home, 'work', 'app'))
    expect(await mine.list()).toHaveLength(1)
    const foreign = createProjectList({ home, uid: uid + 1, trust })
    foreign.noteSessionCwd(join(home, 'work', 'app'))
    expect(await foreign.list()).toEqual([])
  })

  it('owner changed after listing → not-owned, and trust given before is dropped', async () => {
    let currentUid = uid
    const fsReal = await import('node:fs/promises')
    const projects = createProjectList({
      home,
      uid,
      trust,
      fs: {
        realpath: fsReal.realpath,
        stat: async (path) => ({
          ...(await fsReal.stat(path)),
          uid: currentUid,
          isDirectory: () => true
        })
      }
    })
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const [app] = await projects.list()
    expect(await projects.trust(app!.key)).toEqual({ ok: true })
    expect(await projects.resolve(app!.key)).toMatchObject({ ok: true, trusted: true })
    currentUid = uid + 1
    expect(await projects.resolve(app!.key)).toEqual({ ok: false, reason: 'not-owned' })
    expect(await projects.trust(app!.key)).toEqual({ ok: false, reason: 'not-owned' })
    expect(stored).toEqual([])
    currentUid = uid
    expect(await projects.resolve(app!.key)).toMatchObject({ ok: true, trusted: false })
  })

  it('first resolve is untrusted; trust(key) records real path + dev/ino; later resolves are trusted', async () => {
    const projects = createProjectList({ home, uid, trust })
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const [app] = await projects.list()
    expect(await projects.resolve(app!.key)).toMatchObject({ ok: true, trusted: false })
    expect(await projects.trust(app!.key)).toEqual({ ok: true })
    const st = statSync(join(home, 'work', 'app'))
    expect(stored).toEqual([{ path: join(home, 'work', 'app'), dev: st.dev, ino: st.ino }])
    expect(await projects.resolve(app!.key)).toMatchObject({
      ok: true,
      path: join(home, 'work', 'app'),
      trusted: true
    })
    expect(await projects.trust('f999')).toEqual({ ok: false })
  })

  describe('pre-spawn re-check (security CC-US001-L3)', () => {
    const appDir = (): string => join(home, 'work', 'app')
    async function resolvedTrusted(
      extra: Partial<Parameters<typeof createProjectList>[0]> = {}
    ): Promise<() => boolean> {
      const projects = createProjectList({ home, uid, trust, ...extra })
      projects.noteSessionCwd(appDir())
      const [app] = await projects.list()
      await projects.trust(app!.key)
      const resolved = await projects.resolve(app!.key)
      if (!resolved.ok) throw new Error('not resolved')
      expect(resolved.trusted).toBe(true)
      return resolved.recheck
    }

    it('passes while nothing changed (and is synchronous)', async () => {
      const recheck = await resolvedTrusted()
      expect(recheck()).toBe(true)
      expect(recheck()).toBe(true)
    })

    it('refuses a folder swapped for another directory at the same path', async () => {
      const recheck = await resolvedTrusted()
      renameSync(appDir(), join(home, 'old-app'))
      mkdirSync(appDir())
      expect(recheck()).toBe(false)
    })

    it('refuses a folder swapped for a symlink (even to a trusted-looking place)', async () => {
      const recheck = await resolvedTrusted()
      renameSync(appDir(), join(home, 'old-app'))
      symlinkSync(join(home, 'old-app'), appDir())
      expect(recheck()).toBe(false)
    })

    it('refuses a parent swapped for a symlink to another tree', async () => {
      const recheck = await resolvedTrusted()
      mkdirSync(join(base, 'evil', 'app'), { recursive: true })
      renameSync(join(home, 'work'), join(home, 'work-old'))
      symlinkSync(join(base, 'evil'), join(home, 'work'))
      expect(recheck()).toBe(false)
    })

    it('refuses a removed folder, a lost trust and a changed owner', async () => {
      const removed = await resolvedTrusted()
      rmSync(appDir(), { recursive: true })
      expect(removed()).toBe(false)

      mkdirSync(appDir())
      const forgotten = await resolvedTrusted()
      trust.forget(appDir())
      expect(forgotten()).toBe(false)

      let owner = uid
      const owned = await resolvedTrusted({
        syncFs: {
          realpath: (path) => realpathSync.native(path),
          stat: (path) => ({ ...statSync(path), uid: owner, isDirectory: () => true })
        }
      })
      expect(owned()).toBe(true)
      owner = uid + 1
      expect(owned()).toBe(false)
    })

    it('fails closed when the sync fs throws', async () => {
      const recheck = await resolvedTrusted({
        syncFs: {
          realpath: () => {
            throw new Error('EIO')
          },
          stat: () => {
            throw new Error('EIO')
          }
        }
      })
      expect(recheck()).toBe(false)
    })
  })

  it('a folder replaced at the same path (new inode) is no longer trusted and its entry is dropped', async () => {
    const projects = createProjectList({ home, uid, trust })
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const [app] = await projects.list()
    await projects.trust(app!.key)
    const before = statSync(join(home, 'work', 'app')).ino
    // Keep the old inode alive elsewhere so the new folder cannot reuse it.
    renameSync(join(home, 'work', 'app'), join(home, 'old-app'))
    mkdirSync(join(home, 'work', 'app'))
    expect(statSync(join(home, 'work', 'app')).ino).not.toBe(before)
    expect(await projects.resolve(app!.key)).toMatchObject({ ok: true, trusted: false })
    expect(stored).toEqual([])
  })

  it('without a trust store nothing is trusted', async () => {
    const projects = createProjectList({ home, uid })
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const [app] = await projects.list()
    expect(await projects.trust(app!.key)).toEqual({ ok: false })
    expect(await projects.resolve(app!.key)).toMatchObject({ ok: true, trusted: false })
  })

  it('L2: two listed folders named app show their differing parents', async () => {
    const projects = createProjectList({ home, uid, trust })
    projects.noteSessionCwd(join(home, 'work', 'app'))
    projects.noteSessionCwd(join(home, 'Downloads', 'app'))
    expect((await projects.list()).map((p) => p.name)).toEqual(['~/Downloads/app', '~/work/app'])
  })
})

describe('createTrustStore', () => {
  it('caps the list at the newest entries and re-trusting moves an entry to the end', () => {
    let stored: TrustedFolder[] | undefined
    const store = createTrustStore({ load: () => stored, save: (e) => (stored = e) }, 3)
    for (let i = 0; i < 5; i++) store.trust({ path: `/p${i}`, dev: 1, ino: i })
    expect(stored!.map((e) => e.path)).toEqual(['/p2', '/p3', '/p4'])
    store.trust({ path: '/p2', dev: 1, ino: 2 })
    expect(stored!.map((e) => e.path)).toEqual(['/p3', '/p4', '/p2'])
    expect(store.isTrusted({ path: '/p3', dev: 1, ino: 3 })).toBe(true)
    expect(store.isTrusted({ path: '/p0', dev: 1, ino: 0 })).toBe(false)
  })
  it('a dev or inode mismatch drops the entry; forget drops by path', () => {
    let stored: TrustedFolder[] | undefined = [
      { path: '/a', dev: 1, ino: 10 },
      { path: '/b', dev: 1, ino: 11 }
    ]
    const store = createTrustStore({ load: () => stored, save: (e) => (stored = e) })
    expect(store.isTrusted({ path: '/a', dev: 2, ino: 10 })).toBe(false)
    expect(stored).toEqual([{ path: '/b', dev: 1, ino: 11 }])
    store.forget('/b')
    expect(stored).toEqual([])
  })
})
