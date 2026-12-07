// File logging, process error logging and renderer crash recovery (maintenance US-001).
// Every app runs with a temp userData dir, so the log lands in <userData>/logs (never the real
// ~/Library/Logs/Pixel Office).
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { RENDERER_GAVE_UP_MESSAGE } from '../src/main/rendererCrash'
import {
  hookBody,
  launchApp,
  listeningStatus,
  postEvent,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

function logPathOf(userDataDir: string): string {
  return join(userDataDir, 'logs', 'main.log')
}

interface LogLine {
  time: string
  level: string
  scope?: string
  msg: string
  meta?: Record<string, unknown>
}

function readLog(userDataDir: string): LogLine[] {
  const path = logPathOf(userDataDir)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogLine)
}

function countMsg(userDataDir: string, msg: string): number {
  return readLog(userDataDir).filter((line) => line.msg === msg).length
}

test('writes a private, redacted main.log under the isolated userData', async () => {
  launched = await launchApp()
  const { app, userDataDir, port } = launched
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )

  const logPath = logPathOf(userDataDir)
  await expect.poll(() => countMsg(userDataDir, 'event server listening')).toBe(1)
  expect(statSync(join(userDataDir, 'logs')).mode & 0o777).toBe(0o700)
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  const version = await app.evaluate(({ app: main }) => main.getVersion())
  expect(readLog(userDataDir)[0]).toMatchObject({
    level: 'info',
    scope: 'main',
    msg: 'logging to file',
    meta: { path: logPath, version }
  })
  expect(readLog(userDataDir).some((l) => l.scope === 'server')).toBe(true)

  // An event with a prompt: neither the token nor the body reaches the file.
  const token = readToken(userDataDir)
  const secret = 'e2e-secret-prompt-text'
  const response = await postEvent(port, token, hookBody('UserPromptSubmit', { prompt: secret }))
  expect(response.status).toBe(202)

  // Unhandled rejection in main: logged as {name, message}; the app keeps running (AC2).
  await app.evaluate(() => {
    void Promise.reject(new RangeError('e2e-unhandled-rejection'))
  })
  await expect
    .poll(
      () => readLog(userDataDir).find((line) => line.msg === 'unhandled promise rejection')?.meta
    )
    .toEqual({ name: 'RangeError', message: 'e2e-unhandled-rejection' })
  expect((await postEvent(port, token, hookBody('Stop'))).status).toBe(202)

  const text = readFileSync(logPath, 'utf8')
  expect(text).not.toContain(token)
  expect(text).not.toContain(secret)
})

test('a renderer crash is logged and reloaded once; a second within 10 s is not reloaded', async () => {
  launched = await launchApp()
  const { app, userDataDir, port } = launched
  const window = await app.firstWindow()
  const listening = listeningStatus(port, socketPathOf(userDataDir))
  await expect(window.getByRole('status')).toHaveText(listening)

  // Count page loads from main (the Playwright page may not survive a renderer crash).
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as { e2eLoads?: number }
    g.e2eLoads = 0
    BrowserWindow.getAllWindows()[0]!.webContents.on('did-finish-load', () => {
      g.e2eLoads = (g.e2eLoads ?? 0) + 1
    })
  })
  const loads = (): Promise<number> =>
    app.evaluate(() => (globalThis as { e2eLoads?: number }).e2eLoads ?? 0)
  const crash = (): Promise<void> =>
    app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer()
    })
  const statusText = (): Promise<string | null> =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(
        `document.querySelector('[role="status"]')?.textContent ?? null`
      )
    )

  // First crash: logged with reason and exit code, page reloaded once and working again.
  await crash()
  await expect.poll(loads, { timeout: 15_000 }).toBe(1)
  const gone = readLog(userDataDir).filter((line) => line.msg === 'renderer process gone')
  expect(gone).toHaveLength(1)
  expect(gone[0]!.level).toBe('error')
  expect(typeof gone[0]!.meta?.['reason']).toBe('string')
  expect(typeof gone[0]!.meta?.['exitCode']).toBe('number')
  expect(countMsg(userDataDir, 'reloading the window after a renderer crash')).toBe(1)
  await expect.poll(statusText).toBe(listening)

  // Second crash right away (well within 10 s): no reload, error in title and status.
  await crash()
  await expect
    .poll(() => countMsg(userDataDir, 'renderer crashed again within 10 s; not reloading'))
    .toBe(1)
  expect(countMsg(userDataDir, 'renderer process gone')).toBe(2)
  await new Promise((done) => setTimeout(done, 2_000))
  expect(await loads()).toBe(1)
  expect(countMsg(userDataDir, 'reloading the window after a renderer crash')).toBe(1)
  const state = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    return { title: win.getTitle(), crashed: win.webContents.isCrashed() }
  })
  expect(state).toEqual({ title: `Pixel Office — ${RENDERER_GAVE_UP_MESSAGE}`, crashed: true })

  // The event server is unaffected, and a manual reload shows the error in the status line.
  expect((await postEvent(port, readToken(userDataDir), hookBody('Stop'))).status).toBe(202)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload())
  await expect.poll(loads, { timeout: 15_000 }).toBe(2)
  await expect.poll(statusText).toBe(`${listening} · ${RENDERER_GAVE_UP_MESSAGE}`)
})
