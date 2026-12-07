import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  APP_INDEX_URL,
  APP_MIME_TYPES,
  APP_ORIGIN,
  createAppProtocolHandler,
  isAppDocumentUrl,
  isAppOriginUrl,
  resolveAppPath,
  type AppFs
} from '../../src/main/appProtocol'
import type { Logger, LogMeta } from '../../src/main/logger'

const ROOT = '/bundle/out/renderer'
const ASSET_URL = `${APP_ORIGIN}/assets/a.js`

/** A refused app document is a network error (`Response.error()`), anything else a status. */
const outcome = (response: Response): number | 'network error' =>
  response.type === 'error' ? 'network error' : response.status

describe('constants', () => {
  it('serves the production index from app://pixel-office', () => {
    expect(APP_ORIGIN).toBe('app://pixel-office')
    expect(APP_INDEX_URL).toBe('app://pixel-office/index.html')
  })
})

describe('isAppOriginUrl', () => {
  it.each([
    ['app://pixel-office/index.html', true],
    ['app://pixel-office', true],
    ['app://PIXEL-OFFICE/x', true],
    ['app://other/index.html', false],
    ['app://pixel-office.evil/x', false],
    ['app://pixel-office:1/x', false],
    ['app://u@pixel-office/x', false],
    ['app://u:p@pixel-office/x', false],
    ['file:///pixel-office/index.html', false],
    ['https://pixel-office/index.html', false]
  ])('%s → %s', (raw, expected) => {
    expect(isAppOriginUrl(new URL(raw))).toBe(expected)
  })
})

describe('resolveAppPath', () => {
  it.each([
    ['app://pixel-office/index.html', `${ROOT}/index.html`, 'text/html; charset=utf-8'],
    [
      'app://pixel-office/assets/index-1.js',
      `${ROOT}/assets/index-1.js`,
      'text/javascript; charset=utf-8'
    ],
    ['app://pixel-office/assets/a.css?v=1#x', `${ROOT}/assets/a.css`, 'text/css; charset=utf-8'],
    ['app://pixel-office/assets/my%20icon.svg', `${ROOT}/assets/my icon.svg`, 'image/svg+xml'],
    ['app://pixel-office/a.PNG', `${ROOT}/a.PNG`, 'image/png'],
    ['app://pixel-office/f.woff2', `${ROOT}/f.woff2`, 'font/woff2'],
    ['app://pixel-office/d.json', `${ROOT}/d.json`, 'application/json; charset=utf-8'],
    // Literal dot segments are resolved by the URL parser itself and stay inside the root.
    ['app://pixel-office/assets/../index.html', `${ROOT}/index.html`, 'text/html; charset=utf-8'],
    [
      'app://pixel-office/../../../etc/index.html',
      `${ROOT}/etc/index.html`,
      'text/html; charset=utf-8'
    ],
    // "%2e" / "%2e%2e" as whole segments are dot segments to the URL parser, too.
    ['app://pixel-office/%2e/index.html', `${ROOT}/index.html`, 'text/html; charset=utf-8'],
    ['app://pixel-office/a/%2e%2e/%2E%2E/b.js', `${ROOT}/b.js`, 'text/javascript; charset=utf-8']
  ])('maps %s', (raw, filePath, mime) => {
    expect(resolveAppPath(raw, ROOT)).toEqual({ ok: true, filePath, mime })
  })

  it('normalises a root given with a trailing slash or dot segments', () => {
    expect(resolveAppPath(APP_INDEX_URL, '/bundle/out/x/../renderer/')).toEqual({
      ok: true,
      filePath: `${ROOT}/index.html`,
      mime: APP_MIME_TYPES['.html']
    })
  })

  it.each([
    ['encoded dot-dot', 'app://pixel-office/..%2f..%2fetc%2fpasswd.json'],
    ['encoded dot-dot segment', 'app://pixel-office/%2e%2e%2f%2e%2e%2fetc.json'],
    ['upper-case encoding', 'app://pixel-office/%2E%2E%2Fsecret.json'],
    ['encoded slash inside a name', 'app://pixel-office/assets%2findex.js'],
    ['encoded backslash', 'app://pixel-office/..%5c..%5cetc.json'],
    ['encoded backslash in a name', 'app://pixel-office/assets%5Cindex.js'],
    ['literal backslash', 'app://pixel-office/assets\\index.js'],
    ['literal backslash traversal', 'app://pixel-office/..\\..\\etc.json'],
    ['encoded absolute path', 'app://pixel-office/%2Fetc%2Fpasswd.json'],
    ['double slash (absolute-looking)', 'app://pixel-office//etc/passwd.json'],
    ['encoded NUL', 'app://pixel-office/index.html%00.png'],
    ['NUL only', 'app://pixel-office/%00'],
    ['broken percent-encoding', 'app://pixel-office/%E0%A4%A.js'],
    ['lone percent', 'app://pixel-office/%.js']
  ])('refuses %s', (_label, raw) => {
    const result = resolveAppPath(raw, ROOT)
    expect(result.ok).toBe(false)
  })

  it('treats a double-encoded dot-dot as a plain (missing, unsupported) name', () => {
    // "%252e%252e" decodes once to the literal name "%2e%2e" — inside the root, never "..".
    expect(resolveAppPath('app://pixel-office/%252e%252e/a.js', ROOT)).toEqual({
      ok: true,
      filePath: `${ROOT}/%2e%2e/a.js`,
      mime: APP_MIME_TYPES['.js']
    })
  })

  it.each([
    ['other host', 'app://evil/index.html'],
    ['look-alike host', 'app://pixel-office.evil/index.html'],
    ['port', 'app://pixel-office:8080/index.html'],
    ['credentials', 'app://user@pixel-office/index.html'],
    ['file scheme', 'file:///bundle/out/renderer/index.html'],
    ['http scheme', 'http://pixel-office/index.html'],
    ['malformed', 'not a url'],
    ['empty', '']
  ])('refuses %s', (_label, raw) => {
    expect(resolveAppPath(raw, ROOT).ok).toBe(false)
  })

  it.each([
    ['bare origin', 'app://pixel-office'],
    ['root directory', 'app://pixel-office/'],
    ['sub directory', 'app://pixel-office/assets/'],
    ['no extension', 'app://pixel-office/assets'],
    ['unknown extension', 'app://pixel-office/main.map'],
    ['source map', 'app://pixel-office/assets/index.js.map'],
    ['executable', 'app://pixel-office/run.sh'],
    ['dotfile', 'app://pixel-office/.env']
  ])('refuses %s (directory / no MIME type)', (_label, raw) => {
    expect(resolveAppPath(raw, ROOT).ok).toBe(false)
  })

  it('refuses over-long paths', () => {
    expect(resolveAppPath(`app://pixel-office/${'a'.repeat(1100)}.js`, ROOT).ok).toBe(false)
  })
})

interface Captured {
  logger: Logger
  warnings: LogMeta[]
}

function captureLogger(): Captured {
  const warnings: LogMeta[] = []
  const noop = (): void => undefined
  return {
    warnings,
    logger: { debug: noop, info: noop, error: noop, warn: (_m, meta) => warnings.push(meta ?? {}) }
  }
}

describe('isAppDocumentUrl', () => {
  it.each([
    ['app://pixel-office/index.html', true],
    ['app://pixel-office/index.html?x=1#y', true],
    ['app://PIXEL-OFFICE/index.html', true],
    ['app://pixel-office/assets/index.html', false],
    ['app://pixel-office/index.html/x.js', false],
    ['app://pixel-office/assets/a.js', false],
    ['app://evil/index.html', false],
    ['app://pixel-office:1/index.html', false],
    ['https://pixel-office/index.html', false],
    ['not a url', false]
  ])('%s → %s', (url, expected) => {
    expect(isAppDocumentUrl(url)).toBe(expected)
  })
})

describe('createAppProtocolHandler (real files)', () => {
  let base: string
  let root: string
  let handler: (request: Request) => Promise<Response>
  let captured: Captured

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-app-protocol-')))
    root = join(base, 'renderer')
    mkdirSync(join(root, 'assets'), { recursive: true })
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Pixel Office</title>')
    writeFileSync(join(root, 'assets', 'index-1.js'), 'console.log(1)')
    writeFileSync(join(root, 'assets', 'index-1.css'), 'body{}')
    mkdirSync(join(root, 'dir.js'))
    // Outside the root, next to it (a sibling sharing the "renderer" prefix, too).
    writeFileSync(join(base, 'secret.json'), '{"secret":true}')
    mkdirSync(join(base, 'renderer-evil'))
    writeFileSync(join(base, 'renderer-evil', 'x.js'), 'evil')
    symlinkSync(join(base, 'secret.json'), join(root, 'escape.json'))
    symlinkSync(join(base, 'renderer-evil'), join(root, 'evil'))
    symlinkSync(join(root, 'assets', 'index-1.js'), join(root, 'alias.js'))
    symlinkSync(join(root, 'missing.js'), join(root, 'dangling.js'))
    execFileSync('mkfifo', [join(root, 'pipe.js')])
    captured = captureLogger()
    handler = createAppProtocolHandler({ root, logger: captured.logger })
  })

  afterAll(() => {
    rmSync(base, { recursive: true, force: true })
  })

  const get = (url: string, method = 'GET'): Promise<Response> =>
    handler(new Request(url, { method }))

  it('serves index.html with its MIME type and nosniff', async () => {
    const response = await get(APP_INDEX_URL)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe('<!doctype html><title>Pixel Office</title>')
  })

  it('serves assets (js, css) with their MIME types', async () => {
    const js = await get('app://pixel-office/assets/index-1.js?x=1')
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await js.text()).toBe('console.log(1)')
    const css = await get('app://pixel-office/assets/index-1.css')
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
  })

  it('answers HEAD without a body', async () => {
    const response = await get(APP_INDEX_URL, 'HEAD')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await response.text()).toBe('')
  })

  it('refuses other methods with 405', async () => {
    expect((await get(APP_INDEX_URL, 'POST')).status).toBe(405)
    expect((await get(APP_INDEX_URL, 'PUT')).status).toBe(405)
  })

  it('follows a symlink that stays inside the root', async () => {
    const response = await get('app://pixel-office/alias.js')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('console.log(1)')
  })

  it.each([
    ['missing file', 'app://pixel-office/nope.js'],
    ['missing directory', 'app://pixel-office/no/such/file.js'],
    ['file used as a directory', 'app://pixel-office/index.html/x.js'],
    ['directory with a known extension', 'app://pixel-office/dir.js'],
    ['directory listing', 'app://pixel-office/assets/'],
    ['FIFO (non-regular file)', 'app://pixel-office/pipe.js'],
    ['symlink escaping the root', 'app://pixel-office/escape.json'],
    ['symlinked directory escaping the root', 'app://pixel-office/evil/x.js'],
    ['dangling symlink', 'app://pixel-office/dangling.js'],
    ['encoded traversal to a real file', 'app://pixel-office/..%2fsecret.json'],
    ['encoded traversal into a sibling', 'app://pixel-office/..%2frenderer-evil%2fx.js'],
    ['backslash traversal to a real file', 'app://pixel-office/..%5csecret.json'],
    ['other host', 'app://evil/index.html']
  ])('404s %s without a body', async (_label, url) => {
    const response = await get(url)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
  })

  it('logs refusals at warn with the path only (no query)', async () => {
    captured.warnings.length = 0
    await get('app://pixel-office/nope.js?token=abc')
    expect(captured.warnings).toEqual([{ status: 404, reason: 'not found', path: '/nope.js' }])
  })

  it.each([
    ['index.html missing', (dir: string) => mkdirSync(join(dir, 'renderer'))],
    ['renderer root missing', () => undefined]
  ])(
    'refuses a missing app document (%s) with a network error, logged as 404',
    async (_label, setup) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-app-protocol-broken-')))
      try {
        setup(dir)
        const broken = captureLogger()
        const brokenHandler = createAppProtocolHandler({
          root: join(dir, 'renderer'),
          logger: broken.logger
        })
        expect(outcome(await brokenHandler(new Request(APP_INDEX_URL)))).toBe('network error')
        expect(outcome(await brokenHandler(new Request(`${APP_INDEX_URL}?r=1`)))).toBe(
          'network error'
        )
        expect(outcome(await brokenHandler(new Request(APP_INDEX_URL, { method: 'HEAD' })))).toBe(
          'network error'
        )
        // Sub-resources and other methods keep their bodiless status (fail closed).
        const asset = await brokenHandler(new Request(ASSET_URL))
        expect(asset.status).toBe(404)
        expect(await asset.text()).toBe('')
        expect(outcome(await brokenHandler(new Request(APP_INDEX_URL, { method: 'POST' })))).toBe(
          405
        )
        expect(broken.warnings[0]).toEqual({
          status: 404,
          reason: 'not found',
          path: '/index.html'
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )
})

describe('createAppProtocolHandler (injected fs)', () => {
  const errno = (code: string): Error => Object.assign(new Error(code), { code })

  function fakeFs(overrides: Partial<AppFs>): AppFs {
    return {
      realpath: async (path) => path,
      stat: async () => ({ isFile: () => true }),
      readFile: async () => new TextEncoder().encode('ok'),
      ...overrides
    }
  }

  it('returns 500 on unexpected read errors and logs the code, not the message', async () => {
    const captured = captureLogger()
    const handler = createAppProtocolHandler({
      root: ROOT,
      logger: captured.logger,
      fs: fakeFs({
        readFile: async () => {
          throw errno('EIO')
        }
      })
    })
    const response = await handler(new Request(ASSET_URL))
    expect(response.status).toBe(500)
    expect(captured.warnings).toEqual([{ status: 500, reason: 'EIO', path: '/assets/a.js' }])
    // The same failure on the app document is a network error (the window load fails).
    expect(outcome(await handler(new Request(APP_INDEX_URL)))).toBe('network error')
  })

  it('retries the root realpath after a failure', async () => {
    let calls = 0
    const handler = createAppProtocolHandler({
      root: ROOT,
      logger: captureLogger().logger,
      fs: fakeFs({
        realpath: async (path) => {
          calls += 1
          if (calls === 1) throw errno('EACCES')
          return path
        }
      })
    })
    expect((await handler(new Request(ASSET_URL))).status).toBe(500)
    expect((await handler(new Request(ASSET_URL))).status).toBe(200)
  })

  it.each(['ENOENT', 'ENOTDIR'])(
    'retries a root realpath that failed with %s on the next request (not cached)',
    async (code) => {
      let rootCalls = 0
      const handler = createAppProtocolHandler({
        root: ROOT,
        logger: captureLogger().logger,
        fs: fakeFs({
          realpath: async (path) => {
            if (path === ROOT) {
              rootCalls += 1
              if (rootCalls <= 2) throw errno(code)
            }
            return path
          }
        })
      })
      expect(outcome(await handler(new Request(APP_INDEX_URL)))).toBe('network error')
      expect((await handler(new Request(ASSET_URL))).status).toBe(404)
      expect(outcome(await handler(new Request(APP_INDEX_URL)))).toBe(200)
      // Once resolved, the root is cached again.
      expect((await handler(new Request(APP_INDEX_URL))).status).toBe(200)
      expect(rootCalls).toBe(3)
    }
  )

  it('keeps the resolved root after a file read error', async () => {
    let rootCalls = 0
    let reads = 0
    const handler = createAppProtocolHandler({
      root: ROOT,
      logger: captureLogger().logger,
      fs: fakeFs({
        realpath: async (path) => {
          if (path === ROOT) rootCalls += 1
          return path
        },
        readFile: async () => {
          reads += 1
          if (reads === 1) throw errno('EIO')
          return new TextEncoder().encode('ok')
        }
      })
    })
    expect((await handler(new Request(ASSET_URL))).status).toBe(500)
    expect((await handler(new Request(ASSET_URL))).status).toBe(200)
    expect(rootCalls).toBe(1)
  })

  it('404s when the real path leaves the real root', async () => {
    const handler = createAppProtocolHandler({
      root: ROOT,
      logger: captureLogger().logger,
      fs: fakeFs({
        realpath: async (path) => (path === ROOT ? ROOT : '/etc/passwd.json')
      })
    })
    expect((await handler(new Request(ASSET_URL))).status).toBe(404)
    expect(outcome(await handler(new Request(APP_INDEX_URL)))).toBe('network error')
  })
})
