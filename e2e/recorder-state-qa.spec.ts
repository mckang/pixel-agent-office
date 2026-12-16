// maintenance US-007 (QA): precedence on the built app. After a real fail-off (a directory at the
// day file's path → EISDIR), turning Record Sessions off shows the unchanged off text (off >
// failed, AC1/AC5); turning it back on shows the failed text again — the toggle does not restart
// a failed writer, and the open History panel follows each change by main's push alone.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { PixelOfficeApi, RecordingsListResult } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  openDrawer,
  postEvent,
  readToken,
  type LaunchedApp
} from './helpers'

const FAKE_NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()
const DAY_FILE = '2030-01-15.ndjson'
// Kept in step with src/renderer/ui/historyModel.ts.
const FAILED_TEXT = 'Recording stopped after an error'
const OFF_TEXT =
  'Recording is off, so new sessions are not recorded. Turn on "Record Sessions" in the app ' +
  'menu (View) or the tray to record sessions locally for replay.'

const launchedApps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

function listViaApi(window: Page): Promise<RecordingsListResult> {
  return window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )
}

function menuChecked(app: ElectronApplication, id: string): Promise<boolean | undefined> {
  return app.evaluate(({ Menu }, wanted) => {
    return Menu.getApplicationMenu()?.getMenuItemById(wanted)?.checked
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

test('failed → off → on: off text wins while off, failed text returns when on', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  mkdirSync(join(userDataDir, 'recordings', DAY_FILE), { recursive: true, mode: 0o700 })
  const launched = await launchApp({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_RECORD_NOW: String(FAKE_NOW) }
  })
  launchedApps.push(launched)
  const { app } = launched
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const empty = window.getByTestId('history').getByTestId('history-empty')
  await openDrawer(window)
  await expect(empty).toContainText('No recorded sessions yet')

  // Several events: the writer fails once; the panel settles on the failed text.
  for (let i = 0; i < 3; i++) {
    const response = await postEvent(
      launched.port,
      token,
      hookEvent('UserPromptSubmit', { session_id: `us007-qa-${i}` })
    )
    expect(response.status).toBe(202)
  }
  await expect(empty).toContainText(FAILED_TEXT)
  expect(await menuChecked(app, 'record-sessions')).toBe(true)

  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(() => menuChecked(app, 'record-sessions')).toBe(false)
  await expect(empty).toHaveText(OFF_TEXT)
  expect(await listViaApi(window)).toMatchObject({ recording: false, recordingState: 'off' })

  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(() => menuChecked(app, 'record-sessions')).toBe(true)
  await expect(empty).toContainText(FAILED_TEXT)
  const result = await listViaApi(window)
  expect(result).toMatchObject({ recording: false, recordingState: 'failed' })
  expect(JSON.stringify(result)).not.toMatch(/EISDIR|ndjson|recordings\//)
})
