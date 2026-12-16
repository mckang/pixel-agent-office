// replay US-002: the drawer's History section on the built app. Empty state first; recorded
// sessions appear as rows (newest first, live tag, waits); the IPC result carries opaque handles
// and display text only (no session id, day name or path); Delete all… (main's confirm, stood in
// for by PIXEL_OFFICE_TEST_CONFIRM_DELETE) empties the list; with recording off the empty state
// says so and points to the setting.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { PixelOfficeApi, RecordingsListResult } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')

const launchedApps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

function listViaApi(window: Page): Promise<RecordingsListResult> {
  return window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )
}

async function toggleDrawer(window: Page): Promise<void> {
  await window.getByTestId('drawer-toggle').click()
}

test('History: empty state, recorded rows, no ids over IPC, delete all, recording off', async () => {
  test.setTimeout(90_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
  })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const history = window.getByTestId('history')
  const rows = history.getByTestId('history-row')

  // AC2: nothing recorded yet.
  await openDrawer(window)
  await expect(history.getByRole('heading', { name: 'History' })).toBeVisible()
  await expect(history.getByTestId('history-empty')).toContainText('Record Sessions')
  await expect(rows).toHaveCount(0)
  await toggleDrawer(window)

  // One finished session with an approval wait and a subagent, then a live one.
  const send = async (name: string, extra: Record<string, unknown>): Promise<void> => {
    const response = await postEvent(launched.port, token, hookEvent(name, extra))
    expect(response.status).toBe(202)
  }
  const done = { session_id: 'history-done-0001', cwd: '/Users/someone/work/done-project' }
  await send('SessionStart', done)
  await send('UserPromptSubmit', done)
  await send('SubagentStart', { ...done, agent_id: 'sub-1', agent_type: 'Explore' })
  await send('Notification', { ...done, notification_type: 'permission_prompt' })
  await send('SessionEnd', done)
  const live = { session_id: 'history-live-0002', cwd: '/Users/someone/work/live-project' }
  await send('UserPromptSubmit', live)
  await expect
    .poll(() => {
      const dir = join(launched.userDataDir, 'recordings')
      return existsSync(dir) ? readdirSync(dir).length : 0
    })
    .toBe(1)

  // AC1: rows appear when the drawer opens; newest first; live tagged; waits and agents shown.
  await expect
    .poll(async () => (await listViaApi(window)).rows.map((row) => row.state))
    .toEqual(['live', 'ended'])
  await openDrawer(window)
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toHaveAttribute('data-state', 'live')
  await expect(rows.nth(0).locator('.history-project')).toHaveText('live-project')
  await expect(rows.nth(0).getByTestId('history-tag')).toHaveText('live')
  await expect(rows.nth(1)).toHaveAttribute('data-state', 'ended')
  await expect(rows.nth(1).locator('.history-project')).toHaveText('done-project')
  await expect(rows.nth(1).locator('.history-agents')).toHaveText('2 agents')
  await expect(rows.nth(1).locator('.history-waits')).toHaveText('⏳1')
  await expect(rows.nth(1).getByTestId('history-tag')).toHaveCount(0)
  for (const index of [0, 1]) {
    expect(Number(await rows.nth(index).getAttribute('data-handle'))).toBeGreaterThan(0)
  }
  // The Command panel keeps its full height next to History at the default window size.
  await expect(window.getByRole('button', { name: 'Run', exact: true })).toBeInViewport({
    ratio: 1
  })
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-002-history.png') })

  // Smallest window: the drawer scrolls instead of spilling; History stays reachable.
  await launched.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(496, 320)
  )
  await expect.poll(() => window.evaluate(() => document.documentElement.clientHeight)).toBe(320)
  const drawerBox = await window.locator('.drawer').evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return { bottom: rect.bottom, scrolls: el.scrollHeight > el.clientHeight }
  })
  expect(drawerBox.bottom).toBeLessThanOrEqual(320)
  await history.getByTestId('history-delete').scrollIntoViewIfNeeded()
  await expect(history.getByTestId('history-delete')).toBeInViewport()
  await expect(rows.first()).toBeVisible()
  await window.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-002-history-small.png') })
  await launched.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1100, 688)
  )

  // AC4: the renderer gets rows only — opaque handles and display text.
  const result = await listViaApi(window)
  const json = JSON.stringify(result)
  for (const secret of [
    'history-done-0001',
    'history-live-0002',
    'sub-1',
    '/Users/someone',
    'recordings',
    '.ndjson',
    launched.userDataDir
  ]) {
    expect(json).not.toContain(secret)
  }
  expect(Object.keys(result).sort()).toEqual(['recording', 'recordingState', 'rows', 'total'])
  expect(result).toMatchObject({ recording: true, total: 2 })
  for (const row of result.rows) {
    expect(Object.keys(row).sort()).toEqual(
      ['agents', 'durationMs', 'events', 'handle', 'project', 'startedAt', 'state', 'waits'].sort()
    )
  }

  // Delete all… (confirmed in main) empties the list.
  await history.getByTestId('history-delete').click()
  await expect(rows).toHaveCount(0)
  await expect(history.getByTestId('history-empty')).toBeVisible()
  expect(readdirSync(join(launched.userDataDir, 'recordings'))).toEqual([])

  // AC2 with recording off: the empty state says so and points to the setting.
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
      'recordSessions',
      false
    )
  )
  await toggleDrawer(window)
  await send('UserPromptSubmit', { session_id: 'history-off-0003', cwd: '/tmp/off-project' })
  await openDrawer(window)
  await expect(history.getByTestId('history-empty')).toContainText('Recording is off')
  await expect(history.getByTestId('history-empty')).toContainText('Record Sessions')
  await expect(rows).toHaveCount(0)
})

test('History open: turning recording off / on from the app menu updates the list', async () => {
  // QA-US002-M1 (T2): main pushes `pixel:recordings-changed` on a recordSessions toggle too.
  test.setTimeout(60_000)
  const launched = await launchApp({ env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' } })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const history = window.getByTestId('history')
  const empty = history.getByTestId('history-empty')
  await openDrawer(window)
  await expect(empty).toContainText('No recorded sessions yet')
  const clickRecord = (): Promise<boolean> =>
    launched.app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('record-sessions')
      if (!item) return false
      item.click()
      return true
    })
  expect(await clickRecord()).toBe(true)
  await expect(empty).toContainText('Recording is off', { timeout: 5_000 })
  expect(await clickRecord()).toBe(true)
  await expect(empty).toContainText('No recorded sessions yet', { timeout: 5_000 })
})
