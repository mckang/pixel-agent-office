// Which side of the office the detail panel docks to (glanceability US-007 / QA US-005 m1 for
// compact windows, integration e2e-m1 for every window): the side away from the selected
// character, so the panel never hides it. The panel is at most half the stage wide minus 1rem and
// the world is centred in the stage, so it stays inside the half of the world it docks to.
import { WORLD_WIDTH } from '../engine/layout'

export type PanelSide = 'left' | 'right'

/** Character sprites are 16 world px wide; their centre decides the half they are in. */
const CHARACTER_HALF_WIDTH = 8

/** The panel goes left when the character's centre is in the right half of the world. */
export function panelSideFor(characterX: number, worldWidth = WORLD_WIDTH): PanelSide {
  if (!Number.isFinite(characterX)) return 'right'
  return characterX + CHARACTER_HALF_WIDTH >= worldWidth / 2 ? 'left' : 'right'
}

export interface PanelSideStore {
  get: () => PanelSide
  set: (side: PanelSide) => void
  subscribe: (listener: () => void) => () => void
}

export function createPanelSideStore(): PanelSideStore {
  let side: PanelSide = 'right'
  const listeners = new Set<() => void>()
  return {
    get: () => side,
    set: (next) => {
      if (next === side) return
      side = next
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

/** Written by the office view (it knows where characters are), read by the detail panel. */
export const panelSide = createPanelSideStore()
