// The renderer's one replay session over `window.pixelOffice` (see replaySession.ts).
import { createReplaySession, type ReplaySession } from './replaySession'

let shared: ReplaySession | undefined

export function replaySession(): ReplaySession {
  shared ??= createReplaySession(window.pixelOffice, {
    set: (callback, ms) => window.setTimeout(callback, ms),
    clear: (id) => window.clearTimeout(id as number)
  })
  return shared
}
