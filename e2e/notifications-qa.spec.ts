// QA (glanceability US-004): independent probes of approval notifications beyond the story spec
// (e2e/notifications.spec.ts) — SessionEnd resets the cooldown, notification click into a
// window re-created after a renderer-initiated close (QA m2 queue through the notification
// path), click after the session ended, hostile tool / cwd / session id strings in the body and
// in the tray mute submenu, the global switch persisted across a relaunch, mute-IPC validation,
// a wait muted then unmuted while open, and the real (not overridden) focus gate.
// Notifications are recorded by the main test hooks (same gate as the scene probe).
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import type { TrayProbe } from '../src/main/trayView'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  postEvent,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

interface Shown {
  title: string
  body: string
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

type Body = Record<string, unknown>
type Send = (body: Body) => Promise<void>

async function start(userDataDir = makeUserDataDir()): Promise<{
  launched: LaunchedApp
  app: ElectronApplication
  window: Page
  send: Send
  userDataDir: string
}> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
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
  return { launched, app: launched.app, window, send, userDataDir }
}

const ev = (name: string, sessionId: string, extra: Body = {}): Body => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  ...extra
})
let seq = 0
async function startWait(
  send: Send,
  sessionId: string,
  toolName = 'Bash',
  extra: Body = {}
): Promise<void> {
  await send(
    ev('PreToolUse', sessionId, {
      tool_name: toolName,
      tool_use_id: `tu-${sessionId}-${++seq}`,
      tool_input: { command: 'cat SECRET-TARGET-FILE', file_path: '/secret/SECRET-PATH' },
      ...extra
    })
  )
  await send(
    ev('Notification', sessionId, {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use SECRET-MESSAGE',
      ...extra
    })
  )
}

const hooks = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate(
    (_electron, [name, a]) => {
      const h = (globalThis as unknown as { __pixelOfficeTest: Record<string, (x?: unknown) => T> })
        .__pixelOfficeTest
      return h[name as string](a)
    },
    [fn, arg] as const
  )
const shown = (app: ElectronApplication): Promise<Shown[]> => hooks<Shown[]>(app, 'notifications')
const trayProbe = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  hooks<TrayProbe | undefined>(app, 'tray')
const hideWindow = (app: ElectronApplication): Promise<void> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

test('QA: SessionEnd resets the cooldown — a notified session that ends and waits again within 60 s notifies', async () => {
  const { app, send } = await start()
  await hideWindow(app)
  await startWait(send, 'kappa')
  await expect.poll(async () => (await shown(app)).length).toBe(1)

  // Within the cooldown, same session (no SessionEnd): none.
  await send(ev('Stop', 'kappa'))
  await startWait(send, 'kappa', 'Write')
  await pause(800)
  expect(await shown(app)).toHaveLength(1)

  // SessionEnd, then the same id comes back and waits within 60 s: a fresh session → notified.
  await send(ev('SessionEnd', 'kappa'))
  await pause(400)
  await startWait(send, 'kappa', 'Edit')
  await expect
    .poll(async () => (await shown(app)).map((n) => n.body))
    .toEqual(['kappa — Bash', 'kappa — Edit'])
})

test('QA: notification click re-creates a window destroyed by a renderer-initiated close and selects the session (m2 queue)', async () => {
  const { app, window, send } = await start()
  await hideWindow(app)
  await startWait(send, 'lam')
  await startWait(send, 'mu')
  await expect.poll(async () => (await shown(app)).length).toBe(2)
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('2')

  let page = window
  for (let round = 0; round < 2; round++) {
    await page.evaluate(() => window.close())
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(0)
    const index = round % 2 === 0 ? 1 : 0
    const target = index === 1 ? 'mu' : 'lam'
    const opened = app.waitForEvent('window')
    expect(await hooks<boolean>(app, 'clickNotification', index)).toBe(true)
    page = await opened
    const panel = page.getByTestId('detail-panel')
    await expect(panel, `round ${round}`).toBeVisible({ timeout: 5_000 })
    await expect(panel).toHaveAttribute('data-session-id', target)
    await expect(panel.locator('[data-field="approval"]')).toContainText('needs approval')
    await expect.poll(async () => (await trayProbe(app))?.title, { timeout: 3_000 }).toBe('2')
  }
  // A click is not an approval action and starts no new notification.
  expect(await shown(app)).toHaveLength(2)
})

test('QA: clicking a notification of a session that has since ended shows the window without errors', async () => {
  const { app, window, send } = await start()
  const errors: string[] = []
  window.on('pageerror', (e) => errors.push(e.message))
  await hideWindow(app)
  await startWait(send, 'nu')
  await expect.poll(async () => (await shown(app)).length).toBe(1)
  await send(ev('SessionEnd', 'nu'))
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('')
  expect(await hooks<boolean>(app, 'clickNotification', 0)).toBe(true)
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible()))
    .toBe(true)
  expect(app.process().exitCode).toBeNull()
  expect(errors).toEqual([])
})

test('QA: hostile tool names, cwd and session ids never reach notification bodies or tray mute labels raw', async () => {
  const { app, send } = await start()
  await hideWindow(app)
  const idA = '../../SECRET-SESSION-ID/‮evil'
  const idB = 'SECRET-ID-2'
  await startWait(send, idA, 'Ba‮sh\u0000\n​X', {
    cwd: '/Users/dev/\u0007work‮/proj⁦ect​'
  })
  await startWait(send, idB, 'T'.repeat(300), { cwd: '' })
  await expect.poll(async () => (await shown(app)).length).toBe(2)
  const list = await shown(app)
  const text = JSON.stringify(list)
  expect(text).not.toMatch(/SECRET|tu-|\.\.\//)
  for (const bad of ['‮', '⁦', '​', '\u0007', '\u0000', '\n']) {
    expect(list.map((n) => n.body).join('|')).not.toContain(bad)
  }
  for (const n of list) {
    expect(n.title).toBe('Approval needed')
    expect(n.body).toMatch(/^.+ — .+$/)
    expect(n.body.length).toBeLessThanOrEqual(64 + 3 + 64)
  }
  // Empty cwd → `session`; the 300-char tool is capped.
  const second = list.find((n) => n.body.includes('TTT'))!
  expect(second.body.startsWith('session — ')).toBe(true)

  await expect
    .poll(
      async () =>
        (await trayProbe(app))?.items.find((i) => i.label === 'Mute notifications')?.submenu?.length
    )
    .toBe(2)
  const menu = (await trayProbe(app))!.items.find((i) => i.label === 'Mute notifications')!
  const menuText = JSON.stringify(menu)
  expect(menuText).not.toMatch(/SECRET|\.\.\/|tu-|Bash|TTT/)
  for (const bad of ['‮', '⁦', '​', '\u0007']) expect(menuText).not.toContain(bad)
})

test('QA: global switch off survives a relaunch (persisted) and blocks notifications; mute IPC rejects bad input', async () => {
  const first = await start()
  await first.window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
      'notifications',
      false
    )
  )
  const prefsFile = join(first.userDataDir, 'preferences.json')
  expect(JSON.parse(readFileSync(prefsFile, 'utf8')).notifications).toBe(false)
  await first.app.close()
  apps.splice(apps.indexOf(first.launched), 1)

  const second = await start(first.userDataDir)
  await hideWindow(second.app)
  await startWait(second.send, 'xi')
  await expect.poll(async () => (await trayProbe(second.app))?.title).toBe('1')
  await pause(800)
  expect(await shown(second.app)).toEqual([])
  const notif = (await trayProbe(second.app))!.items.find((i) => i.label === 'Notifications')
  expect(notif?.checked).toBe(false)

  // session:mute validation over the real preload API.
  const bad = await second.window.evaluate(async () => {
    const a = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const results: string[] = []
    for (const args of [
      ['', true],
      ['x'.repeat(129), true],
      ['ok', 'yes'],
      [42, true],
      [{ toString: () => 'xi' }, true]
    ] as const) {
      try {
        await a.muteSession(args[0] as string, args[1] as boolean)
        results.push('accepted')
      } catch (error) {
        results.push(String(error))
      }
    }
    return results
  })
  expect(bad.every((r) => r !== 'accepted')).toBe(true)
  // Generic error: never echoes the input.
  expect(bad.join('|')).not.toMatch(/xxxx|yes/)
})

test('QA: a wait muted, then unmuted while still open, is not notified late; the next new wait is', async () => {
  const { app, window, send } = await start()
  await hideWindow(app)
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.muteSession('omi', true)
  )
  await startWait(send, 'omi')
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('1')
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.muteSession('omi', false)
  )
  // Further events on the open wait (main-agent tool of a subagent, second prompt).
  await send(
    ev('Notification', 'omi', { notification_type: 'permission_prompt', message: 'again' })
  )
  await pause(800)
  expect(await shown(app)).toEqual([])
  await send(ev('Stop', 'omi'))
  await startWait(send, 'omi')
  await expect.poll(async () => (await shown(app)).map((n) => n.body)).toEqual(['omi — Bash'])
})

test('QA: subagent-only activity on a non-waiting session never notifies', async () => {
  const { app, send } = await start()
  await hideWindow(app)
  await send(ev('UserPromptSubmit', 'pi'))
  const sub = { agent_id: 'sub-9', agent_type: 'helper' }
  await send(ev('SubagentStart', 'pi', sub))
  for (let i = 0; i < 5; i++) {
    await send(ev('PreToolUse', 'pi', { tool_name: 'Read', tool_use_id: `tu-s${i}`, ...sub }))
    await send(ev('PostToolUse', 'pi', { tool_name: 'Read', tool_use_id: `tu-s${i}`, ...sub }))
  }
  await send(ev('SubagentStop', 'pi', sub))
  await send(ev('Notification', 'pi', { notification_type: 'idle_prompt', message: 'idle' }))
  await send(ev('Stop', 'pi'))
  await pause(1_000)
  expect(await shown(app)).toEqual([])
})

// QA EPIC (glanceability integration): tagged @perf so it runs on the single serial worker —
// it needs the OS key window, which the other workers' Electron windows take away (flaked in the
// 4-worker parallel phase: Cmd+W ignored / focus denied).
test('QA: real focus gate — a focused, visible window gets no notification (skips if the OS denies focus) @perf', async () => {
  const { app, send } = await start()
  const focused = await app.evaluate(async ({ app: electronApp, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.show()
    electronApp.focus({ steal: true })
    win.focus()
    await new Promise((r) => setTimeout(r, 800))
    return win.isFocused()
  })
  test.skip(
    !focused,
    'OS focus unavailable on this machine (environmental): window cannot become key'
  )
  await startWait(send, 'rho')
  await expect.poll(async () => (await trayProbe(app))?.title).toBe('1')
  await pause(800)
  expect(await shown(app)).toEqual([])
  // Losing focus does not notify the already-open wait late (documented SDE assumption).
  await hideWindow(app)
  await pause(800)
  expect(await shown(app)).toEqual([])
})
