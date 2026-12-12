// IPC wiring for the fixed ADR-001 channels. Only the app's own page may talk to main.
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import {
  IPC_CHANNELS,
  type IngestEvent,
  type OfficeState,
  type ServerStatus
} from '../shared/types'
import { EVENT_BUFFER_SIZE } from './eventBuffer'
import type { IngestCounters } from './counters'
import type { EventBus } from './eventBus'
import type { HooksService } from './hooks/service'
import type { Logger } from './logger'
import type { MuteStore } from './mutes'
import { isUiPrefKey, uiPrefsOf, type PrefsStore } from './prefs'
import { createPushGate, type PushGate } from './pushGate'
import { isAllowedNavigation } from './security'
import { toSnapshot } from './state/snapshot'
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
  tenx?: Pick<TenxBoardService, 'board' | 'onChange' | 'setVisible'>
}

export interface IpcPushes {
  /** Sends `pixel:ui-select` to the app's windows (after a tray / notification click). */
  selectSession: (sessionId: string) => void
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
  tenx
}: IpcOptions): IpcPushes {
  /** Invoke handler that only answers the app's own page. */
  function handleTrusted(channel: string, handler: (...args: unknown[]) => Promise<unknown>): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const url = event.senderFrame?.url
      if (!url || !isAllowedNavigation(url, appUrl())) {
        logger.warn('rejected IPC from untrusted sender', { channel })
        throw new Error('forbidden sender')
      }
      return handler(...args)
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
  const snapshotOf = (current: OfficeState): OfficeState =>
    toSnapshot(current, mutes.isMuted, tenx?.board())
  handleTrusted(IPC_CHANNELS.getState, async () => snapshotOf(state.getState()))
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

  const gate = createPushGate<OfficeState, IngestEvent>({
    bufferSize: EVENT_BUFFER_SIZE,
    snapshot: () => snapshotOf(state.getState()),
    onGap: (dropped) => logger.info('hidden window missed more events than buffered', { dropped }),
    // After a window's show snapshot: the board refreshes and re-pushes if it changed meanwhile.
    onVisibleChange: (visible) => tenx?.setVisible(visible)
  })
  trackWindows(gate, appUrl)
  bus.on('event', (event) => gate.event(event))
  // The store already coalesces changes (one notification per STATE_PUSH_INTERVAL_MS, latest
  // state), so each notification is pushed as is. A page that loads later asks `getState`.
  const pushState = (current: OfficeState): void => gate.state(() => snapshotOf(current))
  state.subscribe(pushState)
  // A mute change (panel, tray, SessionEnd) is not a state change: push the flag at once.
  mutes.onChange(() => pushState(state.getState()))
  // Same for a 10x board change (file edited, project appeared / left).
  tenx?.onChange(() => pushState(state.getState()))

  bus.on('status', (status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedContents(win.webContents, appUrl())) {
        win.webContents.send(IPC_CHANNELS.status, status)
      }
    }
  })

  return {
    selectSession: (sessionId) => sendToApp(IPC_CHANNELS.uiSelect, { sessionId })
  }
}

/**
 * Feeds each app window into the push gate. Every bus event is buffered (last EVENT_BUFFER_SIZE);
 * a page gets the buffer replayed once it has finished loading and is visible, and only live
 * events after that. Hidden (hide / close-to-tray) or minimised windows get no `state` / `event`
 * pushes; on show / restore / focus they get the current snapshot, then the missed buffered
 * events in order (ADR-006). Main handles events and window notifications on one thread, so each
 * event reaches a given page at most once.
 */
function trackWindows(gate: PushGate<OfficeState, IngestEvent>, appUrl: () => string): void {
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
    // A new document (initial load or reload) gets the replay once loaded; until then no live sends.
    contents.on('did-navigate', () => handle.navigated())
    contents.on('did-finish-load', () => handle.loaded())
    win.on('hide', () => handle.setVisible(false))
    win.on('minimize', () => handle.setVisible(false))
    // `show` on a minimised window, or `restore` of a hidden one, is not visible yet: the other
    // event follows. A focused window is always on screen.
    win.on('show', () => handle.setVisible(!win.isMinimized()))
    win.on('restore', () => handle.setVisible(win.isVisible()))
    win.on('focus', () => handle.setVisible(true))
    win.once('closed', () => handle.dispose())
  })
}

function isTrustedContents(contents: WebContents, appUrl: string): boolean {
  return !contents.isDestroyed() && isAllowedNavigation(contents.getURL(), appUrl)
}
