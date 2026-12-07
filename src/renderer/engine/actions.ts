// Tool → action mapping (ADR-003 §2, design §3 `actions.ts`). Pure: no DOM. Shared by the desk
// animations (US-003) and walking to the rack / bookshelf (US-004).
import {
  MAIN_AGENT_ID,
  type AgentActivity,
  type AgentState,
  type SessionState
} from '../../shared/types'

/**
 * What a character acts out: `type` (editing), `read` (reading / searching), `rack` (shell),
 * `shelf` (web), `work` (anything else: spawning subagents, unknown and MCP tools), `idle` (no
 * tool running).
 */
export type Action = 'type' | 'read' | 'rack' | 'shelf' | 'work' | 'idle'

export const ACTIONS: readonly Action[] = ['type', 'read', 'rack', 'shelf', 'work', 'idle']

/** Where an action is performed: at the character's own desk or at one of the room's places. */
export type ActionPlace = 'desk' | 'RACK' | 'BOOKSHELF'

const TOOL_ACTIONS: ReadonlyMap<string, Action> = new Map<string, Action>([
  ['Edit', 'type'],
  ['Write', 'type'],
  ['MultiEdit', 'type'],
  ['NotebookEdit', 'type'],
  ['Read', 'read'],
  ['Grep', 'read'],
  ['Glob', 'read'],
  ['LS', 'read'],
  ['Bash', 'rack'],
  ['BashOutput', 'rack'],
  ['KillShell', 'rack'],
  ['WebFetch', 'shelf'],
  ['WebSearch', 'shelf'],
  // Spawning a subagent: the lead keeps working at its desk.
  ['Task', 'work'],
  ['Agent', 'work']
])

/** The action for a tool name; `undefined` (no tool running) is idle, anything unknown is work. */
export function actionFor(tool?: unknown): Action {
  if (typeof tool !== 'string') return 'idle'
  return TOOL_ACTIONS.get(tool) ?? 'work'
}

/** Where `action` is performed. */
export function placeFor(action: Action): ActionPlace {
  if (action === 'rack') return 'RACK'
  if (action === 'shelf') return 'BOOKSHELF'
  return 'desk'
}

function isActivity(value: unknown): value is AgentActivity {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AgentActivity).tool === 'string' &&
    Number.isFinite((value as AgentActivity).since)
  )
}

/**
 * The tool call an agent is running right now: the newest entry of `activities` (the list is
 * oldest first), the same rule as the shared `currentActivity` helper the Sessions panel uses,
 * so the office and the panel always agree — even if the wall clock stepped back between two
 * calls (QA US-003 m10). Malformed entries are skipped.
 */
export function currentActivityOf(agent: AgentState | undefined): AgentActivity | undefined {
  if (!agent || typeof agent !== 'object') return undefined
  const activities = agent.activities
  if (!Array.isArray(activities)) return undefined
  for (let i = activities.length - 1; i >= 0; i--) {
    if (isActivity(activities[i])) return activities[i]
  }
  return undefined
}

export function agentAction(agent: AgentState | undefined): Action {
  return actionFor(currentActivityOf(agent)?.tool)
}

/**
 * Whether the agent raises its hand: its session waits for a tool approval and the wait blocks
 * this agent (`approval.agentIds`), or the wait is orphaned and this is the main agent. Main
 * already narrows the scope (e.g. an open Task/Agent spawner call is not part of it while other
 * calls are open), so the renderer follows `agentIds` as given.
 */
export function isHandRaised(
  session: SessionState | undefined,
  agentId: string,
  isMain: boolean
): boolean {
  if (!session || session.waiting !== 'approval') return false
  const approval = session.approval
  if (!approval || typeof approval !== 'object') return false
  const main = isMain || agentId === MAIN_AGENT_ID
  if (approval.orphaned === true && main) return true
  return Array.isArray(approval.agentIds) && approval.agentIds.includes(agentId)
}
