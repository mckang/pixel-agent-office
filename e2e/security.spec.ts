// QA (US-001 AC1/AC2): verifies the BrowserWindow security baseline at runtime, not just in source.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import { launchApp, projectRoot, type LaunchedApp } from './helpers'

let launched: LaunchedApp | undefined
let electronApp: ElectronApplication | undefined

test.beforeEach(async () => {
  launched = await launchApp()
  electronApp = launched.app
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  electronApp = undefined
})

test('BrowserWindow runs with contextIsolation, sandbox and no nodeIntegration', async () => {
  const app = electronApp!
  await app.firstWindow()
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    // getLastWebPreferences exists at runtime but is missing from Electron's typings.
    const contents = BrowserWindow.getAllWindows()[0]?.webContents as unknown as {
      getLastWebPreferences(): Record<string, unknown> | null
    }
    const p = contents?.getLastWebPreferences()
    return {
      contextIsolation: p?.contextIsolation,
      nodeIntegration: p?.nodeIntegration,
      nodeIntegrationInSubFrames: p?.nodeIntegrationInSubFrames,
      sandbox: p?.sandbox,
      webSecurity: p?.webSecurity
    }
  })
  expect(prefs).toEqual({
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true
  })
})

test('renderer has no Node globals and only the typed preload API', async () => {
  const window = await electronApp!.firstWindow()
  const globals = await window.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    return {
      require: typeof w['require'],
      process: typeof w['process'],
      module: typeof w['module'],
      Buffer: typeof w['Buffer'],
      ipcRenderer: typeof w['ipcRenderer'],
      electron: typeof w['electron'],
      apiKeys: Object.keys(w['pixelOffice'] as object).sort(),
      apiFrozen: Object.isFrozen(w['pixelOffice'])
    }
  })
  expect(globals).toEqual({
    require: 'undefined',
    process: 'undefined',
    module: 'undefined',
    Buffer: 'undefined',
    ipcRenderer: 'undefined',
    electron: 'undefined',
    apiKeys: [
      'applyHooks',
      // command-center US-002: main's folder dialog; no argument, returns key + name only.
      'chooseProject',
      // command-center US-003: Allow / Deny for a pending approval (trusted IPC, shape-checked).
      'decideRun',
      // replay US-005: Delete All Recordings (no argument; main's confirm dialog).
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
      // E2E runs pin the lighting to noon (PIXEL_OFFICE_LOCAL_TIME=720, scene gate only;
      // office-life US-005); absent in normal runs.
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
      // E2E runs set PIXEL_OFFICE_SCENE_PROBE=1 (appEnv); absent in normal runs (US-006).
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
    ],
    apiFrozen: true
  })
})

test('placeholder renderer page is rendered', async () => {
  const window = await electronApp!.firstWindow()
  await expect(window.locator('h1')).toHaveText('Pixel Office')
  await expect(window.locator('.version')).toHaveText(/^v\d+\.\d+\.\d+/)
})

test('window.open is denied and off-app navigation is blocked', async () => {
  const app = electronApp!
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  const startUrl = page.url()
  // Served from the custom scheme since office-renderer US-001 (AC5), never file://.
  expect(startUrl).toBe('app://pixel-office/index.html')

  const opened = await page.evaluate(() => window.open('https://example.invalid/') === null)
  expect(opened).toBe(true)

  // .invalid never resolves, so nothing leaves the machine even if the guard regressed.
  await page.evaluate(() => {
    location.href = 'https://example.invalid/'
  })
  await page.evaluate(() => {
    location.href = 'file:///etc/hosts'
  })
  await page.waitForTimeout(300)
  expect(page.url()).toBe(startUrl)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('production CSP is enforced (inline script blocked, no unsafe-* in the build)', async () => {
  const page = await electronApp!.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // Playwright's evaluate bypasses CSP itself, so test via a DOM-inserted inline <script>,
  // which the page's CSP must refuse to execute.
  const result = await page.evaluate(async () => {
    const w = window as unknown as Record<string, unknown>
    let violation = ''
    document.addEventListener('securitypolicyviolation', (e) => {
      violation = e.violatedDirective
    })
    const s = document.createElement('script')
    s.textContent = 'window.__qaInlineRan = true'
    document.head.appendChild(s)
    await new Promise((r) => setTimeout(r, 100))
    return { ran: w['__qaInlineRan'] === true, violation }
  })
  expect(result.ran).toBe(false)
  expect(result.violation).toMatch(/^script-src/)

  const builtHtml = readFileSync(join(projectRoot, 'out/renderer/index.html'), 'utf8')
  expect(builtHtml).toContain("default-src 'self'")
  expect(builtHtml).not.toContain('unsafe-inline')
  expect(builtHtml).not.toContain('unsafe-eval')
})

test('app:// handler serves only bundled renderer files (office-renderer US-001 AC5)', async () => {
  const page = await electronApp!.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  expect(await page.evaluate(() => location.origin)).toBe('app://pixel-office')
  // Through the real protocol.handle registration (main-process net.fetch, same session).
  const results = await electronApp!.evaluate(async ({ net }) => {
    const urls = {
      index: 'app://pixel-office/index.html',
      encodedTraversal: 'app://pixel-office/..%2fmain%2findex.js',
      encodedBackslash: 'app://pixel-office/..%5cpreload%5cindex.cjs',
      doubleSlash: 'app://pixel-office//etc/hosts',
      directory: 'app://pixel-office/assets/',
      noMime: 'app://pixel-office/assets',
      otherHost: 'app://evil/index.html'
    }
    const out: Record<string, string> = {}
    for (const [label, url] of Object.entries(urls)) {
      try {
        const res = await net.fetch(url)
        out[label] = `${res.status} ${res.headers.get('content-type') ?? '-'}`
      } catch (error) {
        out[label] = `error ${error instanceof Error ? error.message : String(error)}`
      }
    }
    return out
  })
  expect(results).toEqual({
    index: '200 text/html; charset=utf-8',
    encodedTraversal: '404 -',
    encodedBackslash: '404 -',
    doubleSlash: '404 -',
    directory: '404 -',
    noMime: '404 -',
    otherHost: '404 -'
  })
})
