// command-center US-002: "Choose folder…". Main shows the folder dialog (a picker function here),
// validates the chosen folder like a listed one (AC3: $HOME, /, system folders, missing,
// non-directories, other owners refused with a fixed reason), remembers it main-only (real path
// + dev/ino, most recent first, cap 20; AC2), lists remembered picks before session folders,
// de-duplicated by real path, and drops stale entries (missing, replaced, moved, owner changed,
// now refused) from the list and the storage. Results and logs carry keys, display names and
// reasons only (AC4).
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
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TEST_FOLDER_DIALOG_ENV,
  testFolderDialogFor,
  testFolderPicker
} from '../../src/main/demo/gate'
import type { Logger } from '../../src/main/logger'
import {
  REMEMBERED_FOLDERS_MAX,
  type RememberedFolder,
  type TrustedFolder
} from '../../src/main/prefs'
import {
  CHOOSE_MESSAGES,
  createProjectList,
  NOT_OWNED_MESSAGE,
  type ProjectListOptions
} from '../../src/main/projects'
import { createTrustStore } from '../../src/main/runs/trust'

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      lines.push(`${level} ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`)
    }
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
}

const pickOf = (path: string | undefined) => async (): Promise<string | undefined> => path

let base: string
let home: string
let stored: RememberedFolder[] | undefined
let trusted: TrustedFolder[] | undefined
let logger: ReturnType<typeof fakeLogger>
const uid = process.getuid!()

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-us002-')))
  home = join(base, 'home')
  mkdirSync(join(home, 'work', 'app'), { recursive: true })
  mkdirSync(join(home, 'work', 'other'), { recursive: true })
  mkdirSync(join(home, 'Downloads', 'app'), { recursive: true })
  writeFileSync(join(home, 'work', 'notes.txt'), 'x')
  stored = undefined
  trusted = undefined
  logger = fakeLogger()
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function make(extra: Partial<ProjectListOptions> = {}): ReturnType<typeof createProjectList> {
  return createProjectList({
    home,
    uid,
    logger,
    trust: createTrustStore({ load: () => trusted, save: (entries) => (trusted = entries) }),
    remembered: { load: () => stored, save: (entries) => (stored = entries) },
    ...extra
  })
}

/** Nothing path-like left the module: results and logs. */
function expectNoPath(value: unknown): void {
  const text = JSON.stringify(value)
  expect(text).not.toContain(base)
  expect(text).not.toContain('/work/')
  for (const line of logger.lines) expect(line).not.toContain(base)
}

describe('choose: a valid folder (AC1)', () => {
  it('is remembered, listed first and returned as key + display name only', async () => {
    const projects = make()
    projects.noteSessionCwd(join(home, 'work', 'other'))
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    expect(result).toEqual({ ok: true, key: expect.stringMatching(/^f\d+$/), name: '~/…/app' })
    expect(Object.keys(result).sort()).toEqual(['key', 'name', 'ok'])
    const st = statSync(join(home, 'work', 'app'))
    expect(stored).toEqual([{ path: join(home, 'work', 'app'), dev: st.dev, ino: st.ino }])
    const list = await projects.list()
    expect(list.map((entry) => entry.name)).toEqual(['~/…/app', '~/…/other'])
    expect(list[0]!.key).toBe(result.ok && result.key)
    expectNoPath([result, list])
    expect(logger.lines).toContain('info folder chosen')
  })

  it('still needs the one-time trust confirmation before a run (ADR-011 decision 4)', async () => {
    const projects = make()
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    if (!result.ok) throw new Error('expected ok')
    expect(await projects.resolve(result.key)).toMatchObject({ ok: true, trusted: false })
    expect(await projects.trust(result.key)).toEqual({ ok: true })
    const resolved = await projects.resolve(result.key)
    expect(resolved).toMatchObject({ ok: true, trusted: true, path: join(home, 'work', 'app') })
    expect(resolved.ok && resolved.recheck()).toBe(true)
  })

  it('a symlink is stored by its real path and de-duplicated with the session folder', async () => {
    symlinkSync(join(home, 'work', 'app'), join(home, 'app-link'))
    const projects = make()
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const before = await projects.list()
    const result = await projects.choose(pickOf(join(home, 'app-link')))
    expect(stored!.map((entry) => entry.path)).toEqual([join(home, 'work', 'app')])
    const list = await projects.list()
    expect(list).toHaveLength(1)
    // The same real path keeps its key.
    expect(result.ok && result.key).toBe(before[0]!.key)
  })

  it('colliding names are disambiguated across remembered and session folders (AC4)', async () => {
    const projects = make()
    projects.noteSessionCwd(join(home, 'Downloads', 'app'))
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    expect(result).toMatchObject({ ok: true, name: '~/work/app' })
    expect((await projects.list()).map((entry) => entry.name)).toEqual([
      '~/work/app',
      '~/Downloads/app'
    ])
  })
})

describe('choose: refusals (AC3)', () => {
  it('refuses $HOME, /, system folders, files, missing and relative paths with fixed reasons', async () => {
    const projects = make()
    const cases: Array<[string, string]> = [
      [home, 'home'],
      [`${home}/`, 'home'],
      ['/', 'system'],
      ['/System', 'system'],
      ['/usr/local', 'system'],
      ['/Applications', 'system'],
      ['/private/tmp', 'system'],
      [join(home, 'work', 'notes.txt'), 'not-directory'],
      [join(home, 'missing'), 'missing'],
      ['relative/dir', 'missing']
    ]
    for (const [path, reason] of cases) {
      const result = await projects.choose(pickOf(path))
      expect(result, path).toEqual({
        ok: false,
        reason,
        message: CHOOSE_MESSAGES[reason as keyof typeof CHOOSE_MESSAGES]
      })
    }
    expect(stored).toBeUndefined()
    expect(await projects.list()).toEqual([])
    expectNoPath(logger.lines)
    expect(logger.lines).toContain('info chosen folder refused {"reason":"home"}')
  })

  it('a symlink to $HOME or a system folder is refused by its real path', async () => {
    symlinkSync(home, join(base, 'home-link'))
    symlinkSync('/usr', join(home, 'usr-link'))
    const projects = make()
    expect(await projects.choose(pickOf(join(base, 'home-link')))).toMatchObject({ reason: 'home' })
    expect(await projects.choose(pickOf(join(home, 'usr-link')))).toMatchObject({
      reason: 'system'
    })
  })

  it("another user's folder is refused as not-owned", async () => {
    const projects = make({ uid: uid + 1 })
    expect(await projects.choose(pickOf(join(home, 'work', 'app')))).toEqual({
      ok: false,
      reason: 'not-owned',
      message: NOT_OWNED_MESSAGE
    })
    expect(stored).toBeUndefined()
  })

  it('cancel, a failing dialog and a second dialog while one is open', async () => {
    const projects = make()
    expect(await projects.choose(pickOf(undefined))).toMatchObject({ reason: 'canceled' })
    expect(
      await projects.choose(async () => {
        throw new Error(`boom ${base}`)
      })
    ).toMatchObject({ reason: 'unavailable', message: CHOOSE_MESSAGES.unavailable })
    let release: (path: string | undefined) => void = () => undefined
    const first = projects.choose(
      () => new Promise<string | undefined>((resolve) => (release = resolve))
    )
    expect(await projects.choose(pickOf(join(home, 'work', 'other')))).toMatchObject({
      reason: 'busy'
    })
    release(join(home, 'work', 'app'))
    expect(await first).toMatchObject({ ok: true, name: '~/…/app' })
    // Free again afterwards.
    expect(await projects.choose(pickOf(join(home, 'work', 'other')))).toMatchObject({ ok: true })
    expectNoPath(logger.lines)
  })
})

describe('remembered folders: MRU, cap, restart (AC2)', () => {
  it(`keeps the ${REMEMBERED_FOLDERS_MAX} most recent picks, newest first; re-choosing moves to the front`, async () => {
    const projects = make()
    for (let i = 0; i < REMEMBERED_FOLDERS_MAX + 2; i++) {
      mkdirSync(join(home, 'many', `p${i}`), { recursive: true })
      expect(await projects.choose(pickOf(join(home, 'many', `p${i}`)))).toMatchObject({ ok: true })
    }
    expect(stored).toHaveLength(REMEMBERED_FOLDERS_MAX)
    expect(stored![0]!.path).toBe(join(home, 'many', `p${REMEMBERED_FOLDERS_MAX + 1}`))
    expect(stored!.at(-1)!.path).toBe(join(home, 'many', 'p2'))
    await projects.choose(pickOf(join(home, 'many', 'p5')))
    expect(stored).toHaveLength(REMEMBERED_FOLDERS_MAX)
    expect(stored![0]!.path).toBe(join(home, 'many', 'p5'))
    expect(stored!.filter((entry) => entry.path === join(home, 'many', 'p5'))).toHaveLength(1)
  })

  it('a new instance on the same storage (restart) lists the picks before session folders', async () => {
    await make().choose(pickOf(join(home, 'work', 'app')))
    await make().choose(pickOf(join(home, 'Downloads', 'app')))
    const restarted = make()
    restarted.noteSessionCwd(join(home, 'work', 'other'))
    restarted.noteSessionCwd(join(home, 'work', 'app')) // also remembered: listed once
    expect((await restarted.list()).map((entry) => entry.name)).toEqual([
      '~/Downloads/app',
      '~/work/app',
      '~/…/other'
    ])
  })

  it('without a storage, picks are kept for this run only', async () => {
    const projects = createProjectList({ home, uid })
    await projects.choose(pickOf(join(home, 'work', 'app')))
    expect((await projects.list()).map((entry) => entry.name)).toEqual(['~/…/app'])
  })
})

describe('remembered folders: stale entries are dropped and pruned (AC3)', () => {
  async function chooseAll(...paths: string[]): Promise<void> {
    const projects = make()
    for (const path of paths)
      expect(await projects.choose(pickOf(path))).toMatchObject({ ok: true })
  }

  it('missing, replaced, now a file, moved behind a link, now a system folder', async () => {
    for (const name of ['gone', 'swapped', 'filed', 'linked', 'sys', 'keep']) {
      mkdirSync(join(home, 'p', name), { recursive: true })
    }
    await chooseAll(
      ...['gone', 'swapped', 'filed', 'linked', 'sys', 'keep'].map((n) => join(home, 'p', n))
    )
    rmSync(join(home, 'p', 'gone'), { recursive: true })
    // Moved away, not removed: the old inode stays in use, so the new folder gets another one.
    renameSync(join(home, 'p', 'swapped'), join(base, 'old-swapped'))
    mkdirSync(join(home, 'p', 'swapped'))
    rmSync(join(home, 'p', 'filed'), { recursive: true })
    writeFileSync(join(home, 'p', 'filed'), 'x')
    renameSync(join(home, 'p', 'linked'), join(home, 'p', 'linked-real'))
    symlinkSync(join(home, 'p', 'linked-real'), join(home, 'p', 'linked'))
    rmSync(join(home, 'p', 'sys'), { recursive: true })
    symlinkSync('/usr', join(home, 'p', 'sys'))

    const projects = make()
    expect((await projects.list()).map((entry) => entry.name)).toEqual(['~/…/keep'])
    expect(stored!.map((entry) => entry.path)).toEqual([join(home, 'p', 'keep')])
    const reasons = logger.lines
      .filter((line) => line.startsWith('warn remembered folder dropped'))
      .map((line) => JSON.parse(line.slice(line.indexOf('{'))).reason)
      .sort()
    expect(reasons).toEqual(['missing', 'moved', 'not-directory', 'replaced', 'system'].sort())
    expectNoPath(logger.lines)
    // Pruned for good: a second listing logs nothing new.
    const count = logger.lines.length
    await projects.list()
    expect(logger.lines.length).toBe(count)
  })

  it('an entry whose owner changed is dropped (and its trust forgotten)', async () => {
    let owner = uid
    const fs: ProjectListOptions['fs'] = {
      realpath: fsRealpath,
      stat: async (path) => ({ ...(await fsStat(path)), uid: owner, isDirectory: () => true })
    }
    const projects = make({ fs })
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    if (!result.ok) throw new Error('expected ok')
    await projects.trust(result.key)
    expect(trusted).toHaveLength(1)
    owner = uid + 1
    expect(await projects.list()).toEqual([])
    expect(stored).toEqual([])
    expect(trusted).toEqual([])
    expect(logger.lines).toContain('warn remembered folder dropped {"reason":"not-owned"}')
  })

  it('a folder replaced after listing is refused at run time and pruned', async () => {
    const projects = make()
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    if (!result.ok) throw new Error('expected ok')
    renameSync(join(home, 'work', 'app'), join(base, 'old-app'))
    mkdirSync(join(home, 'work', 'app'))
    expect(await projects.resolve(result.key)).toEqual({ ok: false })
    expect(await projects.trust(result.key)).toEqual({ ok: false })
    expect(stored).toEqual([])
  })

  it('pruning keeps an entry stored meanwhile (filters the current storage)', async () => {
    mkdirSync(join(home, 'p', 'gone'), { recursive: true })
    await chooseAll(join(home, 'p', 'gone'))
    rmSync(join(home, 'p', 'gone'), { recursive: true })
    const st = statSync(join(home, 'work', 'other'))
    const extra = { path: join(home, 'work', 'other'), dev: st.dev, ino: st.ino }
    let loads = 0
    const projects = make({
      remembered: {
        // The second load (at prune time) sees a pick that arrived during the listing.
        load: () => (++loads === 1 ? stored : [extra, ...(stored ?? [])]),
        save: (entries) => (stored = entries)
      }
    })
    await projects.list()
    expect(stored).toEqual([extra])
  })
})

describe('test folder dialog (E2E stub, gated)', () => {
  const scene = { scene: true }
  const env = { [TEST_FOLDER_DIALOG_ENV]: '/abs/stub.txt' }
  it('applies only unpackaged with the scene probe, and only for an absolute path', () => {
    expect(testFolderDialogFor(env, false, scene)).toBe('/abs/stub.txt')
    expect(testFolderDialogFor(env, false, { scene: false })).toBeUndefined()
    expect(testFolderDialogFor(env, true, scene)).toBeUndefined()
    expect(
      testFolderDialogFor({ ...env, PIXEL_OFFICE_USER_DATA: '/tmp/x' }, true, scene)
    ).toBeUndefined()
    expect(
      testFolderDialogFor({ [TEST_FOLDER_DIALOG_ENV]: 'rel.txt' }, false, scene)
    ).toBeUndefined()
    expect(testFolderDialogFor({}, false, scene)).toBeUndefined()
  })

  it('reads the stub anew each time: a path, cancel / empty, fail', async () => {
    const file = join(base, 'stub.txt')
    const pick = testFolderPicker(file)
    writeFileSync(file, `${join(home, 'work', 'app')}\nignored`)
    expect(await pick()).toBe(join(home, 'work', 'app'))
    writeFileSync(file, 'cancel\n')
    expect(await pick()).toBeUndefined()
    writeFileSync(file, '')
    expect(await pick()).toBeUndefined()
    writeFileSync(file, 'fail')
    await expect(pick()).rejects.toThrow()
  })
})
