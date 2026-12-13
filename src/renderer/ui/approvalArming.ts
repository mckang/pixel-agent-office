// When an approval card last went away or moved, renderer-wide (command-center US-003, sec
// CC-US003-L2). Every card stays unarmed until APPROVAL_ARM_DELAY_MS after the later of its own
// mount and this moment (approvalModel.armsAt), so a card sliding under the cursor when another
// one is answered cannot take the second click of a double click.

export interface CardChanges {
  /** Monotonic ms (performance.now) of the last change; -Infinity before any. */
  last: () => number
  /** A card went away or was placed somewhere else: every card re-arms from now. */
  note: (now?: number) => void
  subscribe: (listener: () => void) => () => void
}

export function createCardChanges(clock: () => number = () => performance.now()): CardChanges {
  let lastAt = Number.NEGATIVE_INFINITY
  const listeners = new Set<() => void>()
  return {
    last: () => lastAt,
    note(now = clock()) {
      lastAt = Math.max(lastAt, now)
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

/** The app's one record (office and panel cards share it). */
export const cardChanges = createCardChanges()
