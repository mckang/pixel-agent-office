// Window wiring of the shared hooks status store (see hooksStatusStore.ts).
import { useSyncExternalStore } from 'react'
import type { HooksStatus } from '../../shared/types'
import { createHooksStatusStore, type HooksStatusStore } from './hooksStatusStore'

function windowTriggers(refresh: () => void): () => void {
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') refresh()
  }
  window.addEventListener('focus', refresh)
  document.addEventListener('visibilitychange', onVisible)
  // Install depends on the socket listening, so re-check on every server status change.
  const unsubscribe = window.pixelOffice.onStatus(() => refresh())
  return () => {
    window.removeEventListener('focus', refresh)
    document.removeEventListener('visibilitychange', onVisible)
    unsubscribe()
  }
}

let shared: HooksStatusStore | undefined

export function hooksStatusStore(): HooksStatusStore {
  shared ??= createHooksStatusStore({
    fetch: () => window.pixelOffice.getHooksStatus(),
    triggers: windowTriggers
  })
  return shared
}

/** The current hooks status (undefined until main first answers). */
export function useHooksStatus(): HooksStatus | undefined {
  const store = hooksStatusStore()
  return useSyncExternalStore(store.subscribe, store.get)
}
