// QA (command-center US-002, STORY): risk paths beyond the SDE's tests.
// - hostile remembered entries ($HOME, /, a system tree) carrying the right dev/ino are never
//   listed nor resolvable, and are pruned with their reason
// - de-duplication by real path: a symlinked alias / a case variant of an already-listed folder
//   (session or remembered) yields one entry and keeps its key
// - a remembered entry that went stale while the same real path is a valid session folder is
//   pruned, and the session folder is still listed (once)
// - the prefs-backed storage: a folder whose name the prefs refuse (a newline: legal on macOS)
// - a listing that runs concurrently with choose must not lose the chosen key
// - stale entries do not push a valid pick out of the cap
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import {
  createPrefsStore,
  REMEMBERED_FOLDERS_MAX,
  type RememberedFolder,
  type TrustedFolder
} from '../../src/main/prefs'
import { createProjectList, type ProjectListOptions } from '../../src/main/projects'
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
const identity = (path: string): RememberedFolder => {
  const st = statSync(path)
  return { path, dev: st.dev, ino: st.ino }
}

let base: string
let home: string
let stored: RememberedFolder[] | undefined
let trusted: TrustedFolder[] | undefined
let logger: ReturnType<typeof fakeLogger>
const uid = process.getuid!()

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-us002-qa-')))
  home = join(base, 'home')
  mkdirSync(join(home, 'work', 'app'), { recursive: true })
  mkdirSync(join(home, 'work', 'other'), { recursive: true })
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

const reasons = (): string[] =>
  logger.lines
    .filter((line) => line.startsWith('warn remembered folder dropped'))
    .map((line) => JSON.parse(line.slice(line.indexOf('{'))).reason as string)
    .sort()

describe('QA: hostile remembered entries (AC3)', () => {
  it('$HOME, / and /usr/bin with matching dev/ino are never listed, and are pruned', async () => {
    const keep = identity(join(home, 'work', 'app'))
    stored = [identity(home), identity('/'), identity('/usr/bin'), keep]
    // uid: the real owner of / and /usr/bin is root; pretend we own everything so only the
    // refusal list can keep them out.
    const projects = make({
      fs: {
        realpath: (await import('node:fs/promises')).realpath,
        stat: async (path) => {
          const st = await (await import('node:fs/promises')).stat(path)
          return Object.assign(st, { uid })
        }
      }
    })
    const list = await projects.list()
    expect(list.map((entry) => entry.name)).toEqual(['~/…/app'])
    expect(stored).toEqual([keep])
    expect(reasons()).toEqual(['home', 'system', 'system'])
    for (const line of logger.lines) expect(line).not.toContain(base)
  })
})

describe('QA: de-duplication by real path (AC2)', () => {
  it('choosing a symlinked alias of a listed session folder keeps one entry and its key', async () => {
    const projects = make()
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const [session] = await projects.list()
    symlinkSync(join(home, 'work', 'app'), join(home, 'alias'))
    const result = await projects.choose(pickOf(join(home, 'alias')))
    expect(result).toEqual({ ok: true, key: session!.key, name: '~/…/app' })
    expect(await projects.list()).toEqual([{ key: session!.key, name: '~/…/app' }])
    expect(stored!.map((entry) => entry.path)).toEqual([join(home, 'work', 'app')])
  })

  it.runIf(process.platform === 'darwin')(
    'a case variant of a remembered folder is one entry (case-insensitive volume)',
    async () => {
      const projects = make()
      const first = await projects.choose(pickOf(join(home, 'work', 'app')))
      const second = await projects.choose(pickOf(join(home, 'work', 'APP')))
      expect(first).toMatchObject({ ok: true })
      expect(second).toMatchObject({ ok: true, key: first.ok ? first.key : '' })
      expect(await projects.list()).toHaveLength(1)
      expect(stored).toHaveLength(1)
    }
  )

  it('a remembered entry replaced on disk while its path is a session folder: pruned, listed once', async () => {
    const projects = make()
    expect(await projects.choose(pickOf(join(home, 'work', 'app')))).toMatchObject({ ok: true })
    renameSync(join(home, 'work', 'app'), join(base, 'old-app'))
    mkdirSync(join(home, 'work', 'app'))
    projects.noteSessionCwd(join(home, 'work', 'app'))
    const list = await projects.list()
    expect(list.map((entry) => entry.name)).toEqual(['~/…/app'])
    expect(stored).toEqual([])
    expect(reasons()).toEqual(['replaced'])
    // The session folder (the new one) resolves; trust is asked anew.
    expect(await projects.resolve(list[0]!.key)).toMatchObject({ ok: true, trusted: false })
  })
})

describe('QA: prefs-backed storage', () => {
  /** The same wrapper as src/main/index.ts (failures are logged, never thrown). */
  function prefsBacked(dir: string): ProjectListOptions['remembered'] {
    const prefs = createPrefsStore({ dir })
    return {
      load: () => prefs.get().commandProjects,
      save: (entries) => {
        try {
          prefs.set('commandProjects', entries)
        } catch {
          logger.warn('cannot store remembered folders', { message: 'invalid list' })
        }
      }
    }
  }

  it('a normal pick survives a new store on the same dir (restart)', async () => {
    const dir = join(base, 'userData')
    mkdirSync(dir)
    const first = make({ remembered: prefsBacked(dir) })
    expect(await first.choose(pickOf(join(home, 'work', 'app')))).toMatchObject({ ok: true })
    const second = make({ remembered: prefsBacked(dir) })
    expect((await second.list()).map((entry) => entry.name)).toEqual(['~/…/app'])
  })

  // A folder name with a newline is legal on macOS but refused by the prefs (no Cc). INT-1:
  // choose refuses it with a fixed reason that says why ("Folder name not supported."), never
  // "That folder doesn't exist.", and stores nothing.
  it('QA-F1: a folder named with a newline is not reported as missing', async () => {
    const odd = join(home, 'work', 'line\nbreak')
    mkdirSync(odd)
    const dir = join(base, 'userData')
    mkdirSync(dir)
    const projects = make({ remembered: prefsBacked(dir) })
    const result = await projects.choose(pickOf(odd))
    expect(result.ok || result.reason !== 'missing').toBe(true)
    expect(result).toEqual({
      ok: false,
      reason: 'unsupported',
      message: 'Folder name not supported.'
    })
    expect(await projects.list()).toEqual([])
    expect(createPrefsStore({ dir }).get().commandProjects ?? []).toEqual([])
  })
})

describe('QA: concurrency', () => {
  // A listing started before the pick was remembered but finishing after choose's own listing
  // must not overwrite main's key map without the chosen folder (INT-1: only a listing newer
  // than the last published one publishes its keys).
  it('QA-F2: a list() racing choose does not lose the chosen key', async () => {
    let gate: () => void = () => undefined
    let slow = false
    const fsp = await import('node:fs/promises')
    const projects = make({
      fs: {
        realpath: async (path) => {
          if (slow && path === join(home, 'work', 'other')) {
            slow = false
            await new Promise<void>((resolve) => (gate = resolve))
          }
          return fsp.realpath(path)
        },
        stat: fsp.stat
      }
    })
    projects.noteSessionCwd(join(home, 'work', 'other'))
    await projects.list()
    slow = true
    const racing = projects.list() // held on the session folder's realpath
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    expect(result).toMatchObject({ ok: true })
    gate()
    await racing
    if (!result.ok) return
    expect(await projects.resolve(result.key)).toMatchObject({ ok: true })
  })
})

describe('QA: cap with stale entries', () => {
  // INT-1: remember() prunes stale entries before capping, so a stale entry never keeps its slot
  // and the oldest valid pick survives (20 listed).
  it(`QA-F3: a new pick with ${REMEMBERED_FOLDERS_MAX} stored (some stale) keeps every valid pick`, async () => {
    const projects = make()
    const names = Array.from({ length: REMEMBERED_FOLDERS_MAX }, (_, i) => `p${i}`)
    for (const name of names) {
      mkdirSync(join(home, 'p', name), { recursive: true })
      expect(await projects.choose(pickOf(join(home, 'p', name)))).toMatchObject({ ok: true })
    }
    // The oldest pick (p0, last in storage) is still valid; a newer one is gone.
    rmSync(join(home, 'p', 'p10'), { recursive: true })
    expect(await projects.choose(pickOf(join(home, 'work', 'app')))).toMatchObject({ ok: true })
    const listed = (await projects.list()).map((entry) => entry.name)
    expect(listed).toContain('~/…/p0')
    expect(listed).not.toContain('~/…/p10')
    expect(listed).toHaveLength(REMEMBERED_FOLDERS_MAX)
  })
})
