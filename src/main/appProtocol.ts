// `app://pixel-office/...` → files of the bundled renderer (ADR-003 §6, security US001-L2).
// Electron-free: index.ts registers the scheme and passes `createAppProtocolHandler` to
// `protocol.handle`. Only global fetch types (Request/Response) and node:fs/path are used.
import { promises as fsPromises } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Logger } from './logger'

export const APP_SCHEME = 'app'
export const APP_HOST = 'pixel-office'
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`
/** What the production window loads. */
export const APP_INDEX_URL = `${APP_ORIGIN}/index.html`
const APP_DOCUMENT_PATH = '/index.html'

/** Explicit MIME map; any other extension is a 404 (no sniffing, no guessing). */
export const APP_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8'
})

/** Longest request path accepted (and logged); real asset paths are far shorter. */
const MAX_PATH_LENGTH = 1024

export type AppPathResolution =
  { ok: true; filePath: string; mime: string } | { ok: false; reason: string }

/** True for `app://pixel-office` URLs: right scheme, exact host, no port or credentials. */
export function isAppOriginUrl(url: URL): boolean {
  return (
    url.protocol === `${APP_SCHEME}:` &&
    url.hostname.toLowerCase() === APP_HOST &&
    url.port === '' &&
    url.username === '' &&
    url.password === ''
  )
}

/**
 * Maps an `app://pixel-office/<path>` URL to an absolute file path inside `root`, without
 * touching the disk. Every path segment is percent-decoded on its own and refused if it is
 * empty, `.`/`..`, or contains `/`, `\` or NUL after decoding, so encoded traversal
 * (`%2e%2e`, `%2f`, `%5c`) cannot reassemble into a path. Query and hash are ignored.
 */
export function resolveAppPath(rawUrl: string, root: string): AppPathResolution {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'malformed url' }
  }
  if (!isAppOriginUrl(url)) return { ok: false, reason: 'not the app origin' }

  const pathname = url.pathname
  if (pathname.length > MAX_PATH_LENGTH) return { ok: false, reason: 'path too long' }
  // A literal backslash survives parsing for non-special schemes; never treat it as a separator.
  if (!pathname.startsWith('/') || pathname.includes('\\')) {
    return { ok: false, reason: 'invalid path' }
  }
  const segments = pathname.slice(1).split('/')
  const decoded: string[] = []
  for (const segment of segments) {
    let part: string
    try {
      part = decodeURIComponent(segment)
    } catch {
      return { ok: false, reason: 'invalid percent-encoding' }
    }
    // Empty covers `//`, a trailing `/` (directory) and the bare origin.
    if (part === '' || part === '.' || part === '..' || /[/\\\0]/.test(part)) {
      return { ok: false, reason: 'invalid path segment' }
    }
    decoded.push(part)
  }

  const base = resolve(root)
  const filePath = resolve(base, ...decoded)
  if (!isInside(base, filePath)) return { ok: false, reason: 'outside root' }

  const mime = APP_MIME_TYPES[extname(filePath).toLowerCase()]
  if (!mime) return { ok: false, reason: 'unsupported type' }
  return { ok: true, filePath, mime }
}

/** True when `target` is `base` itself or below it (both absolute, normalised). */
function isInside(base: string, target: string): boolean {
  const rel = relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** The fs calls the handler needs (node:fs/promises; Electron's copy reads inside app.asar). */
export interface AppFs {
  realpath(path: string): Promise<string>
  stat(path: string): Promise<{ isFile(): boolean }>
  readFile(path: string): Promise<Uint8Array>
}

export interface AppProtocolOptions {
  /** The bundled renderer directory (`out/renderer`, inside app.asar when packaged). */
  root: string
  logger: Logger
  fs?: AppFs
}

/**
 * True for the page the window loads (`app://pixel-office/index.html`, query/hash ignored).
 * A refused request for it is answered with a network error instead of an HTTP status:
 * Chromium shows an HTTP 404/500 as an (empty) loaded page, while a network error fails the
 * main-frame load and emits `did-fail-load`, so a broken install is logged and titled
 * (maintenance US-002 AC4, QA-F2).
 */
export function isAppDocumentUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    return isAppOriginUrl(url) && url.pathname === APP_DOCUMENT_PATH
  } catch {
    return false
  }
}

/**
 * `protocol.handle` handler: GET/HEAD of regular files under `root` (symlinks are followed
 * only while they stay inside the real root), with an explicit Content-Type. Everything else
 * is a bodiless 404 (405 for other methods); unexpected I/O errors are 500. The app document
 * itself (`isAppDocumentUrl`) is refused with a network error (`Response.error()`) instead,
 * so a missing page fails the window load. Rejections are logged at warn with the path only
 * (the logged status is the refusal class, also for the document).
 */
export function createAppProtocolHandler(
  options: AppProtocolOptions
): (request: Request) => Promise<Response> {
  const fs = options.fs ?? fsPromises
  const { logger } = options
  let realRoot: Promise<string> | undefined

  /**
   * The real root, resolved once. A failure (ENOENT while an install is being replaced, …) is
   * not cached: the next request tries again (maintenance US-002 AC4, security OR-US001-I2).
   */
  const realRootOrRetry = async (): Promise<string> => {
    const pending = (realRoot ??= fs.realpath(resolve(options.root)))
    try {
      return await pending
    } catch (error) {
      if (realRoot === pending) realRoot = undefined
      throw error
    }
  }

  const fail = (status: number, request: Request, reason: string): Response => {
    logger.warn('app protocol request refused', { status, reason, path: pathForLog(request.url) })
    // GET/HEAD of the app document only: a network error fails the window's load (see above).
    if (status !== 405 && isAppDocumentUrl(request.url)) return Response.error()
    return new Response(null, { status, headers: { 'X-Content-Type-Options': 'nosniff' } })
  }

  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return fail(405, request, 'method not allowed')
    }
    const resolved = resolveAppPath(request.url, options.root)
    if (!resolved.ok) return fail(404, request, resolved.reason)

    try {
      const root = await realRootOrRetry()
      const real = await fs.realpath(resolved.filePath)
      if (!isInside(root, real)) return fail(404, request, 'outside root')
      if (!(await fs.stat(real)).isFile()) return fail(404, request, 'not a file')
      const body = request.method === 'HEAD' ? null : await fs.readFile(real)
      return new Response(body as BodyInit | null, {
        status: 200,
        headers: {
          'Content-Type': resolved.mime,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-cache'
        }
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return fail(404, request, 'not found')
      return fail(500, request, code ?? 'read failed')
    }
  }
}

/** Path part of the request URL for logs (no query/hash), capped. */
function pathForLog(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.slice(0, 200)
  } catch {
    return '(malformed)'
  }
}
