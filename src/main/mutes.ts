// Runtime per-session notification mutes (ADR-004 §3/§4): never persisted. Set over
// `session:mute` (US-003); read and cleared on SessionEnd by notifications (US-004).
import { LIMITS } from './ingest/schema'

/** At most this many sessions are muted at once; the oldest mute is dropped beyond it. */
export const MAX_MUTED_SESSIONS = 256

export interface MuteStore {
  /** Mutes or unmutes `sessionId`; throws `TypeError` for a bad id or flag. Returns the flag. */
  set: (sessionId: unknown, muted: unknown) => boolean
  isMuted: (sessionId: string) => boolean
  /** Forgets a session (e.g. on SessionEnd). */
  clear: (sessionId: string) => void
  size: () => number
  /** Called after a session's mute flag changed (tray and snapshot refresh); returns unsubscribe. */
  onChange: (listener: () => void) => () => void
}

/** A session id as the ingest schema produces it: a non-empty string of ≤ 128 UTF-16 units. */
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= LIMITS.id
}

export function createMuteStore(max = MAX_MUTED_SESSIONS): MuteStore {
  // Insertion-ordered: the first entry is the oldest mute.
  const muted = new Set<string>()
  const listeners = new Set<() => void>()
  const changed = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A failing listener must not break muting or the other listeners.
      }
    }
  }
  return {
    set: (sessionId, flag) => {
      if (!isSessionId(sessionId)) throw new TypeError('invalid session id')
      if (typeof flag !== 'boolean') throw new TypeError('muted must be a boolean')
      const was = muted.has(sessionId)
      muted.delete(sessionId)
      if (flag) {
        muted.add(sessionId)
        if (muted.size > max) muted.delete(muted.values().next().value as string)
      }
      if (was !== flag) changed()
      return flag
    },
    isMuted: (sessionId) => muted.has(sessionId),
    clear: (sessionId) => {
      if (muted.delete(sessionId)) changed()
    },
    size: () => muted.size,
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
