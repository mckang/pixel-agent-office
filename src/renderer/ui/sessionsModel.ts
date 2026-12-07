// Pure helpers for the Sessions panel (event-ingest US-006 AC2; no DOM, no React) so they can be
// unit-tested. Every string comes from main's sanitized state and is rendered as React text.
// Order and attention labels come from the shared attention model (glanceability US-006).
import {
  attentionOf,
  formatAge as formatAttentionAge,
  sessionOrder,
  type SessionAttention
} from '../../shared/attention'
import {
  currentActivity,
  MAIN_AGENT_ID,
  type AgentState,
  type OfficeState,
  type SessionState
} from '../../shared/types'
import { EMPTY_CELL, HIDDEN_TARGET } from './debugLogModel'

export type SessionStatusKind = 'working' | 'approval' | 'input' | 'idle' | 'stale'

export interface AgentRow {
  /** Agent id; React key. */
  key: string
  /** 'main' or the subagent's type. */
  type: string
  isMain: boolean
  /** "tool · target" of the current call (+N when more run in parallel), "done", or "—". */
  activity: string
  /** In the session's pending approval scope (highlighted). */
  blocked: boolean
  /**
   * Badge of a blocked agent: "needs approval", or "approval pending (agent gone)" when every
   * agent the prompt named was removed and the wait is only shown on main (orphaned, US-007 M3).
   */
  badge?: string
  done: boolean
}

/** The session's attention group (glanceability US-006 AC1): the list is ordered by it. */
export type SessionAttentionKind = 'waiting' | 'active' | 'quiet'

export interface SessionRow {
  /** Session id; React key. */
  key: string
  project: string
  status: SessionStatusKind
  /**
   * "working", "waiting approval", "waiting input", "idle" or "stale"; a quiet session that was
   * last working reads "was working" (it is not working now: no events for 15 min).
   */
  statusLabel: string
  /** No events for 30 min (dimmed); a waiting session keeps its waiting label. */
  stale: boolean
  /** Age of the last event, e.g. "12s ago". */
  lastEvent: string
  agents: AgentRow[]
  /** "1 agent", "3 agents" (every agent listed below the row). */
  agentCount: string
  attention: SessionAttentionKind
  /** "waiting 0:42", "waiting 12m · stale?", "active" or "quiet 23m". */
  attentionLabel: string
  /** Approval notifications muted for this session (snapshot flag, US-004). */
  muted: boolean
  /** The character a row click selects: main, else the first agent listed. */
  leadAgentId: string
}

const STATUS_LABELS: Record<SessionStatusKind, string> = {
  working: 'working',
  approval: 'waiting approval',
  input: 'waiting input',
  idle: 'idle',
  stale: 'stale'
}

/**
 * Label of a quiet session whose last status is `working` (glanceability integration e2e-m2):
 * "working" next to "quiet 23m" contradicted itself.
 */
export const QUIET_WORKING_LABEL = 'was working'

/** A waiting session shows its wait (approval first); otherwise its status. */
export function statusOf(session: SessionState): SessionStatusKind {
  if (session.waiting === 'approval') return 'approval'
  if (session.waiting === 'input') return 'input'
  return session.status
}

/** "3s ago", "4m ago", "2h ago"; a timestamp in the future counts as now. */
export function formatAge(lastEventAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - lastEventAt) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.floor(minutes / 60)}h ago`
}

/**
 * What the agent does: its newest call ("tool · target"), "+N" for the others still open.
 * `hideTargets` (glanceability US-008) shows `hidden` in place of the target.
 */
export function activityOf(agent: AgentState, hideTargets = false): string {
  if (agent.done !== undefined) return 'done'
  const current = currentActivity(agent)
  if (!current) return EMPTY_CELL
  const target = hideTargets ? HIDDEN_TARGET : current.target
  // An empty target shows the tool alone (as the detail panel does; QA US-008 m2).
  const text = current.target !== undefined && target ? `${current.tool} · ${target}` : current.tool
  const others = (agent.activities?.length ?? 1) - 1
  return others > 0 ? `${text} +${others}` : text
}

function compareAgents(a: AgentState, b: AgentState): number {
  if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
  if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export const APPROVAL_BADGE = 'needs approval'
export const ORPHANED_APPROVAL_BADGE = 'approval pending (agent gone)'

/** Agents of a session: main first, then subagents in start order. */
export function agentRows(session: SessionState, hideTargets = false): AgentRow[] {
  const blocked = new Set(session.approval?.agentIds ?? [])
  const badge = session.approval?.orphaned ? ORPHANED_APPROVAL_BADGE : APPROVAL_BADGE
  return Object.values(session.agents)
    .sort(compareAgents)
    .map((agent) => {
      const isBlocked = blocked.has(agent.id)
      return {
        key: agent.id,
        type: agent.isMain ? MAIN_AGENT_ID : agent.type || EMPTY_CELL,
        isMain: agent.isMain,
        activity: activityOf(agent, hideTargets),
        blocked: isBlocked,
        ...(isBlocked ? { badge } : {}),
        done: agent.done !== undefined
      }
    })
}

export function attentionKind(attention: SessionAttention): SessionAttentionKind {
  return attention.waitingApproval ? 'waiting' : attention.quiet ? 'quiet' : 'active'
}

export function attentionLabel(attention: SessionAttention): string {
  if (attention.waitingApproval) {
    const age = `waiting ${formatAttentionAge(attention.waitAgeMs ?? 0)}`
    return attention.staleWait ? `${age} · stale?` : age
  }
  return attention.quiet ? `quiet ${formatAttentionAge(attention.quietForMs)}` : 'active'
}

export const agentCountLabel = (n: number): string => `${n} ${n === 1 ? 'agent' : 'agents'}`

/**
 * Group of a row: waiting for an approval, then active sessions waiting for input (kept above
 * the other active ones, event-ingest US-007 M1), then active, then quiet.
 */
function group(attention: SessionAttention, session: SessionState): number {
  if (attention.waitingApproval) return 0
  if (attention.quiet) return 3
  return session.waiting === 'input' ? 1 : 2
}

/**
 * Rows in the shared `sessionOrder` (glanceability US-006 AC1, same order as the tray): waiting
 * for an approval (oldest wait first), then active, then quiet — each most recent event first.
 * Within the active group, sessions waiting for input come first (event-ingest US-007 M1).
 * `now` is the attention clock (ms since the epoch). `hideTargets`: see `activityOf`.
 */
export function sessionRows(
  state: OfficeState,
  now: number,
  options: { hideTargets?: boolean } = {}
): SessionRow[] {
  const sessions = state.sessions
  const attention = attentionOf(state, now)
  const order = sessionOrder(attention)
  const groupOf = (id: string): number => group(attention.sessions[id], sessions[id])
  const ids = order
    .map((id, index) => ({ id, index, group: groupOf(id) }))
    .sort((a, b) => a.group - b.group || a.index - b.index)
    .map(({ id }) => id)
  return ids.map((id) => {
    const session = sessions[id]
    const sessionAttention = attention.sessions[id]
    const status = statusOf(session)
    const kind = attentionKind(sessionAttention)
    const agents = agentRows(session, options.hideTargets === true)
    return {
      key: session.id,
      project: session.project || EMPTY_CELL,
      status,
      statusLabel:
        kind === 'quiet' && status === 'working' ? QUIET_WORKING_LABEL : STATUS_LABELS[status],
      stale: session.status === 'stale',
      lastEvent: formatAge(session.lastEventAt, now),
      agents,
      agentCount: agentCountLabel(agents.length),
      attention: kind,
      attentionLabel: attentionLabel(sessionAttention),
      muted: session.muted === true,
      leadAgentId: agents[0]?.key ?? MAIN_AGENT_ID
    }
  })
}

/**
 * Counts for the sticky Sessions header: "5", "5 · 1 needs approval", "5 · 2 need approval ·
 * 1 waiting input" (US-007 M1).
 */
export function sessionCounts(rows: ReadonlyArray<Pick<SessionRow, 'status'>>): string {
  const approval = rows.filter((row) => row.status === 'approval').length
  const input = rows.filter((row) => row.status === 'input').length
  const parts = [String(rows.length)]
  if (approval > 0) parts.push(`${approval} ${approval === 1 ? 'needs' : 'need'} approval`)
  if (input > 0) parts.push(`${input} waiting input`)
  return parts.join(' · ')
}
