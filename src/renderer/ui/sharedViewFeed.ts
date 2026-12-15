// The renderer's one view feed: the live state feed + this window's replay session (viewFeed.ts).
import { replaySession } from './sharedReplaySession'
import { stateFeed } from './sharedStateFeed'
import { createViewFeed, type ViewFeed } from './viewFeed'

let shared: ViewFeed | undefined

export function viewFeed(): ViewFeed {
  shared ??= createViewFeed(stateFeed(), replaySession())
  return shared
}
