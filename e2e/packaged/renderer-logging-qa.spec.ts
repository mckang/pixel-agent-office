// QA (maintenance US-002) against the packaged app: a renderer console.error reaches main.log
// (sanitized, under the isolated userData), and the E2E-only `pixelOfficeFailNextDraw` hook is
// absent unless the scene probe is explicitly on. The packaged binary is spawned directly and
// driven over CDP; every run uses a temp userData dir (never the real one).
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

const hooks = (page: Page): Promise<{ failNextDraw: boolean; scene: boolean }> =>
  page.getByTestId('office-canvas').evaluate((el) => ({
    failNextDraw: 'pixelOfficeFailNextDraw' in el,
    scene: 'pixelOfficeScene' in el
  }))

test('QA AC2: packaged without the scene probe has no pixelOfficeFailNextDraw hook', async () => {
  const page = await openPackaged('')
  expect(await hooks(page)).toEqual({ failNextDraw: false, scene: false })
  expect(
    await page.evaluate(
      () => 'sceneProbe' in (window as unknown as { pixelOffice: object }).pixelOffice
    )
  ).toBe(false)
})

test('QA AC2: the hook is tied to the scene-probe gate (on only when explicitly requested)', async () => {
  const page = await openPackaged('1')
  expect(await hooks(page)).toEqual({ failNextDraw: true, scene: true })
})

test('QA AC1: a packaged renderer console.error reaches main.log sanitized, at warn', async () => {
  const page = await openPackaged('')
  const hex = '9a'.repeat(32)
  await page.evaluate((token) => console.error(`qa-packaged-error ${token}\nstack line`), hex)
  const logPath = join(userDataDir!, 'logs', 'main.log')
  await expect
    .poll(() =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { level: string; msg: string; meta?: object })
            .find((line) => line.msg === 'renderer console error')
        : undefined
    )
    .toMatchObject({ level: 'warn', meta: { message: 'qa-packaged-error [redacted]' } })
  const raw = readFileSync(logPath, 'utf8')
  expect(raw).not.toContain(hex)
  expect(raw).not.toContain('stack line')
})
