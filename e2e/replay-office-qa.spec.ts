// replay US-003 QA (built app). Gaps the SDE specs left open:
// - AC4: an app-started run's approval card (fake CLI `permission` scenario, no model) stays
//   visible and usable while a recorded session is replayed: the card moves to the run row
//   (replayed characters carry no cards), the toggle marks it, the "Live: approval waiting"
//   banner shows; opening the drawer during replay shows the card and Allow reaches the CLI,
//   without leaving replay. The banner goes once the live approval is answered.
// - AC3: live events that arrive during a replay are recorded (a session first seen during the
//   replay is listed in History afterwards) and never drawn in the replayed picture.
// - Replaying a session that is still live (row tag `live`) works and raises no attention.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
import type { PixelOfficeApi, RecordingsListResult } from '../src/shared/types'
import {
  clickCardButton,
  hookEvent,
  launchApp,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  waitSettled,
  type LaunchedApp
} from './helpers'

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const RUN_SESSION = 'cccccccc-1111-4222-8333-eeeeeeeeeeee'
const PROJECT = 'qa-replay-run'
const REC = 'qa-replay-rec-0001'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-replay-qa-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  errors.length = 0
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
  expect(errors).toEqual([])
})

type TestGlobal = { __pixelOfficeTest: { tray: () => TrayProbe | undefined } }

const scene = (w: Page): Promise<SceneSummary> =>
  w
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

const sessionsDrawn = async (w: Page): Promise<string[]> =>
  [...new Set((await scene(w)).characters.map((c) => c.sessionId))].sort()

const listViaApi = (w: Page): Promise<RecordingsListResult> =>
  w.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )

const toggle = (w: Page): Locator => w.getByRole('button', { name: 'Toggle panels' })
const cards = (w: Page): Locator => w.getByTestId('approval-card')

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

async function closeDrawer(w: Page): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) === 'true') await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
}

/** Opens the drawer and clicks the History row of `project`; the replay is on. */
async function replayRow(w: Page, project: string): Promise<void> {
  await openDrawer(w)
  const row = w.getByTestId('history-row').filter({ hasText: project })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.getByRole('button').click()
  await expect(w.getByTestId('replay-bar')).toBeVisible()
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
}

async function decisions(): Promise<unknown[]> {
  const dir = join(workDir, 'records')
  let out: unknown[] | undefined
  await expect
    .poll(() => {
      try {
        for (const f of existsSync(dir) ? readdirSync(dir) : []) {
          const seen = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { decisions?: unknown[] }
          if (seen.decisions) out = seen.decisions
        }
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

test('AC4: a run approval card stays visible and usable during replay; Allow reaches the CLI; replay continues', async () => {
  test.setTimeout(120_000)
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: join(workDir, 'records'),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: 'echo qa' })
    }
  })
  const w = await launched.app.firstWindow()
  w.on('pageerror', (error) => errors.push(String(error)))
  w.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await w.setViewportSize({ width: 1100, height: 700 }).catch(() => undefined)
  await expect(w.getByRole('status')).toContainText('listening')

  // A recorded, ended session to replay.
  const rec = { session_id: REC, cwd: '/Users/someone/work/qa-rec-project' }
  await send(hookEvent('SessionStart', rec))
  await send(hookEvent('UserPromptSubmit', rec))
  await w.waitForTimeout(1_500)
  await send(hookEvent('SessionEnd', rec))
  // The run's project (listed by a SessionStart), the run, its card on its character.
  await send({
    hook_event_name: 'SessionStart',
    session_id: RUN_SESSION,
    cwd: join(workDir, PROJECT)
  })
  await waitSettled(w)
  await openDrawer(w)
  const select = w.getByLabel('Project', { exact: true })
  await select.focus()
  await expect(select.locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select.selectOption({ label: `…/${PROJECT}` })
  await w.getByLabel('Task', { exact: true }).fill('approve something')
  await w.getByRole('button', { name: 'Run', exact: true }).click()
  const trust = w.getByTestId('command-trust')
  await trust.getByRole('button', { name: 'Trust & Run' }).click()
  await expect(trust).toHaveCount(0)
  await closeDrawer(w)
  await expect(cards(w)).toHaveCount(1)
  await expect(cards(w)).toHaveAttribute('data-placement', 'office')

  // Replay: the card leaves the (replayed) office for the run row; the toggle and banner say so.
  await expect
    .poll(async () => (await listViaApi(w)).rows.some((r) => r.project.includes('qa-rec-project')))
    .toBe(true)
  await replayRow(w, 'qa-rec-project')
  await expect.poll(() => sessionsDrawn(w)).toEqual([REC])
  await expect(w.getByTestId('replay-live-banner')).toHaveText('Live: approval waiting')
  await expect(toggle(w)).toHaveClass(/drawer-toggle-attention/)
  await expect(cards(w).and(w.locator('[data-placement="office"]'))).toHaveCount(0)
  await w.screenshot({
    path: join(projectRoot, '.10x', 'evidence', 'replay-US-003-qa-card-toggle.png')
  })

  // Open the drawer during replay: the card is there and usable; Allow reaches the CLI.
  await openDrawer(w)
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  const card = cards(w)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-placement', 'panel')
  await expect(card).toBeVisible()
  await w.screenshot({
    path: join(projectRoot, '.10x', 'evidence', 'replay-US-003-qa-card-panel.png')
  })
  await clickCardButton(card, 'Allow')
  expect(await decisions()).toEqual([{ behavior: 'allow' }])
  await expect(cards(w)).toHaveCount(0)
  // Still replaying; the live banner is gone with the live approval.
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await expect(w.getByTestId('replay-live-banner')).toHaveCount(0)
  expect(await sessionsDrawn(w)).toEqual([REC])
  // Esc: the drawer first, then replay.
  await w.keyboard.press('Escape')
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await w.keyboard.press('Escape')
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(w.getByTestId('replay-bar')).toHaveCount(0)
})

test('AC3/AC5: live events during replay are recorded but never drawn; replaying a still-live session raises no attention', async () => {
  test.setTimeout(90_000)
  launched = await launchApp({ prefs: NO_BREAKS, env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' } })
  const { app } = launched
  const w = await launched.app.firstWindow()
  w.on('pageerror', (error) => errors.push(String(error)))
  await expect(w.getByRole('status')).toContainText('listening')
  const tray = (): Promise<TrayProbe | undefined> =>
    app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.tray())

  // A live session with an approval wait that is still running (row tag `live`).
  const live = { session_id: 'qa-live-wait-0001', cwd: '/Users/someone/work/qa-live-project' }
  await send(hookEvent('SessionStart', live))
  await send(hookEvent('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-1' }))
  await send(hookEvent('PostToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-1' }))
  await expect
    .poll(async () => (await listViaApi(w)).rows.find((r) => r.project.includes('qa-live'))?.state)
    .toBe('live')
  await expect.poll(async () => (await tray())?.icon).toBe('normal')

  await replayRow(w, 'qa-live-project')
  await expect.poll(() => sessionsDrawn(w)).toEqual([live.session_id])
  // Pause so the picture is stable.
  await w.getByTestId('replay-play').click()
  await expect(w.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'false')

  // A brand-new session during the replay: live state, recording — never the replayed picture.
  const fresh = { session_id: 'qa-during-replay-0002', cwd: '/Users/someone/work/qa-fresh-project' }
  await send(hookEvent('SessionStart', fresh))
  await send(hookEvent('SubagentStart', { ...fresh, agent_id: 'sub-x', agent_type: 'Explore' }))
  await expect
    .poll(
      () =>
        w.evaluate(async () =>
          Object.keys(
            (await (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getState())
              .sessions
          ).sort()
        ),
      { message: 'live state in main follows the new session' }
    )
    .toContain('qa-during-replay-0002')
  await w.waitForTimeout(500)
  expect(await sessionsDrawn(w)).toEqual([live.session_id])
  expect((await tray())?.icon).toBe('normal')
  await expect(w.getByTestId('replay-live-banner')).toHaveCount(0)
  await expect(w.getByTestId('waiting-chip')).toHaveCount(0)

  // Back to live: both live sessions at once.
  await w.getByTestId('replay-exit').click()
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect.poll(() => sessionsDrawn(w)).toEqual([fresh.session_id, live.session_id].sort())
  // The session first seen during the replay was recorded.
  await expect
    .poll(async () =>
      (await listViaApi(w)).rows.some((r) => r.project.includes('qa-fresh-project'))
    )
    .toBe(true)
})

// The replay bar at the window sizes the app allows (US-002 QA used 1100×700 / 800×500 and the
// minimum 496×320; 480 = the compact window at scale 1): with the live banner shown, every control
// of the bar must be on screen and clickable (the bar is `overflow: hidden; white-space: nowrap`).
for (const [width, height] of [
  [1100, 700],
  [800, 500],
  [496, 320],
  [480, 320]
] as const) {
  test(`layout ${width}×${height}: every replay bar control (live banner included) is on screen`, async () => {
    test.setTimeout(60_000)
    // QA-US003-M1 (fixed): below 680 px the timeline yields to the live banner, which ellipsizes
    // before anything else; "Back to live" is never clipped. INT-1: the short label fits whole.
    launched = await launchApp({
      prefs: NO_BREAKS,
      env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' }
    })
    const w = await launched.app.firstWindow()
    await expect(w.getByRole('status')).toContainText('listening')
    await w.setViewportSize({ width, height })
    await expect.poll(() => w.evaluate(() => document.documentElement.clientWidth)).toBe(width)
    const rec = { session_id: REC, cwd: '/Users/someone/work/qa-rec-project' }
    await send(hookEvent('SessionStart', rec))
    await send(hookEvent('SessionEnd', rec))
    // A live approval wait: the banner shows on the bar.
    const live = { session_id: 'qa-layout-live', cwd: '/Users/someone/work/qa-live-project' }
    await send(hookEvent('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-1' }))
    await send(hookEvent('Notification', { ...live, notification_type: 'permission_prompt' }))
    await expect
      .poll(async () => (await listViaApi(w)).rows.some((r) => r.project.includes('qa-rec')))
      .toBe(true)
    await replayRow(w, 'qa-rec-project')
    await expect(w.getByTestId('replay-live-banner')).toBeVisible()
    // A successful start closes the drawer (re-verify T3: shoot the bar over the replayed office,
    // not the drawer that is still closing).
    await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
    await w.screenshot({
      path: join(projectRoot, '.10x', 'evidence', `replay-US-003-qa-bar-${width}x${height}.png`)
    })
    const bar = (await w.getByTestId('replay-bar').boundingBox())!
    const cut: string[] = []
    for (const id of [
      'replay-play',
      'replay-speed-1',
      'replay-speed-4',
      'replay-speed-16',
      'replay-time',
      'replay-live-banner',
      'replay-exit'
    ]) {
      const box = (await w.getByTestId(id).boundingBox())!
      // Fully inside the bar and the window (1 px tolerance), and the topmost element at its centre.
      const inside =
        box.x >= bar.x - 1 &&
        box.x + box.width <= Math.min(bar.x + bar.width, width) + 1 &&
        box.y >= bar.y - 1 &&
        box.y + box.height <= Math.min(bar.y + bar.height, height) + 1
      const hit = await w.evaluate(
        ([x, y, testId]) => {
          const el = document.elementFromPoint(x as number, y as number)
          return !!el?.closest(`[data-testid="${testId as string}"]`)
        },
        [box.x + box.width / 2, box.y + box.height / 2, id] as const
      )
      if (!inside || !hit)
        cut.push(`${id} (x ${Math.round(box.x)}–${Math.round(box.x + box.width)} of ${width})`)
    }
    expect(cut).toEqual([])
    // INT-1 (QA-US004-m3): below 680 px the banner shows the short label, whole (not ellipsized);
    // wider bars show the full text. The full text is always its accessible name.
    const banner = w.getByTestId('replay-live-banner')
    await expect(banner).toHaveText(width < 680 ? 'Live: approval' : 'Live: approval waiting')
    await expect(banner).toHaveAccessibleName('Live: approval waiting')
    expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    // Re-verify T3: the drawer opened during replay stops above the bar, so every bar control
    // stays the topmost element (clickable) with the drawer open too.
    await openDrawer(w)
    const drawer = (await w.getByRole('complementary', { name: 'Panels' }).boundingBox())!
    expect(drawer.y + drawer.height).toBeLessThanOrEqual(bar.y + 1)
    const covered: string[] = []
    for (const id of ['replay-play', 'replay-live-banner', 'replay-exit']) {
      const box = (await w.getByTestId(id).boundingBox())!
      const hit = await w.evaluate(
        ([x, y, testId]) =>
          !!document
            .elementFromPoint(x as number, y as number)
            ?.closest(`[data-testid="${testId as string}"]`),
        [box.x + box.width / 2, box.y + box.height / 2, id] as const
      )
      if (!hit) covered.push(id)
    }
    expect(covered).toEqual([])
    // "Back to live" really leaves the replay at this width (a real click, drawer open).
    await w.getByTestId('replay-exit').click()
    await expect(w.getByTestId('replay-bar')).toHaveCount(0)
    await expect(w.getByTestId('office-view')).not.toHaveAttribute('data-view', 'replay')
  })
}
