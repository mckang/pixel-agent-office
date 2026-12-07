// QA (maintenance US-002) on the built app: the console-error limit survives reloads, hostile
// renderer messages reach main.log sanitized, and a real broken install (renderer bundle
// missing) is logged with a title, fails closed (404) and recovers once the bundle is back.
// Every app runs with a temp userData dir; the broken install is a temp copy of out/.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { LOAD_FAILED_MESSAGE, RENDERER_ERROR_LIMIT } from '../src/main/rendererHealth'
import {
  appEnv,
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  projectRoot,
  socketPathOf,
  type LaunchedApp
} from './helpers'

interface LogLine {
  level: string
  scope?: string
  msg: string
  meta?: Record<string, unknown>
}

function readLog(userDataDir: string): LogLine[] {
  const path = join(userDataDir, 'logs', 'main.log')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogLine)
}

const forwarded = (dir: string): string[] =>
  readLog(dir)
    .filter((l) => l.msg === 'renderer console error')
    .map((l) => String(l.meta?.['message']))

let launched: LaunchedApp | undefined
let custom: { app: ElectronApplication; dirs: string[] } | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  if (custom) {
    await custom.app.close().catch(() => undefined)
    for (const dir of custom.dirs) rmSync(dir, { recursive: true, force: true })
    custom = undefined
  }
})

test('QA AC1: the 20-line limit is per run — a reload does not reset it; one suppressed line at quit', async () => {
  launched = await launchApp()
  const { app, userDataDir, port } = launched
  const window = await app.firstWindow()
  const status = listeningStatus(port, socketPathOf(userDataDir))
  await expect(window.getByRole('status')).toHaveText(status)
  const before = forwarded(userDataDir).length

  await window.evaluate(() => {
    for (let i = 0; i < 15; i++) console.error(`qa-reload-a-${i}`)
  })
  await expect
    .poll(() => forwarded(userDataDir).filter((m) => m.startsWith('qa-reload-a')).length)
    .toBe(Math.min(15, RENDERER_ERROR_LIMIT - before))

  // Reload (Cmd+R / crash-guard reload path): a new renderer, same run.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload())
  await expect(window.getByRole('status')).toHaveText(status)
  await window.evaluate(() => {
    for (let i = 0; i < 15; i++) console.error(`qa-reload-b-${i}`)
  })
  await expect.poll(() => forwarded(userDataDir).length).toBe(RENDERER_ERROR_LIMIT)
  await new Promise((done) => setTimeout(done, 500))
  expect(forwarded(userDataDir)).toHaveLength(RENDERER_ERROR_LIMIT)
  expect(forwarded(userDataDir).filter((m) => m.startsWith('qa-reload-b'))).toHaveLength(
    RENDERER_ERROR_LIMIT - before - 15
  )

  await app.close()
  const suppressed = readLog(userDataDir).filter(
    (l) => l.msg === 'renderer console errors suppressed'
  )
  expect(suppressed).toHaveLength(1)
  // 30 QA errors + startup errors, minus the 20 forwarded (any later errors only add).
  expect(Number(suppressed[0]!.meta?.['count'])).toBeGreaterThanOrEqual(before + 30 - 20)
  rmSync(userDataDir, { recursive: true, force: true })
  launched = undefined
})

test('QA AC1: hostile renderer console messages land sanitized, single-line, capped, masked', async () => {
  launched = await launchApp()
  const { app, userDataDir, port } = launched
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
  const hex = 'ef'.repeat(32)
  await window.evaluate((token) => {
    console.error('qa-huge ' + 'z'.repeat(5_000_000))
    console.error('qa-multi-arg', token, { nested: token })
    console.error(new Error(`qa-error-object ${token}`))
    console.error('qa-bidi \u202e\u2066evil\u2069 \u200bzw \u0000nul\u001b[31m ansi')
    console.error('qa-newline first\nINJECTED {"level":"error","msg":"forged"}')
    console.error('qa-ls first\u2028INJECTED-LS')
    console.error({ toString: () => 'qa-object-tostring' })
    console.error('qa-upper ' + token.toUpperCase())
  }, hex)
  await expect.poll(() => forwarded(userDataDir).length).toBeGreaterThanOrEqual(8)
  const raw = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  // Every line is still one valid JSON object (no forged line).
  for (const line of raw.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
  expect(raw).not.toContain('INJECTED')
  expect(raw).not.toContain('"msg":"forged"')
  expect(raw.toLowerCase()).not.toContain(hex)
  expect(raw).not.toMatch(/z{201}/)
  expect(raw).not.toContain('    at ')
  for (const message of forwarded(userDataDir)) {
    expect(message.length).toBeLessThanOrEqual(200)
    expect(message).not.toMatch(/\p{Cc}/u)
    expect(message).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u)
  }
  const messages = forwarded(userDataDir)
  expect(messages.find((m) => m.startsWith('qa-huge'))).toHaveLength(200)
  expect(messages.find((m) => m.startsWith('qa-multi-arg'))).toContain('[redacted]')
  expect(messages.find((m) => m.includes('qa-error-object'))).toBe(
    'Error: qa-error-object [redacted]'
  )
  expect(messages.find((m) => m.startsWith('qa-newline'))).toBe('qa-newline first')
  expect(messages.find((m) => m.startsWith('qa-ls'))).toBe('qa-ls first')
  expect(messages.find((m) => m.startsWith('qa-upper'))).toBe('qa-upper [redacted]')
})

/** A temp copy of the built app (package.json + out/main + out/preload), renderer optional. */
function brokenInstall(withRenderer: 'none' | 'no-index'): string {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-qa-broken-'))
  writeFileSync(join(dir, 'package.json'), readFileSync(join(projectRoot, 'package.json')))
  cpSync(join(projectRoot, 'out', 'main'), join(dir, 'out', 'main'), { recursive: true })
  cpSync(join(projectRoot, 'out', 'preload'), join(dir, 'out', 'preload'), { recursive: true })
  if (withRenderer === 'no-index') {
    cpSync(join(projectRoot, 'out', 'renderer'), join(dir, 'out', 'renderer'), { recursive: true })
    rmSync(join(dir, 'out', 'renderer', 'index.html'))
  }
  return dir
}

async function launchBroken(
  withRenderer: 'none' | 'no-index'
): Promise<{ app: ElectronApplication; appDir: string; userDataDir: string }> {
  const appDir = brokenInstall(withRenderer)
  const userDataDir = makeUserDataDir()
  const app = await electron.launch({
    args: [appDir],
    cwd: appDir,
    env: appEnv(userDataDir, await freePort())
  })
  custom = { app, dirs: [appDir, userDataDir] }
  return { app, appDir, userDataDir }
}

const title = (app: ElectronApplication): Promise<string> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle() ?? '')

const label = (variant: 'none' | 'no-index'): string =>
  variant === 'none' ? 'renderer dir missing' : 'index.html missing'

for (const variant of ['none', 'no-index'] as const) {
  test(`QA AC4: a real broken install (${label(variant)}) fails closed (404), then the root is retried and the office loads`, async () => {
    const { app, appDir, userDataDir } = await launchBroken(variant)
    await app.firstWindow()

    // The page request is refused with 404 (fail closed), never 500 or a file outside the root.
    await expect
      .poll(() =>
        readLog(userDataDir).filter(
          (l) => l.msg === 'app protocol request refused' && l.meta?.['path'] === '/index.html'
        )
      )
      .not.toHaveLength(0)
    const refused = readLog(userDataDir).filter((l) => l.msg === 'app protocol request refused')
    expect(refused.every((l) => l.meta?.['status'] === 404)).toBe(true)

    // A second request while still broken: still 404 (the retry does not open anything up).
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.reload()
    )
    await expect
      .poll(
        () =>
          readLog(userDataDir).filter(
            (l) => l.msg === 'app protocol request refused' && l.meta?.['path'] === '/index.html'
          ).length
      )
      .toBeGreaterThanOrEqual(2)

    // The bundle comes back (install finished): the next request retries the root and loads.
    rmSync(join(appDir, 'out', 'renderer'), { recursive: true, force: true })
    cpSync(join(projectRoot, 'out', 'renderer'), join(appDir, 'out', 'renderer'), {
      recursive: true
    })
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.reload()
    )
    const window = await app.firstWindow()
    await expect(window.getByTestId('office-canvas')).toBeVisible({ timeout: 15_000 })
  })

  // QA-F2 (OR-SRE-3): a refused app document is answered with a network error (an HTTP 404
  // would render as an empty loaded page), so the real broken install emits did-fail-load:
  // the `window failed to load` line and the title appear.
  test(`QA-F2 AC4: a real broken install (${label(variant)}) logs "window failed to load" and sets the title`, async () => {
    const { app, userDataDir } = await launchBroken(variant)
    await app.firstWindow()
    await expect
      .poll(() => readLog(userDataDir).find((l) => l.msg === 'window failed to load'), {
        timeout: 8_000
      })
      .toMatchObject({ level: 'error', meta: { code: -2, url: 'app://pixel-office/index.html' } })
    await expect
      .poll(() => title(app), { timeout: 2_000 })
      .toBe(`Pixel Office — ${LOAD_FAILED_MESSAGE}`)
  })
}

// QA re-verify (round 1): the runbook O1 sequence on a real broken install. The refusal line
// comes first, then `window failed to load {code: -2}` plus the failure title; after repair a
// reload loads the office and the title returns to normal (not stuck on the failure title).
test('QA re-verify O1: refusal then failed-to-load, reload after repair recovers the title', async () => {
  const { app, appDir, userDataDir } = await launchBroken('none')
  await app.firstWindow()
  await expect
    .poll(() => readLog(userDataDir).find((l) => l.msg === 'window failed to load'), {
      timeout: 8_000
    })
    .toBeTruthy()
  const log = readLog(userDataDir)
  const refusedAt = log.findIndex(
    (l) => l.msg === 'app protocol request refused' && l.meta?.['path'] === '/index.html'
  )
  const failedAt = log.findIndex((l) => l.msg === 'window failed to load')
  expect(refusedAt).toBeGreaterThanOrEqual(0)
  expect(refusedAt).toBeLessThan(failedAt)
  expect(log[refusedAt]).toMatchObject({
    level: 'warn',
    meta: { status: 404, reason: 'not found', path: '/index.html' }
  })
  expect(log[failedAt]).toMatchObject({
    level: 'error',
    meta: { code: -2, url: 'app://pixel-office/index.html' }
  })
  await expect.poll(() => title(app)).toBe(`Pixel Office — ${LOAD_FAILED_MESSAGE}`)

  cpSync(join(projectRoot, 'out', 'renderer'), join(appDir, 'out', 'renderer'), {
    recursive: true
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload())
  const window = await app.firstWindow()
  await expect(window.getByTestId('office-canvas')).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => title(app)).toBe('Pixel Office')
  // Exactly one failed-load line: the successful reload logs none.
  expect(readLog(userDataDir).filter((l) => l.msg === 'window failed to load')).toHaveLength(1)
})
