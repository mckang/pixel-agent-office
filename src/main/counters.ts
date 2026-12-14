// In-memory ingest counters per listener (event-ingest US-007 AC2, SRE G5). Electron-free.
// Shown in the debug view over a trusted IPC channel; never served on the unauthenticated
// `/health` (it would tell any local process how much Claude Code traffic there is).
import type { IngestStats, TransportCounters } from '../shared/types'
import { PERMISSION_PATH } from './runs/settings'

export type Transport = 'tcp' | 'socket'

/** One finished HTTP response of the event server. */
export interface ResponseInfo {
  transport: Transport
  /** Request path without query. */
  path: string
  status: number
}

export interface IngestCounters {
  /**
   * Counts one response: 202 → accepted, `/health` 200 and every `/runs/permission` response →
   * ignored, anything else → rejected.
   */
  record: (info: ResponseInfo) => void
  /** A plain copy (safe to send over IPC). */
  snapshot: () => IngestStats
}

const ACCEPTED_STATUS = 202
const HEALTH_PATH = '/health'

export function createIngestCounters(options: { now?: () => number } = {}): IngestCounters {
  const now = options.now ?? Date.now
  const counters: Record<
    Transport,
    { accepted: number; rejected: Map<number, number>; lastEventAt: number }
  > = {
    tcp: { accepted: 0, rejected: new Map(), lastEventAt: 0 },
    socket: { accepted: 0, rejected: new Map(), lastEventAt: 0 }
  }

  function record({ transport, path, status }: ResponseInfo): void {
    const entry = counters[transport]
    if (!entry) return
    // Approvals of app-started runs are not ingest traffic (SRE CC-SRE-1): an answered approval
    // is a 200 and its refusals are logged by main (`permission request refused`).
    if (path === PERMISSION_PATH) return
    if (status === ACCEPTED_STATUS) {
      entry.accepted++
      entry.lastEventAt = now()
      return
    }
    // Health probes are not ingest traffic.
    if (path === HEALTH_PATH && status === 200) return
    entry.rejected.set(status, (entry.rejected.get(status) ?? 0) + 1)
  }

  function copy(transport: Transport): TransportCounters {
    const entry = counters[transport]
    return {
      accepted: entry.accepted,
      rejected: Object.fromEntries(
        [...entry.rejected].sort(([a], [b]) => a - b).map(([code, count]) => [String(code), count])
      ),
      lastEventAt: entry.lastEventAt
    }
  }

  return { record, snapshot: () => ({ socket: copy('socket'), tcp: copy('tcp') }) }
}
