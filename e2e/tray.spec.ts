// glanceability US-003: menu bar icon (Tray), hide-to-tray lifecycle and preferences. The OS
// menu bar is not scriptable by Playwright, so the tray is read and clicked through the
// main-process test hooks (`globalThis.__pixelOfficeTest`, same gate as the scene probe).
import { lstatSync, readFileSync, rmSync } from 'node:fs'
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

const SHOW = 'Show Pixel Office'
const QUIT = 'Quit Pixel Office'
const FIXED_LABELS = [
  '---',
  SHOW,
  '---',
  'Notifications',
  'Always on top',
  'Compact window',
  'Hide targets',
  '---',
  // office-life US-007: the Office section (Sound hidden until US-008).
  'Office',
  'Ambient life',
  'Day/night',
  // replay US-005: Record sessions and Delete all recordings… in the Office section.
  'Record sessions',
  'Delete all recordings…',
  '---',
  QUIT
]
/** office-life US-007 preference defaults, part of every prefs object. */
const OFFICE_PREFS = { ambientLife: true, dayNight: true, sound: false, recordSessions: true }
const OFFICE_ITEMS = [
  { label: 'Ambient life', enabled: true, checked: true },
  { label: 'Day/night', enabled: true, checked: true },
  { label: 'Record sessions', enabled: true, checked: true }
]

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    // An app that quit through the tray is already gone; close() then resolves at once.
    await Promise.race([
      launched.app.close().catch(() => undefined),
      new Promise((done) => setTimeout(done, 10_000))
    ])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Launches the app on `userDataDir` (kept until afterEach, so a relaunch can reuse it). */
async function start(
  userDataDir = makeUserDataDir(),
  env?: Record<string, string>
): Promise<{ launched: LaunchedApp; window: Page; token: string }> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort(), env })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  return { launched, window, token: readToken(userDataDir) }
}

function probe(app: ElectronApplication): Promise<TrayProbe | undefined> {
  return app.evaluate(() =>
    (
      globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
    ).__pixelOfficeTest?.tray()
  )
}

function clickTray(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )
}

function windowInfo(app: ElectronApplication): Promise<{
  count: number
  visible: boolean
  minimized: boolean
  alwaysOnTop: boolean
}> {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows()
    const win = all[0]
    return {
      count: all.length,
      visible: win?.isVisible() ?? false,
      minimized: win?.isMinimized() ?? false,
      alwaysOnTop: win?.isAlwaysOnTop() ?? false
    }
  })
}

type Body = Record<string, unknown>

function ev(name: string, sessionId: string, extra: Body = {}): Body {
  return {
    hook_event_name: name,
    session_id: sessionId,
    cwd: `/Users/dev/work/${sessionId}`,
    ...extra
  }
}
const bash = (sessionId: string, id: string): Body =>
  ev('PreToolUse', sessionId, {
    tool_name: 'Bash',
    tool_use_id: id,
    tool_input: { command: 'cat SECRET-TARGET-FILE' }
  })
const permission = (sessionId: string): Body =>
  ev('Notification', sessionId, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })

async function send(port: number, token: string, body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(port, token, body)).status).toBe(202)
}

async function waitFor(sessionId: string, port: number, token: string): Promise<void> {
  await send(port, token, bash(sessionId, `tu-${sessionId}`))
  await send(port, token, permission(sessionId))
}

test('AC1/AC2/AC5: template icon, count title, attention icon, waiting list first, no targets', async () => {
  const { launched, token } = await start()
  const { app, port } = launched

  await expect.poll(async () => (await probe(app))?.labels).toEqual(['0 active', ...FIXED_LABELS])
  const idle = (await probe(app))!
  expect(idle.title).toBe('')
  expect(idle.icon).toBe('normal')
  expect(idle.tooltip).toBe('Pixel Office')
  expect(idle.image).toEqual({
    template: true,
    scaleFactors: [1, 2],
    size: { width: 16, height: 16 }
  })
  expect(idle.items.filter((i) => i.checked !== undefined)).toEqual([
    { label: 'Notifications', enabled: true, checked: true },
    { label: 'Always on top', enabled: true, checked: false },
    { label: 'Compact window', enabled: true, checked: false },
    { label: 'Hide targets', enabled: true, checked: false },
    ...OFFICE_ITEMS
  ])

  await send(port, token, ev('UserPromptSubmit', 'busy-one'))
  await waitFor('alpha', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('1')
  await new Promise((done) => setTimeout(done, 1_100))
  await waitFor('beta', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('2')
  const busy = (await probe(app))!
  expect(busy.icon).toBe('attention')
  expect(busy.image.template).toBe(true)
  // Oldest wait first, `project · age`, then the active count.
  expect(busy.labels[0]).toMatch(/^alpha · 0:0\d$/)
  expect(busy.labels[1]).toMatch(/^beta · 0:0\d$/)
  // US-004: the waiting sessions can be muted from a submenu (project names only).
  expect(busy.labels.slice(2)).toEqual(['Mute notifications', '---', '1 active', ...FIXED_LABELS])
  expect(busy.items.find((i) => i.label === 'Mute notifications')?.submenu).toEqual([
    { label: 'alpha', enabled: true, checked: false },
    { label: 'beta', enabled: true, checked: false }
  ])
  // AC5: only sanitized project names, ages, counts and toggles.
  const text = JSON.stringify(busy)
  expect(text).not.toMatch(/SECRET|cat |Bash|tu-|main/)

  // The age advances on its own while waiting.
  await expect
    .poll(async () => (await probe(app))?.labels[0], { timeout: 10_000 })
    .toMatch(/^alpha · 0:0[4-9]$/)

  // Wait cleared → count and icon go back.
  await send(port, token, ev('Stop', 'alpha'))
  await send(port, token, ev('Stop', 'beta'))
  await expect.poll(async () => (await probe(app))?.title).toBe('')
  expect((await probe(app))!.icon).toBe('normal')
  expect((await probe(app))!.labels[0]).toBe('3 active')
})

test('AC5: tray renders stay ≤ 2/s under a burst of state changes', async () => {
  const { launched, token } = await start()
  const { app, port } = launched
  await expect.poll(async () => (await probe(app))?.renders).toBeGreaterThan(0)
  const before = (await probe(app))!.renders
  const t0 = Date.now()
  // 30 new waiting sessions over ~3 s: every state push (≤ 10/s) changes the title.
  for (let i = 0; i < 30; i++) {
    await waitFor(`burst-${i}`, port, token)
    await new Promise((done) => setTimeout(done, 100))
  }
  await expect.poll(async () => (await probe(app))?.title).toBe('30')
  const elapsed = Date.now() - t0
  const renders = (await probe(app))!.renders - before
  console.log(`tray renders: ${renders} in ${elapsed} ms`)
  expect(renders).toBeLessThanOrEqual(Math.ceil(elapsed / 500) + 1)
  expect(renders).toBeGreaterThan(1)
  // At most 10 waiting sessions are named; the rest is summed up.
  const labels = (await probe(app))!.labels
  expect(labels.filter((l) => l.startsWith('burst-'))).toHaveLength(10)
  expect(labels[10]).toBe('+20 more waiting')
})

test('AC3: a waiting item shows the hidden window and selects that session; the wait stays', async () => {
  const { launched, window, token } = await start()
  const { app, port } = launched
  await waitFor('gamma', port, token)
  await waitFor('delta', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('2')

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(false)

  const label = (await probe(app))!.labels.find((l) => l.startsWith('delta · '))!
  expect(await clickTray(app, label)).toBe(true)
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(true)
  const panel = window.getByTestId('detail-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toHaveAttribute('data-session-id', 'delta')
  await expect(panel).toHaveAttribute('data-agent-id', 'main')

  // No action on the approval itself: both sessions still wait.
  const waits = await window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const state = await api.getState()
    return Object.values(state.sessions)
      .map((s) => `${s.id}:${s.waiting ?? '-'}`)
      .sort()
  })
  expect(waits).toEqual(['delta:approval', 'gamma:approval'])
  expect((await probe(app))!.title).toBe('2')

  // Selecting the other one switches the panel.
  const other = (await probe(app))!.labels.find((l) => l.startsWith('gamma · '))!
  expect(await clickTray(app, other)).toBe(true)
  await expect(panel).toHaveAttribute('data-session-id', 'gamma')
  // Disabled / unknown items are not clickable.
  expect(await clickTray(app, '2 active')).toBe(false)
  expect(await clickTray(app, 'nope')).toBe(false)
})

test('AC4: close hides to the tray (hooks keep posting); Show and activate re-open; Quit exits and frees the lock', async () => {
  const userDataDir = makeUserDataDir()
  const { launched, window, token } = await start(userDataDir)
  const { app, port } = launched

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(async () => windowInfo(app)).toMatchObject({ count: 1, visible: false })

  // Still serving while hidden; the state and the tray follow.
  await waitFor('hidden-one', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('1')
  expect(app.process().exitCode).toBeNull()

  expect(await clickTray(app, SHOW)).toBe(true)
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(true)
  // Same page, still live: the event that arrived while hidden is in the office.
  await expect(window.getByTestId('waiting-chip')).toHaveText('1 waiting')

  // Dock click (activate without visible windows) re-opens it too.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(false)
  await app.evaluate(({ app: electronApp }) => electronApp.emit('activate', {}, false))
  await expect.poll(async () => (await windowInfo(app)).visible).toBe(true)

  // A minimized window is restored by Show.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize())
  await expect.poll(async () => (await windowInfo(app)).minimized).toBe(true)
  expect(await clickTray(app, SHOW)).toBe(true)
  await expect.poll(async () => windowInfo(app)).toMatchObject({ visible: true, minimized: false })

  // Quit from the tray: the process exits cleanly and the server port is released.
  const child = app.process()
  const exited = new Promise<number | null>((done) => {
    if (child.exitCode !== null) done(child.exitCode)
    else child.once('exit', (code) => done(code))
  })
  await clickTray(app, QUIT).catch(() => true) // the process may go before evaluate returns
  expect(await exited).toBe(0)

  // The single-instance lock is free: a new launch on the same userData becomes primary.
  const again = await start(userDataDir)
  await expect.poll(async () => (await probe(again.launched.app))?.labels.at(-1)).toBe(QUIT)
})

test('toggles persist preferences (0600), push to the renderer, apply always-on-top, survive a relaunch', async () => {
  const userDataDir = makeUserDataDir()
  const { launched, window } = await start(userDataDir)
  const { app } = launched
  await expect.poll(async () => (await probe(app))?.renders).toBeGreaterThan(0)
  await window.evaluate(() => {
    const w = window as unknown as { pixelOffice: PixelOfficeApi; __prefsPushes: unknown[] }
    w.__prefsPushes = []
    w.pixelOffice.onPrefs((prefs) => w.__prefsPushes.push(prefs))
  })
  expect(
    await window.evaluate(() =>
      (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getPrefs()
    )
  ).toEqual({
    notifications: true,
    alwaysOnTop: false,
    compact: false,
    hideTargets: false,
    ...OFFICE_PREFS
  })

  expect(await clickTray(app, 'Notifications')).toBe(true)
  expect(await clickTray(app, 'Always on top')).toBe(true)
  await expect
    .poll(async () => (await probe(app))?.items.filter((i) => i.checked !== undefined))
    .toEqual([
      { label: 'Notifications', enabled: true, checked: false },
      { label: 'Always on top', enabled: true, checked: true },
      { label: 'Compact window', enabled: true, checked: false },
      { label: 'Hide targets', enabled: true, checked: false },
      ...OFFICE_ITEMS
    ])
  expect((await windowInfo(app)).alwaysOnTop).toBe(true)

  const file = join(userDataDir, 'preferences.json')
  expect(lstatSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    notifications: false,
    alwaysOnTop: true,
    compact: false,
    hideTargets: false,
    ...OFFICE_PREFS
  })
  await expect
    .poll(() =>
      window.evaluate(() => (window as unknown as { __prefsPushes: unknown[] }).__prefsPushes)
    )
    .toEqual([
      {
        notifications: false,
        alwaysOnTop: false,
        compact: false,
        hideTargets: false,
        ...OFFICE_PREFS
      },
      {
        notifications: false,
        alwaysOnTop: true,
        compact: false,
        hideTargets: false,
        ...OFFICE_PREFS
      }
    ])

  // The renderer can set a preference too; the tray follows.
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref('hideTargets', true)
  )
  await expect
    .poll(async () => (await probe(app))?.items.find((i) => i.label === 'Hide targets')?.checked)
    .toBe(true)
  // Always on top off again.
  expect(await clickTray(app, 'Always on top')).toBe(true)
  await expect.poll(async () => (await windowInfo(app)).alwaysOnTop).toBe(false)
  expect(await clickTray(app, 'Always on top')).toBe(true)

  await app.close()
  apps.splice(apps.indexOf(launched), 1)
  const again = await start(userDataDir)
  await expect
    .poll(async () =>
      (await probe(again.launched.app))?.items.filter((i) => i.checked !== undefined)
    )
    .toEqual([
      { label: 'Notifications', enabled: true, checked: false },
      { label: 'Always on top', enabled: true, checked: true },
      { label: 'Compact window', enabled: true, checked: false },
      { label: 'Hide targets', enabled: true, checked: true },
      ...OFFICE_ITEMS
    ])
  expect((await windowInfo(again.launched.app)).alwaysOnTop).toBe(true)
})

test('prefs / mute IPC validate their arguments', async () => {
  const { window } = await start()
  const results = await window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const outcome = (p: Promise<unknown>): Promise<string> =>
      p.then(
        (value) => `ok:${JSON.stringify(value)}`,
        () => 'rejected'
      )
    const anyApi = api as unknown as {
      setPref: (k: unknown, v: unknown) => Promise<unknown>
      muteSession: (s: unknown, m: unknown) => Promise<unknown>
    }
    return {
      badKey: await outcome(anyApi.setPref('bounds', true)),
      protoKey: await outcome(anyApi.setPref('__proto__', true)),
      badValue: await outcome(anyApi.setPref('notifications', 'no')),
      good: await outcome(api.setPref('compact', true)),
      muteEmpty: await outcome(anyApi.muteSession('', true)),
      muteLong: await outcome(anyApi.muteSession('x'.repeat(129), true)),
      muteBadFlag: await outcome(anyApi.muteSession('s1', 1)),
      mute: await outcome(api.muteSession('s1', true)),
      unmute: await outcome(api.muteSession('s1', false)),
      after: await outcome(api.getPrefs())
    }
  })
  expect(results).toEqual({
    badKey: 'rejected',
    protoKey: 'rejected',
    badValue: 'rejected',
    good: 'ok:{"notifications":true,"alwaysOnTop":false,"compact":true,"hideTargets":false,"ambientLife":true,"dayNight":true,"sound":false,"recordSessions":true}',
    muteEmpty: 'rejected',
    muteLong: 'rejected',
    muteBadFlag: 'rejected',
    mute: 'ok:true',
    unmute: 'ok:false',
    after:
      'ok:{"notifications":true,"alwaysOnTop":false,"compact":true,"hideTargets":false,"ambientLife":true,"dayNight":true,"sound":false,"recordSessions":true}'
  })
})

test('main-process test hooks are absent without the scene probe switch; the tray still exists', async () => {
  const { launched } = await start(makeUserDataDir(), { PIXEL_OFFICE_SCENE_PROBE: '' })
  const app = launched.app
  expect(
    await app.evaluate(() => typeof (globalThis as Record<string, unknown>)['__pixelOfficeTest'])
  ).toBe('undefined')
  const log = join(launched.userDataDir, 'logs', 'main.log')
  await expect.poll(() => readFileSync(log, 'utf8')).toContain('menu bar icon created')
  expect(readFileSync(log, 'utf8')).not.toContain('test hooks enabled')
})
