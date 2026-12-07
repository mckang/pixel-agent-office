// QA EPIC (glanceability integration): cross-story journeys in the built app, isolated userData.
// Each journey chains several stories in ONE app so state handed between them is exercised:
//   J1 approval wait → office cue (US-001) + `N waiting` chip + tray count / attention icon
//      (US-003) + recorded notification while the window is hidden (US-004) → notification click
//      → window shown, session selected, detail panel (US-005) + highlighted row (US-006) →
//      denial cleared by idle_prompt / UserPromptSubmit (US-002) → every surface clears at once.
//      Waiting counts are compared across renderer chip, Sessions counts, scene markers and tray
//      title at every step.
//   J2 Hide targets (US-008) toggled from the tray with a selected waiting session: office canvas
//      text, detail panel, drawer, tray and notification bodies; persists over a relaunch.
//   J3 Compact + always on top (US-007) from menu / tray, with a waiting session; relaunch
//      restores both and the cue still shows; leaving compact restores the normal bounds.
//   J4 Close → hidden in the tray → events keep flowing (tray, notification) → Show (US-003/004).
//   J5 Hook-silence marker (US-009) next to quiet sessions (US-002 AC4): both cues coexist and
//      the marker is not a session cue.
// Notifications are read through the main test-hook recorder (no macOS banner); the real banner,
// template icon rendering and real keypresses are manual checks (see the integration report).
import { rmSync } from 'node:fs'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { TrayProbe } from '../src/main/trayView'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  curlSocketPost,
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  postEvent,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

interface Shown {
  title: string
  body: string
}
type Body = Record<string, unknown>

const MIN = 60_000
// Short so a bubble never truncates it (bubbles cap their text with an ellipsis).
const SECRET = 'qz7.md'
const apps: LaunchedApp[] = []
const dirs: string[] = []
const errors: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    await Promise.race([
      launched.app.close().catch(() => undefined),
      new Promise((done) => setTimeout(done, 10_000))
    ])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  const seen = errors.splice(0)
  expect(seen).toEqual([])
})

async function start(userDataDir = makeUserDataDir()): Promise<{
  launched: LaunchedApp
  app: ElectronApplication
  window: Page
  send: (body: Body) => Promise<void>
  sendSocket: (body: Body) => Promise<void>
}> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  const token = readToken(userDataDir)
  const send = async (body: Body): Promise<void> => {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  const sendSocket = async (body: Body): Promise<void> => {
    expect(await curlSocketPost(socketPathOf(userDataDir), token, JSON.stringify(body))).toBe(202)
  }
  return { launched, app: launched.app, window, send, sendSocket }
}

/** Shaped like the real Claude Code captures (event-ingest US-008). */
const ev = (name: string, sessionId: string, extra: Body = {}): Body => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  permission_mode: 'default',
  ...extra
})
const pre = (sessionId: string, tool: string, id: string): Body =>
  ev('PreToolUse', sessionId, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: `cat ${SECRET}`, file_path: `/Users/dev/${SECRET}` }
  })
const permission = (sessionId: string, tool = 'Bash'): Body =>
  ev('Notification', sessionId, {
    notification_type: 'permission_prompt',
    message: `Claude needs your permission to use ${tool}`
  })
const idlePrompt = (sessionId: string): Body =>
  ev('Notification', sessionId, {
    notification_type: 'idle_prompt',
    message: 'Claude is waiting for your input'
  })

const hooks = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate(
    (_electron, [name, value]) => {
      const h = (globalThis as unknown as { __pixelOfficeTest: Record<string, (v?: unknown) => T> })
        .__pixelOfficeTest
      return h[name as string]!(value)
    },
    [fn, arg] as const
  )
const tray = (app: ElectronApplication): Promise<TrayProbe | undefined> => hooks(app, 'tray')
const shown = (app: ElectronApplication): Promise<Shown[]> => hooks(app, 'notifications')
const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  hooks(app, 'clickTrayItem', label)
const clickNotification = (app: ElectronApplication, i: number): Promise<boolean> =>
  hooks(app, 'clickNotification', i)

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}
async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.getByTestId('office-canvas').evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}
function windowInfo(
  app: ElectronApplication
): Promise<{ count: number; visible: boolean; onTop: boolean; focused: boolean }> {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows()
    const w = all[0]
    return {
      count: all.length,
      visible: w?.isVisible() ?? false,
      onTop: w?.isAlwaysOnTop() ?? false,
      focused: w?.isFocused() ?? false
    }
  })
}
const hideWindow = (app: ElectronApplication): Promise<void> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
const showWindow = (app: ElectronApplication): Promise<void> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show())

const sessionsPanel = (window: Page): ReturnType<Page['getByRole']> =>
  window.getByRole('region', { name: 'Sessions' })
const row = (window: Page, id: string): ReturnType<Page['locator']> =>
  sessionsPanel(window).locator(`.session[data-session-id="${id}"]`)

/**
 * Every surface's idea of "how many sessions wait for approval" (renderer chip, Sessions header
 * counts, sessions with a marker in the office, tray title, tray waiting items). The drawer must
 * be open for the Sessions counts; `null` there means the drawer is closed.
 */
async function waitingEverywhere(
  app: ElectronApplication,
  window: Page
): Promise<{
  chip: number
  sessionsHeader: number | null
  officeMarkers: number
  trayTitle: number
  trayItems: number
  trayIcon: string
}> {
  const chipCount = await window.getByTestId('waiting-chip').count()
  const chipText = chipCount ? await window.getByTestId('waiting-chip').innerText() : ''
  const counts = window.getByTestId('sessions-counts')
  let sessionsHeader: number | null = null
  if (await counts.isVisible().catch(() => false)) {
    const m = /(\d+) needs? approval/.exec(await counts.innerText())
    sessionsHeader = m ? Number(m[1]) : 0
  }
  const s = await scene(window)
  const officeMarkers = new Set(
    s.characters.filter((c) => c.attention === 'waiting').map((c) => c.sessionId)
  ).size
  return {
    chip: chipText ? Number(/^(\d+) waiting$/.exec(chipText)?.[1] ?? NaN) : 0,
    sessionsHeader,
    officeMarkers,
    ...(await trayWaiting(app))
  }
}

/** The tray's waiting count: title, waiting items and icon. */
async function trayWaiting(
  app: ElectronApplication
): Promise<{ trayTitle: number; trayItems: number; trayIcon: string }> {
  const t = await tray(app)
  const trayItems = (t?.labels ?? []).filter((l) => / · (\d+:\d\d|\d+m|\d+h)/.test(l)).length
  return { trayTitle: t?.title ? Number(t.title) : 0, trayItems, trayIcon: t?.icon ?? '' }
}

async function expectWaiting(
  app: ElectronApplication,
  window: Page,
  n: number,
  drawerOpen: boolean
): Promise<void> {
  await expect
    .poll(() => waitingEverywhere(app, window), { timeout: 5_000 })
    .toEqual({
      chip: n,
      sessionsHeader: drawerOpen ? n : null,
      officeMarkers: n,
      trayTitle: n,
      trayItems: n,
      trayIcon: n > 0 ? 'attention' : 'normal'
    })
}

/** The tray's waiting count (main-side only: valid while the window is hidden). */
async function expectTrayWaiting(app: ElectronApplication, n: number): Promise<void> {
  await expect
    .poll(() => trayWaiting(app))
    .toEqual({ trayTitle: n, trayItems: n, trayIcon: n > 0 ? 'attention' : 'normal' })
}

// ---- J1 ------------------------------------------------------------------------------------------

test('QA EPIC J1: wait → cue + chip + tray + notification (hidden) → click → selected panel + row → denials clear everything consistently', async () => {
  test.setTimeout(150_000)
  const { app, window, send } = await start()
  await send(ev('SessionStart', 'gamma'))
  await send(ev('UserPromptSubmit', 'gamma', { prompt: 'go' }))
  await expectWaiting(app, window, 0, false)

  // The user switches away: window hidden (a hidden window is never focused).
  await hideWindow(app)
  expect((await windowInfo(app)).visible).toBe(false)

  // alpha (Bash) and then beta (Edit) start approval waits.
  await send(ev('UserPromptSubmit', 'alpha', { prompt: 'deploy' }))
  await send(pre('alpha', 'Bash', 'tu-a1'))
  await send(permission('alpha', 'Bash'))
  await expect.poll(() => shown(app)).toEqual([{ title: 'Approval needed', body: 'alpha — Bash' }])
  await send(ev('UserPromptSubmit', 'beta', { prompt: 'refactor' }))
  await send(pre('beta', 'Edit', 'tu-b1'))
  await send(permission('beta', 'Edit'))
  await expect
    .poll(() => shown(app))
    .toEqual([
      { title: 'Approval needed', body: 'alpha — Bash' },
      { title: 'Approval needed', body: 'beta — Edit' }
    ])
  // Main sends no state to a hidden window (office-life ADR-006): the tray follows; the office
  // catches up when the notification click shows the window (checked below).
  await expectTrayWaiting(app, 2)
  const t = (await tray(app))!
  expect(t.image.template).toBe(true)
  expect(t.labels.filter((l) => / · /.test(l)).map((l) => l.split(' · ')[0])).toEqual([
    'alpha',
    'beta'
  ])
  expect(t.labels).toContain('1 active')
  expect(JSON.stringify(t)).not.toContain(SECRET)

  // Click beta's notification: window shown, beta selected, detail panel shows the wait.
  expect(await clickNotification(app, 1)).toBe(true)
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(true)
  const detail = window.getByTestId('detail-panel')
  await expect(detail).toHaveAttribute('data-session-id', 'beta')
  await expect(detail).toHaveAttribute('data-agent-id', 'main')
  await expect(detail.locator('[data-field="approval"]')).toHaveText(/^needs approval · 0:\d\d$/)
  await expect(detail.locator('[data-field="approval"]')).toHaveClass(/detail-blocked/)
  // Office: markers exactly on alpha and beta's main characters.
  await waitSettled(window)
  await expect
    .poll(async () =>
      Object.fromEntries((await scene(window)).characters.map((c) => [c.key, c.attention]))
    )
    .toEqual({ 'gamma/main': null, 'alpha/main': 'waiting', 'beta/main': 'waiting' })
  // Drawer: oldest wait first, beta row highlighted, counts agree everywhere.
  await openDrawer(window)
  await expect(sessionsPanel(window).locator('.session')).toHaveCount(3)
  await expect
    .poll(() =>
      sessionsPanel(window)
        .locator('.session')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')))
    )
    .toEqual(['alpha', 'beta', 'gamma'])
  await expect(row(window, 'beta')).toHaveClass(/\bsession-selected\b/)
  await expect(sessionsPanel(window).locator('.session-selected')).toHaveCount(1)
  await expectWaiting(app, window, 2, true)

  // Tray waiting item for alpha: selection moves, the row highlight follows, no approval action.
  const alphaLabel = (await tray(app))!.labels.find((l) => l.startsWith('alpha · '))!
  expect(await clickTray(app, alphaLabel)).toBe(true)
  await expect(row(window, 'alpha')).toHaveClass(/\bsession-selected\b/)
  await expect(row(window, 'beta')).not.toHaveClass(/\bsession-selected\b/)
  await window.keyboard.press('Escape') // close the drawer
  await expect(detail).toHaveAttribute('data-session-id', 'alpha')
  await expectWaiting(app, window, 2, false)

  // alpha denied (Esc sends nothing); Claude later reports idle_prompt → the wait is over.
  await send(idlePrompt('alpha'))
  await expectWaiting(app, window, 1, false)
  await expect(detail.locator('[data-field="approval"]')).not.toHaveClass(/detail-blocked/)
  expect((await tray(app))!.labels.some((l) => l.startsWith('alpha · '))).toBe(false)

  // beta denied, the user types a new prompt → wait cleared AND the denied Edit stops (m11).
  await send(ev('UserPromptSubmit', 'beta', { prompt: 'no, do it differently' }))
  await expectWaiting(app, window, 0, false)
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.key === 'beta/main')?.action)
    .toBe('idle')
  await expect(window.getByTestId('waiting-chip')).toHaveCount(0)
  await openDrawer(window)
  await expectWaiting(app, window, 0, true)
  expect((await tray(app))!.labels).toContain('3 active')
  await window.keyboard.press('Escape')

  // Nothing extra was notified by the clears; a repeat wait inside the 60 s cooldown is silent,
  // but the tray and office still flag it (cooldown only mutes the banner). Hidden: tray only;
  // the office catches up on show (ADR-006).
  await hideWindow(app)
  await send(pre('alpha', 'Bash', 'tu-a2'))
  await send(permission('alpha', 'Bash'))
  await expectTrayWaiting(app, 1)
  await new Promise((done) => setTimeout(done, 800))
  expect(await shown(app)).toHaveLength(2)
  await showWindow(app)
  await expectWaiting(app, window, 1, false)
  // The approved call finishing clears it too.
  await send(ev('PostToolUse', 'alpha', { tool_name: 'Bash', tool_use_id: 'tu-a2' }))
  await expectWaiting(app, window, 0, false)
})

// ---- J2 ------------------------------------------------------------------------------------------

async function visibleTexts(window: Page): Promise<string> {
  return window.evaluate(() => {
    const parts: string[] = [document.body.innerText]
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const a of Array.from(el.attributes)) parts.push(a.value)
    }
    return parts.join('\n')
  })
}

/** Records canvas text calls from now on (fillText / strokeText) into `window.__qaCanvasText`. */
async function recordCanvasText(window: Page): Promise<void> {
  await window.evaluate(() => {
    const w = window as unknown as { __qaCanvasText: string[]; __qaHooked?: boolean }
    w.__qaCanvasText = []
    if (w.__qaHooked) return
    w.__qaHooked = true
    for (const name of ['fillText', 'strokeText'] as const) {
      const proto = CanvasRenderingContext2D.prototype as unknown as Record<
        string,
        (...a: unknown[]) => unknown
      >
      const orig = proto[name]!
      proto[name] = function (this: unknown, text: unknown, ...rest: unknown[]) {
        w.__qaCanvasText.push(String(text))
        return orig.call(this, text, ...rest)
      }
    }
  })
}
const canvasText = (window: Page): Promise<string[]> =>
  window.evaluate(() => (window as unknown as { __qaCanvasText: string[] }).__qaCanvasText)

test('QA EPIC J2: Hide targets from the tray covers office, detail panel, drawer, tray and notifications; survives a relaunch', async () => {
  test.setTimeout(150_000)
  const userDataDir = makeUserDataDir()
  const first = await start(userDataDir)
  const { app, window, send } = first
  // Targets visible by default (shown): a working session and a waiting one.
  await send(ev('UserPromptSubmit', 'work', { prompt: 'go' }))
  await send(pre('work', 'Read', 'tu-w1'))
  await hideWindow(app)
  await send(ev('UserPromptSubmit', 'wait', { prompt: 'go' }))
  await send(pre('wait', 'Edit', 'tu-x1'))
  await send(permission('wait', 'Edit'))
  await expect.poll(() => shown(app)).toEqual([{ title: 'Approval needed', body: 'wait — Edit' }])
  expect(await clickNotification(app, 0)).toBe(true)
  const detail = window.getByTestId('detail-panel')
  await expect(detail).toHaveAttribute('data-session-id', 'wait')
  await expect(detail.locator('[data-field="current"]')).toContainText(SECRET)

  // Positive control: with targets shown, the office canvas does paint the target.
  await recordCanvasText(window)
  await send(pre('work', 'Read', 'tu-w1b'))
  await expect
    .poll(async () => (await canvasText(window)).some((t) => t.includes(SECRET)))
    .toBe(true)

  // Toggle from the tray.
  expect(await clickTray(app, 'Hide targets')).toBe(true)
  await expect
    .poll(async () => (await tray(app))!.items.find((i) => i.label === 'Hide targets')?.checked)
    .toBe(true)
  await expect(detail.locator('[data-field="current"]')).toContainText('hidden')
  await recordCanvasText(window)
  await send(pre('work', 'Read', 'tu-w2'))
  await openDrawer(window)
  await expect(window.getByRole('checkbox', { name: /hide targets/i })).toBeChecked()
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await new Promise((done) => setTimeout(done, 1_500))
  expect((await canvasText(window)).filter((t) => t.includes(SECRET))).toEqual([])
  expect((await canvasText(window)).length).toBeGreaterThan(0)
  await openDrawer(window)
  expect(await visibleTexts(window)).not.toContain(SECRET)
  expect(JSON.stringify(await tray(app))).not.toContain(SECRET)
  expect(JSON.stringify(await shown(app))).not.toContain(SECRET)

  // Relaunch on the same profile: still hidden from the first paint.
  await first.launched.app.close()
  apps.splice(apps.indexOf(first.launched), 1)
  const second = await start(userDataDir)
  await second.send(ev('UserPromptSubmit', 'again', { prompt: 'go' }))
  await second.send(pre('again', 'Edit', 'tu-g1'))
  await expect(second.window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '1')
  await recordCanvasText(second.window)
  await second.send(pre('again', 'Read', 'tu-g2'))
  await new Promise((done) => setTimeout(done, 1_500))
  expect((await canvasText(second.window)).filter((t) => t.includes(SECRET))).toEqual([])
  await openDrawer(second.window)
  await expect(second.window.getByRole('checkbox', { name: /hide targets/i })).toBeChecked()
  expect(await visibleTexts(second.window)).not.toContain(SECRET)
  expect((await tray(second.app))!.items.find((i) => i.label === 'Hide targets')?.checked).toBe(
    true
  )
})

// ---- J3 ------------------------------------------------------------------------------------------

test('QA EPIC J3: compact (menu) + always on top (tray) with a waiting session survive a relaunch; leaving compact restores bounds', async () => {
  test.setTimeout(150_000)
  const userDataDir = makeUserDataDir()
  const first = await start(userDataDir)
  const normal = await first.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getContentBounds()
  )
  await first.send(pre('cw', 'Bash', 'tu-c1'))
  await first.send(permission('cw'))
  await expectWaiting(first.app, first.window, 1, false)

  await first.app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()!.getMenuItemById('compact-window')!.click()
  })
  expect(await clickTray(first.app, 'Always on top')).toBe(true)
  await expect.poll(async () => (await windowInfo(first.app)).onTop).toBe(true)
  await expect
    .poll(() =>
      first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isResizable())
    )
    .toBe(false)
  const compact = await first.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getContentBounds()
  )
  expect(compact.width).toBeLessThan(normal.width)
  // Top-right anchored.
  expect(compact.x + compact.width).toBe(normal.x + normal.width)
  expect(compact.y).toBe(normal.y)
  await expectWaiting(first.app, first.window, 1, false)
  await expect(first.window.getByTestId('waiting-chip')).toBeVisible()

  await first.launched.app.close()
  apps.splice(apps.indexOf(first.launched), 1)
  const second = await start(userDataDir)
  await expect.poll(async () => (await windowInfo(second.app)).onTop).toBe(true)
  await expect
    .poll(() =>
      second.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.getContentBounds()
      )
    )
    .toEqual(compact)
  const t = (await tray(second.app))!
  expect(t.items.find((i) => i.label === 'Compact window')?.checked).toBe(true)
  expect(t.items.find((i) => i.label === 'Always on top')?.checked).toBe(true)
  const menuState = await second.app.evaluate(({ Menu }) => ({
    compact: Menu.getApplicationMenu()!.getMenuItemById('compact-window')!.checked,
    onTop: Menu.getApplicationMenu()!.getMenuItemById('always-on-top')!.checked
  }))
  expect(menuState).toEqual({ compact: true, onTop: true })
  // A new wait in compact: cue, chip and tray agree.
  await second.send(pre('cw2', 'Bash', 'tu-c2'))
  await second.send(permission('cw2'))
  await expectWaiting(second.app, second.window, 1, false)

  // Leave compact from the tray: back to the pre-compact bounds (from the previous run).
  expect(await clickTray(second.app, 'Compact window')).toBe(true)
  await expect
    .poll(() =>
      second.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.getContentBounds()
      )
    )
    .toEqual(normal)
  expect((await windowInfo(second.app)).onTop).toBe(true)
})

// ---- J4 ------------------------------------------------------------------------------------------

test('QA EPIC J4: close hides to the tray; socket events keep flowing (state, tray, notification); Show brings the live office back', async () => {
  test.setTimeout(120_000)
  const { app, window, sendSocket } = await start()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(async () => windowInfo(app)).toMatchObject({ count: 1, visible: false })

  await sendSocket(ev('SessionStart', 'hidden-s'))
  await sendSocket(pre('hidden-s', 'Bash', 'tu-h1'))
  await sendSocket(permission('hidden-s'))
  await expect.poll(async () => (await tray(app))?.title).toBe('1')
  await expect
    .poll(() => shown(app))
    .toEqual([{ title: 'Approval needed', body: 'hidden-s — Bash' }])

  expect(await clickTray(app, 'Show Pixel Office')).toBe(true)
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(true)
  // Same page, live: no selection forced by Show, the office and chip have the hidden-time wait.
  await expect(window.getByTestId('detail-panel')).toHaveCount(0)
  await expectWaiting(app, window, 1, false)
  const sessions = await window.evaluate(async () =>
    Object.keys(
      (await (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getState()).sessions
    )
  )
  expect(sessions).toEqual(['hidden-s'])
  // Ending while visible clears every surface.
  await sendSocket(ev('SessionEnd', 'hidden-s', { reason: 'exit' }))
  await expectWaiting(app, window, 0, false)
  expect(app.process().exitCode).toBeNull()
})

// ---- J5 ------------------------------------------------------------------------------------------

test('QA EPIC J5: quiet sessions and the hook-silence marker coexist; the marker is a status-bar note, not a session cue', async () => {
  test.setTimeout(120_000)
  const { app, window, sendSocket } = await start()
  await sendSocket(ev('SessionStart', 'q1'))
  await sendSocket(ev('UserPromptSubmit', 'q2', { prompt: 'go' }))
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '2')
  // Hooks not installed: quiet dims, no marker.
  await setClockOffset(window, 16 * MIN)
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.attention))
    .toEqual(['quiet', 'quiet'])
  await new Promise((done) => setTimeout(done, 1_000))
  await expect(window.getByTestId('hook-silence')).toHaveCount(0)
  // Install hooks (isolated settings file): marker appears next to the quiet cue.
  await openDrawer(window)
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  const dialog = window.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await expect(window.getByTestId('hook-silence')).toHaveText(/^no hook events for 1[67]m$/)
  await expect(window.getByTestId('hooks-silence')).toHaveText(/^no hook events for 1[67]m$/)
  await expect(row(window, 'q1').locator('.session-attention')).toHaveText(/^quiet 1[67]m$/)
  // Not counted as waiting anywhere.
  await expectWaiting(app, window, 0, true)
  // Back to the real clock: neither cue.
  await setClockOffset(window, 0)
  await expect(window.getByTestId('hook-silence')).toHaveCount(0)
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.attention))
    .toEqual([null, null])
})
