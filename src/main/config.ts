// Electron-free runtime configuration, resolved from environment variables.
import { isAbsolute, join, resolve } from 'node:path'

export type Env = Record<string, string | undefined>

/** userData folder name for unpackaged runs (`npm run dev`, `electron .`), next to the packaged one. */
export const DEV_USER_DATA_NAME = 'Pixel Office (dev)'

export interface AppPathInfo {
  /** `app.isPackaged`. */
  isPackaged: boolean
  /** Electron's `appData` dir (parent of the default userData), e.g. ~/Library/Application Support. */
  appDataDir: string
}

/**
 * The userData dir to set before the app is ready, or undefined to keep Electron's default.
 * `PIXEL_OFFICE_USER_DATA` wins (absolute, or resolved against cwd; blank = unset). Otherwise an
 * unpackaged run gets `<appData>/Pixel Office (dev)` so it never shares the packaged app's
 * single-instance lock and token. Without `app` info only the env override is considered.
 */
export function resolveUserDataDir(env: Env, app?: AppPathInfo): string | undefined {
  const raw = env.PIXEL_OFFICE_USER_DATA?.trim()
  if (raw) return isAbsolute(raw) ? raw : resolve(raw)
  if (app && !app.isPackaged) return join(app.appDataDir, DEV_USER_DATA_NAME)
  return undefined
}

/** Log dir name under userData for unpackaged or userData-overridden runs (maintenance US-001). */
export const LOGS_DIR_NAME = 'logs'

export interface LogsDirInfo {
  /** `app.isPackaged`. */
  isPackaged: boolean
  /** The userData dir in effect (after any override). */
  userDataDir: string
  /** Electron's `app.getPath('logs')`; only called when it is the answer. */
  defaultLogsDir: () => string
}

/**
 * Where `main.log` goes. A packaged run with its default userData uses Electron's logs dir
 * (macOS: ~/Library/Logs/Pixel Office). Unpackaged runs and runs with `PIXEL_OFFICE_USER_DATA`
 * (dev, E2E, packaged smoke) use `<userData>/logs`, so they never write the real log.
 */
export function resolveLogsDir(env: Env, app: LogsDirInfo): string {
  if (app.isPackaged && !env.PIXEL_OFFICE_USER_DATA?.trim()) return app.defaultLogsDir()
  return join(app.userDataDir, LOGS_DIR_NAME)
}

/** The line a second launch logs before handing over to the running instance. */
export function alreadyRunningMessage(userDataDir: string): string {
  return `Pixel Office is already running (userData: ${userDataDir}) — focusing the existing window`
}

export const DEFAULT_PORT = 47821
export const MIN_PORT = 1024
export const MAX_PORT = 65535

export interface PortResolution {
  port: number
  /** Set when `PIXEL_OFFICE_PORT` was present but invalid and the default was used. */
  warning?: string
}

/**
 * Event server port from `PIXEL_OFFICE_PORT` (integer 1024–65535), else 47821.
 * An invalid value falls back to the default with a warning instead of throwing.
 */
export function resolvePort(env: Env): PortResolution {
  const raw = env.PIXEL_OFFICE_PORT?.trim()
  if (!raw) return { port: DEFAULT_PORT }
  const port = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT) return { port }
  return {
    port: DEFAULT_PORT,
    warning: `Ignoring invalid PIXEL_OFFICE_PORT ${JSON.stringify(raw.slice(0, 32))} (expected an integer ${MIN_PORT}-${MAX_PORT}); using ${DEFAULT_PORT}`
  }
}
