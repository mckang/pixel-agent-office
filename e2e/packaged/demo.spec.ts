// office-renderer US-006 against the packaged app: the demo / perf / scene switches follow the
// gate (ADR-003 §7). With PIXEL_OFFICE_USER_DATA (test isolation) PIXEL_OFFICE_DEMO=1 works in the
// packaged build; without PIXEL_OFFICE_DEMO nothing is exposed and nothing is scripted.
//
// Not covered here: a packaged run with PIXEL_OFFICE_DEMO=1 but *without* PIXEL_OFFICE_USER_DATA.
// Such a run would use the real ~/Library/Application Support/Pixel Office (token, single-instance
// lock shared with an installed app) and ~/Library/Logs/Pixel Office, which tests must never
// touch. That branch is the pure gate `instrumentationFor(env, isPackaged = true)` in
// src/main/demo/gate.ts, unit-tested in tests/unit/demo.test.ts (packaged without userData → all
// off, blank userData counts as unset).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import type { PerfSnapshot } from '../../src/shared/types'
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

const mainLog = (): string => {
  const path = join(userDataDir!, 'logs', 'main.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

test('packaged + isolated userData + PIXEL_OFFICE_DEMO=1: demo runs, perf exposed, no notifications', async () => {
  const page = await openPackaged({ PIXEL_OFFICE_DEMO: '1' })
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-characters', '20', {
    timeout: 15_000
  })
  await expect.poll(mainLog).toContain('demo scenario enabled')
  // glanceability US-004 AC5: the scripted demo of a packaged build never notifies.
  await expect.poll(mainLog).toContain('notifications off: demo mode in a packaged build')
  const perf = await page.evaluate(
    () =>
      (
        window as unknown as { pixelOffice: { perf?: { read: () => PerfSnapshot | null } } }
      ).pixelOffice.perf?.read() ?? null
  )
  expect(perf).not.toBeNull()
  expect(perf!.characters).toBeGreaterThanOrEqual(18)
  expect(perf!.draws).toBeGreaterThan(0)
})

test('packaged + isolated userData without the switches: no demo, no perf, no scene', async () => {
  const page = await openPackaged({ PIXEL_OFFICE_SCENE_PROBE: '' })
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle', {
    timeout: 15_000
  })
  const keys = await page.evaluate(() =>
    Object.keys((window as unknown as { pixelOffice: object }).pixelOffice)
  )
  expect(keys).not.toContain('perf')
  expect(keys).not.toContain('sceneProbe')
  expect(
    await page
      .getByTestId('office-canvas')
      .evaluate((el) => 'pixelOfficeScene' in (el as unknown as object))
  ).toBe(false)
  await new Promise((done) => setTimeout(done, 2_500))
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-characters', '0')
  expect(mainLog()).not.toContain('demo scenario enabled')
  expect(mainLog()).not.toContain('notifications off')
})
