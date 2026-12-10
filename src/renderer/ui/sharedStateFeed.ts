// The renderer's one state feed over `window.pixelOffice` and the page visibility (see stateFeed.ts).
import { createStateFeed, type StateFeed } from './stateFeed'

let shared: StateFeed | undefined

/** The renderer's one state feed over `window.pixelOffice` and the page visibility. */
export function stateFeed(): StateFeed {
  shared ??= createStateFeed({
    onState: (callback) => window.pixelOffice.onState(callback),
    getState: () => window.pixelOffice.getState(),
    visible: () => document.visibilityState === 'visible',
    onVisibility: (callback) => {
      document.addEventListener('visibilitychange', callback)
      return () => document.removeEventListener('visibilitychange', callback)
    }
  })
  return shared
}
