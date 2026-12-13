// Where the characters of runs waiting for an approval are on screen (command-center US-003).
// The office publishes them (only for those sessions, only when a position changes); the
// approval cards read them. A card placed on a character moves by writing its own style, so a
// walking character never re-renders React; React only hears when a session gains or loses its
// anchor (`signature`).
import type { CharacterAnchor } from './approvalModel'

export interface ApprovalAnchors {
  get: (sessionId: string) => CharacterAnchor | undefined
  /** Sessions with an anchor, sorted, joined: changes only when that set changes. */
  signature: () => string
  /** Replaces every anchor; listeners run only when something changed. */
  set: (next: ReadonlyMap<string, CharacterAnchor>) => void
  subscribe: (listener: () => void) => () => void
}

const same = (a: CharacterAnchor, b: CharacterAnchor): boolean =>
  a.x === b.x && a.top === b.top && a.bottom === b.bottom

export function createApprovalAnchors(): ApprovalAnchors {
  let anchors = new Map<string, CharacterAnchor>()
  let sig = ''
  const listeners = new Set<() => void>()
  return {
    get: (sessionId) => anchors.get(sessionId),
    signature: () => sig,
    set(next) {
      let changed = next.size !== anchors.size
      if (!changed) {
        for (const [id, anchor] of next) {
          const prev = anchors.get(id)
          if (!prev || !same(prev, anchor)) {
            changed = true
            break
          }
        }
      }
      if (!changed) return
      anchors = new Map(next)
      sig = [...anchors.keys()].sort().join('\u0000')
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/** The app's one store (the office writes, the cards read). */
export const approvalAnchors = createApprovalAnchors()
