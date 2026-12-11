// Connects the ingest path and the state store to the 10x registry and board service
// (tenx-board US-001, ADR-008 decision 1). Electron-free so the prune rules are unit-tested.
import type { IngestEvent, OfficeState } from '../../shared/types'
import type { SessionCwdRegistry } from './registry'
import type { TenxBoardService } from './service'

export interface TenxWiringOptions {
  registry: Pick<SessionCwdRegistry, 'note' | 'prune'>
  service: Pick<TenxBoardService, 'refreshNow'>
  /** The state store's (coalesced) change notifications. */
  subscribe: (listener: (state: Pick<OfficeState, 'sessions'>) => void) => unknown
}

/**
 * Prunes the registry from the store's live session keys (SessionEnd, cap eviction and tick
 * expiry alike) and returns the `onCwd` callback for the server and the demo. Both refresh the
 * board when the project set changed.
 */
export function wireTenxRegistry({
  registry,
  service,
  subscribe
}: TenxWiringOptions): (event: IngestEvent, cwd: string) => void {
  subscribe((state) => {
    if (registry.prune(Object.keys(state.sessions))) void service.refreshNow()
  })
  return (event, cwd) => {
    // A SessionEnd must not re-add the session the store is about to drop, and an event the
    // reducer ignores (kind 'unknown') creates no session, so no store notification would ever
    // prune its cwd (security TX-US001-L1). Called before the event reaches the bus, so the
    // store's next notification already holds the session.
    if (event.kind === 'SessionEnd' || event.kind === 'unknown') return
    if (registry.note(event.sessionId, cwd)) void service.refreshNow()
  }
}
