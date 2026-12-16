import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  INSTRUMENT_ARG_PREFIX,
  IPC_CHANNELS,
  VERSION_ARG_PREFIX,
  type HooksApplyResult,
  type HooksPlanResult,
  type HooksStatus,
  type IngestEvent,
  type IngestStats,
  type OfficeState,
  type PerfApi,
  type PerfSnapshot,
  type PixelOfficeApi,
  type ProjectOption,
  type ProjectChooseResult,
  type ProjectTrustResult,
  type RecordingsDeleteResult,
  type RecordingsListResult,
  type ReplayEnded,
  type ReplayStartResult,
  type ReplayStatePush,
  type RunDecideResult,
  type RunStopResult,
  type RunStartResult,
  type SelectSessionRequest,
  type ServerStatus,
  type UiPrefs
} from '../shared/types'

// Sandboxed preload: no Node APIs beyond `process.argv`; main passes the version via argv.
const versionArg = process.argv.find((arg) => arg.startsWith(VERSION_ARG_PREFIX))
// Dev/test instrumentation, present only when main's gate allows it (office-renderer US-006).
const instrument = new Set(
  (process.argv.find((arg) => arg.startsWith(INSTRUMENT_ARG_PREFIX)) ?? '')
    .slice(INSTRUMENT_ARG_PREFIX.length)
    .split(',')
    .filter(Boolean)
)

/** Fixed local time for the lighting (`time=<minutes>`, scene gate only; office-life US-005). */
const localTimeArg = [...instrument].find((part) => /^time=\d{1,4}$/.test(part))
const localTime = localTimeArg ? Number(localTimeArg.slice(5)) : undefined

/** `window.pixelOffice.perf`: the office view attaches a reader of its loop stats. */
function createPerfApi(): PerfApi {
  let provider: (() => PerfSnapshot) | undefined
  return {
    attach: (next) => {
      provider = typeof next === 'function' ? next : undefined
    },
    read: () => provider?.() ?? null
  }
}

/** Max events held while the page has no `onEvent` subscriber (same as main's replay buffer). */
const PENDING_EVENTS_MAX = 200

// Main replays its buffer right after `did-finish-load`, which can be before the UI has
// subscribed. The channel is therefore listened to from preload start; events that arrive
// while nobody is subscribed are held (bounded) and handed to the next subscriber.
const eventSubscribers = new Set<(event: IngestEvent) => void>()
const pendingEvents: IngestEvent[] = []
ipcRenderer.on(IPC_CHANNELS.event, (_event: IpcRendererEvent, event: IngestEvent) => {
  if (eventSubscribers.size === 0) {
    pendingEvents.push(event)
    if (pendingEvents.length > PENDING_EVENTS_MAX) pendingEvents.shift()
    return
  }
  for (const callback of [...eventSubscribers]) deliver(callback, event)
})

function deliver(callback: (event: IngestEvent) => void, event: IngestEvent): void {
  try {
    callback(event)
  } catch (error) {
    console.error('[pixel-office] onEvent callback failed', error)
  }
}

// `pixel:ui-select` (tray / notification click) is pushed right after `did-finish-load` for a
// window that was just (re)created, possibly before the UI has subscribed (QA m2). Listened to
// from preload start like `pixel:event`; only the latest unhandled request is kept (selecting
// is "last wins") and handed to the next subscriber.
const selectSubscribers = new Set<(request: SelectSessionRequest) => void>()
let pendingSelect: SelectSessionRequest | undefined
ipcRenderer.on(IPC_CHANNELS.uiSelect, (_event: IpcRendererEvent, request: SelectSessionRequest) => {
  if (selectSubscribers.size === 0) {
    pendingSelect = request
    return
  }
  for (const callback of [...selectSubscribers]) deliverSelect(callback, request)
})

function deliverSelect(
  callback: (request: SelectSessionRequest) => void,
  request: SelectSessionRequest
): void {
  try {
    callback(request)
  } catch (error) {
    console.error('[pixel-office] onSelectSession callback failed', error)
  }
}

// Fixed-purpose functions only: the renderer never sees ipcRenderer or picks a channel.
const api: PixelOfficeApi = {
  version: versionArg ? versionArg.slice(VERSION_ARG_PREFIX.length) : 'unknown',
  getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getStatus) as Promise<ServerStatus>,
  onStatus: (callback) => {
    const listener = (_event: IpcRendererEvent, status: ServerStatus): void => callback(status)
    ipcRenderer.on(IPC_CHANNELS.status, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.status, listener)
    }
  },
  onEvent: (callback) => {
    eventSubscribers.add(callback)
    for (const event of pendingEvents.splice(0)) deliver(callback, event)
    return () => {
      eventSubscribers.delete(callback)
    }
  },
  getHooksStatus: () => ipcRenderer.invoke(IPC_CHANNELS.hooksStatus) as Promise<HooksStatus>,
  planHooks: (action) =>
    ipcRenderer.invoke(IPC_CHANNELS.hooksPlan, action) as Promise<HooksPlanResult>,
  applyHooks: (planId) =>
    ipcRenderer.invoke(IPC_CHANNELS.hooksApply, planId) as Promise<HooksApplyResult>,
  dismissTokenNotice: () =>
    ipcRenderer.invoke(IPC_CHANNELS.hooksDismissTokenNotice) as Promise<HooksStatus>,
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.getState) as Promise<OfficeState>,
  onState: (callback) => {
    const listener = (_event: IpcRendererEvent, state: OfficeState): void => callback(state)
    ipcRenderer.on(IPC_CHANNELS.state, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.state, listener)
    }
  },
  getIngestStats: () => ipcRenderer.invoke(IPC_CHANNELS.getIngestStats) as Promise<IngestStats>,
  getPrefs: () => ipcRenderer.invoke(IPC_CHANNELS.prefsGet) as Promise<UiPrefs>,
  setPref: (key, value) =>
    ipcRenderer.invoke(IPC_CHANNELS.prefsSet, key, value) as Promise<UiPrefs>,
  muteSession: (sessionId, muted) =>
    ipcRenderer.invoke(IPC_CHANNELS.sessionMute, sessionId, muted) as Promise<boolean>,
  onPrefs: (callback) => {
    const listener = (_event: IpcRendererEvent, prefs: UiPrefs): void => callback(prefs)
    ipcRenderer.on(IPC_CHANNELS.prefs, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.prefs, listener)
    }
  },
  onSelectSession: (callback) => {
    selectSubscribers.add(callback)
    const pending = pendingSelect
    pendingSelect = undefined
    if (pending) deliverSelect(callback, pending)
    return () => {
      selectSubscribers.delete(callback)
    }
  },
  listProjects: () => ipcRenderer.invoke(IPC_CHANNELS.projectsList) as Promise<ProjectOption[]>,
  startRun: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.runsStart, {
      projectKey: request?.projectKey,
      task: request?.task
    }) as Promise<RunStartResult>,
  trustProject: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.projectsTrust, {
      projectKey: request?.projectKey
    }) as Promise<ProjectTrustResult>,
  // No argument: the folder is chosen in main's native dialog, never named by the renderer.
  chooseProject: () =>
    ipcRenderer.invoke(IPC_CHANNELS.projectsChoose) as Promise<ProjectChooseResult>,
  stopRun: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.runsStop, {
      runId: request?.runId
    }) as Promise<RunStopResult>,
  decideRun: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.runsDecide, {
      runId: request?.runId,
      requestId: request?.requestId,
      decision: request?.decision
    }) as Promise<RunDecideResult>,
  // No argument: main asks for confirmation in its own dialog (replay US-005).
  deleteRecordings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.recordingsDelete) as Promise<RecordingsDeleteResult>,
  // No argument: main lists from its own index; rows carry opaque handles only (replay US-002).
  listRecordings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.recordingsList) as Promise<RecordingsListResult>,
  // Nothing from main is passed on: the callback only learns that it should re-list.
  onRecordingsChanged: (callback) => {
    const listener = (): void => callback()
    ipcRenderer.on(IPC_CHANNELS.recordingsChanged, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.recordingsChanged, listener)
    }
  },
  // Replay (US-003): the handle is the only argument main takes; it is checked there.
  startReplay: (handle) =>
    ipcRenderer.invoke(IPC_CHANNELS.replayStart, handle) as Promise<ReplayStartResult>,
  stopReplay: () => ipcRenderer.invoke(IPC_CHANNELS.replayStop) as Promise<boolean>,
  playReplay: () => ipcRenderer.invoke(IPC_CHANNELS.replayPlay) as Promise<boolean>,
  pauseReplay: () => ipcRenderer.invoke(IPC_CHANNELS.replayPause) as Promise<boolean>,
  setReplaySpeed: (speed) =>
    ipcRenderer.invoke(IPC_CHANNELS.replaySpeed, speed) as Promise<boolean>,
  // replay US-004: ms after the session's start; main checks it is finite and clamps it.
  seekReplay: (offset) => ipcRenderer.invoke(IPC_CHANNELS.replaySeek, offset) as Promise<boolean>,
  onReplayState: (callback) => {
    const listener = (_event: IpcRendererEvent, push: ReplayStatePush): void => callback(push)
    ipcRenderer.on(IPC_CHANNELS.replayState, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.replayState, listener)
    }
  },
  onReplayEnded: (callback) => {
    const listener = (_event: IpcRendererEvent, ended: ReplayEnded): void =>
      callback({ reason: ended?.reason })
    ipcRenderer.on(IPC_CHANNELS.replayEnded, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.replayEnded, listener)
    }
  },
  ...(instrument.has('perf') && { perf: createPerfApi() }),
  ...(instrument.has('scene') && { sceneProbe: true as const }),
  ...(instrument.has('scene') && localTime !== undefined && localTime < 1440 && { localTime })
}

contextBridge.exposeInMainWorld('pixelOffice', api)
