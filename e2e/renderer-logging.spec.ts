// Renderer failure logging (maintenance US-002): renderer console errors reach main.log
// (sanitized, rate-limited), a throwing frame does not freeze the office, hangs and failed loads
// are logged. Every app runs with a temp userData dir, so the log lands in <userData>/logs.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { FRAME_FAILED_MESSAGE } from '../src/renderer/engine/loop'
import { LOAD_FAILED_MESSAGE, RENDERER_ERROR_LIMIT } from '../src/main/rendererHealth'
import {
  hookBody,
  hookEvent,
  launchApp,
  listeningStatus,
  postEvent,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp,
  NO_BREAKS
} from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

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

/** Messages of the forwarded renderer console errors, in order. */
function consoleErrors(userDataDir: string): string[] {
  return readLog(userDataDir)
    .filter((line) => line.msg === 'renderer console error')
    .map((line) => String(line.meta?.['message']))
}

async function start(): Promise<Page> {
  // Idle characters stay seated (no US-003 breaks): this spec asserts seats and stillness.
  launched = await launchApp({ prefs: NO_BREAKS })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  return window
}

test('renderer console errors reach main.log once each, sanitized, capped at 20 per run', async () => {
  const window = await start()
  const { app, userDataDir } = launched!
  const hex = 'cd'.repeat(32)

  // One plain message, one with a token-shaped run, bidi controls and a second line.
  await window.evaluate((token) => {
    console.error('e2e-renderer-error-first')
    console.error(`e2e-renderer-error-dirty \u202e${token}\nsecond line`)
    console.warn('e2e-renderer-warning-not-forwarded')
  }, hex)
  await expect
    .poll(() => consoleErrors(userDataDir).filter((m) => m.startsWith('e2e-renderer-error')))
    .toEqual(['e2e-renderer-error-first', 'e2e-renderer-error-dirty [redacted]'])
  const forwarded = readLog(userDataDir).find((line) => line.msg === 'renderer console error')
  expect(forwarded).toMatchObject({ level: 'warn', scope: 'main' })
  expect(readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')).not.toContain(hex)

  // An uncaught renderer exception: forwarded without its stack.
  await window.evaluate(() => {
    setTimeout(() => {
      throw new Error('e2e-renderer-uncaught')
    })
  })
  await expect
    .poll(() => consoleErrors(userDataDir).find((m) => m.includes('e2e-renderer-uncaught')))
    .toBe('Uncaught Error: e2e-renderer-uncaught')

  // A burst: only up to the per-run limit reaches the file, the rest is counted.
  await window.evaluate(() => {
    for (let i = 0; i < 30; i++) console.error(`e2e-renderer-burst-${i}`)
  })
  await expect.poll(() => consoleErrors(userDataDir).length).toBe(RENDERER_ERROR_LIMIT)
  await new Promise((done) => setTimeout(done, 500))
  const all = consoleErrors(userDataDir)
  expect(all).toHaveLength(RENDERER_ERROR_LIMIT)
  // Never forwarded twice.
  expect(new Set(all).size).toBe(all.length)
  expect(readLog(userDataDir).some((l) => l.msg === 'renderer console errors suppressed')).toBe(
    false
  )

  // Quitting writes the one suppressed-count line (≥ the 13 burst messages over the limit).
  await app.close()
  const suppressed = readLog(userDataDir).filter(
    (line) => line.msg === 'renderer console errors suppressed'
  )
  expect(suppressed).toHaveLength(1)
  expect(suppressed[0]).toMatchObject({ level: 'warn' })
  expect(Number(suppressed[0]!.meta?.['count'])).toBeGreaterThanOrEqual(13)
  rmSync(userDataDir, { recursive: true, force: true })
  launched = undefined
})

test('a frame whose draw throws is logged once and the office keeps updating', async () => {
  const window = await start()
  const { userDataDir, port } = launched!
  const canvas = window.getByTestId('office-canvas')
  await expect(canvas).toHaveAttribute('data-loop', 'idle')

  // Test-only hook behind the scene-probe gate (appEnv turns it on): the next draw throws.
  await canvas.evaluate((el) =>
    (el as unknown as { pixelOfficeFailNextDraw: () => void }).pixelOfficeFailNextDraw()
  )
  await expect
    .poll(() => consoleErrors(userDataDir).filter((m) => m.startsWith(FRAME_FAILED_MESSAGE)))
    .toEqual([`${FRAME_FAILED_MESSAGE} Error: injected draw failure (E2E)`])
  await expect(canvas).toHaveAttribute('data-loop', 'idle')

  // A later snapshot still reaches the canvas: a session appears and is seated.
  const token = readToken(userDataDir)
  expect((await postEvent(port, token, hookBody('SessionStart'))).status).toBe(202)
  await expect(canvas).toHaveAttribute('data-characters', '1')
  await waitSettled(window)

  // A throw while someone walks: only animation frames (no snapshot) can finish the walk, so
  // the loop itself must keep scheduling after the failure.
  const other = { ...hookEvent('SessionStart'), session_id: 'e2e-session-2' }
  expect((await postEvent(port, token, other)).status).toBe(202)
  await expect.poll(() => states(window)).toContain('entering')
  await canvas.evaluate((el) =>
    (el as unknown as { pixelOfficeFailNextDraw: () => void }).pixelOfficeFailNextDraw()
  )
  await waitSettled(window)
  expect(await states(window)).toEqual(['seated', 'seated'])
  await expect(canvas).toHaveAttribute('data-loop', /idle|sleeping/)
  // Logged once per run, not once per failure.
  expect(consoleErrors(userDataDir).filter((m) => m.startsWith(FRAME_FAILED_MESSAGE))).toHaveLength(
    1
  )
})

/** Character states from the scene probe. */
function states(window: Page): Promise<string[]> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) =>
      (
        el as unknown as { pixelOfficeScene: { characters: { state: string }[] } }
      ).pixelOfficeScene.characters.map((c) => c.state)
    )
}

test('window hang and failed main-frame load are logged; the title explains a failed load', async () => {
  await start()
  const { app, userDataDir } = launched!

  // Electron's hang detection is slow and machine-dependent: emit its events directly.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.emit('unresponsive')
    win.emit('responsive')
    // Aborted navigation and a sub-frame failure: not logged.
    win.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'app://pixel-office/x', true)
    win.webContents.emit(
      'did-fail-load',
      {},
      -6,
      'ERR_FILE_NOT_FOUND',
      'app://pixel-office/y',
      false
    )
  })
  await expect
    .poll(() => readLog(userDataDir).find((line) => line.msg === 'window responsive again'))
    .toMatchObject({ level: 'info' })
  expect(readLog(userDataDir).find((line) => line.msg === 'window unresponsive')).toMatchObject({
    level: 'warn'
  })
  expect(readLog(userDataDir).some((line) => line.msg === 'window failed to load')).toBe(false)
  expect(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())
  ).not.toContain(LOAD_FAILED_MESSAGE)

  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.emit(
      'did-fail-load',
      {},
      -6,
      'ERR_FILE_NOT_FOUND',
      'app://pixel-office/index.html?q=1',
      true
    )
  })
  const failed = readLog(userDataDir).filter((line) => line.msg === 'window failed to load')
  expect(failed).toEqual([
    {
      time: expect.any(String),
      level: 'error',
      scope: 'main',
      msg: 'window failed to load',
      meta: { code: -6, url: 'app://pixel-office/index.html' }
    }
  ])
  expect(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())
  ).toBe(`Pixel Office — ${LOAD_FAILED_MESSAGE}`)
})
