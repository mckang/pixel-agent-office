// replay US-005: Record Sessions off / on (app menu, tray; persists across a restart; nothing
// written while off, nothing backfilled) and Delete All Recordings (main's confirm, stood in for
// by PIXEL_OFFICE_TEST_CONFIRM_DELETE; only allow-listed day files go; cancel keeps them).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { PixelOfficeApi, RecordingsDeleteResult, UiPrefs } from '../src/shared/types'
import type { TrayProbe } from '../src/main/trayView'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  postEvent,
  readToken,
  type LaunchedApp
} from './helpers'

const FAKE_NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()
const DAY_FILE = '2030-01-15.ndjson'
const RECORD_ENV = {
  PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
  PIXEL_OFFICE_TEST_RECORD_NOW: String(FAKE_NOW)
}

const launchedApps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

async function start(
  options: { userDataDir?: string; env?: Record<string, string> } = {}
): Promise<{ launched: LaunchedApp; window: Page; token: string }> {
  const launched = await launchApp({
    ...(options.userDataDir && { userDataDir: options.userDataDir }),
    env: { ...RECORD_ENV, ...options.env }
  })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  return { launched, window, token: readToken(launched.userDataDir) }
}

/** Session ids recorded in the fake day's file, in order. */
function recorded(userDataDir: string): string[] {
  const file = join(userDataDir, 'recordings', DAY_FILE)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { s: string }).s)
}

async function send(launched: LaunchedApp, token: string, sessionId: string): Promise<void> {
  const response = await postEvent(
    launched.port,
    token,
    hookEvent('UserPromptSubmit', { session_id: sessionId })
  )
  expect(response.status).toBe(202)
}

/** `msg` + `meta` of the app's log lines with this message. */
function logged(userDataDir: string, message: string): unknown[] {
  const file = join(userDataDir, 'logs', 'main.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.includes(message))
    .map((line) => JSON.parse(line) as { msg: string; meta?: unknown })
    .filter((line) => line.msg === message)
    .map((line) => line.meta ?? null)
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function getPrefs(window: Page): Promise<UiPrefs> {
  return window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getPrefs()
  )
}

function deleteViaApi(window: Page): Promise<RecordingsDeleteResult> {
  return window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.deleteRecordings()
  )
}

function menuItem(
  app: ElectronApplication,
  id: string
): Promise<{ checked: boolean; label: string } | undefined> {
  return app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    return item ? { checked: item.checked, label: item.label } : undefined
  }, id)
}

function clickMenu(app: ElectronApplication, id: string): Promise<boolean> {
  return app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    if (!item) return false
    item.click()
    return true
  }, id)
}

function trayItem(
  app: ElectronApplication,
  label: string
): Promise<TrayProbe['items'][number] | undefined> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
      ).__pixelOfficeTest
        ?.tray()
        ?.items.find((item) => item.label === text),
    label
  )
}

function clickTray(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )
}

test('AC1/AC3: Record Sessions off stops writes and survives a restart; back on records only new events', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  const first = await start({ userDataDir })
  const app = first.launched.app
  expect(await menuItem(app, 'record-sessions')).toEqual({
    checked: true,
    label: 'Record Sessions'
  })
  await expect.poll(() => trayItem(app, 'Record sessions')).toMatchObject({ checked: true })
  await send(first.launched, first.token, 'rec-before')
  await expect.poll(() => recorded(userDataDir)).toEqual(['rec-before'])

  // Off from the app menu: the pref reaches the renderer, the tray follows, nothing is written.
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(async () => (await getPrefs(first.window)).recordSessions).toBe(false)
  await expect.poll(() => trayItem(app, 'Record sessions')).toMatchObject({ checked: false })
  await send(first.launched, first.token, 'rec-off-1')
  await pause(600)
  expect(recorded(userDataDir)).toEqual(['rec-before'])

  // Restart with the same userData (dispose would delete it).
  await app.close()
  launchedApps.splice(launchedApps.indexOf(first.launched), 1)
  const second = await start({ userDataDir })
  const again = second.launched.app
  expect(await getPrefs(second.window)).toMatchObject({ recordSessions: false })
  expect(await menuItem(again, 'record-sessions')).toMatchObject({ checked: false })
  await expect.poll(() => trayItem(again, 'Record sessions')).toMatchObject({ checked: false })
  await send(second.launched, second.token, 'rec-off-2')
  await pause(600)
  expect(recorded(userDataDir)).toEqual(['rec-before'])

  // Back on from the tray: only events from now on are recorded (no backfill).
  expect(await clickTray(again, 'Record sessions')).toBe(true)
  await expect.poll(() => menuItem(again, 'record-sessions')).toMatchObject({ checked: true })
  await send(second.launched, second.token, 'rec-on')
  await expect.poll(() => recorded(userDataDir)).toEqual(['rec-before', 'rec-on'])
  expect(logged(userDataDir, 'recording turned off')).toHaveLength(1)
  expect(logged(userDataDir, 'recording turned on')).toHaveLength(1)
})

test('AC2: Delete All Recordings (confirmed) removes the day files only; recording continues while on', async () => {
  const userDataDir = makeUserDataDir()
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, '2030-01-14.ndjson'), '{"old":1}\n', { mode: 0o600 })
  writeFileSync(join(dir, 'keep.txt'), 'not ours to delete', { mode: 0o600 })
  const { launched, window, token } = await start({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
  })
  await send(launched, token, 'del-1')
  await expect.poll(() => recorded(userDataDir)).toEqual(['del-1'])

  expect(await deleteViaApi(window)).toEqual({ deleted: 2 })
  expect(readdirSync(dir)).toEqual(['keep.txt'])
  await expect.poll(() => logged(userDataDir, 'recordings deleted')).toEqual([{ deleted: 2 }])

  // Recording is on: a new event lands in a fresh day file.
  await send(launched, token, 'del-2')
  await expect.poll(() => recorded(userDataDir)).toEqual(['del-2'])

  // The tray item runs the same flow.
  expect(await clickTray(launched.app, 'Delete all recordings…')).toBe(true)
  await expect.poll(() => readdirSync(dir)).toEqual(['keep.txt'])
  await expect
    .poll(() => logged(userDataDir, 'recordings deleted'))
    .toEqual([{ deleted: 2 }, { deleted: 1 }])
  expect(readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')).not.toContain(dir)
})

test('AC2: cancelling the confirmation keeps every recording', async () => {
  const { launched, window, token } = await start({
    env: { PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'no' }
  })
  await send(launched, token, 'keep-1')
  await expect.poll(() => recorded(launched.userDataDir)).toEqual(['keep-1'])
  expect(await deleteViaApi(window)).toEqual({ cancelled: true })
  expect(await clickMenu(launched.app, 'delete-recordings')).toBe(true)
  await pause(300)
  expect(recorded(launched.userDataDir)).toEqual(['keep-1'])
  expect(logged(launched.userDataDir, 'recordings deleted')).toEqual([])
})
