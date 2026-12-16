// replay integration E2E (e2e-tester, EPIC mode): the epic's user journeys on the built app,
// walked through the UI as a user would (drawer toggle, History row, replay bar buttons, the
// scrubber with the mouse, keys, app menu items), across story boundaries:
//   J1 live session → ends → History row → replay starts (marker, dim, bar, focus)
//   J2 play / pause, 1× / 4× / 16×, scrub by click and drag, ←/→, Home / End, approval mark,
//      natural end → hold → live
//   J3 live approval during replay → tray / notification as live, banner → live office with the
//      waiting agent
//   J4 View › Record Sessions off / on reflected in History; Delete All Recordings… → empty
//   J5 bar and drawer at 1100×700, 800×500, 496×320, 480×320
//   J6 renderer console errors / warnings and main-log warn/error lines across the journeys
// Screenshots go to .10x/evidence/replay-epic-*.png. Tagged @serial: J2 holds a real pointer drag.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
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
const REC = 'journey-rec-0001'
const LIVE = 'journey-live-0002'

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

const shot = async (window: Page, name: string): Promise<void> => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, `replay-epic-${name}.png`) })
}
const tray = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.tray())
const notifications = (app: ElectronApplication): Promise<Shown[]> =>
  app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.notifications())
const scene = (window: Page): Promise<SceneSummary> =>
  window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
const sessionsDrawn = async (window: Page): Promise<string[]> =>
  [...new Set((await scene(window)).characters.map((c) => c.sessionId))].sort()
const activeTestId = (window: Page): Promise<string | null> =>
  window.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)
// The window's minimum content size is 496×320; 480 is the compact window at scale 1, reached
// (as in replay-office-qa) by emulating the viewport. All J5 sizes are emulated alike.
const resize = (window: Page, w: number, h: number): Promise<void> =>
  window.setViewportSize({ width: w, height: h })
const clickMenu = (app: ElectronApplication, id: string): Promise<boolean> =>
  app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    if (!item) return false
    item.click()
    return true
  }, id)
const menuChecked = (app: ElectronApplication, id: string): Promise<boolean | undefined> =>
  app.evaluate(
    ({ Menu }, wanted) => Menu.getApplicationMenu()?.getMenuItemById(wanted)?.checked,
    id
  )

/** Elapsed seconds from the bar's "m:ss / m:ss" text. */
async function elapsed(window: Page): Promise<number> {
  const text = (await window.getByTestId('replay-time').textContent()) ?? ''
  const m = /^(\d+):(\d\d) \//.exec(text)
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN
}
async function total(window: Page): Promise<number> {
  const text = (await window.getByTestId('replay-time').textContent()) ?? ''
  const m = /\/ (\d+):(\d\d)$/.exec(text)
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN
}

async function expectLive(window: Page): Promise<void> {
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(window.getByTestId('replay-bar')).toHaveCount(0)
  await expect(window.getByTestId('replay-marker')).toHaveCount(0)
  await expect(window.locator('.office-replay-dim')).toHaveCount(0)
}

async function replayFromHistory(window: Page, project: string): Promise<void> {
  await openDrawer(window)
  const row = window.getByTestId('history-row').filter({ hasText: project })
  await expect(row).toHaveCount(1)
  await row.getByRole('button').click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
}

/** Renderer console errors / warnings and uncaught exceptions. */
function watchConsole(window: Page): string[] {
  const seen: string[] = []
  window.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') seen.push(`${m.type()}: ${m.text()}`)
  })
  window.on('pageerror', (e) => seen.push(`uncaught: ${e.message}`))
  return seen
}

/** warn / error lines of the main log. */
function mainLogProblems(userDataDir: string): string[] {
  const file = join(userDataDir, 'logs', 'main.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => /"level":"(warn|error)"/.test(l))
}

test('@serial replay journeys J1–J3, J5, J6: live → History → replay controls → live approval → layouts', async () => {
  test.setTimeout(240_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' },
    prefs: NO_BREAKS
  })
  launchedApps.push(launched)
  const { app } = launched
  const window = await app.firstWindow()
  const consoleSeen = watchConsole(window)
  await expect(window.getByRole('status')).toContainText('listening')
  await app.evaluate(() =>
    (globalThis as unknown as TestGlobal).__pixelOfficeTest.overrideFocus(false)
  )
  const token = readToken(launched.userDataDir)
  const send = async (name: string, extra: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(launched.port, token, hookEvent(name, extra))).status).toBe(202)
  }
  const pause = (ms: number): Promise<void> => window.waitForTimeout(ms)

  // ---- J1: a session runs live (~24 s), the user watches it, it ends.
  const rec = { session_id: REC, cwd: '/Users/someone/work/journey-project' }
  await send('SessionStart', rec)
  await send('UserPromptSubmit', rec)
  await send('SubagentStart', { ...rec, agent_id: 'sub-a', agent_type: 'Explore' })
  await send('PreToolUse', { ...rec, tool_name: 'Read', tool_use_id: 'tu-1' })
  await expect.poll(() => sessionsDrawn(window)).toEqual([REC])
  await shot(window, 'j1-live-running')
  // While it runs, History lists it as live.
  await openDrawer(window)
  const recRow = window.getByTestId('history-row').filter({ hasText: 'journey-project' })
  await expect(recRow).toHaveAttribute('data-state', 'live')
  console.log('CHECK J1-live-row PASS in-progress session listed with tag "live"')
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await pause(2_000)
  await send('PostToolUse', { ...rec, tool_name: 'Read', tool_use_id: 'tu-1' })
  await send('PreToolUse', { ...rec, tool_name: 'Bash', tool_use_id: 'tu-2' })
  await send('Notification', { ...rec, notification_type: 'permission_prompt' })
  await expect
    .poll(async () => (await scene(window)).characters.some((c) => c.raisedHand))
    .toBe(true)
  await shot(window, 'j1-live-waiting')
  await pause(4_000)
  await send('PostToolUse', { ...rec, tool_name: 'Bash', tool_use_id: 'tu-2' })
  await pause(14_000)
  await send('SubagentStop', { ...rec, agent_id: 'sub-a', agent_type: 'Explore' })
  await send('Stop', rec)
  await send('SessionEnd', rec)
  await expect.poll(() => sessionsDrawn(window), { timeout: 30_000 }).toEqual([])

  // A second, live session keeps working in the office.
  const live = { session_id: LIVE, cwd: '/Users/someone/work/other-project' }
  await send('UserPromptSubmit', live)
  await expect.poll(() => sessionsDrawn(window)).toEqual([LIVE])
  const notifiedBefore = (await notifications(app)).length

  // History shows the ended session with project, time, duration, agents, waits.
  await openDrawer(window)
  await expect(recRow).toHaveAttribute('data-state', 'ended')
  const cells = {
    project: await recRow.locator('.history-project').textContent(),
    start: await recRow.locator('.history-start').textContent(),
    duration: await recRow.locator('.history-duration').textContent(),
    agents: await recRow.locator('.history-agents').textContent(),
    waits: await recRow.locator('.history-waits').textContent()
  }
  console.log('ROW=' + JSON.stringify(cells))
  expect(cells.project).toBe('journey-project')
  expect(cells.agents).toBe('2 agents')
  expect(cells.waits).toBe('⏳1')
  expect(cells.start ?? '').toMatch(/\d/)
  expect(cells.duration ?? '').toMatch(/\d/)
  expect((await recRow.textContent()) ?? '').not.toContain('/Users/someone')
  await shot(window, 'j1-history')
  console.log('CHECK J1-history PASS ' + JSON.stringify(cells))

  // Click → replay.
  await recRow.getByRole('button').click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  await expect(window.getByTestId('replay-marker')).toHaveText('REPLAY')
  await expect(window.locator('.office-replay-dim')).toHaveCount(1)
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeHidden()
  await expect.poll(() => activeTestId(window)).toBe('replay-play')
  await expect.poll(() => sessionsDrawn(window)).toEqual([REC])
  await shot(window, 'j1-replay-started')
  console.log(
    'CHECK J1-replay-start PASS REPLAY marker, dim, bar, focus on play, only recorded session'
  )

  // ---- J2: controls.
  const bar = window.getByTestId('replay-bar')
  await expect(window.getByTestId('replay-mark')).toHaveCount(1)
  const totalS = await total(window)
  console.log('TOTAL_S=' + totalS)
  expect(totalS).toBeGreaterThanOrEqual(20)
  await expect(bar).toHaveAttribute('data-playing', 'true')
  await window.getByTestId('replay-play').click()
  await expect(bar).toHaveAttribute('data-playing', 'false')
  const pausedAt = await elapsed(window)
  await pause(1_500)
  expect(await elapsed(window)).toBe(pausedAt)
  await window.getByTestId('replay-play').click()
  await expect(bar).toHaveAttribute('data-playing', 'true')
  console.log('CHECK J2-play-pause PASS pause holds time, play resumes')
  for (const speed of [4, 16, 1]) {
    await window.getByTestId(`replay-speed-${speed}`).click()
    await expect(bar).toHaveAttribute('data-speed', String(speed))
    await expect(window.getByTestId(`replay-speed-${speed}`)).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  }
  // Pause before seeking so the checks read a stable picture.
  await window.getByTestId('replay-play').click()
  await expect(bar).toHaveAttribute('data-playing', 'false')
  console.log('CHECK J2-speed PASS 4×/16×/1× toggle with aria-pressed')

  // Scrub by click at ~50 %.
  const progress = window.getByTestId('replay-progress')
  const box = (await progress.locator('.replay-timeline-track').boundingBox())!
  await window.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2)
  await expect.poll(() => elapsed(window)).toBeGreaterThanOrEqual(Math.floor(totalS * 0.4))
  expect(await elapsed(window)).toBeLessThanOrEqual(Math.ceil(totalS * 0.6))
  await expect(bar).toHaveAttribute('data-playing', 'false')
  await shot(window, 'j2-scrub-click')
  console.log('CHECK J2-scrub-click PASS t=' + (await elapsed(window)) + 's of ' + totalS)

  // Drag from ~10 % to ~90 %.
  await window.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2)
  await window.mouse.down()
  for (let f = 0.1; f <= 0.9; f += 0.1) {
    await window.mouse.move(box.x + box.width * f, box.y + box.height / 2)
    await pause(40)
  }
  await window.mouse.up()
  await expect.poll(() => elapsed(window)).toBeGreaterThanOrEqual(Math.floor(totalS * 0.8))
  await shot(window, 'j2-scrub-drag')
  console.log('CHECK J2-scrub-drag PASS t=' + (await elapsed(window)) + 's')

  // Home / End on the focused scrubber, ←/→ anywhere.
  await progress.focus()
  await window.keyboard.press('Home')
  await expect.poll(() => elapsed(window)).toBe(0)
  // At 0 the recorded wait has not started: no raised hand.
  await expect
    .poll(async () => (await scene(window)).characters.some((c) => c.raisedHand))
    .toBe(false)
  await window.keyboard.press('ArrowRight')
  await expect.poll(() => elapsed(window)).toBe(10)
  await window.keyboard.press('ArrowLeft')
  await expect.poll(() => elapsed(window)).toBe(0)
  await window.keyboard.press('End')
  await expect.poll(() => elapsed(window)).toBe(totalS)
  await expect(bar).toHaveAttribute('data-playing', 'false')
  await window.keyboard.press('Home')
  await expect.poll(() => elapsed(window)).toBe(0)
  console.log('CHECK J2-keys PASS Home=0, →=10, ←=0, End=total (stays paused)')

  // Seek to just after the approval mark: the replayed agent raises a hand.
  const markLeft = await window
    .getByTestId('replay-mark')
    .evaluate((el) => parseFloat((el as HTMLElement).style.left))
  console.log('MARK_AT=' + markLeft + '%')
  await window.mouse.click(box.x + box.width * ((markLeft + 6) / 100), box.y + box.height / 2)
  await expect
    .poll(async () => (await scene(window)).characters.some((c) => c.raisedHand))
    .toBe(true)
  await shot(window, 'j2-at-approval-mark')
  console.log('CHECK J2-mark PASS one approval mark; seeking past it shows the raised hand')
  // Replay picture never raised live attention.
  expect((await tray(app))?.icon).toBe('normal')
  expect((await notifications(app)).length).toBe(notifiedBefore)

  // Natural end at 16×: hold then live.
  await window.getByTestId('replay-speed-16').click()
  await window.getByTestId('replay-play').click()
  await expect(bar).toHaveAttribute('data-holding', 'true', { timeout: 15_000 })
  await shot(window, 'j2-end-hold')
  await expectLive(window)
  expect(await sessionsDrawn(window)).toEqual([LIVE])
  console.log('CHECK J2-end PASS end → hold → live office with the live session')

  // ---- J3: live approval during replay.
  await replayFromHistory(window, 'journey-project')
  await window.getByTestId('replay-play').click()
  await send('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-live' })
  await send('Notification', { ...live, notification_type: 'permission_prompt' })
  await expect(window.getByTestId('replay-live-banner')).toHaveText('Live: approval waiting')
  await expect.poll(async () => (await tray(app))?.icon).toBe('attention')
  await expect.poll(async () => (await notifications(app)).length).toBe(notifiedBefore + 1)
  const shown = (await notifications(app)).at(-1)
  console.log('NOTIFICATION=' + JSON.stringify(shown))
  expect(await sessionsDrawn(window)).toEqual([REC])
  await shot(window, 'j3-live-banner')
  console.log('CHECK J3-banner PASS banner, tray attention, notification; replay picture unchanged')

  // ---- J5: layouts while the banner shows, then the drawer (live) at each size.
  for (const [w, h] of [
    [1100, 700],
    [800, 500],
    [496, 320],
    [480, 320]
  ] as const) {
    await resize(window, w, h)
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(w)
    await pause(300)
    const banner = window.getByTestId('replay-live-banner')
    const exit = window.getByTestId('replay-exit')
    await expect(banner).toBeInViewport({ ratio: 1 })
    await expect(exit).toBeInViewport({ ratio: 1 })
    await expect(window.getByTestId('replay-play')).toBeInViewport({ ratio: 1 })
    const label = await banner.textContent()
    const clipped = await banner.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    const overlap = await window.evaluate(() => {
      const rects = Array.from(
        document.querySelectorAll('[data-testid="replay-bar"] button, [data-testid="replay-time"]')
      )
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0)
      for (let i = 0; i < rects.length; i++)
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!
          const b = rects[j]!
          if (
            a.left < b.right - 1 &&
            b.left < a.right - 1 &&
            a.top < b.bottom - 1 &&
            b.top < a.bottom - 1
          )
            return true
        }
      return false
    })
    console.log(`BAR ${w}x${h} label="${label}" clipped=${clipped} overlap=${overlap}`)
    expect(label).toMatch(/^Live: approval/)
    if (w <= 496) expect(label).toBe('Live: approval')
    expect(clipped).toBe(false)
    expect(overlap).toBe(false)
    await shot(window, `j5-bar-${w}x${h}`)
  }
  console.log(
    'CHECK J5-bar PASS banner + Back to live + play in view, no clipping/overlap at 4 sizes'
  )
  await resize(window, 1100, 700)

  // Banner click → live with the waiting agent.
  await window.getByTestId('replay-live-banner').click()
  await expectLive(window)
  expect(await sessionsDrawn(window)).toEqual([LIVE])
  await expect
    .poll(async () =>
      (await scene(window)).characters.some((c) => c.sessionId === LIVE && c.raisedHand)
    )
    .toBe(true)
  await expect(window.getByTestId('waiting-chip')).toHaveText('1 waiting')
  await shot(window, 'j3-back-live-waiting')
  console.log('CHECK J3-back-live PASS live office, waiting agent raises hand, "1 waiting" chip')

  for (const [w, h] of [
    [1100, 700],
    [800, 500],
    [496, 320],
    [480, 320]
  ] as const) {
    await resize(window, w, h)
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(w)
    await openDrawer(window)
    const history = window.getByTestId('history')
    await history.scrollIntoViewIfNeeded()
    const row = window.getByTestId('history-row').filter({ hasText: 'journey-project' })
    await row.scrollIntoViewIfNeeded()
    await expect(row).toBeInViewport()
    const fits = await window
      .locator('.drawer')
      .evaluate(
        (el) =>
          el.getBoundingClientRect().bottom <= innerHeight + 1 &&
          el.getBoundingClientRect().right <= innerWidth + 1
      )
    const rowClipped = await row
      .locator('.history-row-open')
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    console.log(`DRAWER ${w}x${h} fits=${fits} rowClipped=${rowClipped}`)
    expect(fits).toBe(true)
    await shot(window, `j5-drawer-${w}x${h}`)
  }
  // Replay from the smallest window works too.
  await window
    .getByTestId('history-row')
    .filter({ hasText: 'journey-project' })
    .getByRole('button')
    .click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  await shot(window, 'j5-replay-480x320')
  await window.keyboard.press('Escape')
  await expectLive(window)
  await resize(window, 1100, 700)
  console.log(
    'CHECK J5-drawer PASS drawer fits, History row reachable at 4 sizes; Esc exits replay'
  )

  // ---- J6: console.
  const mainProblems = mainLogProblems(launched.userDataDir)
  console.log('CONSOLE_ERRORS=' + JSON.stringify(consoleSeen))
  console.log('MAIN_LOG_WARN_ERROR=' + JSON.stringify(mainProblems))
  expect(consoleSeen).toEqual([])
})

test('replay journey J4: Record Sessions off / on in History; Delete All Recordings… empties it', async () => {
  test.setTimeout(120_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' },
    prefs: NO_BREAKS
  })
  launchedApps.push(launched)
  const { app } = launched
  const window = await app.firstWindow()
  const consoleSeen = watchConsole(window)
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const session = async (id: string, project: string): Promise<void> => {
    const base = { session_id: id, cwd: `/tmp/${project}` }
    for (const name of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'])
      expect((await postEvent(launched.port, token, hookEvent(name, base))).status).toBe(202)
  }
  const rows = window.getByTestId('history-row')
  // History lists on open (and refreshes on delete / Record Sessions toggle), not on every new
  // session (US-002 AC1), so the user closes and reopens the drawer to see a newer session.
  const projectsListed = async (): Promise<string[]> => {
    const toggle = window.getByRole('button', { name: 'Toggle panels' })
    if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click()
    await openDrawer(window)
    return (await rows.locator('.history-project').allTextContents()).sort()
  }

  // Empty state first.
  await openDrawer(window)
  await expect(window.getByTestId('history-empty')).toContainText('No recorded sessions yet')
  await shot(window, 'j4-empty-start')
  await session('j4-one', 'first-project')
  await expect.poll(projectsListed).toEqual(['first-project'])
  expect(await menuChecked(app, 'record-sessions')).toBe(true)

  // Off from View › Record Sessions: the open History shows the note; new sessions not listed.
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  expect(await menuChecked(app, 'record-sessions')).toBe(false)
  const note = window.locator('.history-note')
  await expect(note).toContainText('Recording is off')
  await session('j4-two', 'unrecorded-project')
  await window.waitForTimeout(1_000)
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await openDrawer(window)
  expect(await projectsListed()).toEqual(['first-project'])
  await shot(window, 'j4-recording-off')
  console.log(
    'CHECK J4-off PASS note "' + (await note.textContent()) + '"; session while off not listed'
  )

  // Back on: note gone, new sessions recorded, nothing backfilled.
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect(note).toHaveCount(0)
  await session('j4-three', 'third-project')
  await expect.poll(projectsListed).toEqual(['first-project', 'third-project'])
  await shot(window, 'j4-recording-on')
  console.log('CHECK J4-on PASS note gone; new session listed; no backfill')

  // Delete All Recordings… from the View menu (confirm stood in by the test override).
  expect(await clickMenu(app, 'delete-recordings')).toBe(true)
  await expect(window.getByTestId('history-empty')).toBeVisible()
  await expect(rows).toHaveCount(0)
  const notice = await window
    .locator('[data-testid="history-message"], [data-testid="replay-notice"]')
    .allTextContents()
  console.log('DELETE_NOTICE=' + JSON.stringify(notice))
  await shot(window, 'j4-deleted-menu')
  const left = existsSync(join(launched.userDataDir, 'recordings'))
    ? readdirSync(join(launched.userDataDir, 'recordings'))
    : []
  console.log('STORE_AFTER_DELETE=' + JSON.stringify(left))
  expect(left.filter((f) => f.endsWith('.ndjson'))).toEqual([])
  console.log('CHECK J4-delete-menu PASS History empty state; store has no day files')

  // Delete All Recordings… again while a replay runs → live + notice.
  await session('j4-four', 'fourth-project')
  await expect.poll(projectsListed).toEqual(['fourth-project'])
  await expect(window.getByTestId('history-delete')).toBeEnabled()
  await rows.first().getByRole('button').click()
  await expect(window.getByTestId('replay-bar')).toBeVisible()
  expect(await clickMenu(app, 'delete-recordings')).toBe(true)
  await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(window.getByTestId('replay-notice')).toContainText('recordings were deleted')
  await shot(window, 'j4-deleted-during-replay')
  console.log('NOTICE=' + (await window.getByTestId('replay-notice').textContent()))
  await openDrawer(window)
  await expect(window.getByTestId('history-empty')).toBeVisible()
  console.log('CHECK J4-delete-during-replay PASS exits to live with notice; History empty')

  console.log('CONSOLE_ERRORS=' + JSON.stringify(consoleSeen))
  console.log('MAIN_LOG_WARN_ERROR=' + JSON.stringify(mainLogProblems(launched.userDataDir)))
  expect(consoleSeen).toEqual([])
})
