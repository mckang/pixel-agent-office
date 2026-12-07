import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { OfficeState } from '../../shared/types'
import { attentionClock } from './clock'
import { selection } from './selection'
import {
  ORPHANED_APPROVAL_BADGE,
  sessionCounts,
  sessionRows,
  type SessionRow
} from './sessionsModel'

/** Re-render interval for the "last event" ages. */
const AGE_REFRESH_MS = 1_000

/**
 * Live session/agent tree (event-ingest US-006 AC2): per session the project, status and age of
 * the last event; per agent its type and current tool · target. Waiting approval is highlighted
 * on the session and on the blocked agents; stale sessions are dimmed. Sessions waiting for
 * approval sort first and the header (sticky) shows how many there are (US-007 M1). Text from main is
 * rendered as React text only.
 *
 * glanceability US-006: rows follow the shared attention order (waiting oldest first → active →
 * quiet) and show agent count and attention state (wait age, `stale?`, `quiet 23m`, muted). A
 * row's header is a button: it selects the session's lead character (the detail panel opens) and
 * calls `onSessionSelected` (the app closes the drawer, which covers the panel). The selected
 * session's row is highlighted wherever it was selected (office, tray, notification).
 *
 * glanceability US-007 (QA US-006 m1): a row selected elsewhere is scrolled into view (nearest
 * edge) when the selection changes while the panel is visible, or when the panel is shown.
 *
 * glanceability US-008: `hideTargets` shows `tool · hidden` for the agents' current calls.
 */
export function SessionsPanel({
  onSessionSelected,
  visible = true,
  hideTargets = false
}: {
  onSessionSelected?: () => void
  /** False while the drawer is hidden (nothing can be scrolled into view then). */
  visible?: boolean
  hideTargets?: boolean
} = {}): React.JSX.Element {
  const listRef = useRef<HTMLUListElement>(null)
  const [state, setState] = useState<OfficeState | undefined>(undefined)
  const [, setTick] = useState(0)
  const { selected } = useSyncExternalStore(selection.subscribe, selection.get)
  const clockOffset = useSyncExternalStore(attentionClock.subscribe, attentionClock.offset)

  useEffect(() => {
    let pushed = false
    const unsubscribe = window.pixelOffice.onState((next) => {
      pushed = true
      setState(next)
    })
    // A pushed snapshot is newer than whatever this request returns.
    window.pixelOffice
      .getState()
      .then((current) => {
        if (!pushed) setState(current)
      })
      .catch((error: unknown) => console.error('[pixel-office] getState failed', error))
    return unsubscribe
  }, [])

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), AGE_REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  // The office cues and the detail panel read the same clock (E2E offset included).
  void clockOffset
  const now = attentionClock.now()
  const rows = state ? sessionRows(state, Math.max(now, state.updatedAt), { hideTargets }) : []
  const selectedId = selected?.sessionId
  const hasSelectedRow = selectedId !== undefined && rows.some((row) => row.key === selectedId)
  // Only on a selection / visibility change (or the row appearing): never fights the user's own
  // scrolling on every state push.
  useEffect(() => {
    if (!visible || !hasSelectedRow || selectedId === undefined) return
    const row = Array.from(listRef.current?.children ?? []).find(
      (el) => el instanceof HTMLElement && el.dataset['sessionId'] === selectedId
    )
    row?.scrollIntoView({ block: 'nearest' })
  }, [selectedId, visible, hasSelectedRow])

  const select = (row: SessionRow): void => {
    selection.select({ sessionId: row.key, agentId: row.leadAgentId })
    onSessionSelected?.()
  }

  return (
    <section className="sessions-panel" aria-labelledby="sessions-title">
      <div className="sessions-header">
        <h2 id="sessions-title">Sessions</h2>
        {rows.length > 0 && (
          <span className="sessions-counts" data-testid="sessions-counts">
            {sessionCounts(rows)}
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="sessions-empty">
          No Claude Code sessions yet. They appear here once the hooks send events.
        </p>
      ) : (
        <ul className="sessions-list" ref={listRef}>
          {rows.map((session) => {
            const isSelected = selected?.sessionId === session.key
            return (
              <li
                key={session.key}
                className={[
                  'session',
                  `session-${session.status}`,
                  `session-attn-${session.attention}`,
                  session.stale ? 'session-stale' : '',
                  isSelected ? 'session-selected' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-session-id={session.key}
              >
                <button
                  type="button"
                  className="session-header"
                  aria-current={isSelected ? 'true' : undefined}
                  aria-label={[
                    `Select session ${session.project}`,
                    session.agentCount,
                    session.statusLabel,
                    session.attentionLabel,
                    ...(session.muted ? ['muted'] : []),
                    session.lastEvent
                  ].join(', ')}
                  onClick={() => select(session)}
                >
                  <span className="session-project">{session.project}</span>
                  <span className="session-agent-count">{session.agentCount}</span>
                  <span className="session-status">{session.statusLabel}</span>
                  <span className="session-attention">
                    {session.attentionLabel}
                    {session.muted && <span className="session-muted"> · muted</span>}
                  </span>
                  <span className="session-age">{session.lastEvent}</span>
                </button>
                <ul className="session-agents">
                  {session.agents.map((agent) => (
                    <li
                      key={agent.key}
                      className={[
                        'agent',
                        agent.isMain ? 'agent-main' : 'agent-sub',
                        agent.blocked ? 'agent-blocked' : '',
                        agent.done ? 'agent-done' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span className="agent-type">{agent.type}</span>
                      <span className="agent-activity">{agent.activity}</span>
                      {agent.badge && (
                        <span
                          className={
                            agent.badge === ORPHANED_APPROVAL_BADGE
                              ? 'agent-badge agent-badge-orphaned'
                              : 'agent-badge'
                          }
                        >
                          {agent.badge}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
