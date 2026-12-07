// The renderer's one event feed over `window.pixelOffice.onEvent` (see eventFeed.ts).
import { createEventFeed, type EventFeed } from './eventFeed'

let shared: EventFeed | undefined

export function eventFeed(): EventFeed {
  shared ??= createEventFeed((callback) => window.pixelOffice.onEvent(callback))
  return shared
}
