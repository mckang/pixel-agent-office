// Pure model of the detail panel (glanceability US-005 AC1/AC2/AC4; no DOM, no React). Every
// string comes from main's sanitized state or events, is sanitized again here and rendered as
// React text only.
import { attentionOf, formatAge } from '../../shared/attention'
import { currentActivity, MAIN_AGENT_ID, type OfficeState } from '../../shared/types'
import { sanitizeLabel } from '../engine/text'
import { EMPTY_CELL, HIDDEN_TARGET } from './debugLogModel'
import type { RecentTool } from './recentTools'
import type { AgentSelection } from './selection'
import { formatAge as formatAgo } from './sessionsModel'

export { HIDDEN_TARGET }
/** Longest tool / target text shown (main caps targets at 120). */
export const DETAIL_TEXT_MAX = 120
/** An agent that left stays in the panel as `ended` this long before it closes (AC2). */
export const ENDED_CLOSE_MS = 5_000

export type DetailStatus = 'running' | 'idle' | 'done' | 'ended'

export interface RecentRow {
  /** React key (unique within the list). */
  key: string
  /** `tool · target`. */
  text: string
  /** `12s ago`. */
  ago: string
}

export interface DetailModel {
  sessionId: string
  agentId: string
  project: string
  /** `main agent` or `subagent · <type>`. */
  agentType: string
  status: DetailStatus
  /** `tool · target` of the newest open call (`+N` for the others), or `—`. */
  current: string
  /** How long the current call runs (`0:12`), when there is one. */
  currentFor?: string
  /** How long the agent has existed (`12:05`). */
  running: string
  /** `none`, `needs approval · 12:05`, `… · stale?`, `session waiting · 0:42`, `waiting for input`. */
  approval: string
  /** The selected agent itself is blocked by the approval wait (highlighted). */
  blocked: boolean
  /** `active` or `quiet 23m`. */
  quiet: string
  /** ≤ 16, newest first. */
  recent: RecentRow[]
  /** The session's approval notifications are muted for this run (US-004). */
  muted: boolean
}

/** Exact duration: `0:42`, `12:05`, `1:05:09` (negative / non-finite → `0:00`). */
export function formatExactAge(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${Math.floor(total / 60)}:${pad(s)}`
}

function toolText(tool: unknown, target: unknown, hideTargets: boolean): string {
  const name = sanitizeLabel(tool, DETAIL_TEXT_MAX) || 'tool'
  if (target === undefined) return name
  const shown = hideTargets ? HIDDEN_TARGET : sanitizeLabel(target, DETAIL_TEXT_MAX)
  return shown ? `${name} · ${shown}` : name
}

function approvalText(blocked: boolean, ageMs: number, stale: boolean): string {
  const age = formatExactAge(ageMs)
  const base = blocked ? `needs approval · ${age}` : `session waiting · ${age}`
  return stale ? `${base} · stale?` : base
}

export interface DetailOptions {
  hideTargets?: boolean
}

/**
 * The panel for `selection` at `now`, or undefined when its agent is not in `state` (it left:
 * see `endedModel`).
 */
export function detailModel(
  state: Pick<OfficeState, 'sessions'>,
  selection: AgentSelection,
  now: number,
  recent: readonly RecentTool[],
  options: DetailOptions = {}
): DetailModel | undefined {
  const sessions = state.sessions ?? {}
  if (!Object.hasOwn(sessions, selection.sessionId)) return undefined
  const session = sessions[selection.sessionId]
  if (!Object.hasOwn(session.agents, selection.agentId)) return undefined
  const agent = session.agents[selection.agentId]
  const hideTargets = options.hideTargets === true
  const attention = attentionOf({ sessions: { [session.id]: session } }, now).sessions[session.id]
  const activity = agent.done === undefined ? currentActivity(agent) : undefined
  const others = (agent.activities?.length ?? 1) - 1
  let current: string = EMPTY_CELL
  if (activity) {
    current = toolText(activity.tool, activity.target, hideTargets)
    if (others > 0) current += ` +${others}`
  }
  const blocked =
    session.waiting === 'approval' && (session.approval?.agentIds ?? []).includes(agent.id)
  let approval = 'none'
  if (attention?.waitingApproval) {
    approval = approvalText(blocked, attention.waitAgeMs ?? 0, attention.staleWait)
  } else if (session.waiting === 'input') {
    approval = 'waiting for input'
  }
  const isMain = agent.isMain || agent.id === MAIN_AGENT_ID
  const type = sanitizeLabel(agent.type) || 'unknown'
  return {
    sessionId: selection.sessionId,
    agentId: selection.agentId,
    project: sanitizeLabel(session.project) || EMPTY_CELL,
    agentType: isMain ? 'main agent' : `subagent · ${type}`,
    status: agent.done !== undefined ? 'done' : activity ? 'running' : 'idle',
    current,
    ...(activity && { currentFor: formatExactAge(now - activity.since) }),
    running: formatExactAge((agent.done ?? now) - agent.startedAt),
    approval,
    blocked,
    quiet: attention?.quiet ? `quiet ${formatAge(attention.quietForMs)}` : 'active',
    recent: recent.slice(0, 16).map((tool, i) => ({
      key: `${i}:${tool.toolUseId ?? ''}:${tool.at}`,
      text: toolText(tool.tool, tool.target, hideTargets),
      ago: formatAgo(tool.at, now)
    })),
    muted: session.muted === true
  }
}

/** The last model of an agent that left: same facts, `ended`, nothing running or waiting. */
export function endedModel(previous: DetailModel): DetailModel {
  const rest = { ...previous }
  delete rest.currentFor
  return { ...rest, status: 'ended', current: EMPTY_CELL, approval: 'none', blocked: false }
}
