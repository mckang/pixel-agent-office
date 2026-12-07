// Electron side of approval notifications (glanceability US-004): shows them with Electron's
// Notification. Decisions, delivery health and the E2E recorder (used instead of this sink while
// the main test hooks are on) live in ./notify.ts.
import { Notification } from 'electron'
import type { NotificationOutcome, NotificationSink } from './notify'

/** Notifications kept referenced until closed (a collected one loses its click handler). */
const MAX_LIVE = 10

/**
 * The OS sink: `new Notification({ title, body })`, click → `onClick`. Delivery is reported to
 * `outcome` (maintenance US-004): `show` → shown; `failed`, a throwing `show()` or an unsupported
 * system → failed with a reason code (the OS error text is never passed on). An unsupported
 * system is reported once at creation, so the tray says so before the first wait.
 */
export function createElectronNotificationSink(outcome: NotificationOutcome): NotificationSink {
  const live: Notification[] = []
  const release = (notification: Notification): void => {
    const index = live.indexOf(notification)
    if (index !== -1) live.splice(index, 1)
  }
  if (!Notification.isSupported()) outcome.failed('unsupported')
  return (content, onClick) => {
    if (!Notification.isSupported()) {
      outcome.failed('unsupported')
      return
    }
    const notification = new Notification({
      title: content.title,
      body: content.body,
      silent: false
    })
    notification.on('click', () => {
      release(notification)
      onClick()
    })
    notification.on('close', () => release(notification))
    notification.on('show', () => outcome.shown())
    notification.on('failed', () => {
      release(notification)
      outcome.failed('failed')
    })
    live.push(notification)
    if (live.length > MAX_LIVE) live.shift()
    try {
      notification.show()
    } catch {
      release(notification)
      outcome.failed('show-threw')
    }
  }
}
