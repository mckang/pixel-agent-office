// Electron-free navigation policy for the app's web contents.
import { isAppOriginUrl } from './appProtocol'

/**
 * True when `targetUrl` stays inside the app: the same origin as the dev server in
 * development, or exactly `app://pixel-office` in production (any path; query/hash ignored).
 * `file:` and every other scheme are never trusted (security US001-L2).
 */
export function isAllowedNavigation(targetUrl: string, appUrl: string): boolean {
  let target: URL
  let app: URL
  try {
    target = new URL(targetUrl)
    app = new URL(appUrl)
  } catch {
    return false
  }
  if (isAppOriginUrl(app)) return isAppOriginUrl(target)
  if (app.protocol === 'http:') return target.origin === app.origin
  return false
}

/**
 * The dev server URL if it is a plain http URL on this machine (localhost / 127.0.0.1 / [::1]);
 * anything else is ignored so a stray environment value cannot point the app at a remote page.
 */
export function loopbackDevServerUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' || url.username || url.password) return undefined
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.href : undefined
}
