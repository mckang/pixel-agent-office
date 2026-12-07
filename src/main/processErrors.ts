// Logs uncaught exceptions and unhandled rejections in main without changing what Electron does
// with them (maintenance US-001 AC2, SRE G7). Electron-free: the process object is injected.
import type { Logger } from './logger'

/** Longest error message logged; the rest is cut. */
export const ERROR_MESSAGE_MAX = 500

/** The parts of `process` used here. */
export interface ProcessEvents {
  on(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: string) => void): unknown
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown
  listenerCount(event: 'unhandledRejection'): number
  emitWarning(warning: string, type: string): void
}

/** `{name, message}` of anything thrown or rejected; no stack, no other properties. */
export function describeError(value: unknown): { name: string; message: string } {
  if (value instanceof Error) {
    return { name: value.name, message: value.message.slice(0, ERROR_MESSAGE_MAX) }
  }
  let message: string
  try {
    message = String(value)
  } catch {
    message = '[unprintable]'
  }
  return { name: typeof value, message: message.slice(0, ERROR_MESSAGE_MAX) }
}

/**
 * - Uncaught exceptions: `uncaughtExceptionMonitor` observes them without counting as a handler,
 *   so Electron's own handler still runs (its error dialog, or the exit when it has none).
 * - Unhandled rejections: Electron's default only prints an `UnhandledPromiseRejectionWarning`
 *   and keeps running. Adding a listener suppresses that warning, so it is emitted again here
 *   while this is the only listener; the process keeps running as before.
 */
export function logProcessErrors(proc: ProcessEvents, logger: Logger): void {
  proc.on('uncaughtExceptionMonitor', (error, origin) => {
    try {
      logger.error('uncaught exception', { ...describeError(error), origin })
    } catch {
      // Logging must never add a second failure.
    }
  })
  proc.on('unhandledRejection', (reason) => {
    try {
      logger.error('unhandled promise rejection', describeError(reason))
    } catch {
      // As above.
    }
    if (proc.listenerCount('unhandledRejection') === 1) {
      const text = reason instanceof Error ? (reason.stack ?? String(reason)) : String(reason)
      proc.emitWarning(text, 'UnhandledPromiseRejectionWarning')
    }
  })
}
