// QA (office-renderer US-001) against the packaged app: the real `app://` handler inside app.asar
// refuses traversal / non-files (exercised from the page itself, same origin), file:// is not
// reachable, and the office canvas renders under app:// at an integer scale with no image loads.
// The packaged binary is spawned directly (no Playwright switches) and driven over CDP.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import { appEnv, freePort, localFetch, makeUserDataDir, projectRoot } from '../helpers'

const PRODUCT_NAME = 'Pixel Office'

function findPackagedApp(): string {
  const dist = join(projectRoot, 'dist')
  const found = existsSync(dist)
    ? readdirSync(dist)
        .filter((name) => name.startsWith('mac'))
        .map((name) => join(dist, name, `${PRODUCT_NAME}.app`))
        .filter((path) => existsSync(path))
    : []
  if (found.length === 0) throw new Error('no packaged app in dist/ — run `npm run package`')
  return found[0]!
}

const executable = join(findPackagedApp(), 'Contents', 'MacOS', PRODUCT_NAME)

let child: ChildProcess | undefined
let userDataDir: string | undefined
let browser: Browser | undefined

test.afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = undefined
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((done) => child!.once('exit', () => done()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child?.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  child = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = undefined
})

async function openPackaged(): Promise<Page> {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: appEnv(userDataDir, port),
    stdio: 'ignore'
  })
  await expect
    .poll(
      async () => (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status,
      { timeout: 20_000 }
    )
    .toBe(200)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((context) => context.pages()).length, {
      timeout: 10_000
    })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((context) => context.pages())[0]!
  await page.waitForLoadState('domcontentloaded')
  expect(page.url()).toBe('app://pixel-office/index.html')
  return page
}

// The scheme has no `supportFetchAPI` privilege (by design), so the page cannot fetch() it;
// requests are issued with <link rel="modulepreload"> (fetch + parse, never executed) and the
// packaged handler's own refusal log (main.log, warn, path only) is the evidence.
test('QA AC5: the packaged app:// handler serves the bundle and refuses traversal and non-files', async () => {
  const page = await openPackaged()
  const probes = [
    '/..%2f..%2fpackage.json',
    '/%2e%2e%2f%2e%2e%2fpackage.json',
    '/..%2fmain%2findex.js',
    '/..%5cmain%5cindex.js',
    '/%2e%2e/main/index.js',
    '//main/index.js',
    '/assets/',
    '/%00index.js',
    '/qa-missing.js'
  ]
  const outcome = await page.evaluate(async (paths) => {
    const load = (href: string): Promise<string> =>
      new Promise((done) => {
        const link = document.createElement('link')
        link.rel = 'modulepreload'
        link.href = href
        link.onload = () => done('load')
        link.onerror = () => done('error')
        document.head.appendChild(link)
        setTimeout(() => done('timeout'), 5_000)
      })
    const asset = document.querySelector<HTMLScriptElement>('script[src]')!.src
    const result: Record<string, string> = { control: await load(`${asset}?qa-control`) }
    for (const path of paths) result[path] = await load(`app://pixel-office${path}`)
    return result
  }, probes)
  // Positive control: the bundle's own module loads through the handler inside app.asar.
  expect(outcome['control']).toBe('load')
  for (const path of probes) expect(outcome[path], path).toBe('error')

  const logPath = join(userDataDir!, 'logs', 'main.log')
  const refused = (): Array<{ status: number; reason: string; path: string }> =>
    readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('app protocol request refused'))
      .map(
        (line) =>
          (JSON.parse(line) as { meta: { status: number; reason: string; path: string } }).meta
      )
  await expect.poll(() => refused().length).toBeGreaterThanOrEqual(probes.length)
  const entries = refused()
  for (const entry of entries) expect(entry.status).toBe(404)
  // Every encoded-traversal probe was refused by the resolver itself, before any disk access.
  for (const path of probes.slice(0, 4)) {
    expect(entries.find((entry) => entry.path === path)?.reason, path).toBe('invalid path segment')
  }

  // file:// is not reachable from the app:// page (fuse off; different origin).
  const fileLoad = await page.evaluate(
    () =>
      new Promise<string>((done) => {
        const link = document.createElement('link')
        link.rel = 'modulepreload'
        link.href = 'file:///etc/hosts'
        link.onload = () => done('load')
        link.onerror = () => done('error')
        document.head.appendChild(link)
        setTimeout(() => done('timeout'), 5_000)
      })
  )
  expect(fileLoad).not.toBe('load')
})

test('QA AC1/AC2: the packaged office canvas renders at an integer scale with no image requests', async () => {
  const page = await openPackaged()
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle', {
    timeout: 10_000
  })
  const info = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const scale = Number(canvas.dataset['scale'])
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
    const colours = new Set<number>()
    for (let i = 0; i < data.length; i += 4 * 11) {
      colours.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!)
    }
    return {
      scale,
      size: [canvas.width, canvas.height],
      colours: colours.size,
      resources: performance.getEntriesByType('resource').map((entry) => entry.name),
      imgs: document.querySelectorAll('img').length
    }
  })
  expect(Number.isInteger(info.scale) && info.scale >= 1).toBe(true)
  expect(info.size).toEqual([480 * info.scale, 272 * info.scale])
  expect(info.colours).toBeGreaterThan(30)
  expect(info.imgs).toBe(0)
  for (const url of info.resources) {
    expect(url.startsWith('app://pixel-office/'), url).toBe(true)
    expect(url).not.toMatch(/\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i)
  }
  await expect(page.getByRole('status')).toBeVisible()
})
