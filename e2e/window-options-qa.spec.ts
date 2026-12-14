// QA (glanceability US-007): edges of always on top / compact / bounds persistence that the story
// spec does not cover, in the built app on an isolated userData dir.
// - Bounds hygiene: nothing written for an untouched window; a move saved after it settles; a
//   move right before quit flushed on quit; the file stays 0600; bounds never cross IPC (renderer
//   reads / sets the four booleans only).
// - Restart in compact from an off-screen saved rect: clamped onto a display, compact re-applied.
// - A hand-edited file (compact on, no normalBounds): leaving compact gives the default size at
//   the same top-right, on screen.
// - Rapid toggles (menu / tray / drawer interleaved) end consistent and restore exactly.
// - The window re-created after a renderer-initiated close keeps compact / always on top.
// - The Cmd+Shift+C accelerator is registered on the application menu item (real key events
//   cannot reach the macOS menu bar from Playwright; the item is what the key runs).
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  chooseCompactScale,
  compactContentSize,
  DEFAULT_WINDOW_SIZE,
  type DisplayInfo,
  type Rect
} from '../src/main/windowState'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const COMPACT_ID = 'compact-window'
const ON_TOP_ID = 'always-on-top'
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

interface Started {
  launched: LaunchedApp
  app: ElectronApplication
  window: Page
  dir: string
}

async function start(userDataDir = makeUserDataDir()): Promise<Started> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  return { launched, app: launched.app, window, dir: userDataDir }
}

async function quit(started: Started): Promise<void> {
  await started.app.close()
  apps.splice(apps.indexOf(started.launched), 1)
}

interface WinInfo {
  bounds: Rect
  content: Rect
  alwaysOnTop: boolean
  resizable: boolean
  display: DisplayInfo
}

const winInfo = (app: ElectronApplication): Promise<WinInfo> =>
  app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    const bounds = win.getBounds()
    const display = screen.getDisplayMatching(bounds)
    return {
      bounds,
      content: win.getContentBounds(),
      alwaysOnTop: win.isAlwaysOnTop(),
      resizable: win.isResizable(),
      display: { workArea: display.workArea, scaleFactor: display.scaleFactor }
    }
  })

const setContentBounds = (app: ElectronApplication, r: Rect): Promise<void> =>
  app.evaluate(({ BrowserWindow }, rect) => {
    BrowserWindow.getAllWindows()[0]!.setContentBounds(rect)
  }, r)

const clickMenu = (app: ElectronApplication, id: string): Promise<void> =>
  app.evaluate(({ Menu }, itemId) => {
    Menu.getApplicationMenu()!.getMenuItemById(itemId)!.click()
  }, id)

const menuChecked = (app: ElectronApplication, id: string): Promise<boolean | undefined> =>
  app.evaluate(
    ({ Menu }, itemId) => Menu.getApplicationMenu()?.getMenuItemById(itemId)?.checked,
    id
  )

const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  app.evaluate(
    (_e, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )

const prefsPath = (dir: string): string => join(dir, 'preferences.json')
function prefsFile(dir: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(prefsPath(dir), 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function normalRect(display: DisplayInfo, width: number, height: number): Rect {
  const wa = display.workArea
  return {
    x: wa.x + 40,
    y: wa.y + 50,
    width: Math.min(width, wa.width - 80),
    height: Math.min(height, wa.height - 80)
  }
}

const onDisplay = (b: Rect, wa: Rect): boolean =>
  b.x >= wa.x &&
  b.y >= wa.y &&
  b.x + b.width <= wa.x + wa.width &&
  b.y + b.height <= wa.y + wa.height

const API_NAME = 'pixelOffice'

test('QA: bounds written only after a settled move and on quit, file 0600, never over IPC', async () => {
  test.setTimeout(120_000)
  const first = await start()
  const { app, window, dir } = first
  // Untouched window: no bounds written (opening rect is not saved).
  await sleep(1_200)
  expect(prefsFile(dir)?.['bounds']).toBeUndefined()

  // Renderer side: booleans only; bounds refused and never returned.
  const ipc = await window.evaluate(async (name) => {
    const po = (window as unknown as Record<string, PixelOfficeApi>)[name]!
    const got = (await po.getPrefs()) as unknown as Record<string, unknown>
    const tries: string[] = []
    for (const [key, value] of [
      ['bounds', { x: 0, y: 0, width: 500, height: 400 }],
      ['normalBounds', { x: 0, y: 0, width: 500, height: 400 }],
      ['compact', 'yes'],
      ['__proto__', true]
    ] as const) {
      try {
        await (po.setPref as unknown as (k: string, v: unknown) => Promise<unknown>)(key, value)
        tries.push(`${key}: accepted`)
      } catch {
        tries.push(`${key}: refused`)
      }
    }
    const pushed: unknown[] = []
    const off = po.onPrefs((p) => pushed.push(p))
    await po.setPref('hideTargets', true)
    await new Promise((r) => setTimeout(r, 200))
    off()
    return { keys: Object.keys(got).sort(), tries, pushed }
  }, API_NAME)
  // office-life US-007 added ambientLife / dayNight / sound; replay US-005 recordSessions.
  const BOOLEAN_KEYS = [
    'alwaysOnTop',
    'ambientLife',
    'compact',
    'dayNight',
    'hideTargets',
    'notifications',
    'recordSessions',
    'sound'
  ]
  expect(ipc.keys).toEqual(BOOLEAN_KEYS)
  expect(ipc.tries).toEqual([
    'bounds: refused',
    'normalBounds: refused',
    'compact: refused',
    '__proto__: refused'
  ])
  for (const p of ipc.pushed) {
    expect(Object.keys(p as object).sort()).toEqual(BOOLEAN_KEYS)
  }
  expect(prefsFile(dir)?.['bounds']).toBeUndefined()

  // A move is saved once it settles (debounced 500 ms).
  const wa = (await winInfo(app)).display
  await setContentBounds(app, normalRect(wa, 800, 560))
  const moved = (await winInfo(app)).bounds
  await expect.poll(() => prefsFile(dir)?.['bounds'], { timeout: 5_000 }).toEqual(moved)
  expect(statSync(prefsPath(dir)).mode & 0o777).toBe(0o600)

  // A move right before quit is flushed on quit (no 500 ms wait).
  const r2 = { ...normalRect(wa, 760, 520), x: normalRect(wa, 760, 520).x + 17 }
  await setContentBounds(app, r2)
  const last = (await winInfo(app)).bounds
  await quit(first)
  expect(prefsFile(dir)?.['bounds']).toEqual(last)
  expect(statSync(prefsPath(dir)).mode & 0o777).toBe(0o600)

  const again = await start(dir)
  await expect.poll(async () => (await winInfo(again.app)).bounds).toEqual(last)
})

test('QA: relaunch in compact from an off-screen saved rect → clamped onto a display, compact re-applied', async () => {
  const dir = makeUserDataDir()
  // Normal bounds on a display that no longer exists; the compact rect far off as well.
  writeFileSync(
    prefsPath(dir),
    `${JSON.stringify({
      notifications: true,
      alwaysOnTop: true,
      compact: true,
      hideTargets: false,
      bounds: { x: -40_000, y: 30_000, width: 980, height: 574 },
      normalBounds: { x: -40_000, y: 30_000, width: 1300, height: 900 }
    })}\n`,
    { mode: 0o600 }
  )
  const s = await start(dir)
  const info = await winInfo(s.app)
  expect(onDisplay(info.bounds, info.display.workArea)).toBe(true)
  expect(info.resizable).toBe(false)
  expect(info.alwaysOnTop).toBe(true)
  expect(await menuChecked(s.app, COMPACT_ID)).toBe(true)
  // Compact size for this display, never larger than the opening content.
  const sizes = [1, 2].map((k) => compactContentSize(k, info.display.scaleFactor))
  expect(sizes.map((z) => [z.width, z.height])).toContainEqual([
    info.content.width,
    info.content.height
  ])
  // normalBounds kept (not overwritten by the compact rect).
  expect(prefsFile(dir)?.['normalBounds']).toEqual({
    x: -40_000,
    y: 30_000,
    width: 1300,
    height: 900
  })
  // Leaving: the remembered rect, clamped onto the display that is there.
  await clickMenu(s.app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(s.app)).resizable).toBe(true)
  const out = await winInfo(s.app)
  expect(onDisplay(out.bounds, out.display.workArea)).toBe(true)
  expect(out.bounds.width).toBe(Math.min(1300, out.display.workArea.width))
  expect(out.bounds.height).toBe(Math.min(900, out.display.workArea.height))
  expect(prefsFile(dir)?.['normalBounds']).toBeUndefined()
})

test('QA: hand-edited compact without normalBounds → leaving gives the default size at the top-right', async () => {
  const dir = makeUserDataDir()
  writeFileSync(
    prefsPath(dir),
    `${JSON.stringify({ notifications: true, alwaysOnTop: false, compact: true, hideTargets: false })}\n`,
    { mode: 0o600 }
  )
  const s = await start(dir)
  await expect.poll(async () => (await winInfo(s.app)).resizable).toBe(false)
  const compact = await winInfo(s.app)
  await clickTray(s.app, 'Compact window')
  await expect.poll(async () => (await winInfo(s.app)).resizable).toBe(true)
  const out = await winInfo(s.app)
  const wa = out.display.workArea
  expect(onDisplay(out.bounds, wa)).toBe(true)
  expect(out.bounds.width).toBe(Math.min(DEFAULT_WINDOW_SIZE.width, wa.width))
  expect(out.bounds.height).toBe(Math.min(DEFAULT_WINDOW_SIZE.height, wa.height))
  // Top-right corner kept unless that would leave the work area.
  const right = compact.bounds.x + compact.bounds.width
  if (right - out.bounds.width >= wa.x) expect(out.bounds.x + out.bounds.width).toBe(right)
  expect(out.bounds.y).toBe(Math.min(compact.bounds.y, wa.y + wa.height - out.bounds.height))
})

test('QA: rapid interleaved compact toggles end consistent and restore the exact bounds', async () => {
  const s = await start()
  const { app, window, dir } = s
  await setContentBounds(app, normalRect((await winInfo(app)).display, 1000, 680))
  await sleep(700)
  const before = await winInfo(app)
  // 5 toggles without waiting: menu, tray, menu, tray, menu → compact on.
  await clickMenu(app, COMPACT_ID)
  await clickTray(app, 'Compact window')
  await clickMenu(app, COMPACT_ID)
  await clickTray(app, 'Compact window')
  await clickMenu(app, COMPACT_ID)
  const frame = {
    width: before.bounds.width - before.content.width,
    height: before.bounds.height - before.content.height
  }
  const want = compactContentSize(
    chooseCompactScale(before.content, frame, before.display),
    before.display.scaleFactor
  )
  await expect
    .poll(async () => {
      const c = (await winInfo(app)).content
      return [c.width, c.height]
    })
    .toEqual([want.width, want.height])
  expect(await menuChecked(app, COMPACT_ID)).toBe(true)
  expect(prefsFile(dir)).toMatchObject({ compact: true, normalBounds: before.bounds })
  // Drawer on then off quickly.
  await openDrawer(window)
  const box = window.getByTestId('setting-compact')
  await expect(box).toBeChecked()
  await box.click()
  await expect.poll(async () => (await winInfo(app)).bounds).toEqual(before.bounds)
  expect((await winInfo(app)).resizable).toBe(true)
  expect(await menuChecked(app, COMPACT_ID)).toBe(false)
  expect(prefsFile(dir)?.['normalBounds']).toBeUndefined()
  // The restored rect is what a relaunch opens with.
  await expect.poll(() => prefsFile(dir)?.['bounds'], { timeout: 5_000 }).toEqual(before.bounds)
})

test('QA: a window re-created after a renderer-initiated close keeps compact and always on top', async () => {
  const s = await start()
  const { app, window } = s
  await setContentBounds(app, normalRect((await winInfo(app)).display, 1000, 680))
  await sleep(700)
  const before = await winInfo(app)
  await clickMenu(app, ON_TOP_ID)
  await clickMenu(app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(app)).resizable).toBe(false)
  await sleep(700)
  const compact = await winInfo(app)
  await window.evaluate(() => window.close())
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
    .toBe(0)
  const opened = app.waitForEvent('window')
  expect(await clickTray(app, 'Show Pixel Office')).toBe(true)
  await opened
  await expect.poll(async () => (await winInfo(app)).content).toEqual(compact.content)
  const info = await winInfo(app)
  expect(info.resizable).toBe(false)
  expect(info.alwaysOnTop).toBe(true)
  await clickMenu(app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(app)).bounds).toEqual(before.bounds)
})

test('QA: compact toggled while the window is destroyed → the re-created window is compact; leaving restores the pre-close rect', async () => {
  const s = await start()
  const { app, window } = s
  await setContentBounds(app, normalRect((await winInfo(app)).display, 1000, 680))
  await sleep(700)
  const before = await winInfo(app)
  await window.evaluate(() => window.close())
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
    .toBe(0)
  expect(await clickTray(app, 'Compact window')).toBe(true)
  const opened = app.waitForEvent('window')
  expect(await clickTray(app, 'Show Pixel Office')).toBe(true)
  await opened
  await expect.poll(async () => (await winInfo(app)).resizable).toBe(false)
  await clickMenu(app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(app)).resizable).toBe(true)
  const out = await winInfo(app)
  expect(onDisplay(out.bounds, out.display.workArea)).toBe(true)
  test.info().annotations.push({
    type: 'restore after compact entered with no window',
    description: `before ${JSON.stringify(before.bounds)} → after ${JSON.stringify(out.bounds)}`
  })
  // US-008 closed QA US-007 m1: the pre-close rect is restored exactly (was an annotation).
  expect(out.bounds).toEqual(before.bounds)
})
