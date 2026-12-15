// Visibility gate for replay frames (replay US-003; the ADR-006 behaviour of live pushes, with
// its own state). Electron-free: ipc.ts feeds each window's real visibility in (the same
// reconciler input as the live gate) and adapts the sends.
//
// A frame for a visible window is sent at once; for a hidden or minimised one only the latest is
// held and sent when it shows again. The end notice is always sent (and drops a held frame).
// This never touches the live push gate or its event buffer.
import { IPC_CHANNELS, type ReplayEndReason, type ReplayStatePush } from '../../shared/types'

export interface ReplayPushTarget {
  /** False for a destroyed page or one that is not the app's own. */
  trusted: () => boolean
  send: (channel: string, payload: unknown) => void
}

export interface ReplayPushGate<C> {
  /** A window's page appeared; `visible` is its state right now. */
  add: (owner: C, target: ReplayPushTarget, visible: boolean) => void
  /** Real visibility of the window (repeats are ignored); on show the held frame goes out. */
  setVisible: (owner: C, visible: boolean) => void
  /** The window is gone. */
  remove: (owner: C) => void
  state: (owner: C, push: ReplayStatePush) => void
  ended: (owner: C, reason: ReplayEndReason) => void
  /** Frames held for hidden windows (tests). */
  held: () => number
}

interface Entry {
  target: ReplayPushTarget
  visible: boolean
  held?: ReplayStatePush
}

export function createReplayPushGate<C>(): ReplayPushGate<C> {
  const entries = new Map<C, Entry>()
  const send = (entry: Entry, channel: string, payload: unknown): void => {
    if (entry.target.trusted()) entry.target.send(channel, payload)
  }
  return {
    add(owner, target, visible) {
      entries.set(owner, { target, visible })
    },
    setVisible(owner, visible) {
      const entry = entries.get(owner)
      if (!entry || entry.visible === visible) return
      entry.visible = visible
      if (!visible || !entry.held) return
      const held = entry.held
      entry.held = undefined
      send(entry, IPC_CHANNELS.replayState, held)
    },
    remove(owner) {
      entries.delete(owner)
    },
    state(owner, push) {
      const entry = entries.get(owner)
      if (!entry) return
      if (entry.visible) send(entry, IPC_CHANNELS.replayState, push)
      else entry.held = push
    },
    ended(owner, reason) {
      const entry = entries.get(owner)
      if (!entry) return
      entry.held = undefined
      send(entry, IPC_CHANNELS.replayEnded, { reason })
    },
    held: () => {
      let count = 0
      for (const entry of entries.values()) if (entry.held) count++
      return count
    }
  }
}
