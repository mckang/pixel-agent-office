// The 10x project root of a session cwd (ADR-009): the nearest directory at or above the cwd that
// holds a real `.10x` directory (lstat: a directory, not a symlink, owned by our uid). The walk is
// bounded (ROOT_WALK_MAX_LEVELS directories, the cwd included) and never takes `$HOME` or `/` as a
// root: it stops before them. lstat only — no realpath, no symlink is followed. Electron-free.
import type { Stats } from 'node:fs'
import { lstat as fsLstat } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'
import { TENX_DIR } from './read'

/** Directories examined per cwd at most (the cwd itself counts as the first). */
export const ROOT_WALK_MAX_LEVELS = 8

export interface FindRootOptions {
  /** The user's home directory: never a root, and the walk never goes above it. */
  home: string
  /** Our uid (defaults to process.getuid()); a `.10x` owned by anyone else is ignored. */
  uid?: number
  maxLevels?: number
  /** Injectable for tests. */
  lstat?: (path: string) => Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'uid'>>
}

const trimSlash = (path: string): string => {
  let out = normalize(path)
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/** macOS volumes are usually case-insensitive: compare home the safe way (stop in either case). */
const samePath = (a: string, b: string): boolean =>
  process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b

/**
 * The project root for `cwd` (an absolute, normalised path) or undefined when there is none
 * within the bound. Never throws: an lstat failure on one level just means "no `.10x` here".
 */
export async function findProjectRoot(
  cwd: string,
  options: FindRootOptions
): Promise<string | undefined> {
  const home = options.home ? trimSlash(options.home) : ''
  const uid = options.uid ?? process.getuid?.()
  const maxLevels = options.maxLevels ?? ROOT_WALK_MAX_LEVELS
  const lstat = options.lstat ?? fsLstat
  let dir = trimSlash(cwd)
  for (let level = 0; level < maxLevels; level++) {
    if (home && samePath(dir, home)) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined // `/`
    try {
      const stat = await lstat(join(dir, TENX_DIR))
      if (!stat.isSymbolicLink() && stat.isDirectory() && (uid === undefined || stat.uid === uid)) {
        return dir
      }
    } catch {
      // ENOENT / EACCES / ENOTDIR: no usable `.10x` at this level.
    }
    dir = parent
  }
  return undefined
}
