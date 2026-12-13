// Recent project folders a run can start in (command-center US-001; US-002 adds remembered
// picks and the folder dialog). Session cwds seen by the ingest are kept main-only as a small
// most-recent-first list; each maps to its 10x project root (ADR-009) or else the cwd itself.
// Listing resolves real paths, refuses `$HOME`, `/` and system folders, missing paths,
// non-directories and folders owned by another user (ADR-011 decision 1), de-duplicates by real
// path and hands out opaque keys plus display names (`~/…/name`; colliding names get their
// nearest differing parent, security CC-US001-L2). Resolving a key re-checks all of it and
// reports whether the folder is trusted for app runs (ADR-011 decision 2); trusting is done here
// too, by key. A resolved folder carries a synchronous re-check run right before spawn (same real
// path, owner, dev/ino and trust; security CC-US001-L3). Paths never leave main and are never logged. Electron-free; fs is injectable.
import { realpathSync, statSync, type Stats } from 'node:fs'
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { basename, dirname, sep } from 'node:path'
import type { ProjectOption } from '../shared/types'
import { sanitizeDisplay, LIMITS } from './ingest/schema'
import type { ProjectResolution, ProjectResolver } from './runs/manager'
import type { TrustStore } from './runs/trust'

/** Session folders remembered (most recent first). */
export const RECENT_PROJECTS_MAX = 20

/** Never a run folder: these exact directories. */
const REFUSED_EXACT = [
  '/',
  '/System',
  '/Library',
  '/Applications',
  '/usr',
  '/private',
  '/private/tmp',
  '/private/var',
  '/Volumes',
  '/tmp',
  '/var'
]
/** Never a run folder: anything inside these OS-owned trees. */
const REFUSED_TREES = ['/System', '/usr', '/Library', '/Applications']

/** macOS volumes are usually case-insensitive: compare the safe way. */
const fold = (path: string): string => (process.platform === 'darwin' ? path.toLowerCase() : path)

const trimSlash = (path: string): string => {
  let out = path
  while (out.length > 1 && out.endsWith(sep)) out = out.slice(0, -1)
  return out
}

/** Why `realPath` may not host a run, or undefined when it may. */
export function refusalOf(realPath: string, home: string): string | undefined {
  const path = fold(trimSlash(realPath))
  if (home && path === fold(trimSlash(home))) return 'home folder'
  if (REFUSED_EXACT.some((refused) => fold(refused) === path)) return 'system folder'
  if (REFUSED_TREES.some((tree) => path.startsWith(`${fold(tree)}/`))) return 'system folder'
  return undefined
}

/** `~/…/name` (or `~/name`, `…/name` outside home): the folder name, parent abbreviated. */
export function displayNameOf(path: string, home: string): string {
  const name = sanitizeDisplay(basename(path), LIMITS.project) || '—'
  const parent = fold(trimSlash(dirname(path)))
  const homeFolded = home ? fold(trimSlash(home)) : ''
  if (homeFolded && parent === homeFolded) return `~/${name}`
  if (homeFolded && parent.startsWith(`${homeFolded}/`)) return `~/…/${name}`
  return `…/${name}`
}

/** Longest display name (UTF-16 units): the renderer shows up to 80 without cutting the end. */
export const DISPLAY_NAME_MAX_CHARS = 80
/** Longest parent segment shown to tell colliding names apart. */
const PARENT_SEGMENT_MAX_CHARS = 24

const segmentsOf = (path: string): string[] => trimSlash(path).split(sep).filter(Boolean)

/**
 * The display name of `path` showing its parent `depth` levels up (1 = the direct parent):
 * `~/work/app`, `~/…/work/app`, `~/x/…/app`, `/opt/app`, `…/Disk/app`. Sanitised and capped at
 * DISPLAY_NAME_MAX_CHARS (the folder name is shortened, never the parent).
 */
function displayNameWithParent(path: string, home: string, depth: number): string {
  const segments = segmentsOf(path)
  const parents = segments.slice(0, -1)
  const index = parents.length - depth
  if (index < 0) return displayNameOf(path, home)
  const above = fold(`${sep}${parents.slice(0, index).join(sep)}`)
  const homeFolded = home ? fold(trimSlash(home)) : ''
  let prefix: string
  if (homeFolded && above === homeFolded) prefix = '~/'
  else if (homeFolded && above.startsWith(`${homeFolded}/`)) prefix = '~/…/'
  else if (index === 0) prefix = '/'
  else prefix = '…/'
  const parent = sanitizeDisplay(parents[index]!, PARENT_SEGMENT_MAX_CHARS) || '—'
  const lead = `${prefix}${parent}/${depth > 1 ? '…/' : ''}`
  const room = Math.max(1, DISPLAY_NAME_MAX_CHARS - lead.length)
  const full = sanitizeDisplay(basename(path), LIMITS.project) || '—'
  const name = full.length <= room ? full : `${sanitizeDisplay(full, room - 1)}…`
  return `${lead}${name}`
}

/** Depth (1 = direct parent) of the nearest parent segment where `a` and `b` differ. */
function firstDifferingParent(a: string, b: string): number {
  const pa = segmentsOf(a).slice(0, -1).reverse()
  const pb = segmentsOf(b).slice(0, -1).reverse()
  for (let depth = 1; depth <= Math.max(pa.length, pb.length); depth++) {
    const x = pa[depth - 1]
    const y = pb[depth - 1]
    if (x === undefined || y === undefined || fold(x) !== fold(y)) return depth
  }
  return 0
}

/**
 * Display names for listed folders (same order). Names that would collide (`~/…/app` twice)
 * show their nearest differing parent instead (`~/work/app`, `~/Downloads/app`); anything still
 * equal after sanitising gets a ` (2)`, ` (3)` suffix.
 */
export function displayNamesOf(paths: readonly string[], home: string): string[] {
  const names = paths.map((path) => displayNameOf(path, home))
  const groups = new Map<string, number[]>()
  names.forEach((name, i) => groups.set(name, [...(groups.get(name) ?? []), i]))
  for (const members of groups.values()) {
    if (members.length < 2) continue
    for (const i of members) {
      let depth = 0
      for (const j of members) {
        if (j !== i) depth = Math.max(depth, firstDifferingParent(paths[i]!, paths[j]!))
      }
      if (depth > 0) names[i] = displayNameWithParent(paths[i]!, home, depth)
    }
  }
  const seen = new Map<string, number>()
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1
    seen.set(name, count)
    return count === 1 ? name : `${name} (${count})`
  })
}

export interface ProjectsFs {
  realpath: (path: string) => Promise<string>
  stat: (path: string) => Promise<Pick<Stats, 'isDirectory' | 'uid' | 'dev' | 'ino'>>
}

/** Synchronous fs for the pre-spawn re-check (no I/O wait between check and spawn). */
export interface ProjectsSyncFs {
  realpath: (path: string) => string
  stat: (path: string) => Pick<Stats, 'isDirectory' | 'uid' | 'dev' | 'ino'>
}

/** Fixed refusal for a folder owned by another user (ADR-011 decision 1). */
export const NOT_OWNED_MESSAGE = 'Folder not owned by you'

export interface ProjectListOptions {
  home: string
  /** The 10x project root of a cwd (ADR-009), undefined when there is none. */
  findRoot?: (cwd: string) => Promise<string | undefined>
  fs?: ProjectsFs
  /** Sync fs for `recheck` (default: `realpathSync.native` / `statSync`). */
  syncFs?: ProjectsSyncFs
  max?: number
  /** Our uid (default `process.getuid()`); a run folder must be owned by it. */
  uid?: number
  /** Folders trusted for app runs (ADR-011); without it no folder counts as trusted. */
  trust?: TrustStore
}

export interface ProjectList extends ProjectResolver {
  /** Remembers a session cwd (moves it to the front). */
  noteSessionCwd: (cwd: string) => void
  /** Usable folders, most recent first: keys and display names only. */
  list: () => Promise<ProjectOption[]>
  /**
   * Records the listed folder behind `key` as trusted (after the user's explicit confirmation,
   * ADR-011): re-validated now, remembered by real path + dev/ino.
   */
  trust: (key: string) => Promise<{ ok: true } | { ok: false; reason?: 'not-owned' }>
}

const defaultFs: ProjectsFs = { realpath: fsRealpath, stat: fsStat }
// `.native` is realpath(3), like `fs.promises.realpath`, so both give the same spelling.
const defaultSyncFs: ProjectsSyncFs = {
  realpath: (path) => realpathSync.native(path),
  stat: (path) => statSync(path)
}

type Usable =
  | { kind: 'ok'; path: string; dev: number; ino: number }
  | { kind: 'not-owned'; path: string }
  | { kind: 'refused' }

export function createProjectList(options: ProjectListOptions): ProjectList {
  const fs = options.fs ?? defaultFs
  const syncFs = options.syncFs ?? defaultSyncFs
  const max = options.max ?? RECENT_PROJECTS_MAX
  const findRoot = options.findRoot ?? (async () => undefined)
  const uid = 'uid' in options ? options.uid : process.getuid?.()
  /** Session cwds, most recent first. */
  let recent: string[] = []
  /** Real path → key of the last listing (keys stay stable while a folder stays listed). */
  let keyByPath = new Map<string, string>()
  let pathByKey = new Map<string, string>()
  let counter = 0

  /**
   * The real path a run may use (with its dev/ino), `not-owned` for another user's folder, or
   * `refused` (system / home folder, missing, not a directory).
   */
  const usable = async (path: string): Promise<Usable> => {
    try {
      const real = await fs.realpath(path)
      if (refusalOf(real, options.home)) return { kind: 'refused' }
      const stat = await fs.stat(real)
      if (!stat.isDirectory()) return { kind: 'refused' }
      if (uid !== undefined && stat.uid !== uid) {
        // Trust given while it was ours does not carry over to another owner (ADR-011).
        options.trust?.forget(real)
        return { kind: 'not-owned', path: real }
      }
      return { kind: 'ok', path: real, dev: stat.dev, ino: stat.ino }
    } catch {
      return { kind: 'refused' }
    }
  }

  /**
   * The pre-spawn re-check of a folder resolved as `folder`: synchronous, fail closed. Anything
   * different from the resolve (real path, kind, owner, dev/ino) or a lost trust refuses.
   */
  const recheckOf = (folder: { path: string; dev: number; ino: number }) => (): boolean => {
    try {
      const real = syncFs.realpath(folder.path)
      if (fold(real) !== fold(folder.path) || refusalOf(real, options.home)) return false
      const stat = syncFs.stat(real)
      if (!stat.isDirectory()) return false
      if (uid !== undefined && stat.uid !== uid) return false
      if (stat.dev !== folder.dev || stat.ino !== folder.ino) return false
      return options.trust?.isTrusted({ path: real, dev: stat.dev, ino: stat.ino }) ?? false
    } catch {
      return false
    }
  }

  const resolveKey = async (key: string): Promise<Usable> => {
    const path = pathByKey.get(key)
    return path === undefined ? { kind: 'refused' } : usable(path)
  }

  return {
    noteSessionCwd(cwd) {
      if (recent[0] === cwd) return
      recent = [cwd, ...recent.filter((entry) => entry !== cwd)].slice(0, max)
    },
    async list() {
      const seen = new Set<string>()
      const reals: string[] = []
      for (const cwd of [...recent]) {
        let root: string | undefined
        try {
          root = await findRoot(cwd)
        } catch {
          root = undefined
        }
        const folder = await usable(root ?? cwd)
        if (folder.kind !== 'ok' || seen.has(fold(folder.path))) continue
        seen.add(fold(folder.path))
        reals.push(folder.path)
      }
      const nextKeyByPath = new Map<string, string>()
      const nextPathByKey = new Map<string, string>()
      const names = displayNamesOf(reals, options.home)
      const listed: ProjectOption[] = reals.map((real, i) => {
        const key = keyByPath.get(real) ?? `f${++counter}`
        nextKeyByPath.set(real, key)
        nextPathByKey.set(key, real)
        return { key, name: names[i]! }
      })
      keyByPath = nextKeyByPath
      pathByKey = nextPathByKey
      return listed
    },
    async resolve(key): Promise<ProjectResolution> {
      const folder = await resolveKey(key)
      if (folder.kind === 'not-owned') return { ok: false, reason: 'not-owned' }
      if (folder.kind !== 'ok') return { ok: false }
      return {
        ok: true,
        path: folder.path,
        trusted: options.trust?.isTrusted(folder) ?? false,
        recheck: recheckOf(folder)
      }
    },
    async trust(key) {
      const folder = await resolveKey(key)
      if (folder.kind === 'not-owned') return { ok: false, reason: 'not-owned' }
      if (folder.kind !== 'ok' || !options.trust) return { ok: false }
      options.trust.trust({ path: folder.path, dev: folder.dev, ino: folder.ino })
      return { ok: true }
    }
  }
}
