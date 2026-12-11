// Main-only map session → cwd (ADR-008 decision 1). It lists the unique cwds of live sessions,
// ordered by first-seen (normalised strings, no realpath, so no symlink is followed); the board
// service maps each cwd to its project root (ADR-009). Entries leave through `prune` with the store's live session keys,
// which covers SessionEnd, cap eviction and tick expiry alike. Pure and Electron-free.

/** Hard bound on remembered sessions (the store prunes far earlier; this guards a flood). */
export const REGISTRY_MAX_SESSIONS = 256

export interface ProjectRef {
  cwd: string
  /** Order of first appearance (monotonic; a project that left and came back is new). */
  firstSeen: number
  sessionIds: string[]
}

export interface SessionCwdRegistry {
  /** Remembers the session's cwd; true when the project set changed. */
  note: (sessionId: string, cwd: string) => boolean
  /** Forgets every session not in `live`; true when the project set changed. */
  prune: (live: Iterable<string>) => boolean
  /** Unique cwds of the remembered sessions, oldest first. */
  projects: () => ProjectRef[]
  /** Number of remembered sessions (tests). */
  size: () => number
}

export function createSessionCwdRegistry(): SessionCwdRegistry {
  const sessions = new Map<string, string>()
  /** cwd → first-seen counter; kept in step with `sessions`. */
  const seen = new Map<string, number>()
  let counter = 0

  const refCount = (cwd: string): number => {
    let n = 0
    for (const value of sessions.values()) if (value === cwd) n++
    return n
  }

  /** Drops `cwd` from `seen` when no session uses it any more; true when it was dropped. */
  const release = (cwd: string): boolean => {
    if (refCount(cwd) > 0) return false
    return seen.delete(cwd)
  }

  return {
    note(sessionId, cwd) {
      const previous = sessions.get(sessionId)
      if (previous === cwd) return false
      let changed = false
      if (previous === undefined && sessions.size >= REGISTRY_MAX_SESSIONS) {
        // Forget the oldest session (Map keeps insertion order).
        const oldest = sessions.keys().next().value as string
        const oldCwd = sessions.get(oldest)!
        sessions.delete(oldest)
        changed = release(oldCwd)
      }
      sessions.set(sessionId, cwd)
      if (previous !== undefined && release(previous)) changed = true
      if (!seen.has(cwd)) {
        seen.set(cwd, ++counter)
        changed = true
      }
      return changed
    },
    prune(live) {
      const keep = new Set(live)
      let changed = false
      for (const [sessionId, cwd] of [...sessions]) {
        if (keep.has(sessionId)) continue
        sessions.delete(sessionId)
        if (release(cwd)) changed = true
      }
      return changed
    },
    projects() {
      const byCwd = new Map<string, string[]>()
      for (const [sessionId, cwd] of sessions) {
        const list = byCwd.get(cwd)
        if (list) list.push(sessionId)
        else byCwd.set(cwd, [sessionId])
      }
      return [...seen]
        .sort((a, b) => a[1] - b[1])
        .map(([cwd, firstSeen]) => ({ cwd, firstSeen, sessionIds: byCwd.get(cwd) ?? [] }))
    },
    size: () => sessions.size
  }
}
