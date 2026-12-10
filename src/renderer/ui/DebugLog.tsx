import { useEffect, useRef, useState } from 'react'
import type { IngestStats } from '../../shared/types'
import { holdRow, prependRow, prependRows, toRow, type DebugLogRow } from './debugLogModel'
import { eventFeed } from './sharedFeed'
import { INGEST_TRANSPORTS, transportStatsText } from './ingestStatsModel'

/** How often the ingest counters are re-read (they live in main; US-007 AC2). */
const STATS_REFRESH_MS = 1_000

/**
 * Received (validated) events, newest first: time, event name, project, agent, tool · target.
 * Event text is still untrusted: it is rendered as React text only (never as HTML). Events of
 * kind 'unknown' get the `debug-log-row-unknown` class, which marks the name with "? ".
 * Collapsible (US-006 AC4), expanded by default; rows keep arriving while it is collapsed.
 * The header line shows the ingest counters per listener (US-007 AC2).
 * glanceability US-008: `hideTargets` shows `tool · hidden` (rows already shown included).
 */
export function DebugLog({
  hideTargets = false
}: { hideTargets?: boolean } = {}): React.JSX.Element {
  const [rows, setRows] = useState<DebugLogRow[]>([])
  // Survives StrictMode's effect re-run, so row keys stay unique.
  const nextId = useRef(0)
  const [expanded, setExpanded] = useState(true)
  const [stats, setStats] = useState<{ stats: IngestStats; at: number } | undefined>(undefined)

  useEffect(() => {
    // While the window is hidden rows are only held (no React update per event: the demo's
    // event rate cost ~3–4 % renderer CPU hidden) and added in one update on show (office-life
    // US-001 AC4).
    let held: DebugLogRow[] = []
    const visible = (): boolean => document.visibilityState === 'visible'
    const flush = (): void => {
      if (!visible() || held.length === 0) return
      const added = held
      held = []
      setRows((current) => prependRows(current, added))
    }
    // The shared feed replays what it has seen (main's replay included). A re-subscription
    // (StrictMode) starts from empty rows, so the replay is not added twice.
    const unsubscribe = eventFeed().subscribe(
      (event) => {
        const row = toRow(event, nextId.current++)
        if (!visible()) {
          held = holdRow(held, row)
        } else if (held.length > 0) {
          // Shown, but before the visibilitychange listener ran: keep the order.
          held = holdRow(held, row)
          flush()
        } else {
          setRows((current) => prependRow(current, row))
        }
      },
      { replay: true }
    )
    document.addEventListener('visibilitychange', flush)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', flush)
      held = []
      setRows([])
    }
  }, [])

  useEffect(() => {
    let active = true
    const refresh = (): void => {
      window.pixelOffice
        .getIngestStats()
        .then((next) => {
          if (active) setStats({ stats: next, at: Date.now() })
        })
        .catch((error: unknown) => console.error('[pixel-office] getIngestStats failed', error))
    }
    refresh()
    const timer = setInterval(refresh, STATS_REFRESH_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  return (
    <section
      className={expanded ? 'debug-log' : 'debug-log debug-log-collapsed'}
      aria-labelledby="debug-log-title"
    >
      <div className="debug-log-header">
        <h2 id="debug-log-title">Debug event log</h2>
        <button
          type="button"
          className="debug-log-toggle"
          aria-expanded={expanded}
          aria-controls="debug-log-body"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? 'Hide' : 'Show'}
        </button>
      </div>
      <p className="ingest-stats" data-testid="ingest-stats">
        {stats
          ? INGEST_TRANSPORTS.map((transport) => (
              <span key={transport} className="ingest-stats-transport" data-transport={transport}>
                {transportStatsText(transport, stats.stats[transport], stats.at)}
              </span>
            ))
          : 'ingest: …'}
      </p>
      <div id="debug-log-body" className="debug-log-body" hidden={!expanded}>
        {rows.length === 0 ? (
          <p className="debug-log-empty">No events yet.</p>
        ) : (
          <ol className="debug-log-rows">
            {rows.map((row) => (
              <li
                key={row.id}
                className={row.unknown ? 'debug-log-row debug-log-row-unknown' : 'debug-log-row'}
              >
                <time className="debug-log-time">{row.time}</time>
                <span
                  className="debug-log-name"
                  title={row.unknown ? 'Unknown event type' : undefined}
                >
                  {row.name}
                </span>
                <span className="debug-log-project">{row.project}</span>
                <span className="debug-log-agent">{row.agent}</span>
                <code className="debug-log-detail">
                  {hideTargets ? row.hiddenDetail : row.detail}
                </code>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  )
}
