// React hooks over the replay session store (replay US-003).
import { useSyncExternalStore } from 'react'
import { barShown, type ReplayStatus } from './replaySession'
import { replaySession } from './sharedReplaySession'

/** The replay status (re-renders on every change, frames included: ≤ 10/s while replaying). */
export function useReplayStatus(): ReplayStatus {
  const session = replaySession()
  return useSyncExternalStore(session.subscribe, session.get)
}

/** Whether the replay bar is shown (re-renders only when that changes). */
export function useReplayBarShown(): boolean {
  const session = replaySession()
  return useSyncExternalStore(session.subscribe, () => barShown(session.get()))
}
