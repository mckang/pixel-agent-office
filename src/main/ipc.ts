// IPC wiring for the fixed ADR-001 channels. Only the app's own page may talk to main.
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import {
  IPC_CHANNELS,
  type IngestEvent,
  type OfficeState,
  type ServerStatus
} from '../shared/types'
import { EVENT_BUFFER_SIZE, RingBuffer } from './eventBuffer'
import type { IngestCounters } from './counters'
import type { EventBus } from './eventBus'
import type { HooksService } from './hooks/service'
import type { Logger } from './logger'
import type { MuteStore } from './mutes'
import { isUiPrefKey, uiPrefsOf, type PrefsStore } from './prefs'
import { isAllowedNavigation } from './security'
import { toSnapshot } from './state/snapshot'
import type { StateStore } from './state/store'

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
}

export interface IpcPushes {
  /** Sends `pixel:ui-select` to the app's windows (after a tray / notification click). */
  selectSession: (sessionId: string) => void
}

/**
 * Registers `pixel:get-status`, `pixel:get-state`, `pixel:get-ingest-stats`, the `pixel:hooks-*`
 * and the `pixel:prefs-*` / `pixel:session-mute` handlers, forwards bus status changes as
 * `pixel:status`, bus events as `pixel:event`, state changes as `pixel:state` and preference
 * changes as `pixel:prefs`. Must be called before any window is created.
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
  mutes
}: IpcOptions): IpcPushes {
  forwardEvents(bus, appUrl)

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
  const snapshotOf = (current: OfficeState): OfficeState => toSnapshot(current, mutes.isMuted)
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

  // The store already coalesces changes (one notification per STATE_PUSH_INTERVAL_MS, latest
  // state), so each notification is pushed as is. A page that loads later asks `getState`.
  const pushState = (current: OfficeState): void => {
    let snapshot: OfficeState | undefined
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedContents(win.webContents, appUrl())) {
        snapshot ??= snapshotOf(current)
        win.webContents.send(IPC_CHANNELS.state, snapshot)
      }
    }
  }
  state.subscribe(pushState)
  // A mute change (panel, tray, SessionEnd) is not a state change: push the flag at once.
  mutes.onChange(() => pushState(state.getState()))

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
 * Sends every bus event (a validated IngestEvent, stamped with `receivedAt` by the server) to
 * trusted windows. The last
 * EVENT_BUFFER_SIZE events are kept; a window gets them replayed when its page has finished
 * loading and only receives live events after that. Main handles events and webContents
 * notifications on one thread, so each event reaches a given page exactly once: either in the
 * replay (received before `did-finish-load`) or live (received after it).
 */
function forwardEvents(bus: EventBus, appUrl: () => string): void {
  const recent = new RingBuffer<IngestEvent>(EVENT_BUFFER_SIZE)
  const ready = new WeakSet<WebContents>()

  bus.on('event', (event) => {
    recent.push(event)
    for (const win of BrowserWindow.getAllWindows()) {
      const contents = win.webContents
      if (ready.has(contents) && isTrustedContents(contents, appUrl())) {
        contents.send(IPC_CHANNELS.event, event)
      }
    }
  })

  app.on('browser-window-created', (_event, win) => {
    const contents = win.webContents
    // A new document (initial load or reload) gets the replay once loaded; until then no live sends.
    contents.on('did-navigate', () => ready.delete(contents))
    contents.on('did-finish-load', () => {
      if (!isTrustedContents(contents, appUrl())) return
      for (const event of recent.toArray()) contents.send(IPC_CHANNELS.event, event)
      ready.add(contents)
    })
  })
}

function isTrustedContents(contents: WebContents, appUrl: string): boolean {
  return !contents.isDestroyed() && isAllowedNavigation(contents.getURL(), appUrl)
}
