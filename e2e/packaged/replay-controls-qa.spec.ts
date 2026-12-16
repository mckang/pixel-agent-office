// QA (replay US-005) on the packaged app: the E2E-only confirm stand-in
// (PIXEL_OFFICE_TEST_CONFIRM_DELETE=yes) must be inert in a packaged build, even with userData
// isolated and the scene probe on (gate.ts: `isPackaged` → undefined). Proof: the override warning
// is never logged, and `deleteRecordings()` does not resolve on its own (the real native dialog
// waits for the user) while the day file stays on disk. The app is killed with the dialog open.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../../src/shared/types'
import { appEnv, freePort, localFetch, makeUserDataDir, projectRoot } from '../helpers'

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

let child: ChildProcess | undefined
let browser: Browser | undefined
let userDataDir = ''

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
  rmSync(userDataDir, { recursive: true, force: true })
})

test('packaged: PIXEL_OFFICE_TEST_CONFIRM_DELETE is inert; nothing is deleted without the real dialog', async () => {
  userDataDir = makeUserDataDir()
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, '2030-01-14.ndjson'), '{"old":1}\n', { mode: 0o600 })
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: { ...appEnv(userDataDir, port), PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout?.on('data', (c: Buffer) => (output += c.toString()))
  child.stderr?.on('data', (c: Buffer) => (output += c.toString()))
  await expect
    .poll(
      async () => {
        if (child!.exitCode !== null) throw new Error(`app exited: ${output}`)
        try {
          return (await localFetch(`http://127.0.0.1:${port}/health`)).status
        } catch {
          return 0
        }
      },
      { timeout: 20_000 }
    )
    .toBe(200)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((c) => c.pages()).length, { timeout: 10_000 })
    .toBeGreaterThan(0)
  const page: Page = browser.contexts().flatMap((c) => c.pages())[0]!

  const outcome = await page.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const result = await Promise.race([
      pixel.deleteRecordings().then((r) => JSON.stringify(r)),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 2_000))
    ])
    return result
  })
  expect(outcome).toBe('pending')
  expect(readdirSync(dir)).toEqual(['2030-01-14.ndjson'])
  const log = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  expect(log).not.toContain('delete confirm test override enabled')
  expect(log).not.toContain('recordings deleted')
})
