import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { OfficeState } from '../../shared/types'
import { BoardDetail } from './BoardDetail'
import { attentionClock } from './clock'
import { detailModel, endedModel, ENDED_CLOSE_MS, type DetailModel } from './detailModel'
import { eventFeed } from './sharedFeed'
import { recentTools } from './recentTools'
import { panelSide } from './panelSide'
import {
  agentSelection,
  isBoardSelection,
  selection,
  type AgentSelection,
  type Selection
} from './selection'
import { stateFeed } from './sharedStateFeed'

/** Re-render interval for the ages while the panel is open. */
const TICK_MS = 1_000

const sameSelection = (a: Selection | null, b: { sessionId: string; agentId: string }): boolean => {
  const agent = agentSelection(a)
  return !!agent && agent.sessionId === b.sessionId && agent.agentId === b.agentId
}

/**
 * The detail panel of the selection: the 10x board's (tenx-board US-003, `BoardDetail`) or the
 * selected character's (`AgentDetail`). Same place, same close rules (Esc / close button).
 */
export function DetailPanel({
  hideTargets = false,
  compact = false
}: {
  hideTargets?: boolean
  compact?: boolean
}): React.JSX.Element | null {
  const { selected } = useSyncExternalStore(selection.subscribe, selection.get)
  const side = useSyncExternalStore(panelSide.subscribe, panelSide.get)
  if (isBoardSelection(selected)) return <BoardDetail compact={compact} side={side} />
  return <AgentDetail hideTargets={hideTargets} compact={compact} />
}

/**
 * Detail panel of the selected character (glanceability US-005): over the office, docked on the
 * side away from the selected character (`panelSide`; compact since US-007, every window since
 * integration e2e-m1) so it never hides it; on the right it stays below the drawer toggle, so it
 * never blocks it. React text only. Shows project, agent type,
 * current tool + target, recent tools (≤ 16, newest first), running duration, approval state
 * with its exact age and quiet state; updates live from the state push, the event feed and a
 * 1 s tick while open (DOM only: the office loop is not woken). An agent that leaves is shown
 * as `ended` and the panel closes after 5 s. `hideTargets` (US-008) replaces every target with
 * `hidden`.
 */
function AgentDetail({
  hideTargets = false,
  compact = false
}: {
  hideTargets?: boolean
  /** Compact window (US-007): a narrower panel with a smaller font. */
  compact?: boolean
}): React.JSX.Element | null {
  const selected: AgentSelection | null = agentSelection(
    useSyncExternalStore(selection.subscribe, selection.get).selected
  )
  const side = useSyncExternalStore(panelSide.subscribe, panelSide.get)
  const store = recentTools(eventFeed)
  useSyncExternalStore(store.subscribe, store.version)
  const clockOffset = useSyncExternalStore(attentionClock.subscribe, attentionClock.offset)
  const [state, setState] = useState<OfficeState | undefined>(undefined)
  const [, setTick] = useState(0)
  /**
   * The latest model while the agent existed (kept for `ended`), with targets and with targets
   * hidden (so turning `hideTargets` on during `ended` shows no target); JSON for comparison.
   */
  const [last, setLast] = useState<
    { model: DetailModel; hidden: DetailModel; json: string } | undefined
  >(undefined)

  // Snapshots from the shared feed: none while the window is hidden, the latest on show.
  useEffect(() => stateFeed().subscribe(setState), [])

  useEffect(() => {
    if (!selected) return undefined
    const timer = setInterval(() => setTick((n) => n + 1), TICK_MS)
    return () => clearInterval(timer)
  }, [selected])

  const now = attentionClock.now()
  void clockOffset
  let model: DetailModel | undefined
  if (selected && state) {
    const recent = store.get(selected.sessionId, selected.agentId)
    const full = detailModel(state, selected, now, recent)
    if (full) {
      const hidden = detailModel(state, selected, now, recent, { hideTargets: true }) ?? full
      model = hideTargets ? hidden : full
      const json = JSON.stringify(full)
      // Adjusting state while rendering (guarded, so it settles after one extra render).
      if (json !== last?.json) setLast({ model: full, hidden, json })
    } else if (last && sameSelection(selected, last.model)) {
      model = endedModel(hideTargets ? last.hidden : last.model)
    }
  }
  const ended = model?.status === 'ended'
  const missing = !!selected && !!state && !model

  useEffect(() => {
    // Selected something that is not (or no longer) in the state and never shown: drop it.
    if (missing) selection.clear()
  }, [missing])

  useEffect(() => {
    if (!ended || !selected) return undefined
    const closing = selected
    const timer = setTimeout(() => {
      if (sameSelection(selection.get().selected, closing)) selection.clear()
    }, ENDED_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [ended, selected])

  const close = useCallback(() => selection.clear(), [])
  const muted = model?.muted === true
  // Main answers with a state push carrying the new `muted` flag (US-004 AC3).
  const toggleMute = (): void => {
    if (!model) return
    window.pixelOffice
      .muteSession(model.sessionId, !muted)
      .catch((error: unknown) => console.error('[pixel-office] muteSession failed', error))
  }

  if (!model) return null
  return (
    <aside
      className={[
        'detail-panel',
        `detail-${model.status}`,
        `detail-panel-${side}`,
        ...(compact ? ['detail-panel-compact'] : [])
      ].join(' ')}
      aria-label="Agent details"
      data-testid="detail-panel"
      data-session-id={model.sessionId}
      data-agent-id={model.agentId}
      data-status={model.status}
    >
      <header className="detail-header">
        <h2 className="detail-project" data-field="project">
          {model.project}
        </h2>
        <button
          type="button"
          className="detail-close"
          aria-label="Close details"
          title="Close (Esc)"
          onClick={close}
        >
          ×
        </button>
      </header>
      <dl className="detail-fields">
        <dt>Agent</dt>
        <dd data-field="agent">{model.agentType}</dd>
        <dt>Status</dt>
        <dd data-field="status">{model.status}</dd>
        <dt>Tool</dt>
        <dd data-field="current">
          {model.current}
          {model.currentFor !== undefined && (
            <span className="detail-dim"> ({model.currentFor})</span>
          )}
        </dd>
        <dt>Running</dt>
        <dd data-field="running">{model.running}</dd>
        <dt>Approval</dt>
        <dd data-field="approval" className={model.blocked ? 'detail-blocked' : undefined}>
          {model.approval}
        </dd>
        <dt>Activity</dt>
        <dd data-field="quiet">{model.quiet}</dd>
      </dl>
      {!ended && (
        <button
          type="button"
          className="detail-mute"
          data-field="mute"
          aria-pressed={muted}
          title="Approval notifications of this session, until it ends"
          onClick={toggleMute}
        >
          {muted ? 'Unmute notifications' : 'Mute notifications'}
        </button>
      )}
      <h3 className="detail-recent-title">Recent tools</h3>
      {model.recent.length === 0 ? (
        <p className="detail-empty">None seen yet.</p>
      ) : (
        <ol className="detail-recent" data-field="recent">
          {model.recent.map((row) => (
            <li key={row.key}>
              <span className="detail-recent-tool">{row.text}</span>
              <span className="detail-dim"> {row.ago}</span>
            </li>
          ))}
        </ol>
      )}
    </aside>
  )
}
