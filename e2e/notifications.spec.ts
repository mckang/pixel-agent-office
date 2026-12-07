// glanceability US-004: macOS notifications for approval waits. With the main test hooks on
// (`globalThis.__pixelOfficeTest`, same gate as the scene probe — every E2E launch), the app
// records notifications instead of handing them to macOS: the tests read and click them through
// `notifications()` / `clickNotification(i)`, need no notification permission and put nothing
// on the screen. The Electron `Notification` path itself is unit-tested with a mock
// (tests/unit/notifyView.preload.test.ts). Window focus is real (a hidden window is not focused)
// except where `overrideFocus` pins it, because a test cannot rely on owning the OS focus.
import { rmSync } from 'node:fs'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { TrayProbe } from '../src/main/trayView'
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from '../src/renderer/engine/characters'
import { MARKER_HEIGHT, markerPosition } from '../src/renderer/engine/cues'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { panelSideFor } from '../src/renderer/ui/panelSide'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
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

interface Hooks {
  tray: () => TrayProbe | undefined
  clickTrayItem: (label: string) => boolean
  notifications: () => Shown[]
  clickNotification: (index: number) => boolean
  overrideFocus: (focused: boolean | null) => void
}

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    await Promise.race([
      launched.app.close().catch(() => undefined),
      new Promise((done) => setTimeout(done, 10_000))
    ])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(): Promise<{ app: ElectronApplication; window: Page; send: Send }> {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  const token = readToken(userDataDir)
  const send: Send = async (body) => {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  return { app: launched.app, window, send }
}

type Body = Record<string, unknown>
type Send = (body: Body) => Promise<void>

const ev = (name: string, sessionId: string, extra: Body = {}): Body => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  ...extra
})
const tool = (sessionId: string, name: string, id: string, extra: Body = {}): Body =>
  ev('PreToolUse', sessionId, {
    tool_name: name,
    tool_use_id: id,
    tool_input: { command: 'cat SECRET-TARGET-FILE', file_path: '/secret/SECRET-PATH' },
    ...extra
  })
const permission = (sessionId: string, extra: Body = {}): Body =>
  ev('Notification', sessionId, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash',
    ...extra
  })

async function startWait(send: Send, sessionId: string, toolName = 'Bash'): Promise<void> {
  await send(tool(sessionId, toolName, `tu-${sessionId}-${Date.now()}`))
  await send(permission(sessionId))
}

const shown = (app: ElectronApplication): Promise<Shown[]> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.notifications()
  )
const clickNotification = (app: ElectronApplication, index: number): Promise<boolean> =>
  app.evaluate(
    (_electron, i) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.clickNotification(
        i
      ),
    index
  )
const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  app.evaluate(
    (_electron, l) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.clickTrayItem(l),
    label
  )
const overrideFocus = (app: ElectronApplication, focused: boolean | null): Promise<void> =>
  app.evaluate(
    (_electron, f) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.overrideFocus(f),
    focused
  )
const trayProbe = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.tray()
  )

function hideWindow(app: ElectronApplication): Promise<void> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
}

function windowState(app: ElectronApplication): Promise<{ visible: boolean; count: number }> {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows()
    return { visible: all[0]?.isVisible() ?? false, count: all.length }
  })
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

test('AC1/AC2: one notification per new wait (title, sanitized body, no targets); open waits and the 60 s cooldown add none', async () => {
  const { app, send } = await start()
  await hideWindow(app)
  expect(await shown(app)).toEqual([])

  await startWait(send, 'alpha')
  await expect.poll(() => shown(app)).toEqual([{ title: 'Approval needed', body: 'alpha — Bash' }])

  // Still open: more events (a subagent working, a second prompt merging in) never re-notify.
  await send(ev('SubagentStart', 'alpha', { agent_id: 'sub-1', agent_type: 'helper' }))
  await send(tool('alpha', 'Read', 'tu-r1', { agent_id: 'sub-1', agent_type: 'helper' }))
  await send(permission('alpha'))
  await send(ev('SubagentStop', 'alpha', { agent_id: 'sub-1', agent_type: 'helper' }))
  await pause(1_000)
  expect(await shown(app)).toHaveLength(1)

  // AC2: the wait ends and the session waits again within 60 s → no new notification.
  await send(ev('Stop', 'alpha'))
  await startWait(send, 'alpha', 'Edit')
  await pause(1_000)
  expect(await shown(app)).toHaveLength(1)

  // Another session is not held back by alpha's cooldown; hostile project names are sanitized.
  const hostile = { cwd: '/Users/dev/work/be\u202eta\u0007\u200b x' }
  await send(tool('beta', 'mcp__github__create_issue', 'tu-b1', hostile))
  await send(permission('beta', hostile))
  await expect.poll(async () => (await shown(app)).length).toBe(2)
  const list = await shown(app)
  expect(list[1]).toEqual({ title: 'Approval needed', body: 'beta x — mcp__github__create_issue' })
  const text = JSON.stringify(list)
  expect(text).not.toMatch(/SECRET|cat |\/secret|tu-|sub-1/)
  for (const hidden of ['\u202e', '\u0007', '\u200b']) expect(text).not.toContain(hidden)
})

test('AC4: clicking a notification shows the hidden window and selects that session (wait untouched)', async () => {
  const { app, window, send } = await start()
  await hideWindow(app)
  await startWait(send, 'gamma')
  await startWait(send, 'delta')
  await expect
    .poll(async () => (await shown(app)).map((n) => n.body))
    .toEqual(['gamma — Bash', 'delta — Bash'])
  expect((await windowState(app)).visible).toBe(false)

  expect(await clickNotification(app, 1)).toBe(true)
  await expect.poll(async () => (await windowState(app)).visible).toBe(true)
  const panel = window.getByTestId('detail-panel')
  await expect(panel).toHaveAttribute('data-session-id', 'delta')
  await expect(panel.locator('[data-field="approval"]')).toContainText('needs approval')
  // Nothing was done to the approvals: both still wait.
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('2')

  expect(await clickNotification(app, 0)).toBe(true)
  await expect(panel).toHaveAttribute('data-session-id', 'gamma')
  expect(await clickNotification(app, 2)).toBe(false)
  expect((await windowState(app)).count).toBe(1)
})

test('AC3: mute from the detail panel holds until the session ends; the mute flag reaches the tray', async () => {
  const { app, window, send } = await start()
  // Pinned unfocused so the panel can be used while the window is visible.
  await overrideFocus(app, false)
  await send(ev('UserPromptSubmit', 'delta'))
  await send(tool('delta', 'Read', 'tu-d1'))

  const list = window.getByRole('list', { name: 'Office characters' })
  const button = list.getByRole('button', { name: 'main agent, delta' })
  await expect(button).toHaveCount(1)
  await button.focus()
  await window.keyboard.press('Enter')
  const panel = window.getByTestId('detail-panel')
  await expect(panel).toHaveAttribute('data-session-id', 'delta')
  const mute = panel.locator('[data-field="mute"]')
  await expect(mute).toHaveText('Mute notifications')
  await expect(mute).toHaveAttribute('aria-pressed', 'false')
  await mute.click()
  await expect(mute).toHaveText('Unmute notifications')
  await expect(mute).toHaveAttribute('aria-pressed', 'true')

  // Muted: a new wait is not notified (window visible but unfocused, notifications on).
  await send(permission('delta'))
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('1')
  const muteMenu = (await trayProbe(app))!.items.find((i) => i.label === 'Mute notifications')
  expect(muteMenu?.submenu).toEqual([{ label: 'delta', enabled: true, checked: true }])
  await pause(800)
  expect(await shown(app)).toEqual([])

  // Unmute, then mute again from the panel: the button follows main's state.
  await mute.click()
  await expect(mute).toHaveAttribute('aria-pressed', 'false')
  await mute.click()
  await expect(mute).toHaveAttribute('aria-pressed', 'true')
  await send(ev('Stop', 'delta'))
  await startWait(send, 'delta')
  await pause(800)
  expect(await shown(app)).toEqual([])

  // SessionEnd clears the mute: the same session id waiting again notifies.
  await send(ev('SessionEnd', 'delta'))
  await expect(panel).toHaveAttribute('data-status', 'ended')
  await expect(mute).toHaveCount(0)
  await startWait(send, 'delta')
  await expect.poll(() => shown(app)).toEqual([{ title: 'Approval needed', body: 'delta — Bash' }])
})

test('AC3/AC5: tray mute per waiting session, global switch, focused window → no notification', async () => {
  const { app, send } = await start()
  await hideWindow(app)

  // AC5: focused → nothing (and no cooldown is started by it).
  await overrideFocus(app, true)
  await startWait(send, 'eps')
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('1')
  await pause(800)
  expect(await shown(app)).toEqual([])

  // Tray: the waiting session is listed under "Mute notifications" by project name only.
  let menu = (await trayProbe(app))!.items.find((i) => i.label === 'Mute notifications')
  expect(menu?.submenu).toEqual([{ label: 'eps', enabled: true, checked: false }])
  expect(await clickTray(app, 'eps')).toBe(true)
  await expect
    .poll(async () => {
      const probe = await trayProbe(app)
      return probe?.items.find((i) => i.label === 'Mute notifications')?.submenu?.[0]?.checked
    })
    .toBe(true)

  await overrideFocus(app, null) // real focus: the window is hidden, so not focused
  await send(ev('Stop', 'eps'))
  await startWait(send, 'eps')
  await pause(800)
  expect(await shown(app)).toEqual([])

  // Unmute from the tray → the next new wait notifies.
  expect(await clickTray(app, 'eps')).toBe(true)
  await send(ev('Stop', 'eps'))
  await startWait(send, 'eps')
  await expect.poll(async () => (await shown(app)).map((n) => n.body)).toEqual(['eps — Bash'])

  // Global switch off (persisted pref, US-003) → nothing; on again → notifies.
  expect(await clickTray(app, 'Notifications')).toBe(true)
  await startWait(send, 'zeta')
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('2')
  await pause(800)
  expect(await shown(app)).toHaveLength(1)
  expect(await clickTray(app, 'Notifications')).toBe(true)
  await startWait(send, 'theta')
  await expect
    .poll(async () => (await shown(app)).map((n) => n.body))
    .toEqual(['eps — Bash', 'theta — Bash'])
  menu = (await trayProbe(app))!.items.find((i) => i.label === 'Mute notifications')
  expect(JSON.stringify(menu)).not.toMatch(/SECRET|tu-|Bash/)
})

// glanceability integration e2e-m1: a Bash wait walks its character to the server rack (top
// right). Opened from its notification, the detail panel docks away from it (left) in a normal
// window too, so the character, its `!` marker, its approval bubble and the ≡ toggle stay visible.
type CssBox = { x: number; y: number; width: number; height: number }
const overlaps = (a: CssBox, b: CssBox): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

const sceneOf = (window: Page): Promise<SceneSummary> =>
  window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

for (const [w, h] of [
  [1100, 688],
  [640, 420]
] as const) {
  test(`e2e-m1: notification click on a rack Bash wait → the panel never covers the selected character (${w}x${h})`, async () => {
    const { app, window, send } = await start()
    await app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size.w, size.h),
      { w, h }
    )
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(w)
    await hideWindow(app)
    await startWait(send, 'alpha') // Bash → the rack
    await startWait(send, 'beta', 'Edit') // at its desk
    await expect
      .poll(async () => (await shown(app)).map((n) => n.body))
      .toEqual(['alpha — Bash', 'beta — Edit'])

    const panel = window.getByTestId('detail-panel')
    const toggle = window.getByRole('button', { name: 'Toggle panels' })
    for (const [index, session] of [
      [0, 'alpha'],
      [1, 'beta']
    ] as const) {
      expect(await clickNotification(app, index)).toBe(true)
      await expect.poll(async () => (await windowState(app)).visible).toBe(true)
      await expect(panel).toHaveAttribute('data-session-id', session)
      await waitSettled(window)
      const key = `${session}/main`
      // Bubble placement and the panel side follow the settled character.
      await expect
        .poll(async () => {
          const s = await sceneOf(window)
          return s.bubbles.some((b) => b.key === key && b.kind === 'approval')
        })
        .toBe(true)
      const s = await sceneOf(window)
      const c = s.characters.find((ch) => ch.key === key)!
      if (session === 'alpha') expect(c.action).toBe('rack')
      const side = panelSideFor(c.x)
      if (session === 'alpha') expect(side).toBe('left')
      await expect(panel).toHaveClass(new RegExp(`\\bdetail-panel-${side}\\b`))
      await expect(panel).not.toHaveClass(/\bdetail-panel-compact\b/)

      const view = s.view!
      const area = (await window.getByTestId('office-view').boundingBox())!
      const css = view.scale / view.dpr
      const offset = POSE_OFFSET[c.pose as Pose]
      // Character frame plus its marker above the head (both bob frames).
      const top = Math.min(markerPosition({ ...c, pose: c.pose as Pose }, 1).y, c.y + offset.y)
      const figure: CssBox = {
        x: area.x + view.left + (c.x + offset.x) * css,
        y: area.y + view.top + top * css,
        width: CHARACTER_WIDTH * css,
        height: (c.y + offset.y + 24 - top) * css
      }
      expect(figure.height).toBeGreaterThan(MARKER_HEIGHT * css)
      const b = s.bubbles.find((bb) => bb.key === key && bb.kind === 'approval')!
      const bubble: CssBox = {
        x: area.x + b.x / view.dpr,
        y: area.y + b.y / view.dpr,
        width: b.w / view.dpr,
        height: b.h / view.dpr
      }
      const p = (await panel.boundingBox())!
      const t = (await toggle.boundingBox())!
      const where = `${w}x${h} ${key} (${side})`
      expect(overlaps(p, figure), `${where}: panel covers the character / marker`).toBe(false)
      expect(overlaps(p, bubble), `${where}: panel covers the approval bubble`).toBe(false)
      expect(overlaps(p, t), `${where}: panel covers the toggle`).toBe(false)
      // The panel stays in the stage.
      expect(p.x).toBeGreaterThanOrEqual(area.x)
      expect(p.x + p.width).toBeLessThanOrEqual(area.x + area.width)
      await hideWindow(app)
    }
  })
}
