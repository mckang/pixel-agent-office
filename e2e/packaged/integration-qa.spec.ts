// QA integration probes for the foundation epic, run against the packaged app (dist/) with
// `npm run test:package`. They walk the epic's user path across stories in the shipped build:
// launch → status listening → curl POST with the token → event visible → quit cleanly, and the
// cross-story interactions that only exist in the packaged app (fuses + enableSandbox +
// single-instance lock + PIXEL_OFFICE_* / ELECTRON_RENDERER_URL overrides).
// Every launch uses a temp userData dir and a free port; the real profile is never touched.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import {
  appEnv,
  freePort,
  hookBody,
  listeningStatus,
  localFetch,
  makeUserDataDir,
  openDrawer,
  projectRoot,
  readToken,
  socketPathOf
} from '../helpers'

const execFileAsync = promisify(execFile)
const PRODUCT_NAME = 'Pixel Office'

function findPackagedApp(): string {
  const dist = join(projectRoot, 'dist')
  const candidates = existsSync(dist)
    ? readdirSync(dist)
        .filter((name) => name.startsWith('mac'))
        .map((name) => join(dist, name, `${PRODUCT_NAME}.app`))
        .filter((path) => existsSync(path))
    : []
  if (candidates.length === 0) throw new Error('no packaged app in dist/ — run `npm run package`')
  return candidates[0]!
}

const executable = join(findPackagedApp(), 'Contents', 'MacOS', PRODUCT_NAME)

interface Running {
  child: ChildProcess
  port: number
  cdpPort: number
  userDataDir: string
  output: () => string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

const running: Running[] = []
const browsers: Browser[] = []
const decoys: Server[] = []

async function launch(
  options: { userDataDir?: string; port?: number; env?: Record<string, string> } = {}
): Promise<Running> {
  const userDataDir = options.userDataDir ?? makeUserDataDir()
  const port = options.port ?? (await freePort())
  const cdpPort = await freePort()
  const child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: { ...appEnv(userDataDir, port), ...options.env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  const collect = (chunk: Buffer): void => {
    output += chunk.toString()
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once('exit', (code, signal) => done({ code, signal }))
  )
  const app: Running = { child, port, cdpPort, userDataDir, output: () => output, exited }
  running.push(app)
  return app
}

async function waitForHealth(app: Running, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (app.child.exitCode !== null) throw new Error(`app exited early: ${app.output()}`)
    try {
      const res = await localFetch(`http://127.0.0.1:${app.port}/health`)
      if (res.status === 200) return
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error('health never became 200')
    await new Promise((done) => setTimeout(done, 50))
  }
}

async function appPage(app: Running): Promise<Page> {
  const browser = await connect(app)
  await expect
    .poll(() => browser.contexts().flatMap((c) => c.pages()).length, { timeout: 15_000 })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((c) => c.pages())[0]!
  // The event list lives in the panel drawer (office-renderer US-001).
  await openDrawer(page)
  return page
}

async function connect(app: Running): Promise<Browser> {
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${app.cdpPort}`)
      browsers.push(browser)
      return browser
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((done) => setTimeout(done, 200))
    }
  }
}

/** POSTs with the real curl binary, as a Claude Code hook would. Returns the HTTP status. */
async function curlPost(port: number, token: string, body: string): Promise<number> {
  const { stdout } = await execFileAsync('curl', [
    '-s',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '-X',
    'POST',
    `http://127.0.0.1:${port}/events`,
    '-H',
    'Content-Type: application/json',
    '-H',
    `X-Pixel-Office-Token: ${token}`,
    '--data-binary',
    body
  ])
  return Number(stdout)
}

async function portIsFree(port: number): Promise<boolean> {
  try {
    await localFetch(`http://127.0.0.1:${port}/health`)
    return false
  } catch {
    return true
  }
}

async function stop(app: Running): Promise<void> {
  if (app.child.exitCode === null && app.child.signalCode === null) {
    app.child.kill('SIGTERM')
    const timer = setTimeout(() => app.child.kill('SIGKILL'), 5_000)
    await app.exited
    clearTimeout(timer)
  }
}

test.afterEach(async () => {
  for (const browser of browsers.splice(0)) await browser.close().catch(() => undefined)
  const dirs = new Set<string>()
  for (const app of running.splice(0)) {
    await stop(app)
    dirs.add(app.userDataDir)
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  for (const server of decoys.splice(0)) server.close()
})

test('journey: launch → listening → curl POST with token → event shown → SIGTERM exits 0, port freed', async () => {
  const app = await launch()
  await waitForHealth(app)
  const page = await appPage(app)
  await expect(page.getByRole('status')).toHaveText(
    listeningStatus(app.port, socketPathOf(app.userDataDir))
  )

  const token = readToken(app.userDataDir)
  expect(await curlPost(app.port, 'wrong-token', hookBody('Nope'))).toBe(401)
  const journey = hookBody('PreToolUse', {
    tool_name: 'Bash',
    tool_use_id: 'toolu_qa',
    tool_input: { command: 'npm test SECRET-ARG' }
  })
  expect(await curlPost(app.port, token, journey)).toBe(202)

  const row = page.getByRole('listitem').first()
  await expect(row).toContainText('PreToolUse', { timeout: 1_000 })
  await expect(row).toContainText('Bash · npm test')
  await expect(page.getByText('SECRET-ARG')).toHaveCount(0)
  await expect(page.getByText('Nope')).toHaveCount(0)

  app.child.kill('SIGTERM')
  const { code, signal } = await app.exited
  expect({ code, signal }).toEqual({ code: 0, signal: null })
  expect(await portIsFree(app.port)).toBe(true)
})

test('events posted before the page has loaded are shown (enableSandbox + preload queue + replay)', async () => {
  const app = await launch()
  await waitForHealth(app)
  // Post right away — typically before the renderer has finished loading.
  const token = readToken(app.userDataDir)
  for (let i = 0; i < 5; i++) {
    expect(await curlPost(app.port, token, hookBody(`early-${i}`))).toBe(202)
  }
  const page = await appPage(app)
  const rows = page.getByRole('listitem')
  await expect(rows).toHaveCount(5)
  for (let i = 0; i < 5; i++) await expect(rows.nth(4 - i)).toContainText(`early-${i}`)
})

test('single-instance lock in the packaged app: a second launch exits, the first keeps serving', async () => {
  const first = await launch()
  await waitForHealth(first)
  const token = readToken(first.userDataDir)
  const otherPort = await freePort()
  const second = await launch({ userDataDir: first.userDataDir, port: otherPort })
  const exit = await Promise.race([
    second.exited,
    new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 15_000))
  ])
  expect(exit).toEqual({ code: 0, signal: null })
  // US-005 AC2 in the shipped build: the blocked launch logs why it quits (once), naming userData.
  const line = `Pixel Office is already running (userData: ${first.userDataDir}) — focusing the existing window`
  await expect.poll(() => second.output().split(line).length, { timeout: 2_000 }).toBe(2)
  expect(first.output()).not.toContain('already running')
  expect(await portIsFree(otherPort)).toBe(true)
  expect(readToken(first.userDataDir)).toBe(token)
  expect(await curlPost(first.port, token, hookBody('AfterSecond'))).toBe(202)
  const page = await appPage(first)
  await expect(page.getByRole('listitem').first()).toContainText('AfterSecond')
})

test('window closed (app keeps running on macOS) → events buffered → second launch re-opens window with them', async () => {
  const first = await launch()
  await waitForHealth(first)
  const page = await appPage(first)
  await expect(page.getByRole('status')).toHaveText(
    listeningStatus(first.port, socketPathOf(first.userDataDir))
  )
  const token = readToken(first.userDataDir)
  expect(await curlPost(first.port, token, hookBody('BeforeClose'))).toBe(202)
  await expect(page.getByRole('listitem').first()).toContainText('BeforeClose')

  await page.close() // closes the BrowserWindow's page; the app stays alive (darwin)
  await new Promise((done) => setTimeout(done, 500))
  expect(first.child.exitCode).toBeNull()
  expect(await curlPost(first.port, token, hookBody('WhileClosed'))).toBe(202)

  const second = await launch({ userDataDir: first.userDataDir, port: await freePort() })
  await second.exited
  const browser = browsers[browsers.length - 1]!
  await expect
    .poll(() => browser.contexts().flatMap((c) => c.pages()).length, { timeout: 15_000 })
    .toBeGreaterThan(0)
  const reopened = browser.contexts().flatMap((c) => c.pages())[0]!
  await openDrawer(reopened)
  const rows = reopened.getByRole('listitem')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('WhileClosed')
  await expect(rows.nth(1)).toContainText('BeforeClose')
  await expect(reopened.getByRole('status')).toHaveText(
    listeningStatus(first.port, socketPathOf(first.userDataDir))
  )
})

test('ELECTRON_RENDERER_URL is ignored by the packaged app (loads app://, not the URL)', async () => {
  const decoyPort = await freePort()
  const decoy = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<title>DECOY</title><h1>decoy</h1>')
  })
  decoys.push(decoy)
  await new Promise<void>((done) => decoy.listen(decoyPort, '127.0.0.1', done))
  const app = await launch({ env: { ELECTRON_RENDERER_URL: `http://127.0.0.1:${decoyPort}/` } })
  await waitForHealth(app)
  const page = await appPage(app)
  await expect(page).toHaveTitle('Pixel Office')
  // Loaded from the bundled app:// origin (office-renderer US-001), not the decoy URL.
  expect(page.url()).toBe('app://pixel-office/index.html')
})

test('invalid PIXEL_OFFICE_PORT in the packaged app falls back without crashing', async () => {
  // Only run the fallback when the default port is free; otherwise the app shows "in use".
  const app = await launch({ env: { PIXEL_OFFICE_PORT: 'not-a-port' } })
  const page = await appPage(app)
  await expect(page.getByRole('status')).toHaveText(
    /^(listening on 127\.0\.0\.1:47821|port 47821 in use) · socket \/.+\/pixel\.sock$/
  )
  expect(app.child.exitCode).toBeNull()
  expect(app.output()).toContain('Ignoring invalid PIXEL_OFFICE_PORT')
})
