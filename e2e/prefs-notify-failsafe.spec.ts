// maintenance US-004, in the built app with isolated userData:
// - AC1 (GL-SRE-4): an existing but unusable preferences.json (bad JSON here; every refusal case
//   is unit-tested in tests/unit/prefs.test.ts) starts with Hide targets ON: tool-only bubbles
//   from the first sample, `hidden` in the detail panel, no target in the DOM, drawer checkbox
//   and tray checked, one `prefs` warn line without file content, the file left as it is until a
//   user change replaces it.
// - AC2 (GL-SRE-1): a notification failure (simulated through the gated test recorder) adds the
//   disabled tray item `Notifications blocked by macOS` and exactly one `notifications blocked or
//   failed` warn line (reason code only); the next notification shown removes the item.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { TrayProbe } from '../src/main/trayView'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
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

interface Hooks {
  tray: () => TrayProbe | undefined
  clickTrayItem: (label: string) => boolean
  notifications: () => { title: string; body: string }[]
  failNotifications: (reason: string | null) => void
}

type Body = Record<string, unknown>
type Send = (body: Body) => Promise<void>

const BLOCKED = 'Notifications blocked by macOS'
const BLOCKED_LOG = 'notifications blocked or failed'
const SECRETS = ['secret-plan.md', 'private-notes.txt', 'pnpm', 'SECRET-PREF']
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    await Promise.race([launched.app.close().catch(() => undefined), pause(10_000)])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(
  userDataDir = makeUserDataDir()
): Promise<{ app: ElectronApplication; window: Page; send: Send; userDataDir: string }> {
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
  return { app: launched.app, window, send, userDataDir }
}

const trayProbe = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.tray()
  )
const trayItem = async (
  app: ElectronApplication,
  label: string
): Promise<{ label: string; enabled: boolean; checked?: boolean } | undefined> =>
  (await trayProbe(app))?.items.find((i) => i.label === label)
const shown = (app: ElectronApplication): Promise<{ title: string; body: string }[]> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.notifications()
  )
const failNotifications = (app: ElectronApplication, reason: string | null): Promise<void> =>
  app.evaluate(
    (_electron, r) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.failNotifications(
        r
      ),
    reason
  )
const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  app.evaluate(
    (_electron, l) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.clickTrayItem(l),
    label
  )

const logLines = (userDataDir: string): string[] => {
  try {
    return readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
  } catch {
    return []
  }
}

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

/** Every DOM string a screen reader or a screen share could show: text, attributes, names. */
function domStrings(window: Page): Promise<string> {
  return window.evaluate(() => {
    const parts: string[] = [document.body.innerText, document.body.textContent ?? '']
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) parts.push(attr.value)
    }
    return parts.join('\n')
  })
}

/** ht-a: Read private-notes.txt (done), Edit secret-plan.md (running); ht-b: Bash pnpm + wait. */
async function targetScene(send: Send): Promise<void> {
  const a = { session_id: 'ht-a', cwd: '/Users/dev/work/ht-a', permission_mode: 'default' }
  await send({ ...a, hook_event_name: 'SessionStart' })
  await send({
    ...a,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r1',
    tool_input: { file_path: '/Users/dev/work/ht-a/private-notes.txt' }
  })
  await send({ ...a, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'r1' })
  await send({
    ...a,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_use_id: 'e1',
    tool_input: { file_path: '/Users/dev/work/ht-a/docs/secret-plan.md' }
  })
  const b = { session_id: 'ht-b', cwd: '/Users/dev/work/ht-b', permission_mode: 'default' }
  await send({ ...b, hook_event_name: 'SessionStart' })
  await send({
    ...b,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'b1',
    tool_input: { command: 'pnpm install' }
  })
  await send({
    ...b,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
}

async function bubbleWidth(window: Page, key: string): Promise<number | undefined> {
  return (await scene(window)).bubbles.find((b) => b.key === key)?.w
}

test('AC1: a corrupt preferences.json starts with Hide targets on (first paint, panel, DOM, drawer, tray); file kept until a change', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  const corrupt = '{"hideTargets": false, "SECRET-PREF": '
  writeFileSync(join(userDataDir, 'preferences.json'), corrupt, { mode: 0o600 })
  const before = statSync(join(userDataDir, 'preferences.json'))

  const { app, window, send } = await start(userDataDir)
  const errors: string[] = []
  window.on('pageerror', (e) => errors.push(String(e)))
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  await targetScene(send)

  // From the first bubble drawn, ht-a's bubble is tool-only (`Edit`): sample while it appears.
  const hiddenWidths: number[] = []
  await expect
    .poll(async () => {
      const w = await bubbleWidth(window, 'ht-a/main')
      if (w !== undefined) hiddenWidths.push(w)
      return hiddenWidths.length >= 5
    })
    .toBe(true)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '2')
  await waitSettled(window)
  hiddenWidths.push((await bubbleWidth(window, 'ht-a/main'))!)

  // Tray and drawer show it checked.
  await expect.poll(async () => (await trayItem(app, 'Hide targets'))?.checked).toBe(true)
  // replay US-005 T2: recording fails closed too.
  expect((await trayItem(app, 'Record sessions'))?.checked).toBe(false)
  await openDrawer(window)
  const box = window.getByTestId('setting-hide-targets')
  await expect(box).toBeChecked()

  // Detail panel: `hidden` for current and recent targets; nothing secret anywhere in the DOM.
  await window.locator('[data-character-key="ht-a/main"]').focus()
  await window.keyboard.press('Enter')
  const panel = window.getByTestId('detail-panel')
  await expect(panel.locator('[data-field="current"]')).toContainText('Edit · hidden')
  await expect(panel.locator('[data-field="recent"]')).toContainText('Read · hidden')
  await expect(window.locator('.agent-activity', { hasText: 'Edit · hidden' })).toHaveCount(1)
  const dom = await domStrings(window)
  for (const secret of SECRETS) expect(dom, secret).not.toContain(secret)

  // One prefs warn line, no file content; the refused file was not rewritten at startup.
  const prefsLines = logLines(userDataDir).filter((l) => l.includes('"scope":"prefs"'))
  expect(prefsLines).toHaveLength(1)
  expect(prefsLines[0]).toContain(
    '"msg":"preferences file is not valid JSON; using defaults, Hide targets on, recording off"'
  )
  expect(prefsLines[0]).not.toContain('SECRET')
  expect(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')).toBe(corrupt)
  expect(statSync(join(userDataDir, 'preferences.json')).mtimeMs).toBe(before.mtimeMs)

  // The user turns it off from the tray: the file is replaced (valid, 0600) and targets show,
  // which makes ht-a's bubble wider than every sample taken while hidden.
  expect(await clickTray(app, 'Hide targets')).toBe(true)
  await expect(box).not.toBeChecked()
  await expect(panel.locator('[data-field="current"]')).toContainText('secret-plan.md')
  await expect
    .poll(async () => (await bubbleWidth(window, 'ht-a/main')) ?? 0)
    .toBeGreaterThan(Math.max(...hiddenWidths) + 20)
  const written = JSON.parse(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')) as Record<
    string,
    unknown
  >
  expect(written).toEqual({
    notifications: true,
    alwaysOnTop: false,
    compact: false,
    hideTargets: false,
    ambientLife: true,
    dayNight: true,
    sound: false,
    // replay US-005 T2: the refused file also turned recording off; the write keeps that choice.
    recordSessions: false
  })
  expect(statSync(join(userDataDir, 'preferences.json')).mode & 0o777).toBe(0o600)
  expect(errors).toEqual([])
})

test('AC1: no preferences.json (first run) keeps Hide targets off and logs no prefs line', async () => {
  const { app, window, userDataDir } = await start()
  await expect.poll(async () => (await trayItem(app, 'Hide targets'))?.checked).toBe(false)
  expect((await trayItem(app, 'Record sessions'))?.checked).toBe(true)
  await openDrawer(window)
  await expect(window.getByTestId('setting-hide-targets')).not.toBeChecked()
  expect(logLines(userDataDir).filter((l) => l.includes('"scope":"prefs"'))).toEqual([])
})

test('AC2: a failed notification adds `Notifications blocked by macOS` (disabled) and one warn line; a later success clears it', async () => {
  test.setTimeout(60_000)
  const { app, send, userDataDir } = await start()
  // Hidden window: not focused, so new waits notify.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
  await expect.poll(() => trayProbe(app).then((p) => p?.labels)).toBeDefined()
  expect(await trayItem(app, BLOCKED)).toBeUndefined()

  const wait = async (sessionId: string): Promise<void> => {
    const base = { session_id: sessionId, cwd: `/Users/dev/work/${sessionId}` }
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `tu-${sessionId}`,
      tool_input: { command: 'cat SECRET-TARGET-FILE' }
    })
    await send({
      ...base,
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash'
    })
  }

  await failNotifications(app, 'failed')
  await wait('fail-a')
  await expect.poll(() => trayItem(app, BLOCKED)).toEqual({ label: BLOCKED, enabled: false })
  // A second failure (another reason) keeps the item and adds no log line.
  await failNotifications(app, 'show-threw')
  await wait('fail-b')
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('2')
  await pause(800)
  expect(await shown(app)).toEqual([])
  const notifyLines = (): string[] =>
    logLines(userDataDir).filter((l) => l.includes('"scope":"notify"'))
  expect(notifyLines()).toHaveLength(1)
  expect(notifyLines()[0]).toContain(`"msg":"${BLOCKED_LOG}"`)
  expect(notifyLines()[0]).toContain('"reason":"failed"')
  expect(notifyLines()[0]).not.toMatch(/fail-a|fail-b|Bash|SECRET|Approval/)
  // Waiting rows carry the project name as before; nothing else (targets, tool ids) is added.
  const labels = JSON.stringify((await trayProbe(app))?.labels)
  expect(labels).not.toMatch(/SECRET|tu-|Bash/)

  // Notifications work again: the next one is shown and the item goes away.
  await failNotifications(app, null)
  await wait('ok-c')
  await expect.poll(async () => (await shown(app)).map((n) => n.body)).toEqual(['ok-c — Bash'])
  await expect.poll(() => trayItem(app, BLOCKED)).toBeUndefined()
  expect(notifyLines()).toHaveLength(1)
})
