// QA (replay US-002) in the built app, beyond the SDE's replay-history spec:
// - Layout with Command busy: two runs waiting for approval (panel cards in the Command panel)
//   plus History rows, at the default, a medium and the minimum content size: the Run button and
//   every card's Allow / Deny are fully reachable (never clipped), History does not overlap
//   Command, the drawer stays inside the window. Screenshots to .10x/evidence/.
// - Quiet after an app restart: a session that was live is listed "quiet" (never "live") by the
//   next run; an ended one stays ended; newest first.
// - Delete all from the app menu / tray while the drawer (History) is open: the list should show
//   the empty state (US-005 AC2 "History tab shows the empty state"). QA-US002-M1, fixed in T2.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi, RecordingsListResult, RunView } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')
const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const PROJECT = 'qa-history-layout'

const launchedApps: LaunchedApp[] = []
let workDir = ''

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-qa-hist-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
})

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
  rmSync(workDir, { recursive: true, force: true })
})

const listViaApi = (window: Page): Promise<RecordingsListResult> =>
  window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

async function send(launched: LaunchedApp, body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched.userDataDir)
  expect((await postEvent(launched.port, token, body)).status).toBe(202)
}

async function runTask(w: Page): Promise<void> {
  const before = (await runs(w)).length
  await openDrawer(w)
  const select = w.getByLabel('Project', { exact: true })
  await select.focus()
  await expect(select.locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select.selectOption({ label: `…/${PROJECT}` })
  await w.getByLabel('Task', { exact: true }).fill('approve something')
  await w.getByRole('button', { name: 'Run', exact: true }).click()
  const trust = w.getByTestId('command-trust')
  await expect
    .poll(async () => (await trust.count()) > 0 || (await runs(w)).length > before)
    .toBe(true)
  if ((await trust.count()) > 0) {
    await trust.getByRole('button', { name: 'Trust & Run' }).click()
    await expect(trust).toHaveCount(0)
  }
  await expect.poll(async () => (await runs(w)).length).toBe(before + 1)
}

/**
 * Reachable once scrolled into view: (almost) fully visible with ancestor clipping included —
 * sub-pixel rounding of rem heights can hide < 1 px — and its centre hit-tests to itself.
 */
async function reachable(locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded()
  await expect(locator).toBeInViewport({ ratio: 0.95 })
  const clip = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    let top = 0
    let bottom = innerHeight
    for (let p = el.parentElement; p; p = p.parentElement) {
      const style = getComputedStyle(p)
      if (style.overflowY !== 'visible') {
        const q = p.getBoundingClientRect()
        top = Math.max(top, q.top + p.clientTop)
        bottom = Math.min(bottom, q.top + p.clientTop + p.clientHeight)
      }
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      cutTop: Math.max(0, top - r.top),
      cutBottom: Math.max(0, r.bottom - bottom),
      hits: hit === el || el.contains(hit)
    }
  })
  expect(clip.hits).toBe(true)
  // Never more than a pixel cut off.
  expect(clip.cutTop).toBeLessThan(1)
  expect(clip.cutBottom).toBeLessThan(1)
}

interface Box {
  top: number
  bottom: number
  left: number
  right: number
}
const boxOf = (locator: Locator): Promise<Box> =>
  locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
  })

test('QA layout: Command run rows + 2 panel approval cards + History rows at 3 sizes', async () => {
  test.setTimeout(150_000)
  const launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: 'per-run',
      FAKE_CLAUDE_RECORD_DIR: join(workDir, 'records'),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: 'ls -la' })
    }
  })
  launchedApps.push(launched)
  const window = await launched.app.firstWindow()
  await window.setViewportSize({ width: 1100, height: 700 })
  await expect(window.getByRole('status')).toContainText('listening')
  // Recent project for the Command panel, and several recorded sessions for History.
  await send(launched, {
    hook_event_name: 'SessionStart',
    session_id: 'qa-hist-seed',
    cwd: join(workDir, PROJECT)
  })
  for (let i = 0; i < 6; i++) {
    const s = { session_id: `qa-hist-${i}`, cwd: `/Users/someone/work/proj-${i}` }
    await send(launched, hookEvent('UserPromptSubmit', s))
    if (i % 2 === 0) await send(launched, hookEvent('SessionEnd', s))
  }
  await waitSettled(window)
  await expect.poll(async () => (await listViaApi(window)).total).toBeGreaterThanOrEqual(7)

  await runTask(window)
  await runTask(window)
  const cards = window.locator('.command-panel [data-testid="approval-card"]')
  await expect(cards).toHaveCount(2, { timeout: 30_000 })
  // Reopen so History refreshes (it lists on open) with all sessions.
  await window.getByTestId('drawer-toggle').click()
  await openDrawer(window)
  const historyRows = window.getByTestId('history-row')
  await expect.poll(() => historyRows.count()).toBeGreaterThanOrEqual(7)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const runButton = window.getByRole('button', { name: 'Run', exact: true })
  const drawer = window.locator('.drawer')
  for (const [width, height, name] of [
    [1100, 700, 'default'],
    [800, 500, 'medium'],
    [496, 320, 'min']
  ] as const) {
    await window.setViewportSize({ width, height })
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(height)
    // Back to the top: the drawer and every section's own scroll box.
    await drawer.evaluate((el) => {
      el.scrollTo(0, 0)
      for (const box of Array.from(el.querySelectorAll('*'))) box.scrollTop = 0
    })
    // The drawer never spills below the window.
    expect((await boxOf(drawer)).bottom).toBeLessThanOrEqual(height + 0.5)
    // History sits below Command, never on top of it.
    const command = await boxOf(window.locator('.command-panel'))
    const history = await boxOf(window.getByTestId('history'))
    expect(history.top).toBeGreaterThanOrEqual(command.bottom - 0.5)
    if (name !== 'min') {
      // Without any scrolling the Run row is fully in view at the normal sizes.
      await expect(runButton).toBeInViewport({ ratio: 1 })
    }
    await window.screenshot({ path: join(EVIDENCE_DIR, `replay-US-002-qa-layout-${name}.png`) })
    // Every control is reachable: Run, each card's Allow / Deny, History's first row + Delete.
    await reachable(runButton)
    for (let i = 0; i < 2; i++) {
      const card = cards.nth(i)
      await reachable(card.getByRole('button', { name: 'Deny' }))
      await reachable(card.getByRole('button', { name: 'Allow' }))
      // The card as a whole is not cut by the Command panel's own scroll box.
      await card.scrollIntoViewIfNeeded()
      const c = await boxOf(card)
      const panel = await boxOf(window.locator('.command-panel'))
      const cardHeight = c.bottom - c.top
      const panelHeight = panel.bottom - panel.top
      if (cardHeight <= panelHeight) {
        expect(c.top).toBeGreaterThanOrEqual(panel.top - 0.5)
        expect(c.bottom).toBeLessThanOrEqual(panel.bottom + 0.5)
      }
    }
    await reachable(historyRows.first())
    await reachable(window.getByTestId('history-delete'))
    await window.screenshot({
      path: join(EVIDENCE_DIR, `replay-US-002-qa-layout-${name}-scrolled.png`)
    })
  }
})

test('QA quiet after restart: a session live in one run is "quiet" in the next', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  const env = { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' }
  const first = await launchApp({ userDataDir, env })
  const window = await first.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const ended = { session_id: 'qa-restart-ended', cwd: '/Users/someone/work/ended-p' }
  const live = { session_id: 'qa-restart-live', cwd: '/Users/someone/work/live-p' }
  await send(first, hookEvent('UserPromptSubmit', ended))
  await send(first, hookEvent('SessionEnd', ended))
  await send(first, hookEvent('UserPromptSubmit', live))
  await expect
    .poll(async () => (await listViaApi(window)).rows.map((r) => r.state))
    .toEqual(['live', 'ended'])
  // Quit normally (flushes), keep userData.
  await first.app.close()

  const second = await launchApp({ userDataDir, env })
  launchedApps.push(second)
  const again = await second.app.firstWindow()
  await expect(again.getByRole('status')).toContainText('listening')
  await openDrawer(again)
  const rows = again.getByTestId('history-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toHaveAttribute('data-state', 'quiet')
  await expect(rows.nth(0).getByTestId('history-tag')).toHaveText('quiet')
  await expect(rows.nth(0).locator('.history-project')).toHaveText('live-p')
  await expect(rows.nth(1)).toHaveAttribute('data-state', 'ended')
  // The session comes back to life in this run: live again on the next listing.
  await send(second, hookEvent('PreToolUse', { ...live, tool_name: 'Read' }))
  await expect
    .poll(async () => (await listViaApi(again)).rows.map((r) => r.state))
    .toEqual(['live', 'ended'])
})

for (const via of ['app menu', 'tray'] as const) {
  test(`QA delete all from the ${via} while History is open shows the empty state`, async () => {
    // QA-US002-M1 (fixed in US-002 T2): main pushes `pixel:recordings-changed` after a delete
    // from any path and the open History list re-lists.
    test.setTimeout(90_000)
    const launched = await launchApp({
      env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
    })
    launchedApps.push(launched)
    const window = await launched.app.firstWindow()
    await expect(window.getByRole('status')).toContainText('listening')
    await send(launched, hookEvent('UserPromptSubmit', { session_id: 'qa-del-1', cwd: '/tmp/p1' }))
    await send(launched, hookEvent('SessionEnd', { session_id: 'qa-del-1', cwd: '/tmp/p1' }))
    await expect.poll(async () => (await listViaApi(window)).total).toBe(1)
    await openDrawer(window)
    const rows = window.getByTestId('history-row')
    await expect(rows).toHaveCount(1)
    const clicked = await clickDelete(launched.app, via)
    expect(clicked).toBe(true)
    // Main has deleted everything (its own listing is empty)…
    await expect.poll(async () => (await listViaApi(window)).rows.length).toBe(0)
    // …and the open History list should follow without closing / reopening the drawer.
    await expect(rows).toHaveCount(0, { timeout: 5_000 })
    await expect(window.getByTestId('history-empty')).toBeVisible()
  })
}

function clickDelete(app: ElectronApplication, via: 'app menu' | 'tray'): Promise<boolean> {
  if (via === 'app menu') {
    return app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('delete-recordings')
      if (!item) return false
      item.click()
      return true
    })
  }
  return app.evaluate(() =>
    (
      globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
    ).__pixelOfficeTest.clickTrayItem('Delete all recordings…')
  )
}
