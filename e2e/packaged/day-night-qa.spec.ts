// QA (office-life US-005): the gated local-time override in the packaged build. With isolated
// userData but without the scene probe, PIXEL_OFFICE_LOCAL_TIME (night here) exposes nothing:
// no `localTime` preload key, no scene probe, no `pixelOfficeSetLocalTime`. The packaged run
// without isolated userData is the pure gate (tests/unit/engine.lighting.test.ts gate cases).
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

async function openPackaged(env: Record<string, string>): Promise<Page> {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: { ...appEnv(userDataDir, port), ...env },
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

test('QA packaged + isolated userData, no scene probe: PIXEL_OFFICE_LOCAL_TIME exposes nothing', async () => {
  const page = await openPackaged({ PIXEL_OFFICE_SCENE_PROBE: '', PIXEL_OFFICE_LOCAL_TIME: '1320' })
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle', {
    timeout: 15_000
  })
  const keys = await page.evaluate(() =>
    Object.keys((window as unknown as { pixelOffice: object }).pixelOffice)
  )
  expect(keys).not.toContain('localTime')
  expect(keys).not.toContain('sceneProbe')
  const probes = await page
    .getByTestId('office-canvas')
    .evaluate((el) => ['pixelOfficeSetLocalTime', 'pixelOfficeScene'].filter((k) => k in el))
  expect(probes).toEqual([])
})
