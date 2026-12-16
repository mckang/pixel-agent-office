// Types shared by main, preload and renderer. Must stay free of Electron and Node imports.

/** argv prefix main uses to hand the app version to the sandboxed preload. */
export const VERSION_ARG_PREFIX = '--pixel-office-version='

/**
 * argv prefix main uses to turn on dev/test instrumentation in the preload: a comma list of
 * `perf` and `scene`. Passed only when main's gate allows it (src/main/demo/gate.ts).
 */
export const INSTRUMENT_ARG_PREFIX = '--pixel-office-instrument='

/** Render-loop numbers for E2E/perf checks (office-renderer US-006 AC2). */
export interface PerfSnapshot {
  /** Work time (step + draw) of the most recent drawn frames, ms, oldest first. */
  samples: number[]
  /** Percentiles over `samples`. */
  p50: number
  p95: number
  max: number
  /** Loop callbacks run (one per requestAnimationFrame) since the office view started. */
  ticks: number
  /** Frames actually drawn since the office view started. */
  draws: number
  /** Loop state: 'stopped' | 'idle' | 'sleeping' | 'running'. */
  loop: string
  characters: number
  /** What the world renderer's draws redrew (office-life US-001 AC1/AC5: partial redraws). */
  redraw: RedrawStats
  /** `performance.now()` when the snapshot was taken. */
  at: number
}

/** Redrawn area of the world renderer's draws since the office view started. */
export interface RedrawStats {
  /** World renderer draws (one per drawn frame; a draw with nothing changed redraws 0 px). */
  draws: number
  /** Draws that recomposed and uploaded the whole frame (first, resize, threshold, safety net). */
  fullDraws: number
  /** Sum of every draw's redrawn px / frame px; differences between two reads give a window. */
  ratioSum: number
  /** Mean redrawn ratio over all draws (0 before the first draw). */
  redrawnRatio: number
  /** Mean redrawn ratio of the partial draws only: (ratioSum − fullDraws) / (draws − fullDraws). */
  partialRatio: number
}

/** Dev/test-only perf hook (`window.pixelOffice.perf`); absent unless main's gate allows it. */
export interface PerfApi {
  /** The office view registers the function that reads its loop stats (undefined detaches). */
  readonly attach: (provider: (() => PerfSnapshot) | undefined) => void
  /** Latest loop stats, or null before the office view attached. */
  readonly read: () => PerfSnapshot | null
}

/** The API the preload script exposes to the renderer as `window.pixelOffice`. */
export interface PixelOfficeApi {
  /** App version from package.json, e.g. "0.1.0". */
  readonly version: string
  /** Current state of the local event server. */
  readonly getStatus: () => Promise<ServerStatus>
  /** Called on every server status change; returns an unsubscribe function. */
  readonly onStatus: (callback: (status: ServerStatus) => void) => () => void
  /**
   * Called for every received event (oldest first, including events received before the
   * page loaded); returns an unsubscribe function.
   */
  readonly onEvent: (callback: (event: IngestEvent) => void) => () => void
  /** Whether the Pixel Office hooks are in the Claude Code user settings (US-004 AC1). */
  readonly getHooksStatus: () => Promise<HooksStatus>
  /** Preview of an install/uninstall; nothing is written (US-004 AC2). */
  readonly planHooks: (action: HooksAction) => Promise<HooksPlanResult>
  /** Applies a plan previously returned by `planHooks` (single use, short-lived). */
  readonly applyHooks: (planId: string) => Promise<HooksApplyResult>
  /** Hides the startup token notice for the rest of this launch (US-007 AC1); new status. */
  readonly dismissTokenNotice: () => Promise<HooksStatus>
  /** The current live session/agent model (event-ingest US-006 AC1). */
  readonly getState: () => Promise<OfficeState>
  /**
   * Called with a new snapshot after state changes (at most 10/s; the latest state always
   * arrives); returns an unsubscribe function.
   */
  readonly onState: (callback: (state: OfficeState) => void) => () => void
  /** Ingest counters (accepted, rejected by status, last event) per listener (US-007 AC2). */
  readonly getIngestStats: () => Promise<IngestStats>
  /** UI preferences (glanceability US-003, ADR-004 §4/§6). */
  readonly getPrefs: () => Promise<UiPrefs>
  /** Sets one preference; resolves to the preferences after the change (rejects if invalid). */
  readonly setPref: (key: UiPrefKey, value: boolean) => Promise<UiPrefs>
  /** Mutes / unmutes approval notifications of one session for this run (US-004). */
  readonly muteSession: (sessionId: string, muted: boolean) => Promise<boolean>
  /** Called with the preferences after every change; returns an unsubscribe function. */
  readonly onPrefs: (callback: (prefs: UiPrefs) => void) => () => void
  /** Called when a tray (or notification) click asks to select a session; returns an unsubscribe. */
  readonly onSelectSession: (callback: (request: SelectSessionRequest) => void) => () => void
  /**
   * Recent project folders a run can start in (command-center US-001): opaque keys and display
   * names only, never a path.
   */
  readonly listProjects: () => Promise<ProjectOption[]>
  /** Starts `claude -p` in a listed project (command-center US-001); never throws for refusals. */
  readonly startRun: (request: RunStartRequest) => Promise<RunStartResult>
  /**
   * Trusts a listed project folder for app runs after the user confirmed it (command-center
   * ADR-011); main records it by real path + dev/ino. Never throws for refusals.
   */
  readonly trustProject: (request: ProjectTrustRequest) => Promise<ProjectTrustResult>
  /**
   * Opens the native folder dialog in main (command-center US-002). Takes no argument: main
   * validates the chosen folder, remembers it and returns its key and display name (never a
   * path), or a fixed refusal. Never throws for refusals.
   */
  readonly chooseProject: () => Promise<ProjectChooseResult>
  /**
   * Stops a live run (command-center US-004): its process group gets SIGTERM, then SIGKILL after
   * 1.5 s. A no-op for an unknown or ended run; never throws for refusals.
   */
  readonly stopRun: (request: RunStopRequest) => Promise<RunStopResult>
  /**
   * Answers a pending approval of an app-started run (command-center US-003): Allow or Deny for
   * one request id. A no-op for an unknown or already answered request; never throws for refusals.
   */
  readonly decideRun: (request: RunDecideRequest) => Promise<RunDecideResult>
  /**
   * Deletes every recording after the user confirmed it in main's native dialog (replay US-005).
   * Takes no argument; never throws for refusals.
   */
  readonly deleteRecordings: () => Promise<RecordingsDeleteResult>
  /**
   * The recorded sessions, newest first (replay US-002). Takes no argument; row handles are
   * valid until the next listing or delete. Never throws for refusals.
   */
  readonly listRecordings: () => Promise<RecordingsListResult>
  /**
   * Called (no payload) after the recordings changed in main: deleted from any path (app menu,
   * tray, History) or recording turned on / off (replay US-002). Re-list with `listRecordings`;
   * returns an unsubscribe function.
   */
  readonly onRecordingsChanged: (callback: () => void) => () => void
  /**
   * Replays a recorded session (replay US-003): `handle` is a row handle of the latest
   * `listRecordings`. One replay at a time, owned by this window; starting another replaces it.
   * Never throws for refusals (a refusal also sends `pixel:replay-ended`).
   */
  readonly startReplay: (handle: number) => Promise<ReplayStartResult>
  /** Ends this window's replay (reason `user`); false when it has none. */
  readonly stopReplay: () => Promise<boolean>
  /** Plays this window's replay (from the start again when it is at the end); false when none. */
  readonly playReplay: () => Promise<boolean>
  /** Pauses this window's replay; false when it has none. */
  readonly pauseReplay: () => Promise<boolean>
  /** Sets the replay speed (1, 4 or 16; anything else rejects); false when there is no replay. */
  readonly setReplaySpeed: (speed: ReplaySpeed) => Promise<boolean>
  /**
   * Seeks this window's replay to `offset` ms after the session's first event (the frame's
   * `t - start`; `marks` use the same base), clamped to [0, end - start]. Play / pause is kept;
   * a playing replay continues from there. Anything but a finite number rejects; false when
   * there is no replay (replay US-004).
   */
  readonly seekReplay: (offset: number) => Promise<boolean>
  /** Called with each replay frame (≤ 10/s, held while hidden); returns an unsubscribe. */
  readonly onReplayState: (callback: (push: ReplayStatePush) => void) => () => void
  /** Called once when this window's replay ends; returns an unsubscribe. */
  readonly onReplayEnded: (callback: (ended: ReplayEnded) => void) => () => void
  /** Frame stats for E2E (demo gate only, office-renderer US-006); otherwise absent. */
  readonly perf?: PerfApi
  /** True when the office canvas exposes its scene summary for E2E; otherwise absent. */
  readonly sceneProbe?: true
  /**
   * Local time (minutes since midnight) the day/night lighting starts at instead of the clock
   * (office-life US-005; scene gate only, `PIXEL_OFFICE_LOCAL_TIME`); otherwise absent.
   */
  readonly localTime?: number
}

/**
 * Boolean UI preferences the renderer may read and set (ADR-004 §4). office-life US-007 (ADR-005
 * §6): `ambientLife`, `dayNight` (default on) and `sound` (default off). replay US-005 (ADR-012
 * decision 8): `recordSessions` (default on).
 */
export const UI_PREF_KEYS = [
  'notifications',
  'alwaysOnTop',
  'compact',
  'hideTargets',
  'ambientLife',
  'dayNight',
  'sound',
  'recordSessions'
] as const
export type UiPrefKey = (typeof UI_PREF_KEYS)[number]
export type UiPrefs = Record<UiPrefKey, boolean>

/**
 * Whether the Sound toggle is offered in the tray / app menu (office-life US-007). Hidden until
 * the sound feature ships (US-008 flips this); the `sound` preference itself exists either way.
 */
export const SOUND_TOGGLE_VISIBLE = false

/** `ui:select` push payload: main asks the renderer to select a session's lead character. */
export interface SelectSessionRequest {
  sessionId: string
}

/** Why the app wrote a new auth token at startup (event-ingest US-007 AC1, SRE G4). */
export type TokenRegenReason = 'missing' | 'malformed' | 'not-regular'

/** Hook status shown in the Hooks panel (event-ingest US-004 AC1). */
export type HooksState = 'not-installed' | 'installed-current' | 'installed-outdated' | 'error'

export type HooksAction = 'install' | 'uninstall'

export interface HooksStatus {
  state: HooksState
  /** The Claude Code user settings file the app reads and edits (display only). */
  settingsPath: string
  /** Why the settings could not be read (state 'error'). */
  message?: string
  /** Set when installing is not possible right now, with the reason shown to the user. */
  installBlocked?: string
  /**
   * Set when this launch wrote a new auth token while hooks were installed (decided by main at
   * startup, US-007 AC1) and the notice has not been dismissed; the panel shows a one-time
   * notice. Never the token itself.
   */
  tokenRegenerated?: TokenRegenReason
}

/** One line of the preview: what happens to an event's Pixel Office handler. */
export interface HooksPlanChange {
  event: string
  change: 'add' | 'replace' | 'remove'
}

/** A previewed change (US-004 AC2). `command` holds the token file path, never the token. */
export interface HooksPlan {
  /** Single-use id that `applyHooks` must present. */
  id: string
  action: HooksAction
  settingsPath: string
  changes: HooksPlanChange[]
  /** The hook command that will be added (install) or is being removed (uninstall). */
  command: string
  /** True when applying would not change the file (already installed / nothing to remove). */
  noop: boolean
}

export type HooksPlanResult = { ok: true; plan: HooksPlan } | { ok: false; error: string }

/** Backups of settings.json the installer keeps (newest first); older ones are pruned. */
export const HOOKS_BACKUPS_KEPT = 3

export type HooksApplyResult =
  | { ok: true; changed: boolean; backupPath?: string; status: HooksStatus }
  | { ok: false; error: string; status: HooksStatus }

/** Claude Code hook events Pixel Office understands (ADR-002 §1). */
export const KNOWN_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'Stop'
] as const

export type KnownHookEvent = (typeof KNOWN_HOOK_EVENTS)[number]

/**
 * A validated hook event (ADR-002 §4): built field by field from an allowlist, every string
 * stripped of control/format characters and capped. Prompts, tool inputs and responses,
 * transcript paths and every other field are dropped. This is the only event shape that is
 * kept in main or sent to the renderer.
 */
export interface IngestEvent {
  /** The hook event, or 'unknown' for a name this version does not know (forward compatible). */
  kind: KnownHookEvent | 'unknown'
  /** `hook_event_name` as sent (sanitized, ≤ 64). */
  name: string
  /** `session_id` (sanitized, ≤ 128). */
  sessionId: string
  /** Basename of `cwd` (sanitized, ≤ 64); empty when `cwd` was missing. */
  project: string
  /** Set on events from inside a subagent and on SubagentStart/Stop. */
  agentId?: string
  agentType?: string
  /** Tool events only. */
  tool?: string
  /** Pairs PreToolUse with PostToolUse(Failure). */
  toolUseId?: string
  /** Short summary of what the tool works on (file basename, command head, URL host; ≤ 120). */
  target?: string
  /** Notification only, e.g. 'permission_prompt', 'idle_prompt'. */
  notificationType?: string
  permissionMode?: string
  /** When main received the event, ms since the epoch. */
  receivedAt: number
}

/** One tool call an agent is running (event-ingest US-005 AC2). */
export interface AgentActivity {
  tool: string
  target?: string
  /** Pairs the PreToolUse that set this activity with the PostToolUse that clears it. */
  toolUseId?: string
  /** When the tool started (main clock, ms since the epoch). */
  since: number
}

/** The main agent of a session or one of its subagents (event-ingest US-005 AC1). */
export interface AgentState {
  /** `agent_id` for subagents; `MAIN_AGENT_ID` for the main agent. */
  id: string
  /** `agent_type` for subagents ('unknown' when never sent); 'main' for the main agent. */
  type: string
  isMain: boolean
  /**
   * Tool calls running in parallel, oldest first (newest = what the agent does right now; see
   * `currentActivity`). Keyed by `toolUseId`; calls without one take one slot per tool name.
   * At most 16 (the oldest is dropped). Omitted when the agent runs no tool.
   */
  activities?: AgentActivity[]
  /** When the agent was first seen; used to evict the oldest subagents (AC5). */
  startedAt: number
  /** Set by SubagentStop: when the subagent finished. Removed after a short grace period. */
  done?: number
}

export type SessionStatus = 'working' | 'idle' | 'stale'

/** A tool call an approval wait is tied to (event-ingest US-005 AC3). */
export interface ToolRef {
  agentId: string
  tool: string
  toolUseId?: string
}

/**
 * Who an approval wait blocks. Set from the permission prompt: the agent named by its
 * `agent_id` (with that agent's open tool calls), else every tool call open at that moment
 * (and their agents), else the main agent. The scope shrinks as scoped calls end or scoped
 * agents move on (new tool, SubagentStop); the wait clears when no agent is left, or on
 * UserPromptSubmit / Stop / an `idle_prompt` Notification / SessionEnd (a prompt denied with
 * Esc sends no event of its own; glanceability US-002). UserPromptSubmit and `idle_prompt`
 * also end the main agent's scoped calls (the denied call never gets its PostToolUse). Agents
 * removed from the session (subagent cap, done grace period) are dropped from the scope; if
 * none is left the wait stays on the main agent (`orphaned`).
 */
export interface ApprovalScope {
  /** Agents to show as blocked (the office highlights them). Never empty. */
  agentIds: string[]
  /** Open tool calls of those agents the wait is tied to; empty for an agent-level wait. */
  tools: ToolRef[]
  /**
   * Every blocked agent was removed before the prompt was seen to end: the wait is shown on the
   * main agent and ends only on UserPromptSubmit / Stop / SessionEnd or a new prompt.
   */
  orphaned?: true
}

/** One Claude Code session (event-ingest US-005 AC1–AC4). Keyed by `session_id`. */
export interface SessionState {
  id: string
  /** Basename of the session's cwd (may be empty). */
  project: string
  status: SessionStatus
  /** Set while Claude Code waits for the user: tool approval or a new prompt. */
  waiting?: 'approval' | 'input'
  /** Present exactly when `waiting` is 'approval': who is blocked on the prompt (AC3). */
  approval?: ApprovalScope
  /**
   * Present exactly when `waiting` is 'approval': when the wait started (main clock, ms since
   * the epoch). Kept while the wait stays (a second prompt does not reset it); glanceability
   * US-002 derives the wait age and `stale?` from it (`src/shared/attention.ts`).
   */
  waitingSince?: number
  /**
   * Snapshot only (never set by the reducer): approval notifications of this session are muted
   * for this run (glanceability US-004). Main adds it from its runtime mute store.
   */
  muted?: true
  /**
   * Snapshot only (never set by the reducer): the session belongs to a run started from the app
   * (command-center US-001 AC2, ADR-010 decision 5). Main adds it from its run registry.
   */
  appRun?: true
  /** Main agent under `MAIN_AGENT_ID`, subagents under their `agent_id`. */
  agents: Record<string, AgentState>
  /** When the last event of this session arrived. */
  lastEventAt: number
}

/** One story row of a 10x project's story board (tenx-board US-003; display strings only). */
export interface TenxStoryRow {
  id: string
  title: string
  status: string
}

/**
 * One 10x project on the office whiteboard (tenx-board, ADR-008 decision 5). Sanitised display
 * strings only — never a path: `project` is the cwd's basename and `key` an opaque id.
 */
export interface TenxProject {
  /** Opaque stable id (`p` + counter), never derived from the path. */
  key: string
  /** Basename of the project's cwd. */
  project: string
  /** `unknown` when `.10x/state.json` could not be read or parsed (other fields are `—`). */
  status: 'ok' | 'unknown'
  /** Active epic slug, `—` when none. */
  epic: string
  /** Phase code (`roadmap`, `0`…`6`, `integration`, `closing`), `?` when unrecognised. */
  phase: string
  /** Readable phase (`P4 build`, `integ`, …). */
  phaseLabel: string
  /** Active story id, `—` when none. */
  story: string
  /** The epic interrupted by the maintenance track, if any. */
  paused?: { epic: string; phaseLabel: string; story: string }
  /** Story board rows; undefined = unavailable (US-003). */
  stories?: TenxStoryRow[]
  activeStory?: string
}

/** The whiteboard model: 10x projects of live sessions, ordered by first-seen. */
export interface TenxBoard {
  /** The first projects (main publishes at most 16). */
  projects: TenxProject[]
  /** Live 10x projects beyond the cap, not sent (absent when none). */
  more?: number
}

/** The whole live model: every known session on this machine. */
export interface OfficeState {
  sessions: Record<string, SessionState>
  /** When the state last changed (0 = never). */
  updatedAt: number
  /**
   * Snapshot only (never set by the reducer): the 10x whiteboard, added by main from its board
   * service (tenx-board US-001). Absent when no live session is in a 10x project.
   */
  tenx?: TenxBoard
  /**
   * Snapshot only (never set by the reducer): runs started from the app, oldest first
   * (command-center US-001). Absent when there are none. No paths and no task text.
   */
  runs?: RunView[]
}

/** Longest task text a run accepts, in UTF-16 units (command-center design §1). */
export const RUN_TASK_MAX_CHARS = 8_000

/** Runs that may be live (starting or running) at once (ADR-010 decision 6). */
export const MAX_CONCURRENT_RUNS = 2

/** Lifecycle of an app-started run (ADR-010, design §3). */
export type RunStatus = 'starting' | 'running' | 'done' | 'failed' | 'stopped'

/** One app-started run as the renderer sees it (design §3). Display strings only. */
export interface RunView {
  /** Opaque run id (also `PIXEL_OFFICE_RUN_ID` in the run's environment). */
  id: string
  /** Basename of the run's folder (sanitised); never the path. */
  projectName: string
  status: RunStatus
  /** Main clock, ms since the epoch. */
  startedAt: number
  endedAt?: number
  /** Process exit code; absent while live, or when the process ended by a signal / never started. */
  exitCode?: number
  /** The final result text (sanitised, ≤ RUN_SUMMARY_MAX_CHARS) or a fixed message. */
  summary?: string
  /**
   * Live run with no stream output and no hook event for RUN_IDLE_LIMIT_MINUTES (command-center
   * US-004 AC3): possibly stuck. Never killed automatically; cleared by any output or event.
   */
  stuck?: true
  /**
   * Permission requests of this live run waiting for the user (command-center US-003), oldest
   * first. Absent when there are none.
   */
  pending?: ApprovalView[]
  /**
   * The run's Claude Code session id once its stream-json `init` arrived (design §2): the
   * approval card sits on that session's character. Absent before `init`.
   */
  sessionId?: string
}

/** One pending permission request of an app-started run, as its approval card shows it. */
export interface ApprovalView {
  /** Opaque id from main; `decideRun` names it. */
  requestId: string
  /** Tool name (sanitised, ≤ 64 chars). */
  tool: string
  /**
   * One-line summary of the tool input, per tool (command / path / URL / pattern; Write and Edit
   * path plus content head and tail; other tools `key: value` pairs), control and bidi characters
   * removed, ≤ APPROVAL_PREVIEW_MAX_CHARS; a fixed "Input not shown — Deny if unsure" when nothing
   * printable is left.
   */
  preview: string
  /** Main clock (ms since the epoch) when the request is denied for lack of an answer. */
  deadline: number
}

/** Longest tool input preview on an approval card (design §4). */
export const APPROVAL_PREVIEW_MAX_CHARS = 300

/** `decideRun` argument: the user's Allow or Deny for one pending request. */
export interface RunDecideRequest {
  runId: string
  requestId: string
  decision: 'allow' | 'deny'
}

/** `ok: false` when there was no such pending request (nothing was answered). */
export interface RunDecideResult {
  ok: boolean
}

/** Idle limit of a run before the panel suggests Stop (ADR-010 decision 6). */
export const RUN_IDLE_LIMIT_MINUTES = 30

/** `stopRun` argument: the id of a listed run (command-center US-004). */
export interface RunStopRequest {
  runId: string
}

/** `ok: false` when the run is unknown or already ended (nothing was signalled). */
export interface RunStopResult {
  ok: boolean
}

/** Longest result summary shown for a run (design §2). */
export const RUN_SUMMARY_MAX_CHARS = 2_000

/** A folder the user may start a run in: an opaque key and a display name (`~/…/name`). */
export interface ProjectOption {
  key: string
  name: string
}

/** `startRun` argument: a key from `listProjects` and the task text. */
export interface RunStartRequest {
  projectKey: string
  task: string
}

/** Why a run was refused (nothing was spawned). */
export type RunStartError =
  | 'invalid-task'
  | 'task-nul'
  | 'task-too-long'
  | 'invalid-project'
  | 'not-owned'
  | 'needs-trust'
  | 'busy'
  | 'cli-not-found'
  | 'cli-unsupported'
  | 'cli-unreadable'
  | 'spawn-failed'
  | 'folder-changed'
  | 'closing'

export type RunStartResult =
  { ok: true; runId: string } | { ok: false; error: RunStartError; message: string }

/** `trustProject` argument: a key from `listProjects` (ADR-011). */
export interface ProjectTrustRequest {
  projectKey: string
}

export type ProjectTrustResult =
  { ok: true } | { ok: false; error: 'invalid-project' | 'not-owned'; message: string }

/** Why a chosen folder was not added (command-center US-002). */
export type ProjectChooseRefusal =
  | 'canceled'
  | 'busy'
  | 'unavailable'
  | 'home'
  | 'system'
  | 'missing'
  | 'not-directory'
  | 'not-owned'
  | 'unsupported'

/** `chooseProject` result: the chosen folder's key and display name, or a fixed refusal. */
export type ProjectChooseResult =
  | { ok: true; key: string; name: string }
  | { ok: false; reason: ProjectChooseRefusal; message: string }

/** Why deleting the recordings failed (replay US-005): fixed reasons, never a path. */
export type RecordingsDeleteError = 'store-refused' | 'delete-failed' | 'dialog-failed'

/** Result of `pixel:recordings-delete` (replay US-005). */
export type RecordingsDeleteResult =
  { deleted: number } | { cancelled: true } | { error: RecordingsDeleteError }

/** Why the recordings could not be listed (replay US-002): fixed reasons, never a path. */
export type RecordingsListError = 'store-refused' | 'read-failed'

/**
 * One recorded session as the History list shows it (replay US-002). `handle` is an opaque
 * number valid for the listing it came from only; no session id, path or day name is sent.
 */
export interface RecordingRow {
  handle: number
  /** Project basename, display-sanitised ('' when the session had none). */
  project: string
  /** First recorded event (ms since the epoch). */
  startedAt: number
  /** First to last recorded event. */
  durationMs: number
  /** Most agents at once (main + subagents). */
  agents: number
  /** Approval waits (permission prompts). */
  waits: number
  /** `ended` (SessionEnd seen), `live` (in the office now) or `quiet` (neither). */
  state: 'ended' | 'quiet' | 'live'
  /** Recorded events. */
  events: number
  /** Some of its records were pruned: a replay would be incomplete. */
  unavailable?: true
}

/** Result of `pixel:recordings-list` (replay US-002): newest first, at most 200 rows. */
/**
 * Why new sessions are or are not recorded (maintenance US-007): `off` = the preference is off;
 * `failed` = the writer turned off after an error this run (a relaunch resumes); `paused` = the
 * daily cap was reached today (resumes the next local day); `on` otherwise. When several hold:
 * off > failed > paused > on.
 */
export type RecordingState = 'on' | 'off' | 'failed' | 'paused'

export interface RecordingsListResult {
  rows: RecordingRow[]
  /** Recorded sessions in total (rows are capped). */
  total: number
  /** Recording is on (preference on and not turned off by an error). */
  recording: boolean
  /**
   * Main always sends it; the renderer still treats a missing / unknown value like `recording`
   * alone (maintenance US-007).
   */
  recordingState?: RecordingState
  error?: RecordingsListError
}

/** Replay speeds (ADR-012 decision 5). */
export const REPLAY_SPEEDS = [1, 4, 16] as const
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

export function isReplaySpeed(value: unknown): value is ReplaySpeed {
  return value === 1 || value === 4 || value === 16
}

/**
 * One replay frame, `pixel:replay-state` (replay US-003, ADR-012 decision 5). Sent only to the
 * window that started the replay, at most 10/s, held while that window is hidden (the latest
 * frame arrives on show). `state` holds the replayed session only (no tenx, runs or mutes) and
 * is built by the same reducer as live state; it must never feed attention (tray, notifications,
 * sounds, approval cards, cues).
 */
export interface ReplayStatePush {
  /** The row handle the replay was started with. */
  handle: number
  state: OfficeState
  /**
   * The replay's current position on the recording's clock (ms since the epoch,
   * `start ≤ t ≤ end`). Use it as "now" for anything time-based in the replayed state.
   */
  t: number
  /** First and last recorded event (ms since the epoch). */
  start: number
  end: number
  playing: boolean
  speed: ReplaySpeed
  /** Only the first REPLAY_MAX_EVENTS events of the session are replayed. */
  truncated: boolean
  /**
   * Where approval waits began (the reducer's rule: a session gets a new `waitingSince`; a
   * second prompt during the same wait adds none), ms after `start`, ascending, deduped, the
   * same for every frame of a replay. At most REPLAY_MAX_MARKS (200); more are thinned evenly,
   * first and last kept (replay US-004).
   */
  marks: number[]
}

/** Why a replay ended (fixed reasons). */
export type ReplayEndReason = 'user' | 'deleted' | 'window-closed' | 'quit' | 'error' | 'invalid'

/** `pixel:replay-ended` payload. */
export interface ReplayEnded {
  reason: ReplayEndReason
}

/** Why a replay did not start: a stale/unknown handle or nothing replayable, or a read error. */
export type ReplayStartError = 'invalid' | 'error'

/** Result of `pixel:replay-start`. */
export type ReplayStartResult =
  | { ok: true; start: number; end: number; events: number; truncated: boolean }
  | { ok: false; error: ReplayStartError }

/** The confirmation shown before the first run in a folder (ADR-011 decision 2, verbatim). */
export const PROJECT_TRUST_WARNING =
  "Claude Code runs here without its usual trust prompt; this folder's Claude Code settings (allow rules, hooks, MCP servers) apply without asking. Trust this folder?"

/** Key and id of the main agent in `SessionState.agents`. */
export const MAIN_AGENT_ID = 'main'

/** What the agent does right now: its most recently started tool call, if any. */
export function currentActivity(agent: AgentState): AgentActivity | undefined {
  return agent.activities?.at(-1)
}

/** Ingest counters of one listener since launch (event-ingest US-007 AC2, SRE G5). */
export interface TransportCounters {
  /** Events accepted (202). */
  accepted: number
  /** Refused requests by HTTP status code, e.g. `{ "401": 3, "413": 1 }`. `/health` 200 is not counted. */
  rejected: Record<string, number>
  /** When the last event was accepted, ms since the epoch (0 = never). */
  lastEventAt: number
}

/** In-memory ingest counters for the debug view. Never served on the unauthenticated `/health`. */
export interface IngestStats {
  socket: TransportCounters
  tcp: TransportCounters
}

/** The TCP listener (127.0.0.1, manual/debug use). */
export type TcpEndpointStatus =
  | { state: 'listening'; host: string; port: number }
  | { state: 'error'; code: 'EADDRINUSE' | string; port: number; message: string }

/** The Unix-socket listener used by the hooks (ADR-002). */
export type SocketEndpointStatus =
  | { state: 'listening'; path: string }
  | { state: 'error'; code: 'SOCKET_IN_USE' | string; path: string; message: string }

/**
 * State of the local event server, as reported to the renderer: one entry per endpoint.
 * `state` is 'listening' only when every configured endpoint listens.
 */
export interface ServerStatus {
  state: 'listening' | 'error'
  tcp: TcpEndpointStatus
  /** Absent when the server was started without a socket path. */
  socket?: SocketEndpointStatus
  /**
   * Set (with `state` 'error') when the window's renderer crashed again within 10 s of the
   * previous crash and auto-reload stopped (maintenance US-001 AC3). Sticky for the run.
   */
  renderer?: { state: 'error'; message: string }
}

/** Fixed IPC channel names (ADR-001). Wiring lives in main/preload (US-002 T2, US-003). */
export const IPC_CHANNELS = {
  /** main -> renderer: `IngestEvent` */
  event: 'pixel:event',
  /** main -> renderer: `ServerStatus` */
  status: 'pixel:status',
  /** renderer -> main (invoke): returns `ServerStatus` */
  getStatus: 'pixel:get-status',
  /** renderer -> main (invoke): returns `HooksStatus` */
  hooksStatus: 'pixel:hooks-status',
  /** renderer -> main (invoke, `HooksAction`): returns `HooksPlanResult` */
  hooksPlan: 'pixel:hooks-plan',
  /** renderer -> main (invoke, plan id): returns `HooksApplyResult` */
  hooksApply: 'pixel:hooks-apply',
  /** renderer -> main (invoke, no arguments): returns `HooksStatus` without the token notice */
  hooksDismissTokenNotice: 'pixel:hooks-dismiss-token-notice',
  /** main -> renderer: `OfficeState` snapshot (throttled, ≤ 10/s) */
  state: 'pixel:state',
  /** renderer -> main (invoke): returns the current `OfficeState` */
  getState: 'pixel:get-state',
  /** renderer -> main (invoke): returns `IngestStats` (debug view) */
  getIngestStats: 'pixel:get-ingest-stats',
  /** renderer -> main (invoke): returns `UiPrefs` (ADR-004 §6 `prefs:get`) */
  prefsGet: 'pixel:prefs-get',
  /** renderer -> main (invoke, `UiPrefKey`, boolean): returns `UiPrefs` (`prefs:set`) */
  prefsSet: 'pixel:prefs-set',
  /** renderer -> main (invoke, session id, boolean): returns the new mute flag (`session:mute`) */
  sessionMute: 'pixel:session-mute',
  /** main -> renderer: `UiPrefs` after a change (`prefs`) */
  prefs: 'pixel:prefs',
  /** main -> renderer: `SelectSessionRequest` after a tray/notification click (`ui:select`) */
  uiSelect: 'pixel:ui-select',
  /** renderer -> main (invoke, no arguments): returns `ProjectOption[]` (`projects:list`) */
  projectsList: 'pixel:projects-list',
  /** renderer -> main (invoke, `RunStartRequest`): returns `RunStartResult` (`runs:start`) */
  runsStart: 'pixel:runs-start',
  /** renderer -> main (invoke, `ProjectTrustRequest`): returns `ProjectTrustResult` (ADR-011) */
  projectsTrust: 'pixel:projects-trust',
  /** renderer -> main (invoke, no arguments): returns `ProjectChooseResult` (US-002) */
  projectsChoose: 'pixel:projects-choose',
  /** renderer -> main (invoke, `RunStopRequest`): returns `RunStopResult` (`runs:stop`) */
  runsStop: 'pixel:runs-stop',
  /** renderer -> main (invoke, `RunDecideRequest`): returns `RunDecideResult` (`runs:decide`) */
  runsDecide: 'pixel:runs-decide',
  /** renderer -> main (invoke, no arguments): returns `RecordingsDeleteResult` (replay US-005) */
  recordingsDelete: 'pixel:recordings-delete',
  /** renderer -> main (invoke, no arguments): returns `RecordingsListResult` (replay US-002) */
  recordingsList: 'pixel:recordings-list',
  /** main -> renderer: no payload; the recordings changed (deleted / recording toggled, US-002) */
  recordingsChanged: 'pixel:recordings-changed',
  /** renderer -> main (invoke, row handle): returns `ReplayStartResult` (replay US-003) */
  replayStart: 'pixel:replay-start',
  /** renderer -> main (invoke, no arguments): returns boolean */
  replayStop: 'pixel:replay-stop',
  /** renderer -> main (invoke, no arguments): returns boolean */
  replayPlay: 'pixel:replay-play',
  /** renderer -> main (invoke, no arguments): returns boolean */
  replayPause: 'pixel:replay-pause',
  /** renderer -> main (invoke, `ReplaySpeed`): returns boolean */
  replaySpeed: 'pixel:replay-speed',
  /** renderer -> main (invoke, finite number: ms after the session's start): returns boolean */
  replaySeek: 'pixel:replay-seek',
  /** main -> renderer: `ReplayStatePush` (owning window only, ≤ 10/s, held while hidden) */
  replayState: 'pixel:replay-state',
  /** main -> renderer: `ReplayEnded` */
  replayEnded: 'pixel:replay-ended'
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]
