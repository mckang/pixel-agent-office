// QA (replay US-005): fail-closed prefs end to end (a refused or invalid preferences file means
// nothing is recorded), a renderer setPref moves the app menu checkmark and the tray, Delete All
// Recordings from the app menu while recording is off (files go, recording stays off), and the
// recordings dir with only foreign files is left alone.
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

test('fail closed: a corrupt preferences file → Record Sessions unchecked and nothing is recorded', async () => {
  const userDataDir = makeUserDataDir()
  writeFileSync(join(userDataDir, 'preferences.json'), '{ not json', { mode: 0o600 })
  const { launched, window, token } = await start({ userDataDir })
  expect(await getPrefs(window)).toMatchObject({ recordSessions: false, hideTargets: true })
  expect(await menuItem(launched.app, 'record-sessions')).toMatchObject({ checked: false })
  await send(launched, token, 'corrupt-1')
  await pause(600)
  expect(recorded(userDataDir)).toEqual([])
  expect(
    existsSync(join(userDataDir, 'recordings'))
      ? readdirSync(join(userDataDir, 'recordings')).filter((n) => n.endsWith('.ndjson'))
      : []
  ).toEqual([])
})

test('fail closed: an invalid recordSessions value → off; a missing key (0.7.0 file) → on', async () => {
  const invalidDir = makeUserDataDir()
  writeFileSync(
    join(invalidDir, 'preferences.json'),
    JSON.stringify({ recordSessions: 'yes', sound: false }),
    { mode: 0o600 }
  )
  const invalid = await start({ userDataDir: invalidDir })
  expect(await getPrefs(invalid.window)).toMatchObject({
    recordSessions: false,
    hideTargets: false
  })
  await send(invalid.launched, invalid.token, 'invalid-1')
  await pause(600)
  expect(recorded(invalidDir)).toEqual([])

  const oldDir = makeUserDataDir()
  writeFileSync(
    join(oldDir, 'preferences.json'),
    JSON.stringify({ notifications: true, sound: false, hideTargets: false }),
    { mode: 0o600 }
  )
  const old = await start({ userDataDir: oldDir })
  expect(await getPrefs(old.window)).toMatchObject({ recordSessions: true })
  await send(old.launched, old.token, 'old-1')
  await expect.poll(() => recorded(oldDir)).toEqual(['old-1'])
})

test('renderer setPref(recordSessions) moves the app menu checkmark and the tray; nothing written while off', async () => {
  const { launched, window, token } = await start()
  const app = launched.app
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
      'recordSessions',
      false
    )
  )
  await expect.poll(() => menuItem(app, 'record-sessions')).toMatchObject({ checked: false })
  await expect.poll(() => trayItem(app, 'Record sessions')).toMatchObject({ checked: false })
  await send(launched, token, 'ipc-off')
  await pause(600)
  expect(recorded(launched.userDataDir)).toEqual([])
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
      'recordSessions',
      true
    )
  )
  await expect.poll(() => menuItem(app, 'record-sessions')).toMatchObject({ checked: true })
  await send(launched, token, 'ipc-on')
  await expect.poll(() => recorded(launched.userDataDir)).toEqual(['ipc-on'])
})

test('Delete All Recordings from the app menu while recording is off: files go, recording stays off', async () => {
  const userDataDir = makeUserDataDir()
  const { launched, window, token } = await start({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
  })
  const app = launched.app
  await send(launched, token, 'off-del-1')
  await expect.poll(() => recorded(userDataDir)).toEqual(['off-del-1'])
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(async () => (await getPrefs(window)).recordSessions).toBe(false)
  expect(await menuItem(app, 'delete-recordings')).toMatchObject({
    label: 'Delete All Recordings…'
  })
  expect(await clickMenu(app, 'delete-recordings')).toBe(true)
  await expect.poll(() => logged(userDataDir, 'recordings deleted')).toEqual([{ deleted: 1 }])
  expect(readdirSync(join(userDataDir, 'recordings'))).toEqual([])
  await send(launched, token, 'off-del-2')
  await pause(600)
  expect(readdirSync(join(userDataDir, 'recordings'))).toEqual([])
  expect((await getPrefs(window)).recordSessions).toBe(false)
  expect(await menuItem(app, 'record-sessions')).toMatchObject({ checked: false })
})

test('Delete All Recordings with only foreign files in the store: nothing removed, deleted 0', async () => {
  const userDataDir = makeUserDataDir()
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'notes.ndjson'), 'keep', { mode: 0o600 })
  writeFileSync(join(dir, '2030-01-14.ndjson.bak'), 'keep', { mode: 0o600 })
  const { launched, window } = await start({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
  })
  // Recording off so no day file appears meanwhile.
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
      'recordSessions',
      false
    )
  )
  expect(await deleteViaApi(window)).toEqual({ deleted: 0 })
  expect(readdirSync(dir).sort()).toEqual(['2030-01-14.ndjson.bak', 'notes.ndjson'])
  expect(launched.userDataDir).toBe(userDataDir)
})
