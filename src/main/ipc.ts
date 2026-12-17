// IPC wiring for the fixed ADR-001 channels. Only the app's own page may talk to main.
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import {
  IPC_CHANNELS,
  isReplaySpeed,
  type IngestEvent,
  type OfficeState,
  type RecordingsDeleteResult,
  type RecordingsListResult,
  type ReplaySpeed,
  type ServerStatus
} from '../shared/types'
import { EVENT_BUFFER_SIZE } from './eventBuffer'
import type { IngestCounters } from './counters'
import type { EventBus } from './eventBus'
import type { HooksService } from './hooks/service'
import type { Logger } from './logger'
import type { MuteStore } from './mutes'
import type { ProjectList } from './projects'
import { isUiPrefKey, uiPrefsOf, type PrefsStore } from './prefs'
import { createPushGate, type PushGate } from './pushGate'
import type { ReplayController, ReplayOutput } from './replay/controller'
import { createReplayPushGate, type ReplayPushGate } from './replay/push'
import { isAllowedNavigation } from './security'
import {
  createVisibilityReconciler,
  VISIBILITY_MISMATCH_MESSAGE,
  type VisibilityTrigger
} from './windowVisibility'
import {
  handleStartRequest,
  handleStopRequest,
  handleTrustRequest,
  type RunManager
} from './runs/manager'
import { handleDecideRequest, type Approvals } from './runs/approvals'
import { toSnapshot, type RunsSnapshotSource } from './state/snapshot'
import type { StateStore } from './state/store'
import type { TenxBoardService } from './tenx/service'

export interface IpcOptions {
  bus: EventBus
  /** Latest server status; resolves once the server has started (or failed to). */
  getStatus: () => Promise<ServerStatus>
  /** URL of the app's own page (dev server or `app://pixel-office/index.html`). */
  appUrl: () => string
  logger: Logger
  /** Backs `pixel:hooks-status` / `-plan` / `-apply` / `-dismiss-token-notice`. */
  hooks: HooksService
  /** Backs `pixel:get-state`; its (throttled) change notifications become `pixel:state`. */
  state: Pick<StateStore, 'getState' | 'subscribe'>
  /** Backs `pixel:get-ingest-stats` (debug view only; never on `/health`). */
  counters: Pick<IngestCounters, 'snapshot'>
  /** Backs `pixel:prefs-get` / `-set`; its changes become `pixel:prefs` (glanceability US-003). */
  prefs: Pick<PrefsStore, 'get' | 'set' | 'onChange'>
  /** Backs `pixel:session-mute` (runtime only); muted sessions are flagged in the snapshots. */
  mutes: Pick<MuteStore, 'set' | 'isMuted' | 'onChange'>
  /**
   * The 10x whiteboard (tenx-board US-001): its model rides in every snapshot, a change is
   * re-pushed like a mute change, and it polls only while an app window is visible.
   */
  tenx?: Pick<TenxBoardService, 'board' | 'onChange' | 'setVisible' | 'onPoll'>
  /**
   * App-started runs (command-center US-001): `pixel:runs-start` / `pixel:runs-stop` (US-004) /
   * `pixel:projects-list` / `pixel:projects-trust` (ADR-011) / `pixel:projects-choose` (US-002);
   * the runs ride in every snapshot (sessions flagged `appRun`) and a run change is re-pushed.
   */
  runs?: {
    manager: Pick<RunManager, 'start' | 'stop' | 'list' | 'isAppRun' | 'onChange'>
    projects: Pick<ProjectList, 'list' | 'resolve' | 'trust' | 'choose'>
    /**
     * US-002: shows the native folder dialog for the requesting window; resolves to the chosen
     * absolute path or undefined (cancelled). Without it `pixel:projects-choose` is not served.
     */
    pickFolder?: (sender: WebContents) => Promise<string | undefined>
    /**
     * US-003: pending approvals ride in each run's view (`pending`), a change is re-pushed, and
     * `pixel:runs-decide` answers one of them.
     */
    approvals?: Pick<Approvals, 'decide' | 'pendingFor' | 'onChange'>
  }
  /**
   * Recordings (replay US-005): `pixel:recordings-delete` takes no renderer arguments; main asks
   * for confirmation in a native dialog on the requesting window, then deletes.
   */
  recordings?: {
    deleteAll: (sender: WebContents) => Promise<RecordingsDeleteResult>
    /** US-002: `pixel:recordings-list` (no renderer arguments): rows with opaque handles. */
    list?: () => Promise<RecordingsListResult>
    /**
     * US-002: subscribes to "the recordings changed" (deleted from any path, recording toggled);
     * each change becomes a `pixel:recordings-changed` push without a payload.
     */
    onChange?: (listener: () => void) => void
  }
  /**
   * Replay (US-003): builds the controller around the output ipc.ts provides — frames go to the
   * owning window only, through a visibility gate of their own (never the live gate or its
   * buffer). Serves `pixel:replay-start` / `-stop` / `-play` / `-pause` / `-speed` / `-seek`; a window that
   * closes or reloads ends its replay.
   */
  replay?: (output: ReplayOutput<WebContents>) => ReplayController<WebContents>
}

export interface IpcPushes {
  /** Sends `pixel:ui-select` to the app's windows (after a tray / notification click). */
  selectSession: (sessionId: string) => void
  /** The replay controller built from `IpcOptions.replay` (delete-all and quit end it). */
  replay?: ReplayController<WebContents>
}

// Argument validators for `handleTrustedFromWith`: return the checked args or throw fixed text.
/** No renderer arguments: anything sent is dropped. */
export const noArgs = (): [] => []

/**
 * `replay-start(handle)`: a positive safe integer (the listing's handle shape); whether it is in
 * the latest listing is decided by `listing.resolve` (a fixed `invalid` refusal).
 */
export function replayHandleArgs(args: readonly unknown[]): [number] {
  const [handle] = args
  if (typeof handle !== 'number' || !Number.isSafeInteger(handle) || handle <= 0) {
    throw new Error('invalid replay handle')
  }
  return [handle]
}

/**
 * `replay-seek(offset)`: one finite number, ms after the session's start (the controller clamps
 * it to the session).
 */
export function replaySeekArgs(args: readonly unknown[]): [number] {
  const [offset] = args
  if (typeof offset !== 'number' || !Number.isFinite(offset)) {
    throw new Error('invalid replay seek')
  }
  return [offset]
}

/** `replay-speed(speed)`: 1, 4 or 16. */
export function replaySpeedArgs(args: readonly unknown[]): [ReplaySpeed] {
  const [speed] = args
  if (!isReplaySpeed(speed)) throw new Error('invalid replay speed')
  return [speed]
}

/**
 * Registers `pixel:get-status`, `pixel:get-state`, `pixel:get-ingest-stats`, the `pixel:hooks-*`
 * and the `pixel:prefs-*` / `pixel:session-mute` handlers, forwards bus status changes as
 * `pixel:status`, bus events as `pixel:event`, state changes as `pixel:state` and preference
 * changes as `pixel:prefs`. `pixel:state` / `pixel:event` are held while a window is hidden or
 * minimised (ADR-006). Must be called before any window is created.
 */
export function registerIpc({
  bus,
  getStatus,
  appUrl,
  logger,
  hooks,
  state,
  counters,
  prefs,
  mutes,
  tenx,
  runs,
  recordings,
  replay
}: IpcOptions): IpcPushes {
  /**
   * Invoke handler that only answers the app's own page. `onTrusted` runs first, with the sender,
   * for a request that passed the check.
   */
  function handleTrusted(
    channel: string,
    handler: (...args: unknown[]) => Promise<unknown>,
    onTrusted?: (sender: WebContents) => void
  ): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      checkSender(channel, event)
      onTrusted?.(event.sender)
      return handler(...args)
    })
  }

  /** Throws unless the invoke comes from the app's own page. */
  function checkSender(channel: string, event: IpcMainInvokeEvent): void {
    const url = event.senderFrame?.url
    if (!url || !isAllowedNavigation(url, appUrl())) {
      logger.warn('rejected IPC from untrusted sender', { channel })
      throw new Error('forbidden sender')
    }
  }

  /**
   * Like `handleTrusted`, for a handler that needs the sender and takes no renderer arguments
   * (anything sent is dropped). For arguments use `handleTrustedFromWith`.
   */
  function handleTrustedFrom(
    channel: string,
    handler: (sender: WebContents) => Promise<unknown>
  ): void {
    handleTrustedFromWith(channel, noArgs, handler)
  }

  /**
   * Like `handleTrustedFrom`, with the renderer's arguments: `validate` runs after the sender
   * check and before the handler, and throws (fixed text) on anything invalid. The handler only
   * ever sees what `validate` returned (RP-US003-L2).
   */
  function handleTrustedFromWith<A extends unknown[]>(
    channel: string,
    validate: (args: readonly unknown[]) => A,
    handler: (sender: WebContents, ...args: A) => Promise<unknown>
  ): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      checkSender(channel, event)
      return handler(event.sender, ...validate(args))
    })
  }

  handleTrusted(IPC_CHANNELS.getStatus, () => getStatus())
  // Arguments are validated by the service (action enum, plan id format).
  handleTrusted(IPC_CHANNELS.hooksStatus, () => hooks.status())
  handleTrusted(IPC_CHANNELS.hooksPlan, (action) => hooks.plan(action))
  handleTrusted(IPC_CHANNELS.hooksApply, (planId) => hooks.apply(planId))
  handleTrusted(IPC_CHANNELS.hooksDismissTokenNotice, (...args) =>
    hooks.dismissTokenNotice(...args)
  )
  if (runs) {
    // The renderer gets keys and display names; the key is resolved to its folder here.
    handleTrusted(IPC_CHANNELS.projectsList, () => runs.projects.list())
    handleTrusted(IPC_CHANNELS.runsStart, (request) =>
      handleStartRequest(request, { projects: runs.projects, manager: runs.manager })
    )
    // US-004: Stop; the run id is shape-checked, unknown / ended runs are no-ops.
    handleTrusted(IPC_CHANNELS.runsStop, async (request) =>
      handleStopRequest(request, { manager: runs.manager })
    )
    // ADR-011: the user's explicit "Trust & Run" for a listed key; main records the folder.
    handleTrusted(IPC_CHANNELS.projectsTrust, (request) =>
      handleTrustRequest(request, { projects: runs.projects })
    )
    // US-002: main's native folder dialog; the renderer sends nothing, gets a key + name back.
    const pickFolder = runs.pickFolder
    if (pickFolder) {
      handleTrustedFrom(IPC_CHANNELS.projectsChoose, (sender) =>
        runs.projects.choose(() => pickFolder(sender))
      )
    }
    // US-003: the user's Allow / Deny, the only way a pending approval is allowed.
    const approvals = runs.approvals
    if (approvals) {
      handleTrusted(IPC_CHANNELS.runsDecide, async (request) =>
        handleDecideRequest(request, { approvals })
      )
    }
  }
  if (recordings) {
    // US-005: no arguments; the confirmation happens in main, never in the renderer.
    handleTrustedFrom(IPC_CHANNELS.recordingsDelete, (sender) => recordings.deleteAll(sender))
    // US-002: no arguments either (anything sent is ignored); main's index, opaque handles only.
    const list = recordings.list
    if (list) handleTrustedFrom(IPC_CHANNELS.recordingsList, () => list())
  }
  const runsSource: RunsSnapshotSource | undefined = runs && {
    list: () => {
      const views = runs.manager.list()
      const approvals = runs.approvals
      if (!approvals) return views
      return views.map((view) => {
        const pending = approvals.pendingFor(view.id)
        return pending.length > 0 ? { ...view, pending } : view
      })
    },
    isAppRun: (sessionId) => runs.manager.isAppRun(sessionId)
  }
  const snapshotOf = (current: OfficeState): OfficeState =>
    toSnapshot(current, mutes.isMuted, tenx?.board(), runsSource)
  // US-006 / OL-SRE-7: the renderer asks on show, so its window's real state is checked first; a
  // visible window the gate thought hidden gets its snapshot, replay and live pushes again.
  handleTrusted(
    IPC_CHANNELS.getState,
    async () => snapshotOf(state.getState()),
    (sender) => windows.reconcile(sender, 'getState')
  )
  handleTrusted(IPC_CHANNELS.getIngestStats, async () => counters.snapshot())
  // Booleans only: bounds are main-owned (US-007) and never cross to the renderer.
  handleTrusted(IPC_CHANNELS.prefsGet, async () => uiPrefsOf(prefs.get()))
  handleTrusted(IPC_CHANNELS.prefsSet, async (key, value) => {
    if (!isUiPrefKey(key) || typeof value !== 'boolean') throw new Error('invalid preference')
    return uiPrefsOf(prefs.set(key, value))
  })
  handleTrusted(IPC_CHANNELS.sessionMute, async (sessionId, muted) => {
    try {
      return mutes.set(sessionId, muted)
    } catch {
      throw new Error('invalid mute request')
    }
  })

  const sendToApp = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedContents(win.webContents, appUrl())) win.webContents.send(channel, payload)
    }
  }
  prefs.onChange((current, changed) => {
    if (isUiPrefKey(changed)) sendToApp(IPC_CHANNELS.prefs, uiPrefsOf(current))
  })
  // US-002: no payload (the renderer re-lists through the trusted handler). Rare, so sent like
  // `pixel:prefs` to every app window; a hidden one re-lists when its History is next shown.
  recordings?.onChange?.(() => sendToApp(IPC_CHANNELS.recordingsChanged, undefined))

  const gate = createPushGate<OfficeState, IngestEvent>({
    bufferSize: EVENT_BUFFER_SIZE,
    snapshot: () => snapshotOf(state.getState()),
    onGap: (dropped) => logger.info('hidden window missed more events than buffered', { dropped }),
    // After a window's show snapshot: the board refreshes and re-pushes if it changed meanwhile.
    onVisibleChange: (visible) => tenx?.setVisible(visible)
  })
  // Replay frames (US-003): own gate, same visibility input as the live gate.
  const replayGate = createReplayPushGate<WebContents>()
  let replayController: ReplayController<WebContents> | undefined
  const windows = trackWindows(
    gate,
    appUrl,
    (mismatch) => logger.info(VISIBILITY_MISMATCH_MESSAGE, { ...mismatch }),
    replayGate,
    (contents) => replayController?.ownerGone(contents)
  )
  if (replay) {
    const controller = replay({
      state: (owner, push) => {
        // Like a live push: the window's real state is checked first.
        windows.reconcile(owner, 'push')
        replayGate.state(owner, push)
      },
      ended: (owner, reason) => replayGate.ended(owner, reason)
    })
    replayController = controller
    // A handle of the latest listing (resolved in main); anything else is a fixed refusal.
    handleTrustedFromWith(IPC_CHANNELS.replayStart, replayHandleArgs, (sender, handle) =>
      controller.start(handle, sender)
    )
    handleTrustedFromWith(IPC_CHANNELS.replayStop, noArgs, async (sender) =>
      controller.stop(sender)
    )
    handleTrustedFromWith(IPC_CHANNELS.replayPlay, noArgs, async (sender) =>
      controller.play(sender)
    )
    handleTrustedFromWith(IPC_CHANNELS.replayPause, noArgs, async (sender) =>
      controller.pause(sender)
    )
    handleTrustedFromWith(IPC_CHANNELS.replaySpeed, replaySpeedArgs, async (sender, speed) =>
      controller.setSpeed(sender, speed)
    )
    handleTrustedFromWith(IPC_CHANNELS.replaySeek, replaySeekArgs, async (sender, offset) =>
      controller.seek(sender, offset)
    )
  }
  bus.on('event', (event) => gate.event(event))
  // The store already coalesces changes (one notification per STATE_PUSH_INTERVAL_MS, latest
  // state), so each notification is pushed as is. A page that loads later asks `getState`.
  // Each push re-checks the real window state first (US-006: a hide or show main missed); a
  // window that re-check un-gates got the current snapshot with its show, not twice (US-010).
  const pushState = (current: OfficeState): void => {
    gate.state(
      () => snapshotOf(current),
      () => windows.reconcileAll('push')
    )
  }
  state.subscribe(pushState)
  // A mute change (panel, tray, SessionEnd) is not a state change: push the flag at once.
  mutes.onChange(() => pushState(state.getState()))
  // Same for a 10x board change (file edited, project appeared / left).
  tenx?.onChange(() => pushState(state.getState()))
  // And for a run change (started, running, session mapped, ended).
  runs?.manager.onChange(() => pushState(state.getState()))
  // And for an approval change (request arrived, answered, timed out, denied on stop).
  runs?.approvals?.onChange(() => pushState(state.getState()))
  // A board poll tick re-checks too: a window hidden without a `hide` event stops polling (TX-3).
  tenx?.onPoll(() => windows.reconcileAll('poll'))

  bus.on('status', (status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedContents(win.webContents, appUrl())) {
        win.webContents.send(IPC_CHANNELS.status, status)
      }
    }
  })

  return {
    // The click just showed the window, but macOS sends `show` / `focus` later: un-gate it now so
    // the snapshot (with the clicked session) and the replay arrive before the selection.
    selectSession: (sessionId) => {
      windows.reconcileAll('select')
      sendToApp(IPC_CHANNELS.uiSelect, { sessionId })
    },
    ...(replayController && { replay: replayController })
  }
}

interface TrackedWindows {
  /** Re-checks the real state of the window showing `contents` (no-op for an unknown one). */
  reconcile: (contents: WebContents, trigger: VisibilityTrigger) => void
  /** Re-checks every tracked window. */
  reconcileAll: (trigger: VisibilityTrigger) => void
}

/**
 * Feeds each app window into the push gate. Every bus event is buffered (last EVENT_BUFFER_SIZE);
 * a page gets the buffer replayed once it has finished loading and is visible, and only live
 * events after that. Hidden (hide / close-to-tray) or minimised windows get no `state` / `event`
 * pushes; on becoming visible they get the current snapshot, then the missed buffered events in
 * order (ADR-006). Main handles events and window notifications on one thread, so each event
 * reaches a given page at most once.
 *
 * The gate's input is always the window's real state, `isVisible() && !isMinimized()`, read at
 * hide / minimize / blur / show / restore / focus, on a trusted `getState`, before each state
 * push and at each 10x board poll tick. The event name is never trusted (US-006): a `hide` while
 * the window is still on screen keeps it visible, and a `win.hide()` that sent no `hide` event is
 * caught at the next check (or, if none came before the next `show`, that `show` re-runs the
 * show). Repeats are no-ops in the gate, so this cannot cause push storms.
 */
function trackWindows(
  gate: PushGate<OfficeState, IngestEvent>,
  appUrl: () => string,
  onMismatch: Parameters<typeof createVisibilityReconciler>[0],
  replayGate: ReplayPushGate<WebContents>,
  onDocumentGone: (contents: WebContents) => void
): TrackedWindows {
  const reconciler = createVisibilityReconciler(onMismatch)
  const byContents = new Map<WebContents, (trigger: VisibilityTrigger) => void>()
  app.on('browser-window-created', (_event, win) => {
    const contents = win.webContents
    const handle = gate.add(
      {
        trusted: () => isTrustedContents(contents, appUrl()),
        sendState: (snapshot) => contents.send(IPC_CHANNELS.state, snapshot),
        sendEvent: (event) => contents.send(IPC_CHANNELS.event, event)
      },
      win.isVisible() && !win.isMinimized()
    )
    const visible = win.isVisible() && !win.isMinimized()
    replayGate.add(
      contents,
      {
        trusted: () => isTrustedContents(contents, appUrl()),
        send: (channel, payload) => contents.send(channel, payload)
      },
      visible
    )
    const check = reconciler.track(win, (next) => {
      handle.setVisible(next)
      replayGate.setVisible(contents, next)
    })
    const reconcile = (trigger: VisibilityTrigger): void => {
      if (!win.isDestroyed()) check(trigger)
    }
    byContents.set(contents, reconcile)
    // A new document (initial load or reload) gets the replay once loaded; until then no live sends.
    contents.on('did-navigate', () => {
      handle.navigated()
      // A reloaded page has no replay: the old document's replay ends.
      onDocumentGone(contents)
    })
    contents.on('did-finish-load', () => handle.loaded())
    for (const trigger of ['hide', 'minimize', 'blur', 'show', 'restore', 'focus'] as const) {
      win.on(trigger as 'hide', () => reconcile(trigger))
    }
    win.once('closed', () => {
      byContents.delete(contents)
      handle.dispose()
      onDocumentGone(contents)
      replayGate.remove(contents)
    })
  })
  return {
    reconcile: (contents, trigger) => byContents.get(contents)?.(trigger),
    reconcileAll: (trigger) => {
      for (const reconcile of [...byContents.values()]) reconcile(trigger)
    }
  }
}

function isTrustedContents(contents: WebContents, appUrl: string): boolean {
  return !contents.isDestroyed() && isAllowedNavigation(contents.getURL(), appUrl)
}
