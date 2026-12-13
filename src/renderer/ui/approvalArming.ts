// Per-card arming (command-center US-003, sec CC-US003-L2/L3/L4). A card stays unarmed until
// APPROVAL_ARM_DELAY_MS after the later of its own mount and the last time its OWN on-screen
// rect changed (approvalModel.armsAt). A card sliding under the cursor (another card answered
// above it, a run row growing, an office re-layout, a scroll) cannot take the second click of a
// double click, while cards elsewhere coming and going leave a card that did not move armed
// (one run's churn never keeps another run's card disarmed).
import { armsAt } from './approvalModel'

export interface CardChanges {
  /** Monotonic ms (performance.now) of the last change; -Infinity before any. */
  last: () => number
  /** A change now: listeners are told, `last` never goes back. */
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

/** A card's on-screen box (viewport coordinates, as getBoundingClientRect gives it). */
export interface CardRect {
  left: number
  top: number
  width: number
  height: number
}

/** Sub-pixel noise is not a move. */
const RECT_EPSILON = 0.5

export const sameRect = (a: CardRect | undefined, b: CardRect | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  Math.abs(a.left - b.left) < RECT_EPSILON &&
  Math.abs(a.top - b.top) < RECT_EPSILON &&
  Math.abs(a.width - b.width) < RECT_EPSILON &&
  Math.abs(a.height - b.height) < RECT_EPSILON

/** One card's arm state: where it was when it last (re)started arming, and since when. */
export interface CardArm {
  /** The card is on screen at `rect` from now: it arms APPROVAL_ARM_DELAY_MS later. */
  mount: (rect: CardRect) => void
  /** The card's live rect; true when it moved since last seen (it re-arms from now). */
  observe: (rect: CardRect) => boolean
  /** When it may answer (Infinity before mount). */
  armsAt: () => number
  /**
   * May it answer now, at its live `rect`? A rect that differs from the stored one (a move no
   * observer has reported yet) re-arms the card and refuses.
   */
  mayAnswer: (rect: CardRect) => boolean
}

export function createCardArm(clock: () => number = () => performance.now()): CardArm {
  let mountedAt = Number.POSITIVE_INFINITY
  let at: CardRect | undefined
  const changes = createCardChanges(clock)
  const observe = (rect: CardRect): boolean => {
    if (at === undefined || sameRect(at, rect)) return false
    at = { ...rect }
    changes.note()
    return true
  }
  return {
    mount(rect) {
      mountedAt = clock()
      at = { ...rect }
    },
    observe,
    armsAt: () => armsAt(mountedAt, changes.last()),
    mayAnswer(rect) {
      if (observe(rect)) return false
      return clock() >= armsAt(mountedAt, changes.last())
    }
  }
}

/** "Layout may have changed": every mounted card re-reads its own rect. */
export interface LayoutPokes {
  /** Coalesced: listeners run once, after the current task's synchronous work (the commit). */
  poke: () => void
  subscribe: (listener: () => void) => () => void
}

export function createLayoutPokes(
  defer: (run: () => void) => void = (run) => queueMicrotask(run)
): LayoutPokes {
  const listeners = new Set<() => void>()
  let queued = false
  const flush = (): void => {
    queued = false
    for (const listener of [...listeners]) listener()
  }
  return {
    poke() {
      // No card, no work (the idle office measures nothing).
      if (queued || listeners.size === 0) return
      queued = true
      defer(flush)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/**
 * The app's one poke channel: cards poke on every commit of their own (mount, update, removal),
 * the office cards after each placement, the Command panel on every commit. Deferred to a
 * microtask so a removal is measured after React has taken its node out of the DOM.
 */
export const cardLayout = createLayoutPokes()
