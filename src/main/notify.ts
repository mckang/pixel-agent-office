// Approval notifications (glanceability US-004, ADR-004 §3, design §4). Electron-free:
// `notifyDecision` / `shouldNotify` are pure, `createNotifier` watches state snapshots and hands
// notifications to an injected sink (src/main/notifyView.ts shows them with Electron's
// Notification; `createNotificationRecorder` records them for E2E instead).
//
// Privacy (design §5): the content is the (re-sanitized) project name and the blocked tool's
// name only — never tool targets, agent ids or session ids. The session id lives in the click
// closure only.
import type { OfficeState, SessionState } from '../shared/types'
import { LIMITS, sanitizeDisplay } from './ingest/schema'

export const NOTIFICATION_TITLE = 'Approval needed'
/** A session is notified at most once per this window (AC2). */
export const NOTIFY_COOLDOWN_MS = 60_000

export interface NotificationContent {
  title: string
  body: string
}

/** What `shouldNotify` needs to know besides the session's previous and next state. */
export interface NotifyContext {
  /** Monotonic ms (the notifier's clock; only differences are used). */
  now: number
  /** The global Notifications preference. */
  enabled: boolean
  /** The session is muted (until it ends). */
  muted: boolean
  /** An app window is focused: the in-office cue is enough (AC5). */
  focused: boolean
  /** Notifications are off for this run (demo mode of a packaged build, AC5). */
  suppressed: boolean
  /** When this session was last notified, if ever. */
  lastNotifiedAt?: number
  cooldownMs?: number
}

export type NotifyDecision =
  'notify' | 'no-new-wait' | 'disabled' | 'suppressed' | 'muted' | 'focused' | 'cooldown'

/**
 * Why (not) to notify for one session. Only the start of an approval wait counts: `next` waits
 * for an approval with a `waitingSince` that `prev` did not have. A wait that is merely still
 * open (same `waitingSince`) and every other event — tool calls, subagent start/stop, a second
 * prompt merging into the open wait — never notify.
 */
export function notifyDecision(
  prev: SessionState | undefined,
  next: SessionState | undefined,
  ctx: NotifyContext
): NotifyDecision {
  if (!next || next.waiting !== 'approval' || typeof next.waitingSince !== 'number') {
    return 'no-new-wait'
  }
  if (prev?.waiting === 'approval' && prev.waitingSince === next.waitingSince) return 'no-new-wait'
  if (ctx.suppressed) return 'suppressed'
  if (!ctx.enabled) return 'disabled'
  if (ctx.muted) return 'muted'
  if (ctx.focused) return 'focused'
  const cooldown = ctx.cooldownMs ?? NOTIFY_COOLDOWN_MS
  if (ctx.lastNotifiedAt !== undefined && ctx.now - ctx.lastNotifiedAt < cooldown) {
    return 'cooldown'
  }
  return 'notify'
}

export function shouldNotify(
  prev: SessionState | undefined,
  next: SessionState | undefined,
  ctx: NotifyContext
): boolean {
  return notifyDecision(prev, next, ctx) === 'notify'
}

/** `Approval needed` / `<project> — <tool>` (sanitized; `session` / `tool` when unknown). */
export function notificationContent(
  session: Pick<SessionState, 'project' | 'approval'>
): NotificationContent {
  const project = sanitizeDisplay(
    typeof session.project === 'string' ? session.project : '',
    LIMITS.project
  )
  const first = session.approval?.tools?.[0]?.tool
  const tool = sanitizeDisplay(typeof first === 'string' ? first : '', LIMITS.label)
  return { title: NOTIFICATION_TITLE, body: `${project || 'session'} — ${tool || 'tool'}` }
}

/** Shows one notification; `onClick` runs when the user clicks it. */
export type NotificationSink = (content: NotificationContent, onClick: () => void) => void

/**
 * The cooldown's clock: monotonic, so a wall-clock jump backward (NTP, manual change) cannot hold
 * a session's notifications until the clock catches up (QA US-004 m3).
 */
export const monotonicNow = (): number => performance.now()

export interface NotifierOptions {
  sink: NotificationSink
  /** The global Notifications preference, read on every decision. */
  enabled: () => boolean
  isMuted: (sessionId: string) => boolean
  isFocused: () => boolean
  /** Fixed for the run: demo mode of a packaged build. */
  suppressed?: boolean
  /** Click → show the window and select the session. */
  onClick: (sessionId: string) => void
  /** Monotonic clock for the cooldown; default `performance.now` (QA US-004 m3). */
  now?: () => number
  cooldownMs?: number
}

export interface Notifier {
  /** Compares `state` with the previous one and notifies new approval waits. */
  update: (state: Pick<OfficeState, 'sessions'>) => void
  /** Forgets a session's cooldown (its SessionEnd). */
  forget: (sessionId: string) => void
  /** How many notifications were handed to the sink. */
  shown: () => number
}

export function createNotifier({
  sink,
  enabled,
  isMuted,
  isFocused,
  suppressed = false,
  onClick,
  now = monotonicNow,
  cooldownMs = NOTIFY_COOLDOWN_MS
}: NotifierOptions): Notifier {
  let prev: OfficeState['sessions'] = {}
  /** Last notification per session; pruned when a session leaves the state. */
  const lastNotifiedAt = new Map<string, number>()
  let shown = 0

  return {
    update: (state) => {
      const sessions = state.sessions ?? {}
      for (const id of lastNotifiedAt.keys()) {
        if (!Object.hasOwn(sessions, id)) lastNotifiedAt.delete(id)
      }
      for (const id of Object.keys(sessions)) {
        const next = sessions[id]
        const before = Object.hasOwn(prev, id) ? prev[id] : undefined
        // Cheap pre-check: the focus / prefs lookups only run for a new wait.
        if (notifyDecision(before, next, NO_GATES) === 'no-new-wait') continue
        const at = now()
        const decision = notifyDecision(before, next, {
          now: at,
          enabled: enabled(),
          muted: isMuted(id),
          focused: isFocused(),
          suppressed,
          lastNotifiedAt: lastNotifiedAt.get(id),
          cooldownMs
        })
        if (decision !== 'notify') continue
        lastNotifiedAt.set(id, at)
        shown++
        sink(notificationContent(next), () => onClick(id))
      }
      prev = sessions
    },
    forget: (sessionId) => {
      lastNotifiedAt.delete(sessionId)
    },
    shown: () => shown
  }
}

const NO_GATES: NotifyContext = {
  now: 0,
  enabled: true,
  muted: false,
  focused: false,
  suppressed: false
}

/**
 * Why notifications are not reaching the user (maintenance US-004 / GL-SRE-1): the OS reported
 * `failed`, `show()` threw, or `Notification.isSupported()` is false. Codes only — never the OS
 * error text, which could echo content.
 */
export const NOTIFICATION_FAILURE_REASONS = ['failed', 'show-threw', 'unsupported'] as const
export type NotificationFailureReason = (typeof NOTIFICATION_FAILURE_REASONS)[number]

export function isNotificationFailureReason(value: unknown): value is NotificationFailureReason {
  return (NOTIFICATION_FAILURE_REASONS as readonly unknown[]).includes(value)
}

export const NOTIFICATIONS_BLOCKED_LOG = 'notifications blocked or failed'

/** What a sink reports back about delivery. */
export interface NotificationOutcome {
  /** A notification was shown (Electron's `show` event). */
  shown: () => void
  failed: (reason: NotificationFailureReason) => void
}

export interface NotificationHealth extends NotificationOutcome {
  /** True from a failure until a later notification is shown (or the app restarts). */
  blocked: () => boolean
  /** Called when `blocked()` flips; returns an unsubscribe. */
  onChange: (listener: () => void) => () => void
}

/**
 * Tracks whether notifications are blocked, for the tray's `Notifications blocked by macOS`
 * item. Logs one warn line per run (`notifications blocked or failed`, reason code only), on the
 * first failure; later failures — also after a recovery — stay silent.
 */
export function createNotificationHealth(logger: {
  warn: (message: string, meta?: Record<string, unknown>) => void
}): NotificationHealth {
  let blocked = false
  let logged = false
  const listeners = new Set<() => void>()
  const set = (next: boolean): void => {
    if (blocked === next) return
    blocked = next
    for (const listener of [...listeners]) listener()
  }
  return {
    shown: () => set(false),
    failed: (reason) => {
      if (!logged) {
        logged = true
        logger.warn(NOTIFICATIONS_BLOCKED_LOG, {
          reason: isNotificationFailureReason(reason) ? reason : 'failed'
        })
      }
      set(true)
    },
    blocked: () => blocked,
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/** Recorded notifications kept for the test hook. */
export const MAX_RECORDED = 20

export interface NotificationRecorder {
  sink: NotificationSink
  /** The last `MAX_RECORDED` notifications, oldest first (title / body only). */
  list: () => NotificationContent[]
  /** Runs the click handler of `list()[index]`; false if there is none. */
  click: (index: number) => boolean
  /**
   * Makes the following notifications fail with `reason` (not recorded, reported to the
   * outcome) until called with `null`; then the next one is recorded and reported shown.
   */
  simulateFailure: (reason: NotificationFailureReason | null) => void
}

/**
 * The E2E sink (main test hooks on): records instead of showing, so tests neither need macOS
 * notification permission nor put notifications on the user's screen. A recorded notification
 * counts as shown; `simulateFailure` stands in for the OS refusing them.
 */
export function createNotificationRecorder(outcome?: NotificationOutcome): NotificationRecorder {
  const recorded: { content: NotificationContent; onClick: () => void }[] = []
  let failure: NotificationFailureReason | null = null
  return {
    sink: (content, onClick) => {
      if (failure) {
        outcome?.failed(failure)
        return
      }
      recorded.push({ content: { title: content.title, body: content.body }, onClick })
      if (recorded.length > MAX_RECORDED) recorded.shift()
      outcome?.shown()
    },
    simulateFailure: (reason) => {
      failure = isNotificationFailureReason(reason) ? reason : null
    },
    list: () => recorded.map(({ content }) => ({ title: content.title, body: content.body })),
    click: (index) => {
      const entry = Number.isInteger(index) ? recorded[index] : undefined
      if (!entry) return false
      entry.onClick()
      return true
    }
  }
}
