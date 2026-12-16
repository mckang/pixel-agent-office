// maintenance US-007: History says why nothing new is recorded. A day "file" that is a directory
// makes the writer's open fail (EISDIR) — a real fail-off, no test override needed; the open
// History panel switches to the failed text on main's push while Record Sessions stays checked.
// A small day cap (PIXEL_OFFICE_TEST_RECORD_CAPS) pauses recording: the paused note shows above
// the rows that were written, and they still replay. In the failed case the fake clock
// (PIXEL_OFFICE_TEST_RECORD_NOW) fixes the day file's name.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { PixelOfficeApi, RecordingsListResult } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

const FAKE_NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()
const DAY_FILE = '2030-01-15.ndjson'
const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')
// Kept in step with src/renderer/ui/historyModel.ts (the spec checks the rendered text).
const FAILED_TEXT = 'Recording stopped after an error'
const FAILED_ACTION = 'Quit and reopen Pixel Office to resume recording.'
const PAUSED_TEXT = "Today's recording limit was reached"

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

/** Messages of the app's main.log lines. */
function loggedMessages(userDataDir: string): string[] {
  const file = join(userDataDir, 'logs', 'main.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { msg: string }).msg)
}

/**
 * US-007 QA m3: the paused state is per local day (real clock), so a run that straddles local
 * midnight would read `on`. Near midnight, wait until the new day has begun (deterministic).
 */
async function awayFromMidnight(marginMs: number): Promise<void> {
  const now = new Date()
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
  const left = midnight - now.getTime()
  if (left < marginMs) await new Promise((resolve) => setTimeout(resolve, left + 1000))
}

async function start(
  userDataDir: string,
  env: Record<string, string>
): Promise<{ launched: LaunchedApp; window: Page; token: string }> {
  const launched = await launchApp({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', ...env }
  })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  return { launched, window, token: readToken(launched.userDataDir) }
}

test('failed: History shows the relaunch text on the push while the toggle stays checked', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  // The day file's name is taken by a directory: the writer's open fails with EISDIR. The index
  // lists regular day files only, so the listing itself stays error-free.
  mkdirSync(join(userDataDir, 'recordings', DAY_FILE), { recursive: true, mode: 0o700 })
  const { launched, window, token } = await start(userDataDir, {
    PIXEL_OFFICE_TEST_RECORD_NOW: String(FAKE_NOW)
  })
  const history = window.getByTestId('history')

  // Open first: the text must change by main's push alone, without re-opening.
  await openDrawer(window)
  await expect(history.getByTestId('history-empty')).toContainText('No recorded sessions yet')
  expect((await listViaApi(window)).recordingState).toBe('on')

  const response = await postEvent(
    launched.port,
    token,
    hookEvent('UserPromptSubmit', { session_id: 'us007-failed-0001' })
  )
  expect(response.status).toBe(202)

  await expect(history.getByTestId('history-empty')).toContainText(FAILED_TEXT)
  await expect(history.getByTestId('history-empty')).toContainText(FAILED_ACTION)
  await expect(history.getByTestId('history-empty')).not.toContainText('Record Sessions')
  await expect(history.getByTestId('history-empty')).not.toContainText('EISDIR')
  expect(await menuChecked(launched.app, 'record-sessions')).toBe(true)
  const result = await listViaApi(window)
  expect(result).toMatchObject({ recording: false, recordingState: 'failed' })
  expect(JSON.stringify(result)).not.toContain('EISDIR')
  expect(loggedMessages(launched.userDataDir)).toContain('recording disabled after error')
  // maintenance US-008: the launch line (preference as loaded) is written by the built app.
  expect(loggedMessages(launched.userDataDir)).toContain('recording state')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'maintenance-US-007-failed.png') })
})

test('paused: History notes the daily limit above the rows that were recorded', async () => {
  // US-008 QA m3: the body gets BODY_MS from the end of the guard, never more, and the guard
  // keeps BODY_MS + 10 s clear of local midnight, so no run can cross it mid-test.
  const BODY_MS = 90_000
  const MIDNIGHT_MARGIN_MS = BODY_MS + 10_000
  const startedAt = Date.now()
  // Room for the longest wait (margin + 1 s) before the body.
  test.setTimeout(MIDNIGHT_MARGIN_MS + 1000 + BODY_MS)
  await awayFromMidnight(MIDNIGHT_MARGIN_MS)
  // The test timeout counts from its start: what the guard used plus the body's budget.
  test.setTimeout(Date.now() - startedAt + BODY_MS)
  // Real clock here: a replay reads records by their real day (the fake clock would put them in
  // a day file whose name does not match their times).
  const { launched, window, token } = await start(makeUserDataDir(), {
    PIXEL_OFFICE_TEST_RECORD_CAPS: '400,65536'
  })
  const history = window.getByTestId('history')
  await openDrawer(window)
  await expect(history.getByTestId('history-empty')).toContainText('No recorded sessions yet')

  // One event at a time so the first records land before the cap is hit.
  for (let i = 0; i < 12; i++) {
    const response = await postEvent(
      launched.port,
      token,
      hookEvent('UserPromptSubmit', { session_id: 'us007-paused-0001', cwd: '/tmp/paused-proj' })
    )
    expect(response.status).toBe(202)
    await new Promise((resolve) => setTimeout(resolve, 80))
  }

  await expect(history.locator('.history-note')).toContainText(PAUSED_TEXT)
  await expect(history.locator('.history-note')).toContainText('resumes tomorrow')
  await expect(history.getByTestId('history-row')).toHaveCount(1)
  await expect(history.getByTestId('history-row').locator('.history-project')).toHaveText(
    'paused-proj'
  )
  expect(await menuChecked(launched.app, 'record-sessions')).toBe(true)
  expect(loggedMessages(launched.userDataDir)).toContain('recording paused: daily limit')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'maintenance-US-007-paused.png') })
  // The recorded rows still replay (before any other listing: a new one retires the handles).
  await history.getByTestId('history-row').getByRole('button').click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  expect(await listViaApi(window)).toMatchObject({ recording: true, recordingState: 'paused' })
})
