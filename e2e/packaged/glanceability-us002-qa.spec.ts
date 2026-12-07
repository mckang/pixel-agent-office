// QA (glanceability US-002) against the packaged app: the E2E-only attention clock hook
// `pixelOfficeSetClockOffset` is absent in a normal packaged run and present only when the scene
// probe is explicitly requested. The packaged binary is spawned directly and driven over CDP;
// every run uses a temp userData dir (never the real one).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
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

async function openPackaged(sceneProbe: '' | '1'): Promise<Page> {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: { ...appEnv(userDataDir, port), PIXEL_OFFICE_SCENE_PROBE: sceneProbe },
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
  await expect(page.getByTestId('office-canvas')).toBeVisible({ timeout: 10_000 })
  return page
}

const hooks = (page: Page): Promise<{ clock: boolean; scene: boolean }> =>
  page.getByTestId('office-canvas').evaluate((el) => ({
    clock: 'pixelOfficeSetClockOffset' in el,
    scene: 'pixelOfficeScene' in el
  }))

test('QA US-002: a normal packaged run has no pixelOfficeSetClockOffset hook', async () => {
  const page = await openPackaged('')
  expect(await hooks(page)).toEqual({ clock: false, scene: false })
})

test('QA US-002: the clock hook is tied to the scene-probe gate', async () => {
  const page = await openPackaged('1')
  expect(await hooks(page)).toEqual({ clock: true, scene: true })
})
