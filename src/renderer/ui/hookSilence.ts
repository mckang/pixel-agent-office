// Window wiring of the shared hook-silence store (see hookSilenceStore.ts).
import { useSyncExternalStore } from 'react'
import { attentionClock } from './clock'
import { createHookSilence, type HookSilenceStore } from './hookSilenceStore'
import { hooksStatusStore } from './hooksStatus'
import { eventFeed } from './sharedFeed'
import { stateFeed } from './sharedStateFeed'

let shared: HookSilenceStore | undefined

export function hookSilenceStore(): HookSilenceStore {
  shared ??= createHookSilence({
    hooks: hooksStatusStore(),
    getState: () => window.pixelOffice.getState(),
    onState: (callback) => stateFeed().subscribe(callback),
    getStats: () => window.pixelOffice.getIngestStats(),
    onEvent: (callback) => eventFeed().subscribe(callback),
    clock: attentionClock
  })
  return shared
}

/** The hook-silence marker text ('' when not shown). */
export function useHookSilence(): string {
  const store = hookSilenceStore()
  return useSyncExternalStore(store.subscribe, store.get)
}
