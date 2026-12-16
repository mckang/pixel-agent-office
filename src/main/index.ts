import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  protocol,
  screen,
  session,
  systemPreferences,
  type WebContents
} from 'electron'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  INSTRUMENT_ARG_PREFIX,
  VERSION_ARG_PREFIX,
  type IngestEvent,
  type OfficeState,
  type ServerStatus,
  type TokenRegenReason
} from '../shared/types'
import { appMenuTemplate, isAppMenuKey, MENU_IDS } from './appMenu'
import { APP_INDEX_URL, APP_SCHEME, createAppProtocolHandler } from './appProtocol'
import { alreadyRunningMessage, resolveLogsDir, resolvePort, resolveUserDataDir } from './config'
import {
  instrumentArg,
  instrumentationFor,
  testApprovalTimeoutMsFor,
  testClaudePathFor,
  testConfirmDeleteFor,
  testFolderDialogFor,
  testFolderPicker,
  testRecordOverridesFor,
  testRunIdleMsFor
} from './demo/gate'
import { startDemoScenario } from './demo/scenario'
import { EventBus } from './eventBus'
import { resolveClaudeSettingsPath, SETTINGS_PATH_ENV } from './hooks/installer'
import { createHooksService } from './hooks/service'
import { registerIpc } from './ipc'
import { createIngestCounters, type IngestCounters } from './counters'
import { createFileSink, createLogger, formatLogLine } from './logger'
import { createMuteStore, type MuteStore } from './mutes'
import {
  createNotificationHealth,
  createNotificationRecorder,
  createNotifier,
  isNotificationFailureReason,
  type NotificationContent,
  type NotificationHealth,
  type NotificationRecorder
} from './notify'
import { createElectronNotificationSink } from './notifyView'
import { createPrefsStore, type PrefsStore } from './prefs'
import { createProjectList } from './projects'
import { createRecordingsControl } from './replay/control'
import { createReplayController } from './replay/controller'
import {
  createListFailureLog,
  createRecordingsListing,
  createSessionIndex
} from './replay/sessionIndex'
import { RECORDINGS_DIR } from './replay/retention'
import { createRecorder, logRecordingState, recordingStateOf } from './replay/writer'
import { describeError, logProcessErrors } from './processErrors'
import { createCrashGuard, RENDERER_GAVE_UP_MESSAGE } from './rendererCrash'
import {
  createConsoleErrorForwarder,
  LOAD_FAILED_MESSAGE,
  loadFailure,
  type ConsoleErrorForwarder
} from './rendererHealth'
import { createApprovals } from './runs/approvals'
import { runWaitsOf, withRunApprovalWaits, type RunWaitMemory } from './runs/attention'
import { createCliResolver } from './runs/cli'
import { createRunManager } from './runs/manager'
import { createPermissionRefusals } from './runs/refusals'
import { buildRunSettings } from './runs/settings'
import { createTrustStore } from './runs/trust'
import { isAllowedNavigation, loopbackDevServerUrl } from './security'
import {
  combineStatus,
  createEventServer,
  type EventServer,
  type EventServerOptions
} from './server'
import { prepareSocketPath } from './socketPath'
import { createStateStore, STATE_PUSH_INTERVAL_MS } from './state/store'
import { createSessionCwdRegistry } from './tenx/registry'
import { findProjectRoot } from './tenx/root'
import { createTenxBoardService } from './tenx/service'
import { wireTenxRegistry } from './tenx/wiring'
import { loadToken, TOKEN_FILE_NAME, TokenPathError } from './token'
import { createTrayController, type TrayAction, type TrayController } from './tray'
import { createElectronTrayView, type ElectronTrayView, type TrayProbe } from './trayView'
import { minimumWindowSize } from './windowSize'
import {
  createWindowState,
  DEFAULT_WINDOW_SIZE,
  type DisplayInfo,
  type ManagedWindow,
  type Rect,
  type WindowStateController
} from './windowState'

const APP_TITLE = 'Pixel Office'
/** Upper bound for closing the event server on quit. */
const STOP_TIMEOUT_MS = 2_000
/** Bundled renderer served as `app://pixel-office/` (inside app.asar when packaged). */
const rendererRoot = join(import.meta.dirname, '../renderer')
const preloadScript = join(import.meta.dirname, '../preload/index.cjs')

// Sandbox every renderer by default (security US001-L3), including any future window that
// forgets `sandbox: true`. Must be called before the app is ready.
app.enableSandbox()

// `app://pixel-office` replaces file:// for the bundled renderer (ADR-003 §6, security
// US001-L2): a standard, secure origin so CSP 'self' means just the app. Before ready.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true } }
])

// Must run before `app` is ready (and before the single-instance lock, which is keyed on
// userData) so every userData consumer sees the override. Unpackaged runs get their own
// "Pixel Office (dev)" dir so they never collide with an installed build (US-005).
const userDataDir = resolveUserDataDir(process.env, {
  isPackaged: app.isPackaged,
  appDataDir: app.getPath('appData')
})
if (userDataDir) app.setPath('userData', userDataDir)

// One instance per userData dir (Electron keys the lock on it, so this runs after the
// override above): a second instance would race the first for the token file and the port.
const primaryInstance = app.requestSingleInstanceLock()

// Rotating main.log (maintenance US-001 AC1), opened by the primary instance only so two
// processes never rotate the same file. Failures leave console-only logging (AC4).
const logFile = primaryInstance
  ? createFileSink({
      dir: resolveLogsDir(process.env, {
        isPackaged: app.isPackaged,
        userDataDir: app.getPath('userData'),
        defaultLogsDir: () => app.getPath('logs')
      })
    })
  : undefined
const logger = createLogger({ scope: 'main', file: logFile })
// Dev/test only (ADR-003 §7): demo scenario, perf stats and the E2E scene summary. All off in a
// packaged build unless PIXEL_OFFICE_USER_DATA isolates the run.
const instrumentation = instrumentationFor(process.env, app.isPackaged)
const instrumentFlag = instrumentArg(instrumentation)
/**
 * Set once quitting starts (Cmd+Q, tray Quit, `app.quit()`): a renderer that goes away then is
 * not reloaded, and closing the window really closes it instead of hiding it to the tray.
 */
let quitting = false
/** Kept at module level so the Tray is never garbage-collected. */
let trayView: ElectronTrayView | undefined
/**
 * The app menu and the default menu it replaced, both kept alive for the whole run: letting the
 * replaced default menu be garbage-collected crashed the main process (SIGSEGV) under E2E load.
 */
const appMenus: Menu[] = []

/**
 * Dev server URL under `electron-vite dev` only. `import.meta.env.DEV` is a build-time
 * constant, so production bundles drop this branch and ignore the variable entirely.
 */
function devServerUrl(): string | undefined {
  if (!import.meta.env.DEV || app.isPackaged) return undefined
  return loopbackDevServerUrl(process.env['ELECTRON_RENDERER_URL'])
}

function appUrl(): string {
  return devServerUrl() ?? APP_INDEX_URL
}

/** Serves the bundled renderer on `app://pixel-office` (production only; dev uses the dev server). */
function registerAppProtocol(): void {
  if (devServerUrl()) return
  protocol.handle(
    APP_SCHEME,
    createAppProtocolHandler({
      root: rendererRoot,
      logger: createLogger({ scope: 'app-protocol', file: logFile })
    })
  )
}

function hardenWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedNavigation(url, appUrl())) event.preventDefault()
    })
  })
}

/** The app needs no web permissions (camera, notifications, ...): deny every request and check. */
function denyAllPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false)
  )
  session.defaultSession.setPermissionCheckHandler(() => false)
}

/**
 * A crashed renderer is logged and its page reloaded once; a second crash within 10 s is not
 * reloaded again (loop guard): the title and the status line say so instead (US-001 AC3).
 */
function watchRendererCrashes(win: BrowserWindow, onGaveUp: () => void): void {
  const guard = createCrashGuard()
  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error('renderer process gone', { reason: details.reason, exitCode: details.exitCode })
    if (quitting || win.isDestroyed()) return
    if (guard.onCrash() === 'reload') {
      logger.warn('reloading the window after a renderer crash')
      win.webContents.reload()
      return
    }
    logger.error('renderer crashed again within 10 s; not reloading')
    win.setTitle(`${APP_TITLE} — ${RENDERER_GAVE_UP_MESSAGE}`)
    onGaveUp()
  })
}

/**
 * Renderer failures that leave no crash (maintenance US-002): console errors (forwarded,
 * rate-limited), hangs, and a main frame that failed to load (title says so).
 */
function watchWindowHealth(win: BrowserWindow, consoleErrors: ConsoleErrorForwarder): void {
  // Electron 45: the event itself carries the details (the positional args are deprecated).
  win.webContents.on('console-message', (event) => {
    consoleErrors.onConsoleMessage(event.level, event.message)
  })
  win.on('unresponsive', () => logger.warn('window unresponsive'))
  win.on('responsive', () => logger.info('window responsive again'))
  win.webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    const failure = loadFailure(code, url, isMainFrame)
    if (!failure) return
    logger.error('window failed to load', failure)
    if (!win.isDestroyed()) win.setTitle(`${APP_TITLE} — ${LOAD_FAILED_MESSAGE}`)
  })
}

function createWindow(
  onRendererGaveUp: () => void,
  consoleErrors: ConsoleErrorForwarder,
  windowState: WindowStateController
): BrowserWindow {
  // Saved position / size (the compact rect while compact), clamped to a visible display.
  const bounds = windowState.initialBounds()
  const win = new BrowserWindow({
    title: APP_TITLE,
    width: bounds?.width ?? DEFAULT_WINDOW_SIZE.width,
    height: bounds?.height ?? DEFAULT_WINDOW_SIZE.height,
    ...(bounds && { x: bounds.x, y: bounds.y }),
    show: false,
    backgroundColor: '#1b1b24',
    webPreferences: {
      preload: preloadScript,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [
        `${VERSION_ARG_PREFIX}${app.getVersion()}`,
        ...(instrumentFlag ? [`${INSTRUMENT_ARG_PREFIX}${instrumentFlag}`] : [])
      ]
    }
  })

  // Never smaller than the room at scale 1 plus the status bar (content size, not frame).
  const [minWidth, minHeight] = minimumWindowSize(
    win.getSize() as [number, number],
    win.getContentSize() as [number, number]
  )
  win.setMinimumSize(minWidth, minHeight)

  // Always on top, compact and bounds saving (US-007) follow the preferences from here on.
  windowState.attach(managedWindow(win), { width: minWidth, height: minHeight })
  // Hide-to-tray (ADR-004 §5): the red button / Cmd+W hides the window, the app keeps running
  // in the menu bar and hooks keep posting. Only a real quit closes it.
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    win.hide()
  })

  win.once('ready-to-show', () => win.show())
  watchRendererCrashes(win, onRendererGaveUp)
  watchWindowHealth(win, consoleErrors)

  void win.loadURL(appUrl())

  return win
}

/**
 * Loads the token, prepares the socket path and starts the local event server (TCP + Unix
 * socket). Never rejects: any failure becomes an error status so the window still opens and
 * can show it (US-002 AC7, event-ingest US-001 AC7).
 */
async function startEventServer(
  bus: EventBus,
  counters: IngestCounters,
  onTokenRegenerated: (reason: TokenRegenReason) => void,
  noteCwd: (event: IngestEvent, cwd: string) => void,
  runPermissions: EventServerOptions['runPermissions']
): Promise<{
  server?: EventServer
  status: ServerStatus
}> {
  const { port, warning } = resolvePort(process.env)
  if (warning) logger.warn(warning)
  const userData = app.getPath('userData')
  const socket = prepareSocketPath(userData, { tmpDir: tmpdir(), uid: process.getuid?.() ?? -1 })
  // Path only (AC4): the user must be able to see which socket the hooks should use.
  if (socket.error) {
    logger.error('event socket not started', { path: socket.path, message: socket.error })
  } else {
    const label = socket.fallback
      ? 'event socket path (userData path too long)'
      : 'event socket path'
    logger.info(label, { path: socket.path })
  }
  const socketError = socket.error
    ? ({
        state: 'error',
        code: 'SOCKET_DIR',
        path: socket.path,
        message: `socket not started: ${socket.error}`
      } as const)
    : undefined

  let token: string
  try {
    const loaded = loadToken(userData)
    token = loaded.token
    if (loaded.regenerated) {
      // Reason only, never the value (SRE G4). Hooks read the file per run and keep working;
      // anything holding the old value (manual curl, scripts) now gets 401.
      logger.warn('new auth token written; clients holding an old token get 401', {
        reason: loaded.regenerated
      })
      onTokenRegenerated(loaded.regenerated)
    }
  } catch (error) {
    const message = `cannot load auth token: ${error instanceof Error ? error.message : String(error)}`
    // A directory etc. at the token path (QA-US007-F3): left untouched, server not started.
    const reason = error instanceof TokenPathError ? { reason: error.reason } : {}
    logger.error('event server not started', { message, ...reason })
    return {
      status: combineStatus(
        { state: 'error', code: 'TOKEN', port, message },
        { state: 'error', code: 'TOKEN', path: socket.path, message: 'socket not started' }
      )
    }
  }
  const server = createEventServer({
    host: '127.0.0.1',
    port,
    socketPath: socketError ? undefined : socket.path,
    token,
    version: app.getVersion(),
    onCwd: noteCwd,
    onEvent: (event) => bus.emit('event', event),
    onResponse: counters.record,
    runPermissions,
    logger: createLogger({ scope: 'server', file: logFile })
  })
  const status = await server.start()
  return { server, status: socketError ? combineStatus(status.tcp, socketError) : status }
}

/**
 * Runs the shutdown tasks (stop app-started runs, close the server) before the process exits,
 * at most STOP_TIMEOUT_MS. Electron ignores a second `app.quit()` after `will-quit` was
 * prevented, so the process is ended with `app.exit()` once they are done. Tasks may be added
 * until quitting starts (the server's once it has started).
 */
function stopOnQuit(tasks: Array<() => Promise<unknown>>): void {
  let stopping = false
  app.on('will-quit', (event) => {
    event.preventDefault()
    if (stopping) return
    stopping = true
    const forceExit = setTimeout(() => app.exit(0), STOP_TIMEOUT_MS)
    void Promise.allSettled(tasks.map((task) => task())).finally(() => {
      clearTimeout(forceExit)
      app.exit(0)
    })
  })
}

/** Brings the window to the front (re-creating it if there is none); returns it. */
function showWindow(openWindow: () => BrowserWindow): BrowserWindow {
  const existing = BrowserWindow.getAllWindows()[0]
  const win = existing ?? openWindow()
  if (!existing) return win // shown on ready-to-show
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  // A menu bar click leaves another app active; bring Pixel Office forward with the window.
  if (process.platform === 'darwin') app.focus({ steal: true })
  return win
}

/** A second launch hands over to this instance: bring its window to the front. */
function focusOnSecondInstance(openWindow: () => BrowserWindow): void {
  app.on('second-instance', () => {
    showWindow(openWindow)
  })
}

/** The BrowserWindow as the Electron-free window-state controller sees it. */
function managedWindow(win: BrowserWindow): ManagedWindow {
  return {
    isDestroyed: () => win.isDestroyed(),
    getBounds: () => win.getBounds(),
    setBounds: (bounds) => win.setBounds(bounds),
    getContentBounds: () => win.getContentBounds(),
    setContentBounds: (bounds) => win.setContentBounds(bounds),
    setMinimumSize: (width, height) => win.setMinimumSize(width, height),
    setResizable: (resizable) => win.setResizable(resizable),
    setAlwaysOnTop: (flag, level) => win.setAlwaysOnTop(flag, level),
    isFullScreen: () => win.isFullScreen(),
    setFullScreen: (flag) => win.setFullScreen(flag),
    isMaximized: () => win.isMaximized(),
    unmaximize: () => win.unmaximize(),
    isMinimized: () => win.isMinimized(),
    onBoundsChanged: (listener) => {
      win.on('move', listener)
      win.on('resize', listener)
    },
    onClosed: (listener) => {
      win.on('closed', listener)
    },
    onceLeftFullScreen: (listener) => {
      win.once('leave-full-screen', listener)
    }
  }
}

/** Work area and scale factor of the display `rect` is on (or nearest to, if it is off-screen). */
function displayInfoFor(rect: Rect): DisplayInfo {
  const display = screen.getDisplayMatching(rect)
  return { workArea: display.workArea, scaleFactor: display.scaleFactor }
}

/**
 * macOS Reduce motion (office-life US-007), read when a menu is built: the Ambient life item says
 * it is paused. The renderer follows the setting live on its own (`prefers-reduced-motion`).
 */
function prefersReducedMotion(): boolean {
  try {
    return systemPreferences.getAnimationSettings().prefersReducedMotion
  } catch {
    return false
  }
}

/**
 * Application menu (US-007): the default roles plus View › Compact Window (Cmd+Shift+C) and
 * Always on Top, then the office toggles (office-life US-007: Ambient Life, Day/Night). The
 * checkmarks follow the preferences, whoever changed them (tray, drawer). The Reduce motion
 * label is read when the menu is built (at startup); the tray re-reads it on every rebuild.
 */
function startAppMenu(prefs: PrefsStore, onDeleteRecordings: () => void): void {
  const current = prefs.get()
  const menu = Menu.buildFromTemplate(
    appMenuTemplate({
      compact: current.compact,
      alwaysOnTop: current.alwaysOnTop,
      ambientLife: current.ambientLife,
      dayNight: current.dayNight,
      sound: current.sound,
      recordSessions: current.recordSessions,
      reducedMotion: prefersReducedMotion(),
      onToggle: (key) => prefs.set(key, !prefs.get()[key]),
      onDeleteRecordings
    })
  )
  const replaced = Menu.getApplicationMenu()
  if (replaced) appMenus.push(replaced)
  appMenus.push(menu)
  Menu.setApplicationMenu(menu)
  prefs.onChange((next, changed) => {
    if (!isAppMenuKey(changed)) return
    const item = menu.getMenuItemById(MENU_IDS[changed])
    if (item) item.checked = next[changed]
  })
}

/** Main-process E2E hooks (`globalThis.__pixelOfficeTest`), same gate as the scene probe. */
export interface MainTestHooks {
  tray: () => TrayProbe | undefined
  clickTrayItem: (label: string) => boolean
  /** Recorded approval notifications, oldest first (last 20; title / body only). */
  notifications: () => NotificationContent[]
  /** Clicks `notifications()[index]`; false if there is none. */
  clickNotification: (index: number) => boolean
  /** Forces the window-focused input of the notification decision; `null` restores it. */
  overrideFocus: (focused: boolean | null) => void
  /**
   * Makes recorded notifications fail with a reason code (`failed`, `show-threw`,
   * `unsupported`) until called with `null` (maintenance US-004).
   */
  failNotifications: (reason: string | null) => void
}

/** True while one of the app's windows is shown and has the focus. */
function appWindowFocused(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && win.isFocused()
  )
}

/**
 * Approval notifications (glanceability US-004): one per new approval wait, checked on every
 * state push. While the main test hooks are on they are recorded instead of shown (E2E needs no
 * macOS notification permission and puts nothing on the user's screen).
 */
function startNotifications(options: {
  subscribeState: (listener: (state: Pick<OfficeState, 'sessions'>) => void) => void
  prefs: PrefsStore
  mutes: MuteStore
  onClick: (sessionId: string) => void
}): {
  recorder?: NotificationRecorder
  health: NotificationHealth
  forget: (sessionId: string) => void
  setFocusOverride: (focused: boolean | null) => void
} {
  const notifyLogger = createLogger({ scope: 'notify', file: logFile })
  // Blocked / failed delivery: one warn line per run, tray item until one is shown (GL-SRE-1).
  const health = createNotificationHealth(notifyLogger)
  const recorder = instrumentation.scene ? createNotificationRecorder(health) : undefined
  // The scripted demo of a packaged build never notifies (AC5).
  const suppressed = instrumentation.demo && app.isPackaged
  if (suppressed) notifyLogger.info('notifications off: demo mode in a packaged build')
  let focusOverride: boolean | null = null
  const notifier = createNotifier({
    sink: recorder?.sink ?? createElectronNotificationSink(health),
    enabled: () => options.prefs.get().notifications,
    isMuted: (id) => options.mutes.isMuted(id),
    isFocused: () => focusOverride ?? appWindowFocused(),
    suppressed,
    onClick: options.onClick
  })
  options.subscribeState((state) => notifier.update(state))
  return {
    recorder,
    health,
    forget: (sessionId) => notifier.forget(sessionId),
    setFocusOverride: (focused) => {
      focusOverride = typeof focused === 'boolean' ? focused : null
    }
  }
}

/**
 * Menu bar icon (glanceability US-003): waiting count, waiting sessions, toggles, Show and Quit.
 * Re-rendered on state and preference changes, at most twice a second.
 */
function startTray(options: {
  getState: () => Pick<OfficeState, 'sessions'>
  subscribeState: (listener: () => void) => void
  prefs: PrefsStore
  mutes: MuteStore
  notifications: NotificationHealth
  onAction: (action: TrayAction) => void
}): TrayController | undefined {
  try {
    trayView = createElectronTrayView(options.onAction)
  } catch (error) {
    logger.error('menu bar icon not created', describeError(error))
    return undefined
  }
  const controller = createTrayController({
    view: trayView,
    getState: options.getState,
    getPrefs: () => options.prefs.get(),
    isMuted: (id) => options.mutes.isMuted(id),
    notificationsBlocked: () => options.notifications.blocked(),
    reducedMotion: prefersReducedMotion
  })
  options.subscribeState(() => controller.update())
  options.prefs.onChange(() => controller.update())
  options.mutes.onChange(() => controller.update())
  options.notifications.onChange(() => controller.update())
  app.on('before-quit', () => controller.stop())
  controller.update()
  logger.info('menu bar icon created')
  return controller
}

async function main(): Promise<void> {
  hardenWebContents()
  await app.whenReady()
  denyAllPermissions()
  registerAppProtocol()
  app.on('before-quit', () => {
    quitting = true
  })

  const bus = new EventBus((error, name) =>
    logger.error('bus listener failed', {
      name,
      message: error instanceof Error ? error.message : String(error)
    })
  )
  // Live session/agent model (US-005), pushed to the window as `pixel:state` (US-006).
  const stateStore = createStateStore({
    emitDelayMs: STATE_PUSH_INTERVAL_MS,
    onListenerError: (error) =>
      logger.error('state listener failed', {
        message: error instanceof Error ? error.message : String(error)
      })
  })
  bus.on('event', (event) => stateStore.apply(event))
  stateStore.start()
  // Preferences (ADR-004 §4); created here because the recorder follows `recordSessions`.
  const prefs = createPrefsStore({
    dir: app.getPath('userData'),
    logger: createLogger({ scope: 'prefs', file: logFile })
  })
  // Replay recorder (replay US-001, ADR-012): allow-listed records of every accepted event,
  // queued here (the bus runs after the 202) and written in batches off the ingest path.
  // E2E only (unpackaged + scene probe): short flush, small caps and a fake clock.
  const recordOverrides = testRecordOverridesFor(process.env, app.isPackaged, instrumentation)
  const replayLogger = createLogger({ scope: 'replay', file: logFile })
  if (Object.keys(recordOverrides).length > 0) replayLogger.warn('recorder test override enabled')
  const recordingsDir = join(app.getPath('userData'), RECORDINGS_DIR)
  // US-005 (ADR-012 decision 8): the `recordSessions` preference, read for every event (cached).
  let recordSessions = prefs.get().recordSessions
  // Maintenance US-008: once per launch, the preference as loaded.
  logRecordingState(replayLogger, recordSessions)
  // `recordings list failed {reason}`, once per reason per run (History listing and replay read).
  const recordingsListFailed = createListFailureLog(replayLogger)
  // US-002 (QA-US002-M1): an open History list re-lists after a delete from any path (app menu,
  // tray, IPC), a recording toggle, or the writer failing off / pausing at the daily cap
  // (maintenance US-007); becomes the `pixel:recordings-changed` push.
  const recordingsChanged = new Set<() => void>()
  const notifyRecordingsChanged = (): void => {
    for (const listener of [...recordingsChanged]) {
      try {
        listener()
      } catch (error) {
        replayLogger.error('recordings change listener failed', {
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
  // US-002: the History list's session index, built lazily from the store on the first listing
  // and then fed with what the writer puts on disk. Live = the session is in the live store.
  const sessionIndex = createSessionIndex({
    dir: recordingsDir,
    isLive: (sessionId) => Object.hasOwn(stateStore.getState().sessions, sessionId),
    logger: replayLogger
  })
  const recorder = createRecorder({
    dir: recordingsDir,
    logger: replayLogger,
    // Nothing is queued while all recordings are being deleted (it could land in a doomed file).
    enabled: () => recordSessions && !recordings.deleting,
    onWritten: (records, day, ends) => sessionIndex.add(records, day, ends),
    // Once per transition (fail-off, first pause of a day): History says why nothing is recorded.
    onStateChange: notifyRecordingsChanged,
    ...recordOverrides
  })
  const recordingsListing = createRecordingsListing({
    index: sessionIndex,
    recording: () => recordSessions && recorder.writer.enabled,
    recordingState: () =>
      recordingStateOf({
        preference: recordSessions,
        failed: !recorder.writer.enabled,
        paused: recorder.pausedToday()
      }),
    onListFailed: recordingsListFailed
  })
  // US-005: Delete All Recordings… (app menu, tray, `pixel:recordings-delete`). Confirmed in a
  // native dialog in main; E2E only (unpackaged + scene probe): a fixed answer instead.
  const testConfirmDelete = testConfirmDeleteFor(process.env, app.isPackaged, instrumentation)
  if (testConfirmDelete !== undefined) replayLogger.warn('delete confirm test override enabled')
  const recordings = createRecordingsControl<WebContents>({
    dir: recordingsDir,
    recorder,
    logger: replayLogger,
    confirm: async (sender) => {
      if (testConfirmDelete !== undefined) return testConfirmDelete
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['Cancel', 'Delete'],
        defaultId: 0,
        cancelId: 0,
        message: 'Delete all recordings?',
        detail: 'Every recorded session on this Mac is removed. This cannot be undone.'
      }
      const win =
        (sender && BrowserWindow.fromWebContents(sender)) ?? BrowserWindow.getFocusedWindow()
      const result = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options)
      return result.response === 1
    }
  })
  const deleteRecordings = (): void => void recordings.deleteAll()
  // The files are gone (or partly): old handles stop resolving, the next listing rebuilds.
  recordings.onDeleted(() => {
    recordingsListing.reset()
    notifyRecordingsChanged()
  })
  // Turned off: what is queued or being written is dropped at once; turned on: from now on only.
  prefs.onChange((next, changed) => {
    if (changed !== 'recordSessions' || next.recordSessions === recordSessions) return
    recordSessions = next.recordSessions
    replayLogger.info(recordSessions ? 'recording turned on' : 'recording turned off')
    if (!recordSessions) void recorder.reset()
    notifyRecordingsChanged()
  })
  bus.on('event', (event) => recorder.record(event))
  recorder.start()
  // 10x whiteboard (tenx-board US-001, ADR-008): session cwds stay in this main-only registry;
  // the board service polls `<cwd>/.10x/state.json` only while a window is visible.
  const tenxRegistry = createSessionCwdRegistry()
  const tenx = createTenxBoardService({
    projects: () => tenxRegistry.projects(),
    logger: createLogger({ scope: 'tenx', file: logFile })
  })
  app.on('before-quit', () => tenx.stop())
  // Ended, evicted and expired sessions all leave the store's keys: the registry follows.
  const noteTenxCwd = wireTenxRegistry({
    registry: tenxRegistry,
    service: tenx,
    subscribe: (listener) => stateStore.subscribe(listener)
  })
  const runsLogger = createLogger({ scope: 'runs', file: logFile })
  // Command center (command-center US-001, ADR-010): recent session folders (main-only paths)
  // and the registry of app-started `claude -p` runs. Runs are stopped before the app exits.
  // ADR-011: folders the user trusted for runs, kept in main prefs (real path + dev/ino). Only
  // read through IPC handlers, which are registered after `prefs` below exists.
  const trust = createTrustStore({
    load: () => prefs.get().commandTrusted,
    save: (entries) => {
      try {
        prefs.set('commandTrusted', entries)
      } catch (error) {
        runsLogger.warn('cannot store trusted folders', {
          message: error instanceof TypeError ? 'invalid list' : 'write failed'
        })
      }
    }
  })
  const projects = createProjectList({
    home: homedir(),
    findRoot: (cwd) => findProjectRoot(cwd, { home: homedir() }),
    trust,
    // US-002: folders chosen in the dialog, main-only prefs (real path + dev/ino, newest first).
    remembered: {
      load: () => prefs.get().commandProjects,
      save: (entries) => {
        try {
          prefs.set('commandProjects', entries)
        } catch (error) {
          runsLogger.warn('cannot store remembered folders', {
            message: error instanceof TypeError ? 'invalid list' : 'write failed'
          })
        }
      }
    },
    logger: runsLogger
  })
  // US-002: the native folder dialog, sheet on the requesting window. E2E only (unpackaged +
  // scene probe): a stub file stands in for it; its path is not logged.
  const testFolderDialog = testFolderDialogFor(process.env, app.isPackaged, instrumentation)
  if (testFolderDialog) runsLogger.warn('folder dialog test override enabled')
  const pickFolder = testFolderDialog
    ? testFolderPicker(testFolderDialog)
    : async (sender: WebContents): Promise<string | undefined> => {
        // openDirectory only: no new folders, no files, no multiple selection.
        const options: Electron.OpenDialogOptions = {
          title: 'Choose a project folder',
          buttonLabel: 'Choose',
          properties: ['openDirectory']
        }
        const win = BrowserWindow.fromWebContents(sender)
        const result = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        return result.canceled ? undefined : result.filePaths[0]
      }
  // E2E only (unpackaged + scene probe): a fake `claude` instead of discovery; path not logged.
  const testClaude = testClaudePathFor(process.env, app.isPackaged, instrumentation)
  if (testClaude) runsLogger.warn('claude CLI test override enabled')
  // E2E only (same gate): a short idle limit so the `stuck` flag shows in seconds (US-004 AC3).
  const testIdleMs = testRunIdleMsFor(process.env, app.isPackaged, instrumentation)
  if (testIdleMs !== undefined) runsLogger.warn('run idle limit test override enabled')
  // E2E only (same gate): a short approval timeout so the timeout denial shows in seconds.
  const testApprovalMs = testApprovalTimeoutMsFor(process.env, app.isPackaged, instrumentation)
  if (testApprovalMs !== undefined) runsLogger.warn('approval timeout test override enabled')
  // US-003: pending permission requests of app-started runs, answered only from the renderer.
  const approvals = createApprovals({
    logger: runsLogger,
    ...(testApprovalMs !== undefined && { timeoutMs: testApprovalMs })
  })
  // The per-run PermissionRequest hook needs the listening socket; until then (or if it failed)
  // a run starts without it and every prompt is denied.
  let runSettings: string | undefined
  const runs = createRunManager({
    cli: createCliResolver({
      shell: process.env['SHELL'],
      home: homedir(),
      logger: runsLogger,
      ...(testClaude && { override: testClaude })
    }),
    logger: runsLogger,
    ...(testIdleMs !== undefined && { idleLimitMs: testIdleMs }),
    settings: () => runSettings,
    // Stop / end: whatever the run still waits for is denied (AC3).
    onStop: (runId) => approvals.denyRun(runId, 'stopped'),
    onEnded: (runId) => approvals.denyRun(runId, 'ended')
  })
  // Idle watchdog (US-004 AC3): any hook event of a run's session counts as activity.
  bus.on('event', (event) => runs.noteSessionActivity(event.sessionId))
  // SRE CC-SRE-3: refused `/runs/permission` requests (status only), counts logged at quit.
  const permissionRefusals = createPermissionRefusals(runsLogger)
  // Quit: pending approvals are denied first (and later requests at once), then runs stop.
  const quitTasks: Array<() => Promise<unknown>> = [
    async () => {
      approvals.closeAll()
      permissionRefusals.flush()
    },
    () => runs.stopAll(),
    () => recorder.stop()
  ]
  stopOnQuit(quitTasks)
  // Last resort (forced exit, crash in a quit task): no run's process group outlives the app.
  process.on('exit', () => runs.killAllNow())
  const noteCwd = (event: IngestEvent, cwd: string): void => {
    noteTenxCwd(event, cwd)
    if (event.kind !== 'unknown') projects.noteSessionCwd(cwd)
  }
  if (instrumentation.demo) {
    // Scripted events through the same schema → bus → store path as live hooks (US-006 AC1).
    logger.info('demo scenario enabled')
    const demo = startDemoScenario({
      onCwd: noteCwd,
      emit: (event) => bus.emit('event', event),
      onInvalid: (error) => logger.warn('demo event refused', { error })
    })
    app.on('before-quit', () => demo.stop())
  }
  let status: ServerStatus | undefined
  bus.on('status', (next) => {
    status = next
  })
  // Renderer crash-loop error (US-001 AC3), merged into every status published after it.
  let rendererError: ServerStatus['renderer']
  const withRenderer = (next: ServerStatus): ServerStatus =>
    rendererError ? { ...next, state: 'error', renderer: rendererError } : next
  // One limit per run, shared by every window and reload (US-002 AC1).
  const consoleErrors = createConsoleErrorForwarder(logger)
  app.on('before-quit', () => consoleErrors.flush())
  // Runtime notification mutes (used by US-004); preferences are created before the recorder.
  const mutes = createMuteStore()
  // A muted session stays muted until it ends (US-004 AC3).
  bus.on('event', (event) => {
    if (event.kind === 'SessionEnd') mutes.clear(event.sessionId)
  })
  const openWindow = (): BrowserWindow =>
    createWindow(
      () => {
        rendererError = { state: 'error', message: RENDERER_GAVE_UP_MESSAGE }
        // Before the server has started, the startup status below picks it up instead.
        if (status) bus.emit('status', withRenderer(status))
      },
      consoleErrors,
      windowState
    )
  // Window options (US-007): always on top, compact, bounds persisted and clamped on restore.
  const windowState = createWindowState({
    prefs,
    displayFor: displayInfoFor,
    logger: createLogger({ scope: 'window', file: logFile })
  })
  app.on('before-quit', () => windowState.flush())
  startAppMenu(prefs, deleteRecordings)
  focusOnSecondInstance(openWindow)
  // Ingest counters for the debug view (US-007 AC2); never served on /health.
  const counters = createIngestCounters()
  const settingsPath = resolveClaudeSettingsPath(process.env)
  // Created before the server starts: a token regenerated at startup arms the notice only if
  // hooks are installed at that moment (US-007 AC1, QA-US007-F1).
  const hooks = createHooksService({
    settingsPath,
    tokenPath: join(app.getPath('userData'), TOKEN_FILE_NAME),
    // `getStatus` (below) is only called later, from IPC.
    getServerStatus: () => getStatus(),
    // The hook command embeds this build's userData path; a dev build must not point the real
    // Claude Code settings at "Pixel Office (dev)" unless the path is explicitly overridden.
    installDisabledReason:
      app.isPackaged || process.env[SETTINGS_PATH_ENV]?.trim()
        ? undefined
        : `Development build: install hooks from the packaged app (or set ${SETTINGS_PATH_ENV}).`,
    logger: createLogger({ scope: 'hooks', file: logFile })
  })
  const started = startEventServer(
    bus,
    counters,
    (reason) => hooks.noteTokenRegenerated(reason),
    noteCwd,
    {
      authorize: (runId, secret) => runs.verifyRunSecret(runId, secret),
      submit: (runId, payload, respond) => approvals.submit(runId, payload, respond),
      onRefused: (status) => permissionRefusals.note(status)
    }
  ).then(({ server, status: next }) => {
    if (server) quitTasks.push(() => server.stop())
    if (next.socket?.state === 'listening') {
      runSettings = buildRunSettings({
        tokenPath: join(app.getPath('userData'), TOKEN_FILE_NAME),
        socketPath: next.socket.path,
        ...(testApprovalMs !== undefined && { approvalTimeoutMs: testApprovalMs })
      })
    }
    const merged = withRenderer(next)
    bus.emit('status', merged)
    return merged
  })
  const getStatus = async (): Promise<ServerStatus> => status ?? started
  logger.info('claude settings path', { path: settingsPath })
  const pushes = registerIpc({
    bus,
    getStatus,
    appUrl,
    logger,
    hooks,
    state: stateStore,
    counters,
    prefs,
    mutes,
    tenx,
    runs: { manager: runs, projects, approvals, pickFolder },
    recordings: {
      deleteAll: (sender) => recordings.deleteAll(sender),
      list: () => recordingsListing.list(),
      onChange: (listener) => {
        recordingsChanged.add(listener)
      }
    },
    // US-003 (ADR-012 decision 5): replay in main, isolated from live state — it gets only the
    // listing's resolver and the store dir, never the store, bus, tray, notifications or mutes.
    replay: (output) =>
      createReplayController({
        dir: recordingsDir,
        resolve: (handle) => recordingsListing.resolve(handle),
        output,
        onError: (error) =>
          replayLogger.error('replay failed', {
            message: error instanceof Error ? error.name : 'ERROR'
          }),
        onReadFailed: recordingsListFailed
      })
  })
  // Delete-all ends the replay before any file goes (US-005 hook); so does quitting.
  const replayController = pushes.replay
  if (replayController) {
    recordings.onBeforeDelete(() => replayController.end('deleted'))
    app.on('before-quit', () => replayController.end('quit'))
  }

  openWindow()
  // Dock click / relaunch while the window is hidden in the tray: show it again.
  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) showWindow(openWindow)
  })

  /** Tray / notification click: show the window and select the session (no approval action). */
  const showAndSelect = (sessionId: string): void => {
    const win = showWindow(openWindow)
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => pushes.selectSession(sessionId))
    } else {
      pushes.selectSession(sessionId)
    }
  }

  // US-003 (QA F2): a pending approval of an app-started run counts in the tray and notifies
  // like any approval wait (prefs, mutes, focus, cooldown); tool + project name only. The
  // renderer's snapshot is unchanged (it derives its own cue).
  const runWaitSeen: RunWaitMemory = new Map()
  const attentionState = (): OfficeState =>
    withRunApprovalWaits(
      stateStore.getState(),
      approvals.pendingCount() > 0 ? runWaitsOf(runs.list(), approvals.pendingFor) : [],
      runWaitSeen,
      Date.now()
    )
  const subscribeAttention = (listener: (state: OfficeState) => void): void => {
    stateStore.subscribe(() => listener(attentionState()))
    approvals.onChange(() => listener(attentionState()))
  }

  const notifications = startNotifications({
    subscribeState: subscribeAttention,
    prefs,
    mutes,
    onClick: showAndSelect
  })
  // An ended session starts afresh (no cooldown carried over if its id comes back).
  bus.on('event', (event) => {
    if (event.kind === 'SessionEnd') notifications.forget(event.sessionId)
  })

  const tray = startTray({
    getState: attentionState,
    subscribeState: subscribeAttention,
    prefs,
    mutes,
    notifications: notifications.health,
    onAction: (action) => {
      switch (action.type) {
        case 'select':
          // Show + select only; nothing is done to the approval itself (US-003 AC3).
          showAndSelect(action.sessionId)
          break
        case 'show':
          showWindow(openWindow)
          break
        case 'toggle':
          prefs.set(action.key, !prefs.get()[action.key])
          break
        case 'mute':
          mutes.set(action.sessionId, action.muted)
          break
        case 'deleteRecordings':
          deleteRecordings()
          break
        case 'quit':
          app.quit()
          break
      }
    }
  })

  if (instrumentation.scene) {
    const testHooks: MainTestHooks = {
      tray: () => trayView?.probe(tray?.renders() ?? 0),
      clickTrayItem: (label) => trayView?.click(String(label)) ?? false,
      notifications: () => notifications.recorder?.list() ?? [],
      clickNotification: (index) => notifications.recorder?.click(Number(index)) ?? false,
      overrideFocus: (focused) => notifications.setFocusOverride(focused),
      failNotifications: (reason) =>
        notifications.recorder?.simulateFailure(isNotificationFailureReason(reason) ? reason : null)
    }
    ;(globalThis as { __pixelOfficeTest?: MainTestHooks }).__pixelOfficeTest = testHooks
    logger.info('main-process test hooks enabled')
  }
}

if (!primaryInstance) {
  logger.info(alreadyRunningMessage(app.getPath('userData')))
  app.quit()
} else {
  logProcessErrors(process, logger)
  if (logFile?.enabled) {
    logger.info('logging to file', { path: logFile.path, version: app.getVersion() })
  }
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  main().catch((error: unknown) => {
    console.error('[pixel-office] fatal startup error', error)
    logFile?.write(formatLogLine('error', 'main', 'fatal startup error', describeError(error)))
    app.exit(1)
  })
}
