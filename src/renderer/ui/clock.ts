// Wall clock of the attention cues (glanceability US-002/US-005). The office and the detail
// panel read the same clock, so a wait age or `quiet 23m` never disagrees between them. The
// offset is 0 except in E2E (scene probe gate: `pixelOfficeSetClockOffset`).

type Listener = () => void

export interface Clock {
  /** ms since the epoch, plus the test offset. */
  now: () => number
  offset: () => number
  /** Ignores non-finite values; notifies subscribers when the offset changes. */
  setOffset: (ms: number) => void
  subscribe: (listener: Listener) => () => void
}

export function createClock(base: () => number = Date.now): Clock {
  let offsetMs = 0
  const listeners = new Set<Listener>()
  return {
    now: () => base() + offsetMs,
    offset: () => offsetMs,
    setOffset: (ms) => {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms === offsetMs) return
      offsetMs = ms
      for (const listener of [...listeners]) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/** The renderer's one attention clock. */
export const attentionClock = createClock()
