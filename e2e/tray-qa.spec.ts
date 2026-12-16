// QA (glanceability US-003): edges of the menu bar icon / hide-to-tray lifecycle that the story
// spec does not cover — `ui:select` into a re-created window, Cmd+W / Cmd+Q through the real
// application menu roles, hostile preferences files at launch, hostile project names in labels.
// Tray is read / clicked through the main-process test hooks (same gate as the scene probe).
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { PREFS_MAX_BYTES } from '../src/main/prefs'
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

async function start(
  userDataDir = makeUserDataDir()
): Promise<{ launched: LaunchedApp; window: Page; token: string }> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  return { launched, window, token: readToken(userDataDir) }
}

const probe = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() =>
    (
      globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
    ).__pixelOfficeTest?.tray()
  )

const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )

type Body = Record<string, unknown>
const ev = (name: string, sessionId: string, extra: Body = {}, cwd?: string): Body => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: cwd ?? `/Users/dev/work/${sessionId}`,
  ...extra
})

async function send(port: number, token: string, body: Body): Promise<void> {
  expect((await postEvent(port, token, body)).status).toBe(202)
}

async function waitFor(
  sessionId: string,
  port: number,
  token: string,
  cwd?: string
): Promise<void> {
  await send(
    port,
    token,
    ev(
      'PreToolUse',
      sessionId,
      {
        tool_name: 'Bash',
        tool_use_id: `tu-${sessionId}`,
        tool_input: { command: 'cat SECRET-TARGET-FILE' }
      },
      cwd
    )
  )
  await send(
    port,
    token,
    ev(
      'Notification',
      sessionId,
      { notification_type: 'permission_prompt', message: 'needs permission to use Bash' },
      cwd
    )
  )
}

/**
 * Cmd+W / Cmd+Q on macOS: the default menu's `close` / `quit` roles are native AppKit selectors
 * (`performClose:` / `terminate:`), so they are sent to the first responder as the key presses do.
 */
const sendMenuAction = (app: ElectronApplication, selector: string): Promise<void> =>
  app.evaluate(({ Menu, BrowserWindow }, action) => {
    const win = BrowserWindow.getAllWindows()[0]
    win?.show()
    win?.focus()
    Menu.sendActionToFirstResponder(action)
  }, selector)

test('QA: ui:select reaches a window re-created after a renderer-initiated close (3 rounds)', async () => {
  const { launched, token } = await start()
  const { app, port } = launched
  await waitFor('gamma', port, token)
  await waitFor('delta', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('2')

  let page = await app.firstWindow()
  for (let round = 0; round < 3; round++) {
    // A page-level window.close() destroys the window (Electron emits no preventable close).
    await page.evaluate(() => window.close())
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(0)
    expect(app.process().exitCode).toBeNull()

    const target = round % 2 === 0 ? 'delta' : 'gamma'
    const label = (await probe(app))!.labels.find((l) => l.startsWith(`${target} · `))!
    const opened = app.waitForEvent('window')
    expect(await clickTray(app, label)).toBe(true)
    page = await opened
    const panel = page.getByTestId('detail-panel')
    await expect(panel, `round ${round}: panel in the re-created window`).toBeVisible({
      timeout: 5_000
    })
    await expect(panel).toHaveAttribute('data-session-id', target)
    // The approval itself is untouched.
    expect((await probe(app))!.title).toBe('2')
  }
})

test('QA: Show after a renderer-initiated close re-creates the window with live state and replay', async () => {
  const { launched, window, token } = await start()
  const { app, port } = launched
  await window.evaluate(() => window.close())
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
    .toBe(0)
  await waitFor('while-gone', port, token)
  await expect.poll(async () => (await probe(app))?.title).toBe('1')
  const opened = app.waitForEvent('window')
  expect(await clickTray(app, 'Show Pixel Office')).toBe(true)
  const page = await opened
  await expect(page.getByTestId('waiting-chip')).toHaveText('1 waiting')
  const sessions = await page.evaluate(async () =>
    Object.keys(
      (await (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getState()).sessions
    )
  )
  expect(sessions).toEqual(['while-gone'])
})

// QA EPIC (glanceability integration): tagged @perf so it runs on the single serial worker —
// it needs the OS key window, which the other workers' Electron windows take away (flaked in the
// 4-worker parallel phase: Cmd+W ignored / focus denied). `performClose:` goes to the key window;
// macOS refuses to hand it over while the user is active in another app, so the test skips
// (environmental) instead of failing when the window cannot become key — like the focus-gate
// test in notifications-qa.
test('QA: Cmd+W (performClose:) hides; Cmd+Q (terminate:) exits 0 and frees the lock @perf', async () => {
  const userDataDir = makeUserDataDir()
  const { launched } = await start(userDataDir)
  const { app } = launched
  await expect.poll(async () => (await probe(app))?.renders).toBeGreaterThan(0)
  const focused = await app.evaluate(async ({ app: electronApp, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.show()
    electronApp.focus({ steal: true })
    win.focus()
    await new Promise((r) => setTimeout(r, 800))
    return win.isFocused()
  })
  test.skip(
    !focused,
    'OS focus unavailable (environmental: screen locked or user active in another app): window cannot become key'
  )

  await sendMenuAction(app, 'performClose:')
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => (w.isVisible() ? 'visible' : 'hidden'))
      )
    )
    .toEqual(['hidden'])
  expect(app.process().exitCode).toBeNull()

  const child = app.process()
  const exited = new Promise<number | null>((done) => {
    if (child.exitCode !== null) done(child.exitCode)
    else child.once('exit', (code) => done(code))
  })
  // Quitting with the window hidden must still close it (no hide on quit).
  await sendMenuAction(app, 'terminate:').catch(() => undefined)
  expect(await exited).toBe(0)

  const again = await start(userDataDir)
  await expect.poll(async () => (await probe(again.launched.app))?.renders).toBeGreaterThan(0)
})

test('QA: hostile preferences files at launch → defaults with Hide targets on + warning, app and tray keep working', async () => {
  // 1. Bad JSON
  const badJson = makeUserDataDir()
  writeFileSync(join(badJson, 'preferences.json'), '{"alwaysOnTop": tru', { mode: 0o600 })
  // 2. Directory at the path
  const asDir = makeUserDataDir()
  mkdirSync(join(asDir, 'preferences.json'))
  // 3. Symlink to a file outside userData (must not be read or written through)
  const viaLink = makeUserDataDir()
  const outside = join(viaLink, 'outside-target.json')
  writeFileSync(outside, JSON.stringify({ alwaysOnTop: true, notifications: false }))
  symlinkSync(outside, join(viaLink, 'preferences.json'))
  // 4. Oversized + unknown keys: one KiB over the current cap (PREFS_MAX_BYTES, raised to 96 KiB
  // in command-center US-001 for the trusted-folder list and to 160 KiB in US-002 for the
  // remembered folders; this case padded only 20 KB before).
  const big = makeUserDataDir()
  const bigBody = JSON.stringify({ alwaysOnTop: true, pad: 'x'.repeat(PREFS_MAX_BYTES + 1024) })
  expect(Buffer.byteLength(bigBody)).toBeGreaterThan(PREFS_MAX_BYTES)
  writeFileSync(join(big, 'preferences.json'), bigBody)

  for (const [dir, warning] of [
    [badJson, 'not valid JSON'],
    [asDir, 'not a regular file'],
    [viaLink, 'not a regular file'],
    [big, 'too large']
  ] as const) {
    const { launched, window } = await start(dir)
    const { app } = launched
    expect(
      await window.evaluate(() =>
        (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getPrefs()
      )
      // maintenance US-004 (GL-SRE-4): a refused file fails closed — Hide targets on for the run.
    ).toEqual({
      notifications: true,
      alwaysOnTop: false,
      compact: false,
      hideTargets: true,
      // office-life US-007: no fail-closed rule for these; their defaults.
      ambientLife: true,
      dayNight: true,
      sound: false,
      // replay US-005 T2: recording fails closed like Hide targets.
      recordSessions: false
    })
    const log = join(dir, 'logs', 'main.log')
    await expect.poll(() => readFileSync(log, 'utf8')).toContain(warning)
    expect(readFileSync(log, 'utf8')).not.toContain('x'.repeat(50))
    // A toggle still works for the run (the write may fail for the directory case).
    expect(await clickTray(app, 'Hide targets')).toBe(true)
    await expect
      .poll(async () => (await probe(app))?.items.find((i) => i.label === 'Hide targets')?.checked)
      .toBe(false)
    if (dir === asDir) {
      await expect.poll(() => readFileSync(log, 'utf8')).toContain('cannot write preferences')
      expect(lstatSync(join(dir, 'preferences.json')).isDirectory()).toBe(true)
    } else {
      const file = join(dir, 'preferences.json')
      expect(lstatSync(file).isFile()).toBe(true)
      expect(lstatSync(file).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        notifications: true,
        alwaysOnTop: false,
        compact: false,
        hideTargets: false,
        ambientLife: true,
        dayNight: true,
        sound: false,
        recordSessions: false
      })
    }
    if (dir === viaLink) {
      expect(JSON.parse(readFileSync(outside, 'utf8'))).toEqual({
        alwaysOnTop: true,
        notifications: false
      })
    }
    expect(app.process().exitCode).toBeNull()
    await app.close()
    apps.splice(apps.indexOf(launched), 1)
  }
})

test('QA: hostile project names, tool names and ids never reach tray labels raw', async () => {
  const { launched, token } = await start()
  const { app, port } = launched
  // Bidi override + zero-width + control chars in the cwd basename; an id that looks like a path.
  await waitFor('sess/../../etc', port, token, '/Users/dev/\u202Eevil\u200B\u0007name')
  await waitFor('plain', port, token, '/')
  await expect.poll(async () => (await probe(app))?.title).toBe('2')
  const labels = (await probe(app))!.labels
  const waiting = labels.slice(0, 2)
  for (const label of waiting) {
    // eslint-disable-next-line no-control-regex
    expect(label).not.toMatch(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/)
    expect(label).toMatch(/ · 0:\d\d$/)
  }
  const text = JSON.stringify(labels)
  expect(text).not.toMatch(/SECRET|Bash|tu-|sess\/|etc|permission/)
})
