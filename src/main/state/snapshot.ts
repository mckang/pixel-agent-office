// The OfficeState sent to the renderer on `pixel:state` / `pixel:get-state` (event-ingest US-006
// AC1). Built field by field from the reducer's state, so only known, already-sanitized fields
// cross IPC, as plain objects: the reducer's null-prototype records become ordinary objects
// whose keys are created with `Object.fromEntries` (an id such as "__proto__" stays an own key
// and never sets a prototype). Electron-free.
import type {
  AgentActivity,
  AgentState,
  ApprovalScope,
  OfficeState,
  RunView,
  SessionState,
  TenxBoard,
  TenxProject,
  ToolRef
} from '../../shared/types'

function activitySnapshot(activity: AgentActivity): AgentActivity {
  const out: AgentActivity = { tool: activity.tool, since: activity.since }
  if (activity.target !== undefined) out.target = activity.target
  if (activity.toolUseId !== undefined) out.toolUseId = activity.toolUseId
  return out
}

function agentSnapshot(agent: AgentState): AgentState {
  const out: AgentState = {
    id: agent.id,
    type: agent.type,
    isMain: agent.isMain,
    startedAt: agent.startedAt
  }
  if (agent.activities) out.activities = agent.activities.map(activitySnapshot)
  if (agent.done !== undefined) out.done = agent.done
  return out
}

function toolRefSnapshot(ref: ToolRef): ToolRef {
  const out: ToolRef = { agentId: ref.agentId, tool: ref.tool }
  if (ref.toolUseId !== undefined) out.toolUseId = ref.toolUseId
  return out
}

function approvalSnapshot(scope: ApprovalScope): ApprovalScope {
  const out: ApprovalScope = {
    agentIds: [...scope.agentIds],
    tools: scope.tools.map(toolRefSnapshot)
  }
  if (scope.orphaned) out.orphaned = true
  return out
}

function sessionSnapshot(session: SessionState, muted: boolean, appRun: boolean): SessionState {
  const out: SessionState = {
    id: session.id,
    project: session.project,
    status: session.status,
    agents: Object.fromEntries(
      Object.keys(session.agents).map((key) => [key, agentSnapshot(session.agents[key])])
    ),
    lastEventAt: session.lastEventAt
  }
  if (session.waiting) out.waiting = session.waiting
  if (session.approval) out.approval = approvalSnapshot(session.approval)
  if (session.waitingSince !== undefined) out.waitingSince = session.waitingSince
  if (muted) out.muted = true
  if (appRun) out.appRun = true
  return out
}

function runSnapshot(run: RunView): RunView {
  const out: RunView = {
    id: run.id,
    projectName: run.projectName,
    status: run.status,
    startedAt: run.startedAt
  }
  if (run.endedAt !== undefined) out.endedAt = run.endedAt
  if (run.exitCode !== undefined) out.exitCode = run.exitCode
  if (run.summary !== undefined) out.summary = run.summary
  if (run.stuck === true) out.stuck = true
  if (typeof run.sessionId === 'string' && run.sessionId !== '') out.sessionId = run.sessionId
  if (run.pending && run.pending.length > 0) {
    out.pending = run.pending.map((approval) => ({
      requestId: approval.requestId,
      tool: approval.tool,
      preview: approval.preview,
      deadline: approval.deadline
    }))
  }
  return out
}

/** App-started runs for the snapshot (command-center US-001): the list and the session test. */
export interface RunsSnapshotSource {
  list: () => RunView[]
  isAppRun: (sessionId: string) => boolean
}

function tenxProjectSnapshot(project: TenxProject): TenxProject {
  const out: TenxProject = {
    key: project.key,
    project: project.project,
    status: project.status,
    epic: project.epic,
    phase: project.phase,
    phaseLabel: project.phaseLabel,
    story: project.story
  }
  if (project.paused) {
    out.paused = {
      epic: project.paused.epic,
      phaseLabel: project.paused.phaseLabel,
      story: project.paused.story
    }
  }
  if (project.stories) {
    out.stories = project.stories.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status
    }))
  }
  if (project.activeStory !== undefined) out.activeStory = project.activeStory
  return out
}

/**
 * A plain-data copy of `state` holding only the fields of the shared types. `isMuted` marks
 * sessions whose notifications are muted (runtime mute store, glanceability US-004); `tenx` is
 * the 10x whiteboard model (tenx-board US-001), omitted when undefined; `runs` adds the
 * app-started runs and marks their sessions `appRun` (command-center US-001).
 */
export function toSnapshot(
  state: OfficeState,
  isMuted: (sessionId: string) => boolean = () => false,
  tenx?: TenxBoard,
  runs?: RunsSnapshotSource
): OfficeState {
  const out: OfficeState = {
    sessions: Object.fromEntries(
      Object.keys(state.sessions).map((key) => [
        key,
        sessionSnapshot(state.sessions[key], isMuted(key), runs?.isAppRun(key) ?? false)
      ])
    ),
    updatedAt: state.updatedAt
  }
  if (tenx) {
    out.tenx = { projects: tenx.projects.map(tenxProjectSnapshot) }
    if (Number.isInteger(tenx.more) && tenx.more! > 0) out.tenx.more = tenx.more
  }
  const runList = runs?.list() ?? []
  if (runList.length > 0) out.runs = runList.map(runSnapshot)
  return out
}
