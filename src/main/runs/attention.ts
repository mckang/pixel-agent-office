// Run approvals in the main attention model (command-center US-003 fix r1, QA F2 / sec I3).
// A pending permission request of an app-started run makes its session wait for an approval in
// the view of `state` that the tray and the notifier read (ADR-004): the tray counts it, the menu
// lists it, and the notifier shows one notification under its usual rules (prefs, mutes, focus,
// per-session cooldown). The snapshot pushed to the renderer is not changed (the renderer derives
// its own cue, approvalModel.withRunApprovals).
// Privacy: only the tool name and the run's project display name are used — never the preview.
// Pure; Electron-free.
import {
  MAIN_AGENT_ID,
  type ApprovalView,
  type OfficeState,
  type RunView,
  type SessionState
} from '../../shared/types'

/** One live run with at least one pending request. */
export interface RunWait {
  runId: string
  /** The run's Claude Code session, once its `init` arrived. */
  sessionId?: string
  /** Basename of the run's folder (sanitised). */
  projectName: string
  /** Tool name of the oldest pending request (sanitised). */
  tool: string
}

/** The waits of `runs`: live runs with a pending request (the oldest names the tool). */
export function runWaitsOf(
  runs: readonly RunView[],
  pendingFor: (runId: string) => ApprovalView[]
): RunWait[] {
  const out: RunWait[] = []
  for (const run of runs) {
    if (run.status !== 'starting' && run.status !== 'running') continue
    const head = pendingFor(run.id)[0]
    if (!head) continue
    out.push({
      runId: run.id,
      ...(run.sessionId !== undefined && { sessionId: run.sessionId }),
      projectName: run.projectName,
      tool: head.tool
    })
  }
  return out
}

/** Key of a run's session in the overlay: its session id, else a key of its own. */
export const runWaitKey = (wait: Pick<RunWait, 'runId' | 'sessionId'>): string =>
  wait.sessionId !== undefined && wait.sessionId !== '' ? wait.sessionId : `run-${wait.runId}`

/** What the overlay remembers of one wait key (a run's session id, or `run-<id>`). */
export interface RunWaitMemo {
  /** When a run was first seen waiting under this key (ms). */
  since: number
  /** The session's own approval wait start (its Notification event) last seen with the run's. */
  own?: number
}

/** Per-key memory of `withRunApprovalWaits`; one per process (index.ts). */
export type RunWaitMemory = Map<string, RunWaitMemo>

const ownWaitStart = (session: SessionState | undefined): number | undefined =>
  session?.waiting === 'approval' && typeof session.waitingSince === 'number'
    ? session.waitingSince
    : undefined

/**
 * `state` with every waiting run's session marked as waiting for an approval of its main agent.
 * - A session already waiting (its own Notification event) keeps its scope; its wait start
 *   becomes the earlier of the two, so the CLI's own prompt event arriving after (or before) the
 *   run's request never counts as a new wait (no second notification).
 * - When the run stops waiting (answered, timed out, stopped) while the session still waits by
 *   that same own event, the session keeps the run's earlier start until its own wait clears or
 *   changes (QA RV-1): falling back to the own wait is never a new wait.
 * - A run whose session is not in the state (hooks not installed) gets a session of its own,
 *   keyed by its session id (so the real session, if it shows up later, continues the same wait).
 * `memory` keeps, per key, when a run was first seen waiting (so the wait keeps its start while
 * requests follow each other) and the session's own wait start seen meanwhile; entries are
 * dropped once neither the run nor that own wait is left. Returns `state` itself when nothing
 * applies.
 */
export function withRunApprovalWaits<S extends Pick<OfficeState, 'sessions'>>(
  state: S,
  waits: readonly RunWait[],
  memory: RunWaitMemory,
  now: number
): S {
  const source = state.sessions ?? {}
  const sessionAt = (key: string): SessionState | undefined =>
    Object.hasOwn(source, key) ? source[key] : undefined
  const active = new Map<string, RunWait>()
  for (const wait of waits) {
    const key = runWaitKey(wait)
    active.set(key, wait)
    // The run's `init` arrived: its wait continues under the session id.
    const early = `run-${wait.runId}`
    if (key !== early && !memory.has(key) && memory.has(early)) {
      memory.set(key, memory.get(early)!)
      memory.delete(early)
    }
  }
  // Keys no longer waiting by a run: carried while the session still waits by the same own event.
  const carried: Array<[string, number]> = []
  for (const [key, memo] of [...memory]) {
    if (active.has(key)) continue
    const own = ownWaitStart(sessionAt(key))
    if (own !== undefined && memo.own === own) carried.push([key, memo.since])
    else memory.delete(key)
  }
  if (active.size === 0 && carried.length === 0) return state
  const sessions: Record<string, SessionState> = { ...source }
  for (const [key, since] of carried) {
    const session = sessions[key]!
    sessions[key] = { ...session, waitingSince: Math.min(session.waitingSince ?? since, since) }
  }
  for (const [key, wait] of active) {
    const memo = memory.get(key) ?? { since: now }
    const session = sessionAt(key)
    const own = ownWaitStart(session)
    memo.own = own
    memory.set(key, memo)
    const since = memo.since
    const tools = wait.tool ? [{ agentId: MAIN_AGENT_ID, tool: wait.tool }] : []
    if (session && own !== undefined) {
      sessions[key] = { ...session, waitingSince: Math.min(own, since) }
    } else if (session?.waiting === 'approval') {
      sessions[key] = { ...session, waitingSince: since }
    } else if (session) {
      sessions[key] = {
        ...session,
        project: session.project || wait.projectName,
        waiting: 'approval',
        approval: { agentIds: [MAIN_AGENT_ID], tools },
        waitingSince: since
      }
    } else {
      sessions[key] = {
        id: key,
        project: wait.projectName,
        status: 'working',
        waiting: 'approval',
        approval: { agentIds: [MAIN_AGENT_ID], tools },
        waitingSince: since,
        agents: {
          [MAIN_AGENT_ID]: { id: MAIN_AGENT_ID, type: 'main', isMain: true, startedAt: since }
        },
        lastEventAt: since
      }
    }
  }
  return { ...state, sessions }
}
