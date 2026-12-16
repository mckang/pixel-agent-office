// replay US-003 T2: replay in the office on the built app. A History row starts the replay: the
// office shows only the recorded session's characters (scene probe) with the REPLAY marker, the
// dim layer and the bottom replay bar; live events during the replay update live state (tray,
// notifications, status chip, "Live: approval waiting" banner) but never the replayed picture,
// and the replayed approval wait raises no tray / notification / chip. Play / pause / speed,
// Back to live, Esc, the end hold and Delete all each return to the live office at once.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')
const REC = 'replay-rec-0001'
const LIVE = 'replay-live-0002'

interface Shown {
  title: string
  body: string
}
interface Hooks {
  tray: () => TrayProbe | undefined
  notifications: () => Shown[]
  overrideFocus: (focused: boolean | null) => void
}
type TestGlobal = { __pixelOfficeTest: Hooks }

const launchedApps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

const tray = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.tray())
const notifications = (app: ElectronApplication): Promise<Shown[]> =>
  app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.notifications())

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

async function sessionsDrawn(window: Page): Promise<string[]> {
  return [...new Set((await scene(window)).characters.map((c) => c.sessionId))].sort()
}

const activeTestId = (window: Page): Promise<string | null> =>
  window.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)

/** Opens the drawer and clicks the recorded session's History row. */
async function startFromHistory(window: Page): Promise<void> {
  await openDrawer(window)
  const row = window.getByTestId('history-row').filter({ hasText: 'rec-project' })
  await expect(row).toHaveCount(1)
  await row.getByRole('button').click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeHidden()
}

async function expectLive(window: Page): Promise<void> {
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(window.getByTestId('replay-bar')).toHaveCount(0)
  await expect(window.getByTestId('replay-marker')).toHaveCount(0)
  await expect(window.locator('.office-replay-dim')).toHaveCount(0)
}

test('replay in the office: History row → replayed session only, live attention isolated, controls and every exit', async () => {
  test.setTimeout(150_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' },
    prefs: NO_BREAKS
  })
  launchedApps.push(launched)
  const { app } = launched
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  // Notifications are recorded by the test hooks; an unfocused window gets them.
  await app.evaluate(() =>
    (globalThis as unknown as TestGlobal).__pixelOfficeTest.overrideFocus(false)
  )
  const token = readToken(launched.userDataDir)
  const send = async (name: string, extra: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(launched.port, token, hookEvent(name, extra))).status).toBe(202)
  }

  // Recorded session: main + subagent, an approval wait at ~1.2 s held ~6 s, then ended.
  const rec = { session_id: REC, cwd: '/Users/someone/work/rec-project' }
  await send('SessionStart', rec)
  await send('SubagentStart', { ...rec, agent_id: 'sub-1', agent_type: 'Explore' })
  await window.waitForTimeout(1_200)
  await send('Notification', { ...rec, notification_type: 'permission_prompt' })
  await window.waitForTimeout(6_000)
  await send('SessionEnd', rec)
  // A live session working in the office.
  const live = { session_id: LIVE, cwd: '/Users/someone/work/live-project' }
  await send('UserPromptSubmit', live)
  await expect.poll(() => sessionsDrawn(window)).toEqual([LIVE])
  await expect.poll(async () => (await tray(app))?.icon).toBe('normal')
  const notifiedBefore = (await notifications(app)).length

  // AC1: History row → the replayed session only, REPLAY marker, dim, bar; focus on the bar.
  await startFromHistory(window)
  await expect(window.getByTestId('replay-marker')).toHaveText('REPLAY')
  await expect(window.locator('.office-replay-dim')).toHaveCount(1)
  await expect.poll(() => activeTestId(window)).toBe('replay-play')
  await expect.poll(() => sessionsDrawn(window)).toEqual([REC])
  await expect(window.getByTestId('replay-progress')).toBeVisible()
  await expect(window.getByTestId('replay-mark')).toHaveCount(1)
  await expect(window.getByTestId('replay-time')).toHaveText(/^0:0\d \/ 0:0[78]$/)

  // The replayed approval wait shows in the world (raised hand) — and nowhere else.
  await expect
    .poll(async () => (await scene(window)).characters.some((c) => c.raisedHand), {
      timeout: 10_000
    })
    .toBe(true)
  await window.getByTestId('replay-play').click()
  await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'false')
  expect((await scene(window)).characters.every((c) => c.sessionId === REC)).toBe(true)
  expect((await tray(app))?.icon).toBe('normal')
  expect((await tray(app))?.labels.join('\n')).not.toContain('rec-project')
  expect((await notifications(app)).length).toBe(notifiedBefore)
  await expect(window.getByTestId('waiting-chip')).toHaveCount(0)
  await expect(window.getByTestId('replay-live-banner')).toHaveCount(0)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-003-replay.png') })

  // AC3/AC4: a live approval wait during replay → tray + notification + chip + banner, never
  // in the replayed picture.
  await send('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-live-1' })
  await send('Notification', { ...live, notification_type: 'permission_prompt' })
  await expect(window.getByTestId('replay-live-banner')).toHaveText('Live: approval waiting')
  await expect.poll(async () => (await tray(app))?.icon).toBe('attention')
  await expect.poll(async () => (await notifications(app)).length).toBe(notifiedBefore + 1)
  await expect(window.getByTestId('waiting-chip')).toHaveText('1 waiting')
  expect(await sessionsDrawn(window)).toEqual([REC])
  await window.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-003-banner.png') })

  // AC2: speed (segmented) and play / pause.
  await window.getByTestId('replay-speed-4').click()
  await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-speed', '4')
  await expect(window.getByTestId('replay-speed-4')).toHaveAttribute('aria-pressed', 'true')
  await expect(window.getByTestId('replay-speed-1')).toHaveAttribute('aria-pressed', 'false')
  await window.getByTestId('replay-play').click()
  await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'true')
  await window.getByTestId('replay-play').click()
  await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'false')

  // Banner click → live at once: the live session (and its wait) is back, focus on the toggle.
  await window.getByTestId('replay-live-banner').click()
  await expectLive(window)
  expect(await sessionsDrawn(window)).toEqual([LIVE])
  expect((await scene(window)).characters.some((c) => c.raisedHand)).toBe(true)
  await expect.poll(() => activeTestId(window)).toBe('drawer-toggle')
  await window.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-003-live-restored.png') })

  // Back to live button.
  await startFromHistory(window)
  await expect.poll(() => sessionsDrawn(window)).toEqual([REC])
  await window.getByTestId('replay-exit').click()
  await expectLive(window)
  expect(await sessionsDrawn(window)).toEqual([LIVE])

  // Esc with the drawer closed.
  await startFromHistory(window)
  await window.keyboard.press('Escape')
  await expectLive(window)

  // End of the recording at 16×: hold, then live by itself.
  await startFromHistory(window)
  await window.getByTestId('replay-speed-16').click()
  await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-holding', 'true', {
    timeout: 10_000
  })
  await expect(window.getByTestId('replay-time')).toHaveText(/^(\d+:\d\d) \/ \1$/)
  await expectLive(window)

  // Delete all during replay → live, with a short notice.
  await startFromHistory(window)
  await window.getByTestId('replay-play').click()
  const deleted = await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.deleteRecordings()
  )
  expect(deleted).toMatchObject({ deleted: 1 })
  await expectLive(window)
  await expect(window.getByTestId('replay-notice')).toContainText('recordings were deleted')
  expect(await sessionsDrawn(window)).toEqual([LIVE])
})

test('a stale History row shows an inline message and stays live', async () => {
  test.setTimeout(60_000)
  const launched = await launchApp({ env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' } })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const rec = { session_id: REC, cwd: '/Users/someone/work/rec-project' }
  expect((await postEvent(launched.port, token, hookEvent('SessionStart', rec))).status).toBe(202)
  // QA: the drawer lists once on open; wait until the record reached disk (flush) first, or the
  // open races the flush and shows the empty state.
  await expect
    .poll(
      () =>
        window.evaluate(
          async () =>
            (
              await (
                window as unknown as { pixelOffice: PixelOfficeApi }
              ).pixelOffice.listRecordings()
            ).rows.length
        ),
      { timeout: 15_000 }
    )
    .toBe(1)
  await openDrawer(window)
  const row = window.getByTestId('history-row')
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  // A newer listing (from the API) makes the shown row's handle stale.
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )
  await row.getByRole('button').click()
  await expect(window.getByTestId('history-message')).toHaveText(
    'That recording is no longer available.'
  )
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(window.getByTestId('replay-bar')).toHaveCount(0)
})
