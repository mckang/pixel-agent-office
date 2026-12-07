// Live model of Claude Code sessions and their agents (event-ingest US-005). Pure: no Electron,
// no I/O, no clock — `now` is passed in. Unchanged input state is returned as the same object,
// so callers can detect "nothing happened" with `===`.
//
// Session and agent ids come from untrusted hook input, so every id-keyed record is a
// null-prototype object: an id such as "__proto__" or "constructor" is a plain own key.
import {
  MAIN_AGENT_ID,
  type AgentActivity,
  type AgentState,
  type ApprovalScope,
  type IngestEvent,
  type OfficeState,
  type SessionState,
  type SessionStatus,
  type ToolRef
} from '../../shared/types'

/** Size caps (AC5, security checklist). */
export const STATE_LIMITS = {
  /**
   * Sessions kept at once; a new one evicts the least recently active, non-waiting before
   * waiting, stale before live.
   */
  sessions: 64,
  /**
   * Subagents kept per session; a new one evicts the oldest finished, else the oldest — never
   * one an approval wait blocks while another candidate exists.
   */
  subagents: 32,
  /** Parallel tool calls kept per agent; a new one drops the oldest. */
  activities: 16
} as const

/** Expiry rules (AC2, AC4), applied by `tick`. */
export const STATE_TIMING = {
  /** No events for this long → status 'stale'. */
  staleAfterMs: 30 * 60_000,
  /** No events for this long → the session is removed. */
  removeAfterMs: 2 * 60 * 60_000,
  /** A finished subagent stays visible (as done) this long. */
  doneGraceMs: 5_000
} as const

/** Agent type shown for a subagent whose `agent_type` was never sent. */
export const UNKNOWN_AGENT_TYPE = 'unknown'

/**
 * Tools that stay open while the subagent they started runs. They are left out of an approval
 * scope when other calls are open: those, not the spawner, are what the prompt is about.
 */
const SPAWNER_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent'])

type Dict<T> = Record<string, T>

function dict<T>(source?: Dict<T>): Dict<T> {
  const out = Object.create(null) as Dict<T>
  if (source) for (const key of Object.keys(source)) out[key] = source[key]
  return out
}

function get<T>(record: Dict<T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export function initialState(): OfficeState {
  return { sessions: dict(), updatedAt: 0 }
}

function mainAgent(now: number): AgentState {
  return { id: MAIN_AGENT_ID, type: 'main', isMain: true, startedAt: now }
}

/** The agent an event belongs to: its `agentId`, or the main agent when absent. */
function agentKeyOf(event: IngestEvent): string {
  return event.agentId ?? MAIN_AGENT_ID
}

/**
 * Picks the subagent to drop when the cap is reached: oldest finished, else oldest. Agents in
 * the pending approval scope are skipped (US-005 QA R2); only when every subagent is scoped is
 * one of them dropped (the wait then stays, on the main agent — see `pruneScope`).
 */
function subagentToEvict(
  agents: Dict<AgentState>,
  scope: ApprovalScope | undefined
): string | undefined {
  const pick = (skipScoped: boolean): string | undefined => {
    let finished: AgentState | undefined
    let oldest: AgentState | undefined
    for (const key of Object.keys(agents)) {
      const agent = agents[key]
      if (agent.isMain) continue
      if (skipScoped && scope?.agentIds.includes(agent.id)) continue
      if (agent.done !== undefined && (!finished || agent.done < (finished.done ?? 0))) {
        finished = agent
      }
      if (!oldest || agent.startedAt < oldest.startedAt) oldest = agent
    }
    return (finished ?? oldest)?.id
  }
  return pick(true) ?? pick(false)
}

function subagentCount(agents: Dict<AgentState>): number {
  let count = 0
  for (const key of Object.keys(agents)) if (!agents[key].isMain) count++
  return count
}

/**
 * Returns `agents` with the agent for `key` present (created if missing, evicting to stay within
 * the cap). `agents` must already be a private copy; it is modified in place.
 */
function ensureAgent(
  agents: Dict<AgentState>,
  key: string,
  event: IngestEvent,
  now: number,
  scope: ApprovalScope | undefined
): AgentState {
  const existing = get(agents, key)
  if (existing) {
    if (!existing.isMain && existing.type === UNKNOWN_AGENT_TYPE && event.agentType) {
      const typed = { ...existing, type: event.agentType }
      agents[key] = typed
      return typed
    }
    return existing
  }
  if (key === MAIN_AGENT_ID) {
    const main = mainAgent(now)
    agents[key] = main
    return main
  }
  if (subagentCount(agents) >= STATE_LIMITS.subagents) {
    const victim = subagentToEvict(agents, scope)
    if (victim !== undefined) delete agents[victim]
  }
  const agent: AgentState = {
    id: key,
    type: event.agentType ?? UNKNOWN_AGENT_TYPE,
    isMain: false,
    startedAt: now
  }
  agents[key] = agent
  return agent
}

function withoutActivities(agent: AgentState): AgentState {
  const next = { ...agent }
  delete next.activities
  return next
}

function withActivities(agent: AgentState, activities: AgentActivity[]): AgentState {
  return activities.length > 0 ? { ...agent, activities } : withoutActivities(agent)
}

/**
 * True when a tool call (an activity or a scope entry) is the one an event names: same
 * `toolUseId`, or — for events without one — an anonymous call of the same tool.
 */
function isCall(call: { tool: string; toolUseId?: string }, event: IngestEvent): boolean {
  if (event.toolUseId !== undefined) return call.toolUseId === event.toolUseId
  return call.toolUseId === undefined && call.tool === event.tool
}

/** The agent's activities with the call started by a PreToolUse (same array if a duplicate). */
function startActivity(
  activities: AgentActivity[],
  event: IngestEvent & { tool: string },
  now: number
): AgentActivity[] {
  const index = activities.findIndex((activity) => isCall(activity, event))
  // A repeated PreToolUse for a running call keeps its start time.
  if (index !== -1 && event.toolUseId !== undefined) return activities
  const next = index === -1 ? [...activities] : activities.filter((_, i) => i !== index)
  next.push({
    tool: event.tool,
    ...(event.target !== undefined && { target: event.target }),
    ...(event.toolUseId !== undefined && { toolUseId: event.toolUseId }),
    since: now
  })
  return next.length > STATE_LIMITS.activities
    ? next.slice(next.length - STATE_LIMITS.activities)
    : next
}

/** Removes `agentId` and its tool calls from an approval scope; undefined when none is left. */
function scopeWithoutAgent(
  scope: ApprovalScope | undefined,
  agentId: string
): ApprovalScope | undefined {
  if (!scope || scope.orphaned || !scope.agentIds.includes(agentId)) return scope
  const agentIds = scope.agentIds.filter((id) => id !== agentId)
  if (agentIds.length === 0) return undefined
  return { agentIds, tools: scope.tools.filter((ref) => ref.agentId !== agentId) }
}

/**
 * Removes the call a PostToolUse(Failure) ended from an approval scope. An agent whose last
 * scoped call ended is no longer blocked; undefined when no agent is left.
 */
function scopeWithoutCall(
  scope: ApprovalScope | undefined,
  agentId: string,
  event: IngestEvent
): ApprovalScope | undefined {
  if (!scope || scope.orphaned) return scope
  const index = scope.tools.findIndex((ref) => ref.agentId === agentId && isCall(ref, event))
  if (index === -1) return scope
  const tools = scope.tools.filter((_, i) => i !== index)
  if (tools.some((ref) => ref.agentId === agentId)) return { ...scope, tools }
  const agentIds = scope.agentIds.filter((id) => id !== agentId)
  return agentIds.length > 0 ? { agentIds, tools } : undefined
}

/**
 * The scope of a new permission prompt (AC3): the agent the Notification names, with its open
 * calls; else every open call of every running agent; else the main agent. Merged into a scope
 * that is already pending, so a second prompt never hides the first.
 */
function approvalScope(
  agents: Dict<AgentState>,
  named: string | undefined,
  pending: ApprovalScope | undefined
): ApprovalScope {
  const owners =
    named !== undefined
      ? [named]
      : Object.keys(agents).filter((key) => agents[key].done === undefined)
  let tools: ToolRef[] = []
  for (const owner of owners) {
    for (const activity of get(agents, owner)?.activities ?? []) {
      tools.push({
        agentId: owner,
        tool: activity.tool,
        ...(activity.toolUseId !== undefined && { toolUseId: activity.toolUseId })
      })
    }
  }
  if (tools.some((ref) => !SPAWNER_TOOLS.has(ref.tool))) {
    tools = tools.filter((ref) => !SPAWNER_TOOLS.has(ref.tool))
  }
  let agentIds = named !== undefined ? [named] : [...new Set(tools.map((ref) => ref.agentId))]
  if (agentIds.length === 0) agentIds = [MAIN_AGENT_ID]
  // A placeholder for removed agents (see `pruneScope`) is replaced by the new prompt's scope.
  if (!pending || pending.orphaned) return { agentIds, tools }
  const sameRef = (a: ToolRef, b: ToolRef): boolean =>
    a.agentId === b.agentId && a.tool === b.tool && a.toolUseId === b.toolUseId
  return {
    agentIds: [...new Set([...pending.agentIds, ...agentIds])],
    tools: [...pending.tools, ...tools.filter((ref) => !pending.tools.some((p) => sameRef(p, ref)))]
  }
}

/**
 * Drops scope entries for agents that no longer exist (evicted by the subagent cap, or removed
 * by `tick` after the done grace period). Nothing said the prompt was answered, so when no
 * scoped agent is left the wait is kept on the main agent as an `orphaned` scope, which only
 * UserPromptSubmit / Stop / SessionEnd (or a new prompt replacing it) end (US-005 QA R2, R3).
 */
function pruneScope(scope: ApprovalScope, agents: Dict<AgentState>): ApprovalScope {
  if (scope.agentIds.every((id) => Object.hasOwn(agents, id))) return scope
  const agentIds = scope.agentIds.filter((id) => Object.hasOwn(agents, id))
  if (agentIds.length === 0) return { agentIds: [MAIN_AGENT_ID], tools: [], orphaned: true }
  return { agentIds, tools: scope.tools.filter((ref) => Object.hasOwn(agents, ref.agentId)) }
}

/**
 * `agents` without the main agent's calls an approval scope was tied to (glanceability US-002,
 * QA m11). Used when an event proves the prompt is over without a PostToolUse for the blocked
 * call: a call denied with Esc never gets one, so it would otherwise keep the main character
 * working until Stop. Subagents' calls are left alone (they may still run). Same object when
 * nothing was closed.
 */
function withoutScopedMainCalls(
  agents: Dict<AgentState>,
  scope: ApprovalScope | undefined
): Dict<AgentState> {
  const refs = scope?.tools.filter((ref) => ref.agentId === MAIN_AGENT_ID) ?? []
  const main = get(agents, MAIN_AGENT_ID)
  if (refs.length === 0 || !main?.activities) return agents
  const scoped = (activity: AgentActivity): boolean =>
    refs.some((ref) =>
      ref.toolUseId !== undefined
        ? activity.toolUseId === ref.toolUseId
        : activity.toolUseId === undefined && activity.tool === ref.tool
    )
  const activities = main.activities.filter((activity) => !scoped(activity))
  if (activities.length === main.activities.length) return agents
  const next = dict(agents)
  next[MAIN_AGENT_ID] = withActivities(main, activities)
  return next
}

/** Applies one event to a session (existing, or `created` just now for this event). */
function applyToSession(
  session: SessionState,
  event: IngestEvent,
  now: number,
  created: boolean
): SessionState {
  // An event revives a stale (or brand-new) session; events that do not say what the session
  // is doing then count as work.
  const revived = created || session.status === 'stale'
  let status: SessionStatus = revived ? 'working' : session.status
  let waiting = session.waiting
  let approval = session.approval
  let agents = session.agents
  const editAgents = (): Dict<AgentState> => {
    if (agents === session.agents) agents = dict(session.agents)
    return agents
  }
  const pendingScope = (): ApprovalScope | undefined =>
    waiting === 'approval' ? approval : undefined

  // Waits (AC3): 'input' ends with a new prompt or any new tool; 'approval' is scoped to the
  // blocked agents/calls (`approval`) — other agents' events never clear it.
  switch (event.kind) {
    case 'SessionStart':
      if (revived) status = 'idle'
      break
    case 'UserPromptSubmit':
      status = 'working'
      // A new prompt means any permission dialog is gone (answered, or denied with Esc, which
      // sends no event): the main agent's blocked call is not running any more (m11).
      if (waiting === 'approval') agents = withoutScopedMainCalls(agents, approval)
      waiting = undefined
      break
    case 'PreToolUse': {
      status = 'working'
      if (waiting === 'input') waiting = undefined
      const key = agentKeyOf(event)
      // The scoped agent moved on: its approval was granted or denied.
      approval = scopeWithoutAgent(approval, key)
      if (!event.tool) break
      const records = editAgents()
      const agent = ensureAgent(records, key, event, now, pendingScope())
      // A late tool event from a finished subagent does not bring it back to work.
      if (agent.done !== undefined) break
      const activities = agent.activities ?? []
      const next = startActivity(activities, { ...event, tool: event.tool }, now)
      if (next !== activities) records[agent.id] = withActivities(agent, next)
      break
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const key = agentKeyOf(event)
      const agent = get(agents, key)
      const activities = agent?.activities ?? []
      const index = activities.findIndex((activity) => isCall(activity, event))
      // Duplicate or out-of-order: nothing to end. Only liveness (lastEventAt) is updated.
      if (!agent || index === -1) break
      status = 'working'
      approval = scopeWithoutCall(approval, key, event)
      editAgents()[key] = withActivities(
        agent,
        activities.filter((_, i) => i !== index)
      )
      break
    }
    case 'SubagentStart': {
      status = 'working'
      if (!event.agentId || event.agentId === MAIN_AGENT_ID) break
      const records = editAgents()
      const agent = ensureAgent(records, event.agentId, event, now, pendingScope())
      if (agent.done !== undefined) {
        const restarted = { ...agent }
        delete restarted.done
        records[agent.id] = restarted
      }
      break
    }
    case 'SubagentStop': {
      if (!event.agentId || event.agentId === MAIN_AGENT_ID) break
      approval = scopeWithoutAgent(approval, event.agentId)
      const agent = get(agents, event.agentId)
      if (!agent || agent.done !== undefined) break
      editAgents()[agent.id] = { ...withoutActivities(agent), done: now }
      break
    }
    case 'Notification':
      if (event.notificationType === 'permission_prompt') {
        status = 'working'
        let named: string | undefined
        if (event.agentId !== undefined) {
          named = agentKeyOf(event)
          ensureAgent(editAgents(), named, event, now, pendingScope())
        }
        approval = approvalScope(agents, named, waiting === 'approval' ? approval : undefined)
        waiting = 'approval'
      } else if (event.notificationType === 'idle_prompt') {
        // Claude is idle at the prompt, so a pending permission dialog is over (denied with
        // Esc): the wait becomes 'input' and the main agent's blocked call ends (m11).
        if (waiting === 'approval') agents = withoutScopedMainCalls(agents, approval)
        waiting = 'input'
        status = 'idle'
      }
      break
    case 'Stop': {
      status = 'idle'
      if (waiting === 'approval') waiting = undefined
      // The main turn is over: a tool whose PostToolUse never came is not running any more.
      const main = get(agents, MAIN_AGENT_ID)
      if (main?.activities) editAgents()[MAIN_AGENT_ID] = withoutActivities(main)
      break
    }
  }

  if (waiting === 'approval' && approval) approval = pruneScope(approval, agents)
  if (waiting === 'approval' && !approval) waiting = undefined
  const next: SessionState = {
    id: session.id,
    project: event.project || session.project,
    status,
    agents,
    lastEventAt: now
  }
  if (waiting) next.waiting = waiting
  if (waiting === 'approval' && approval) {
    next.approval = approval
    // The wait's start is kept while it stays (a second prompt merges into it).
    next.waitingSince =
      session.waiting === 'approval' && session.waitingSince !== undefined
        ? session.waitingSince
        : now
  }
  return next
}

/** Eviction rank (AC5): non-waiting before waiting, then stale before live. Lower goes first. */
function evictionRank(session: SessionState): number {
  return (session.waiting ? 2 : 0) + (session.status === 'stale' ? 0 : 1)
}

/**
 * Picks the session to drop when the cap is reached: lowest `evictionRank`, then least
 * recently active. A session waiting for the user is dropped only when all of them wait.
 */
function sessionToEvict(sessions: Dict<SessionState>): string | undefined {
  let victim: SessionState | undefined
  for (const key of Object.keys(sessions)) {
    const session = sessions[key]
    if (!victim) {
      victim = session
      continue
    }
    const rank = evictionRank(session) - evictionRank(victim)
    if (rank < 0 || (rank === 0 && session.lastEventAt < victim.lastEventAt)) victim = session
  }
  return victim?.id
}

/**
 * Applies one validated event (AC1–AC5). Unknown event kinds are ignored entirely (no
 * semantics, not even liveness). Events for a session that is not known yet create it (hooks
 * may be installed in the middle of a session), except SessionEnd.
 */
export function reduce(state: OfficeState, event: IngestEvent, now: number): OfficeState {
  if (event.kind === 'unknown') return state
  const existing = get(state.sessions, event.sessionId)

  if (event.kind === 'SessionEnd') {
    if (!existing) return state
    const sessions = dict(state.sessions)
    delete sessions[event.sessionId]
    return { sessions, updatedAt: now }
  }

  const sessions = dict(state.sessions)
  if (!existing && Object.keys(sessions).length >= STATE_LIMITS.sessions) {
    const victim = sessionToEvict(sessions)
    if (victim !== undefined) delete sessions[victim]
  }
  const base: SessionState = existing ?? {
    id: event.sessionId,
    project: event.project,
    status: 'working',
    agents: dict({ [MAIN_AGENT_ID]: mainAgent(now) }),
    lastEventAt: now
  }
  sessions[event.sessionId] = applyToSession(base, event, now, !existing)
  return { sessions, updatedAt: now }
}

/**
 * Time-based expiry (AC2, AC4): removes finished subagents after the grace period, marks
 * sessions without events for 30 min as stale and removes them after 2 h. Returns the same
 * object when nothing expired.
 */
export function tick(state: OfficeState, now: number): OfficeState {
  let changed = false
  const sessions = dict<SessionState>()
  for (const id of Object.keys(state.sessions)) {
    const session = state.sessions[id]
    const idleFor = now - session.lastEventAt
    if (idleFor >= STATE_TIMING.removeAfterMs) {
      changed = true
      continue
    }
    let next = session
    if (idleFor >= STATE_TIMING.staleAfterMs && session.status !== 'stale') {
      next = { ...next, status: 'stale' }
    }
    let agents: Dict<AgentState> | undefined
    for (const key of Object.keys(session.agents)) {
      const done = session.agents[key].done
      if (done !== undefined && now - done >= STATE_TIMING.doneGraceMs) {
        agents ??= dict(session.agents)
        delete agents[key]
      }
    }
    if (agents) {
      next = { ...next, agents }
      // Removed agents leave the approval scope (US-005 QA R3); the wait itself stays.
      if (next.approval) {
        const approval = pruneScope(next.approval, agents)
        if (approval !== next.approval) next = { ...next, approval }
      }
    }
    if (next !== session) changed = true
    sessions[id] = next
  }
  return changed ? { sessions, updatedAt: now } : state
}
