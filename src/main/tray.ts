// Menu bar (Tray) model and update policy (glanceability US-003, ADR-004 §3, design §4).
// Electron-free: `trayModel` is pure, `createTrayController` throttles renders (≤ 2/s) into an
// injected view (src/main/trayView.ts draws it with Electron's Tray / Menu).
//
// Privacy (design §5): only the (re-sanitized) project name, wait ages, counts, mute flags and
// the preference booleans reach the menu — never tool targets, agent ids or session ids.
import {
  attentionOf,
  formatAge,
  msUntilAttentionChange,
  sessionOrder,
  type Attention
} from '../shared/attention'
import {
  SOUND_TOGGLE_VISIBLE,
  type OfficeState,
  type UiPrefKey,
  type UiPrefs
} from '../shared/types'
import { LIMITS, sanitizeDisplay } from './ingest/schema'
import type { TrayIconVariant } from './trayIcon'

export const TRAY_LABELS = {
  show: 'Show Pixel Office',
  notifications: 'Notifications',
  alwaysOnTop: 'Always on top',
  compact: 'Compact window',
  hideTargets: 'Hide targets',
  mute: 'Mute notifications',
  notificationsBlocked: 'Notifications blocked by macOS',
  office: 'Office',
  ambientLife: 'Ambient life',
  ambientLifeReducedMotion: 'Ambient life (paused: Reduce motion)',
  dayNight: 'Day/night',
  sound: 'Sound',
  recordSessions: 'Record sessions',
  deleteRecordings: 'Delete all recordings…',
  quit: 'Quit Pixel Office'
} as const

export const TRAY_TOOLTIP = 'Pixel Office'
/** Waiting sessions listed by name; the rest are summed up in one line. */
export const MAX_TRAY_WAITING = 10
/** Renders are at least this far apart (ADR-004 §3: ≤ 2/s). */
export const TRAY_THROTTLE_MS = 500
/** While a session waits, the model is re-evaluated this often so wait ages advance. */
export const TRAY_AGE_TICK_MS = 1_000

export type TrayAction =
  | { type: 'select'; sessionId: string }
  | { type: 'show' }
  | { type: 'toggle'; key: UiPrefKey }
  | { type: 'mute'; sessionId: string; muted: boolean }
  | { type: 'deleteRecordings' }
  | { type: 'quit' }

export type TrayItem =
  | { type: 'separator' }
  | {
      type: 'item'
      label: string
      enabled: boolean
      checked?: boolean
      action?: TrayAction
      submenu?: TrayItem[]
    }

export interface TrayModel {
  /** Shown next to the icon: the waiting count, or '' when nothing waits. */
  title: string
  icon: TrayIconVariant
  items: TrayItem[]
}

const TOGGLES: ReadonlyArray<readonly [UiPrefKey, string]> = [
  ['notifications', TRAY_LABELS.notifications],
  ['alwaysOnTop', TRAY_LABELS.alwaysOnTop],
  ['compact', TRAY_LABELS.compact],
  ['hideTargets', TRAY_LABELS.hideTargets]
]

/**
 * The "Office" section toggles (office-life US-007), Sound only while `soundVisible`, then Record
 * sessions (replay US-005). With macOS Reduce motion on, the Ambient life label says it is
 * paused; the item still toggles the pref.
 */
export function officeToggles(
  reducedMotion: boolean,
  soundVisible = SOUND_TOGGLE_VISIBLE
): Array<readonly [UiPrefKey, string]> {
  const toggles: Array<readonly [UiPrefKey, string]> = [
    ['ambientLife', reducedMotion ? TRAY_LABELS.ambientLifeReducedMotion : TRAY_LABELS.ambientLife],
    ['dayNight', TRAY_LABELS.dayNight]
  ]
  if (soundVisible) toggles.push(['sound', TRAY_LABELS.sound])
  toggles.push(['recordSessions', TRAY_LABELS.recordSessions])
  return toggles
}

/** The project as shown in the menu (re-sanitized; `session` when empty). */
export function projectLabel(project: string | undefined): string {
  return sanitizeDisplay(typeof project === 'string' ? project : '', LIMITS.project) || 'session'
}

/** `project · age` for a waiting session (project re-sanitized; `session` when empty). */
export function waitingLabel(project: string | undefined, waitAgeMs: number | undefined): string {
  return `${projectLabel(project)} · ${formatAge(waitAgeMs ?? 0)}`
}

/**
 * The menu bar title, icon and menu for `attention` (from `attentionOf`) and `prefs`.
 * `notificationsBlocked` adds a disabled `Notifications blocked by macOS` line above the
 * Notifications toggle (maintenance US-004). `reducedMotion` (macOS Reduce motion at build time)
 * marks Ambient life as paused (office-life US-007).
 */
export function trayModel(
  attention: Attention,
  prefs: UiPrefs,
  sessions: OfficeState['sessions'],
  isMuted: (sessionId: string) => boolean = () => false,
  notificationsBlocked = false,
  reducedMotion = false
): TrayModel {
  const waiting = sessionOrder(attention).filter((id) => attention.sessions[id]!.waitingApproval)
  const items: TrayItem[] = []
  const muteItems: TrayItem[] = []
  for (const id of waiting.slice(0, MAX_TRAY_WAITING)) {
    const session = Object.hasOwn(sessions, id) ? sessions[id] : undefined
    items.push({
      type: 'item',
      label: waitingLabel(session?.project, attention.sessions[id]!.waitAgeMs),
      enabled: true,
      action: { type: 'select', sessionId: id }
    })
    // US-004 AC3: one checkbox per listed waiting session (project only; no ids or targets).
    const muted = isMuted(id)
    muteItems.push({
      type: 'item',
      label: projectLabel(session?.project),
      enabled: true,
      checked: muted,
      action: { type: 'mute', sessionId: id, muted: !muted }
    })
  }
  if (waiting.length > MAX_TRAY_WAITING) {
    items.push({
      type: 'item',
      label: `+${waiting.length - MAX_TRAY_WAITING} more waiting`,
      enabled: false
    })
  }
  if (muteItems.length > 0) {
    items.push({ type: 'item', label: TRAY_LABELS.mute, enabled: true, submenu: muteItems })
  }
  if (waiting.length > 0) items.push({ type: 'separator' })
  items.push({ type: 'item', label: `${attention.totals.active} active`, enabled: false })
  items.push({ type: 'separator' })
  items.push({ type: 'item', label: TRAY_LABELS.show, enabled: true, action: { type: 'show' } })
  items.push({ type: 'separator' })
  if (notificationsBlocked) {
    items.push({ type: 'item', label: TRAY_LABELS.notificationsBlocked, enabled: false })
  }
  for (const [key, label] of TOGGLES) {
    items.push({
      type: 'item',
      label,
      enabled: true,
      checked: prefs[key],
      action: { type: 'toggle', key }
    })
  }
  items.push({ type: 'separator' })
  items.push({ type: 'item', label: TRAY_LABELS.office, enabled: false })
  for (const [key, label] of officeToggles(reducedMotion)) {
    items.push({
      type: 'item',
      label,
      enabled: true,
      checked: prefs[key],
      action: { type: 'toggle', key }
    })
  }
  // replay US-005: main asks for confirmation before anything is deleted.
  items.push({
    type: 'item',
    label: TRAY_LABELS.deleteRecordings,
    enabled: true,
    action: { type: 'deleteRecordings' }
  })
  items.push({ type: 'separator' })
  items.push({ type: 'item', label: TRAY_LABELS.quit, enabled: true, action: { type: 'quit' } })
  const count = attention.totals.waiting
  return { title: count > 0 ? String(count) : '', icon: count > 0 ? 'attention' : 'normal', items }
}

/** Draws a model (the Electron Tray in the app, a fake in tests). */
export interface TrayView {
  render: (model: TrayModel) => void
}

/** The subset of the timer API the controller uses (defaults to the globals, unref'd). */
export interface TrayTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  setInterval: (callback: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
}

const defaultTimers: TrayTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (callback, ms) => setInterval(callback, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout)
}

export interface TrayControllerOptions {
  view: TrayView
  getState: () => Pick<OfficeState, 'sessions'>
  getPrefs: () => UiPrefs
  /** Runtime notification mutes (US-004); none when omitted. */
  isMuted?: (sessionId: string) => boolean
  /** Notifications blocked or failing (maintenance US-004); never when omitted. */
  notificationsBlocked?: () => boolean
  /** macOS Reduce motion, read at every evaluation (office-life US-007); never when omitted. */
  reducedMotion?: () => boolean
  now?: () => number
  timers?: TrayTimers
  throttleMs?: number
  tickMs?: number
}

export interface TrayController {
  /** Asks for a re-render; renders now or once the throttle window has passed. */
  update: () => void
  /** The model last rendered (undefined before the first render). */
  current: () => TrayModel | undefined
  /** How many times the view was rendered. */
  renders: () => number
  stop: () => void
}

/**
 * Re-renders on `update()` (state / prefs changes) at most once per `throttleMs`, trailing so
 * the latest state is always drawn, and skips renders that would draw the same model. While a
 * session waits, a `tickMs` interval keeps the wait ages current. Otherwise a one-shot timer
 * is armed for the next attention change that happens without an event (a session turning
 * quiet, `msUntilAttentionChange`), so `N active` never lags the renderer (ADR-004 §1); it is
 * re-armed on every evaluation and nothing runs while no change is pending.
 */
export function createTrayController({
  view,
  getState,
  getPrefs,
  isMuted,
  notificationsBlocked = () => false,
  reducedMotion = () => false,
  now = Date.now,
  timers = defaultTimers,
  throttleMs = TRAY_THROTTLE_MS,
  tickMs = TRAY_AGE_TICK_MS
}: TrayControllerOptions): TrayController {
  let last: TrayModel | undefined
  let lastKey = ''
  let lastRenderAt = -Infinity
  let pending: unknown
  let ticker: unknown
  let crossing: unknown
  let renders = 0
  let stopped = false

  const renderNow = (): void => {
    pending = undefined
    if (stopped) return
    const state = getState()
    const attention = attentionOf(state, now())
    const model = trayModel(
      attention,
      getPrefs(),
      state.sessions ?? {},
      isMuted,
      notificationsBlocked(),
      reducedMotion()
    )
    const key = JSON.stringify(model)
    if (key !== lastKey) {
      view.render(model)
      renders++
      last = model
      lastKey = key
      lastRenderAt = now()
    }
    const waiting = attention.totals.waiting > 0
    if (waiting && ticker === undefined) ticker = timers.setInterval(update, tickMs)
    if (!waiting && ticker !== undefined) {
      timers.clearInterval(ticker)
      ticker = undefined
    }
    if (crossing !== undefined) {
      timers.clearTimeout(crossing)
      crossing = undefined
    }
    // While waiting, the ticker already re-evaluates every second (incl. a stale-wait crossing).
    const untilChange = waiting ? Infinity : msUntilAttentionChange(state, now())
    if (Number.isFinite(untilChange)) crossing = timers.setTimeout(onCrossing, untilChange)
  }

  function onCrossing(): void {
    crossing = undefined
    update()
  }

  function update(): void {
    if (stopped || pending !== undefined) return
    const wait = lastRenderAt + throttleMs - now()
    if (wait <= 0) renderNow()
    else pending = timers.setTimeout(renderNow, wait)
  }

  return {
    update,
    current: () => last,
    renders: () => renders,
    stop: () => {
      stopped = true
      if (pending !== undefined) timers.clearTimeout(pending)
      if (ticker !== undefined) timers.clearInterval(ticker)
      if (crossing !== undefined) timers.clearTimeout(crossing)
      pending = undefined
      ticker = undefined
      crossing = undefined
    }
  }
}
