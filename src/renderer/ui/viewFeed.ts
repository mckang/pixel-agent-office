// The office's view feed (replay US-003, ADR-012 decision 6): the replayed state while this
// window replays a recording, otherwise the live state. Only the office world reads it;
// everything attention-related (Sessions panel, status chip, approval cards, detail panel,
// hook-silence marker) keeps subscribing to the live state feed directly, so replayed state can
// never raise global attention.
// Leaving replay hands the cached live snapshot (`StateFeed.latest`) to the office at once, so
// the live office is back in the same frame (no blank, no wait for main's next push).
import type { OfficeState } from '../../shared/types'
import { replayFrameOf, type ReplaySession } from './replaySession'
import type { StateFeed } from './stateFeed'

export type ViewFrame =
  | { mode: 'live'; state: OfficeState }
  | {
      mode: 'replay'
      /** The History row handle: a new handle is a new replay (a fresh world). */
      handle: number
      state: OfficeState
      /** The replay's "now" on the recording's clock: wait ages / quiet use it. */
      now: number
    }

export interface ViewFeed {
  /** `listener` gets the current view at once (when known) and every change after. */
  subscribe: (listener: (view: ViewFrame) => void) => () => void
}

export function createViewFeed(
  live: Pick<StateFeed, 'subscribe' | 'latest'>,
  replay: Pick<ReplaySession, 'get' | 'subscribe'>
): ViewFeed {
  return {
    subscribe(listener) {
      let shown = replayFrameOf(replay.get())
      const emitReplay = (): void => {
        if (!shown) return
        listener({ mode: 'replay', handle: shown.handle, state: shown.state, now: shown.t })
      }
      const unsubscribeReplay = replay.subscribe(() => {
        const frame = replayFrameOf(replay.get())
        if (frame === shown) return
        const wasReplay = shown !== undefined
        shown = frame
        if (frame) emitReplay()
        else if (wasReplay) {
          const state = live.latest()
          if (state) listener({ mode: 'live', state })
        }
      })
      // While replaying, live snapshots are only cached by the live feed (latest()).
      const unsubscribeLive = live.subscribe((state) => {
        if (!shown) listener({ mode: 'live', state })
      })
      emitReplay()
      return () => {
        unsubscribeReplay()
        unsubscribeLive()
      }
    }
  }
}
