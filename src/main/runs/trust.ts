// Folders the user trusted for app runs (command-center ADR-011 decision 2). `claude -p` skips
// Claude Code's workspace trust dialog, so the first run in a folder asks the user once in the
// app; the answer is remembered by real path plus the device and inode the folder had then. A
// folder whose dev/ino changed (replaced) or whose owner changed is no longer trusted and its
// entry is dropped. Main-only: the renderer never sees a path. Claude Code's own trust store
// (`~/.claude.json`) is deliberately not read. Electron-free; storage is injected (main prefs).
import type { TrustedFolder } from '../prefs'
import { TRUSTED_FOLDERS_MAX } from '../prefs'

/** A folder as it is now: real path plus its device and inode. */
export interface FolderIdentity {
  path: string
  dev: number
  ino: number
}

export interface TrustStore {
  /** True when `folder` was trusted with the same dev/ino; a stale entry for its path is dropped. */
  isTrusted: (folder: FolderIdentity) => boolean
  /** Remembers `folder` (newest last; the oldest beyond TRUSTED_FOLDERS_MAX are dropped). */
  trust: (folder: FolderIdentity) => void
  /** Drops any entry for `path` (e.g. its owner changed). */
  forget: (path: string) => void
  /** Copies of the stored entries (oldest first), for pruning (QA EPIC I1). */
  list: () => FolderIdentity[]
  /**
   * Drops exactly these entries (same path, dev and ino). Filters what is stored now, so a
   * folder trusted meanwhile is kept.
   */
  drop: (stale: readonly FolderIdentity[]) => void
}

export interface TrustStorage {
  load: () => readonly TrustedFolder[] | undefined
  save: (entries: TrustedFolder[]) => void
}

/** macOS volumes are usually case-insensitive: compare the safe way. */
const fold = (path: string): string => (process.platform === 'darwin' ? path.toLowerCase() : path)

export function createTrustStore(storage: TrustStorage, max = TRUSTED_FOLDERS_MAX): TrustStore {
  const entries = (): TrustedFolder[] => [...(storage.load() ?? [])]
  const without = (list: TrustedFolder[], path: string): TrustedFolder[] =>
    list.filter((entry) => fold(entry.path) !== fold(path))

  return {
    isTrusted(folder) {
      const list = entries()
      const match = list.filter((entry) => fold(entry.path) === fold(folder.path))
      if (match.length === 0) return false
      if (match.some((entry) => entry.dev === folder.dev && entry.ino === folder.ino)) return true
      // The folder at this path was replaced since it was trusted: forget the old one.
      storage.save(without(list, folder.path))
      return false
    },
    trust(folder) {
      const next = [
        ...without(entries(), folder.path),
        { path: folder.path, dev: folder.dev, ino: folder.ino }
      ]
      storage.save(next.slice(-max))
    },
    forget(path) {
      const list = entries()
      const next = without(list, path)
      if (next.length !== list.length) storage.save(next)
    },
    list: () => entries().map((entry) => ({ path: entry.path, dev: entry.dev, ino: entry.ino })),
    drop(stale) {
      if (stale.length === 0) return
      const list = entries()
      const next = list.filter(
        (entry) =>
          !stale.some(
            (gone) => gone.path === entry.path && gone.dev === entry.dev && gone.ino === entry.ino
          )
      )
      if (next.length !== list.length) storage.save(next)
    }
  }
}
