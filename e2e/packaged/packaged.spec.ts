// Packaged-app smoke (US-004): launches the electron-builder output, not `out/`. Run with
// `npm run test:package` (packages first). Playwright's `_electron` cannot drive the packaged
// app — the EnableNodeCliInspectArguments fuse blocks the `--inspect` it relies on — so the app
// is spawned directly and the window is inspected over Chromium's remote-debugging port.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getCurrentFuseWire, FuseV1Options } from '@electron/fuses'
import { chromium, expect, test, type Browser } from '@playwright/test'
import {
  appEnv,
  freePort,
  listeningStatus,
  E2E_SESSION,
  hookEvent,
  localFetch,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LocalResponse
} from '../helpers'

const PRODUCT_NAME = 'Pixel Office'
// @electron/fuses FuseState values (the enum itself is not exported).
const FUSE_DISABLED = 48
const FUSE_ENABLED = 49

/** dist/mac-arm64/Pixel Office.app (arm64) or dist/mac/Pixel Office.app (x64). */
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

const appPath = findPackagedApp()
const executable = join(appPath, 'Contents', 'MacOS', PRODUCT_NAME)

interface Running {
  child: ChildProcess
  port: number
  userDataDir: string
  output: () => string
}

const running: Running[] = []
let browser: Browser | undefined

/** Spawns the packaged binary with a fresh temp userData dir and a free event-server port. */
async function launch(
  options: { args?: string[]; env?: Record<string, string> } = {}
): Promise<Running> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const child = spawn(executable, options.args ?? [], {
    env: { ...appEnv(userDataDir, port), ...options.env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  const collect = (chunk: Buffer): void => {
    output += chunk.toString()
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const app = { child, port, userDataDir, output: () => output }
  running.push(app)
  return app
}

async function waitForHealth(app: Running, timeoutMs = 20_000): Promise<LocalResponse> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (app.child.exitCode !== null) {
      throw new Error(`packaged app exited (${app.child.exitCode}): ${app.output()}`)
    }
    try {
      return await localFetch(`http://127.0.0.1:${app.port}/health`)
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((done) => setTimeout(done, 200))
    }
  }
}

async function stop(app: Running): Promise<void> {
  if (app.child.exitCode === null && app.child.signalCode === null) {
    const exited = new Promise<void>((done) => app.child.once('exit', () => done()))
    app.child.kill('SIGTERM')
    const timer = setTimeout(() => app.child.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  rmSync(app.userDataDir, { recursive: true, force: true })
}

test.afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = undefined
  for (const app of running.splice(0)) await stop(app)
})

test('packaged app opens the window and serves /health on the configured port', async () => {
  const cdpPort = await freePort()
  const app = await launch({ args: [`--remote-debugging-port=${cdpPort}`] })

  const health = await waitForHealth(app)
  expect(health.status).toBe(200)
  expect(await health.json()).toMatchObject({ ok: true, app: 'pixel-office' })

  // PIXEL_OFFICE_USER_DATA is honoured by the packaged build: the token lands in the temp dir.
  await expect.poll(() => existsSync(join(app.userDataDir, 'token'))).toBe(true)

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((context) => context.pages()).length, {
      timeout: 10_000
    })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((context) => context.pages())[0]!

  await expect(page).toHaveTitle('Pixel Office')
  // Served from the custom scheme, not file:// (office-renderer US-001 AC5).
  expect(page.url()).toBe('app://pixel-office/index.html')
  await expect(page.getByRole('status')).toHaveText(
    listeningStatus(app.port, socketPathOf(app.userDataDir))
  )
  // Renderer is sandboxed: no Node globals, only the typed preload API.
  expect(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe(
    'undefined'
  )
  expect(
    await page.evaluate(() =>
      Object.keys((window as unknown as { pixelOffice: object }).pixelOffice).sort()
    )
  ).toEqual([
    'applyHooks',
    // command-center US-002: main's folder dialog; no argument, returns key + name only.
    'chooseProject',
    // command-center US-003: Allow / Deny for a pending approval (trusted IPC, shape-checked).
    'decideRun',
    // replay US-005: Delete All Recordings (trusted IPC, no argument; main's native confirm).
    'deleteRecordings',
    'dismissTokenNotice',
    'getHooksStatus',
    'getIngestStats',
    'getPrefs',
    'getState',
    'getStatus',
    // command-center US-001: recent project keys / names and run start (trusted IPC).
    'listProjects',
    // replay US-002: recorded sessions for History (no argument; opaque row handles only).
    'listRecordings',
    // appEnv pins the lighting to noon (PIXEL_OFFICE_LOCAL_TIME, scene gate; office-life US-005).
    'localTime',
    'muteSession',
    'onEvent',
    'onPrefs',
    // replay US-002: "recordings changed" push (no payload; History re-lists).
    'onRecordingsChanged',
    // replay US-003: replay control (trusted IPC; handle / speed checked in main) and its pushes.
    'onReplayEnded',
    'onReplayState',
    'onSelectSession',
    'onState',
    'onStatus',
    'pauseReplay',
    'planHooks',
    'playReplay',
    // E2E runs set PIXEL_OFFICE_SCENE_PROBE=1 (appEnv) and isolate userData; absent otherwise.
    'sceneProbe',
    // replay US-004: seek (trusted IPC; a finite number, clamped in main).
    'seekReplay',
    'setPref',
    'setReplaySpeed',
    'startReplay',
    'startRun',
    'stopReplay',
    // command-center US-004: stop a live run (trusted IPC, run id shape-checked).
    'stopRun',
    // command-center ADR-011: the user's explicit trust for a run folder (trusted IPC).
    'trustProject',
    'version'
  ])
})

test('fuses are flipped as configured (security US001-L3)', async () => {
  const wire = await getCurrentFuseWire(executable)
  expect(wire[FuseV1Options.RunAsNode]).toBe(FUSE_DISABLED)
  expect(wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(FUSE_DISABLED)
  expect(wire[FuseV1Options.EnableNodeCliInspectArguments]).toBe(FUSE_DISABLED)
  expect(wire[FuseV1Options.OnlyLoadAppFromAsar]).toBe(FUSE_ENABLED)
  expect(wire[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(FUSE_ENABLED)
  expect(wire[FuseV1Options.EnableCookieEncryption]).toBe(FUSE_ENABLED)
  // Security US004-L1 (office-renderer US-001 AC5): the renderer is no longer on file://.
  expect(wire[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(FUSE_DISABLED)
})

test('app:// page under the fuse: CSP intact, IPC trusted, live events pushed (office-renderer US-001)', async () => {
  const cdpPort = await freePort()
  const app = await launch({ args: [`--remote-debugging-port=${cdpPort}`] })
  expect((await waitForHealth(app)).status).toBe(200)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((context) => context.pages()).length, {
      timeout: 10_000
    })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((context) => context.pages())[0]!
  await page.waitForLoadState('domcontentloaded')
  expect(page.url()).toBe('app://pixel-office/index.html')
  expect(await page.evaluate(() => location.origin)).toBe('app://pixel-office')

  // The committed CSP still governs the page: same meta policy, inline script refused.
  const csp = await page.evaluate(
    () =>
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? ''
  )
  expect(csp).toContain("default-src 'self'")
  expect(csp).toContain("script-src 'self'")
  const inline = await page.evaluate(async () => {
    const w = window as unknown as Record<string, unknown>
    const s = document.createElement('script')
    s.textContent = 'window.__pkgInlineRan = true'
    document.head.appendChild(s)
    await new Promise((r) => setTimeout(r, 100))
    return w['__pkgInlineRan'] === true
  })
  expect(inline).toBe(false)

  // Invoke handlers answer the app:// sender, and main pushes state to the app:// window.
  await page.evaluate(() => {
    const w = window as unknown as {
      pixelOffice: { onState: (cb: (state: { sessions: object }) => void) => void }
      __pkgSessions: string[]
    }
    w.__pkgSessions = []
    w.pixelOffice.onState((state) => {
      w.__pkgSessions = Object.keys(state.sessions)
    })
  })
  const token = readToken(app.userDataDir)
  expect((await postEvent(app.port, token, hookEvent('UserPromptSubmit'))).status).toBe(202)
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __pkgSessions: string[] }).__pkgSessions)
    )
    .toContain(E2E_SESSION)
  const state = await page.evaluate(() =>
    (
      window as unknown as { pixelOffice: { getState: () => Promise<{ sessions: object }> } }
    ).pixelOffice.getState()
  )
  expect(Object.keys(state.sessions)).toContain(E2E_SESSION)

  // file:// is neither trusted nor reachable from the page: navigation stays on app://.
  await page.evaluate(() => {
    location.href = 'file:///etc/hosts'
  })
  await page.waitForTimeout(300)
  expect(page.url()).toBe('app://pixel-office/index.html')
})

test('ELECTRON_RUN_AS_NODE does not turn the packaged binary into a Node runtime', async () => {
  const marker = 'ran-as-node-marker'
  const app = await launch({
    env: { ELECTRON_RUN_AS_NODE: '1' },
    args: ['-e', `console.log('${marker}'); process.exit(0)`]
  })
  // With the fuse off the variable is ignored and the app starts normally.
  const health = await waitForHealth(app)
  expect(health.status).toBe(200)
  expect(app.output()).not.toContain(marker)
})

test('packaged app writes main.log (0600, dir 0700) under the overridden userData (maintenance US-001)', async () => {
  const app = await launch()
  expect((await waitForHealth(app)).status).toBe(200)
  // With PIXEL_OFFICE_USER_DATA set, the log follows userData instead of ~/Library/Logs.
  const logsDir = join(app.userDataDir, 'logs')
  const logPath = join(logsDir, 'main.log')
  await expect
    .poll(() => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''))
    .toContain('"msg":"event server listening"')
  expect(statSync(logsDir).mode & 0o777).toBe(0o700)
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  const first = JSON.parse(readFileSync(logPath, 'utf8').split('\n')[0]!) as {
    msg: string
    meta: { path: string }
  }
  expect(first).toMatchObject({ msg: 'logging to file', meta: { path: logPath } })
})

test('menu bar icon in the packaged app: tray created, preferences written 0600, test hooks gated (glanceability US-003)', async () => {
  // Without the scene-probe switch the main-process test hooks are never installed.
  const cdpPort = await freePort()
  const app = await launch({
    args: [`--remote-debugging-port=${cdpPort}`],
    env: { PIXEL_OFFICE_SCENE_PROBE: '' }
  })
  expect((await waitForHealth(app)).status).toBe(200)
  await expect.poll(() => app.output(), { timeout: 10_000 }).toContain('menu bar icon created')
  expect(app.output()).not.toContain('test hooks enabled')
  expect(app.output()).not.toContain('menu bar icon not created')

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((context) => context.pages()).length, {
      timeout: 10_000
    })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((context) => context.pages())[0]!
  await page.waitForLoadState('domcontentloaded')
  // A preference set over the real IPC lands in <userData>/preferences.json with mode 0600.
  const prefs = await page.evaluate(() =>
    (
      window as unknown as {
        pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
      }
    ).pixelOffice.setPref('notifications', false)
  )
  expect(prefs).toEqual({
    notifications: false,
    alwaysOnTop: false,
    compact: false,
    hideTargets: false,
    // office-life US-007: ambience and day/night on, sound off by default.
    ambientLife: true,
    dayNight: true,
    sound: false,
    // replay US-005: recording on by default.
    recordSessions: true
  })
  const file = join(app.userDataDir, 'preferences.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(prefs)

  // With the window gone the app keeps running in the menu bar and keeps serving. (A page's own
  // window.close() destroys the window instead of hiding it; the red button / Cmd+W hide — e2e/tray.spec.ts.)
  await page.evaluate(() => window.close()).catch(() => undefined)
  await new Promise((done) => setTimeout(done, 500))
  expect(app.child.exitCode).toBeNull()
  expect((await waitForHealth(app)).status).toBe(200)
})

test('packaged app with the scene-probe switch (isolated userData) installs the test hooks, like the scene probe', async () => {
  const app = await launch()
  expect((await waitForHealth(app)).status).toBe(200)
  await expect.poll(() => app.output(), { timeout: 10_000 }).toContain('test hooks enabled')
  expect(app.output()).toContain('menu bar icon created')
})
