// Pure text for the ingest counters line in the debug view (event-ingest US-007 AC2, SRE G5).
import type { IngestStats, TransportCounters } from '../../shared/types'
import { formatAge } from './sessionsModel'

export type IngestTransport = keyof IngestStats

/** Order of the transports in the line: the hooks' socket first. */
export const INGEST_TRANSPORTS: readonly IngestTransport[] = ['socket', 'tcp']

/** "401×2, 413×1" (codes ascending), or "none". */
export function rejectedText(rejected: TransportCounters['rejected']): string {
  const parts = Object.entries(rejected)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([code, count]) => `${code}×${count}`)
  return parts.length > 0 ? parts.join(', ') : 'none'
}

/** "socket: 12 accepted · rejected 401×2 · last 3s ago" (last "never" before the first event). */
export function transportStatsText(
  transport: IngestTransport,
  counters: TransportCounters,
  now: number
): string {
  const last = counters.lastEventAt > 0 ? formatAge(counters.lastEventAt, now) : 'never'
  return `${transport}: ${counters.accepted} accepted · rejected ${rejectedText(counters.rejected)} · last ${last}`
}
