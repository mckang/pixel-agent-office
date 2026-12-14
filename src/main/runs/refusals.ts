// Refused `POST /runs/permission` requests (SRE CC-SRE-3). Every refusal is a denial the user
// never sees (the hook prints nothing, the CLI denies), so a broken token / run-secret path or a
// changed CLI payload would otherwise leave no line in main.log. One warn per status per app run,
// and the counts once at quit. Status codes only: never the body, a path or a header value.
// Electron-free.
import { silentLogger, type Logger } from '../logger'

export interface PermissionRefusals {
  /** One refused request with its HTTP status (403 / 400 / 413). */
  note: (status: number) => void
  /** Logs the counts per status once (quit); nothing when there were none. */
  flush: () => void
}

export function createPermissionRefusals(logger: Logger = silentLogger): PermissionRefusals {
  const counts = new Map<number, number>()
  let flushed = false
  return {
    note(status) {
      if (!Number.isInteger(status)) return
      const seen = counts.get(status) ?? 0
      counts.set(status, seen + 1)
      if (seen === 0) logger.warn('permission request refused', { status })
    },
    flush() {
      if (flushed || counts.size === 0) return
      flushed = true
      const byStatus = Object.fromEntries(
        [...counts].sort(([a], [b]) => a - b).map(([status, count]) => [String(status), count])
      )
      logger.info('permission requests refused', { counts: byStatus })
    }
  }
}
