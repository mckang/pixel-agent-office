// Whether the Command panel (inside the drawer) is shown (command-center INT-4, real-CLI M1).
// The app writes it when the drawer opens or closes; the office's approval cards and the run
// rows both read it (with `cardPlace`), so a card is in exactly one place and moving it is a
// remount (which re-arms it).

export interface FlagStore {
  get: () => boolean
  /** Listeners run only when the value changes. */
  set: (value: boolean) => void
  subscribe: (listener: () => void) => () => void
}

export function createFlagStore(initial = false): FlagStore {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next) {
      if (next === value) return
      value = next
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

/** The app's one flag: true while the drawer (and so the Command panel) is open. */
export const commandPanelShown = createFlagStore(false)
