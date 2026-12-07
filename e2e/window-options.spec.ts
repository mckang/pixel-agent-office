// glanceability US-007: always on top and compact window, in the built app on an isolated
// userData dir.
// - AC1: the drawer setting (and the tray, the app menu) toggles always on top; persisted.
// - AC2: View › Compact Window (Cmd+Shift+C, also the tray and the drawer) → office-only content
//   (integer scale 1–2 of 480 × 272 + the status bar, no letterbox), drawer closed, top-right
//   corner kept; toggling back restores the previous bounds exactly.
// - AC3: bounds, compact and always on top survive a relaunch; saved bounds off-screen or larger
//   than the display are clamped onto a visible display.
// - AC4: at both compact scales, a crowded office keeps markers visible and not under nameplates,
//   bubbles inside the canvas and clear of each other, the nameplates and the drawer toggle; the
//   compact detail panel docks away from the selected character.
// - Carry-over (QA US-006 m1): a session selected elsewhere is scrolled into view in the list.
// Window geometry is read from the real display (`screen.getDisplayMatching`), so expectations
// follow the machine's work area and scale factor. Menus are clicked through Electron's own
// MenuItem objects (Playwright's key events never reach the macOS menu bar).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { Pose } from '../src/renderer/engine/characters'
import { MARKER_HEIGHT, MARKER_WIDTH, markerPosition } from '../src/renderer/engine/cues'
import { characterBox } from '../src/renderer/engine/hit'
import { HIGHLIGHT, HIGHLIGHT_LIGHT } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
import {
  chooseCompactScale,
  compactContentSize,
  STATUS_BAR_HEIGHT,
  type DisplayInfo,
  type Rect
} from '../src/main/windowState'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')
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
  send: (body: Record<string, unknown>) => Promise<void>
}

async function start(userDataDir = makeUserDataDir()): Promise<Started> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  const token = readToken(userDataDir)
  const send = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  return { launched, app: launched.app, window, send }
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

function winInfo(app: ElectronApplication): Promise<WinInfo> {
  return app.evaluate(({ BrowserWindow, screen }) => {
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
}

function setContentBounds(app: ElectronApplication, rect: Rect): Promise<void> {
  return app.evaluate(({ BrowserWindow }, r) => {
    BrowserWindow.getAllWindows()[0]!.setContentBounds(r)
  }, rect)
}

function menuItem(
  app: ElectronApplication,
  id: string
): Promise<{ checked: boolean; accelerator?: string } | undefined> {
  return app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId)
    return item ? { checked: item.checked, accelerator: item.accelerator ?? undefined } : undefined
  }, id)
}

function clickMenu(app: ElectronApplication, id: string): Promise<void> {
  return app.evaluate(({ Menu }, itemId) => {
    Menu.getApplicationMenu()!.getMenuItemById(itemId)!.click()
  }, id)
}

function trayProbe(app: ElectronApplication): Promise<TrayProbe | undefined> {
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

const trayChecked = async (app: ElectronApplication, label: string): Promise<unknown> =>
  (await trayProbe(app))?.items.find((i) => i.label === label)?.checked

function prefsFile(userDataDir: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')) as Record<
      string,
      unknown
    >
  } catch {
    return {}
  }
}

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

const drawer = (window: Page): Locator => window.getByRole('complementary', { name: 'Panels' })
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** A normal-mode content rect on the window's display: `size` (shrunk to fit), near its top-left. */
function normalRect(display: DisplayInfo, width: number, height: number): Rect {
  const wa = display.workArea
  const w = Math.min(width, wa.width - 80)
  const h = Math.min(height, wa.height - 80)
  return { x: wa.x + 40, y: wa.y + 50, width: w, height: h }
}

/** The compact content size the app must pick from this normal window. */
function expectedCompact(info: WinInfo): { scale: number; width: number; height: number } {
  const frame = {
    width: info.bounds.width - info.content.width,
    height: info.bounds.height - info.content.height
  }
  const scale = chooseCompactScale(info.content, frame, info.display)
  return { scale, ...compactContentSize(scale, info.display.scaleFactor) }
}

/** Checks the compact geometry of the current window against the normal window it came from. */
async function expectCompactFrom(started: Started, before: WinInfo): Promise<void> {
  const { app, window } = started
  const want = expectedCompact(before)
  await expect
    .poll(async () => {
      const c = (await winInfo(app)).content
      return [c.width, c.height]
    })
    .toEqual([want.width, want.height])
  const after = await winInfo(app)
  // Top-right corner kept (unless that would leave the work area; the test rect is well inside).
  expect(after.content.x + after.content.width).toBe(before.content.x + before.content.width)
  expect(after.bounds.y).toBe(before.bounds.y)
  expect(after.resizable).toBe(false)
  await expect(drawer(window)).toBeHidden()
  // Office only: the status bar is the fixed 30 px and the world fills the rest, no letterbox.
  const layout = await window.evaluate(() => {
    const bar = document.querySelector('.status-bar')!.getBoundingClientRect()
    const office = document.querySelector('[data-testid="office-view"]')!.getBoundingClientRect()
    return { bar: bar.height, office: [office.width, office.height], dpr: devicePixelRatio }
  })
  expect(layout.bar).toBe(STATUS_BAR_HEIGHT)
  expect(layout.office).toEqual([want.width, want.height - STATUS_BAR_HEIGHT])
  await expect
    .poll(async () => {
      const v = (await scene(window)).view
      return v && { left: v.left, top: v.top }
    })
    .toEqual({ left: 0, top: 0 })
  const v = (await scene(window)).view!
  expect(v.scale).toBe(Math.max(1, Math.ceil(want.scale * layout.dpr - 1e-9)))
}

// ---------------------------------------------------------------------------------------------

test('AC1: the drawer setting, the tray and the app menu toggle always on top; persisted', async () => {
  const first = await start()
  const { app, window } = first
  const dir = first.launched.userDataDir
  expect((await winInfo(app)).alwaysOnTop).toBe(false)
  await openDrawer(window)
  const box = window.getByTestId('setting-always-on-top')
  await expect(box).toBeEnabled()
  await expect(box).not.toBeChecked()

  await box.click()
  await expect(box).toBeChecked()
  await expect.poll(async () => (await winInfo(app)).alwaysOnTop).toBe(true)
  await expect.poll(() => trayChecked(app, 'Always on top')).toBe(true)
  await expect.poll(async () => (await menuItem(app, ON_TOP_ID))?.checked).toBe(true)
  expect(prefsFile(dir)['alwaysOnTop']).toBe(true)

  // Off from the app menu: the drawer checkbox follows the push.
  await clickMenu(app, ON_TOP_ID)
  await expect.poll(async () => (await winInfo(app)).alwaysOnTop).toBe(false)
  await expect(box).not.toBeChecked()
  // On from the tray.
  expect(await clickTray(app, 'Always on top')).toBe(true)
  await expect(box).toBeChecked()
  await expect.poll(async () => (await winInfo(app)).alwaysOnTop).toBe(true)
  await quit(first)

  const again = await start(dir)
  expect((await winInfo(again.app)).alwaysOnTop).toBe(true)
  expect((await menuItem(again.app, ON_TOP_ID))?.checked).toBe(true)
  await openDrawer(again.window)
  await expect(again.window.getByTestId('setting-always-on-top')).toBeChecked()
})

test('AC2: compact from the app menu (Cmd+Shift+C), the tray and the drawer; back restores the bounds', async () => {
  const started = await start()
  const { app, window } = started
  const dir = started.launched.userDataDir
  expect(await menuItem(app, COMPACT_ID)).toEqual({
    checked: false,
    accelerator: 'CommandOrControl+Shift+C'
  })
  for (const [label, size] of [
    ['large', [1100, 720]],
    ['small', [700, 480]]
  ] as const) {
    await setContentBounds(app, normalRect((await winInfo(app)).display, size[0], size[1]))
    await sleep(300)
    const before = await winInfo(app)
    await openDrawer(window)

    // 1. App menu item (the Cmd+Shift+C accelerator runs the same item).
    await clickMenu(app, COMPACT_ID)
    await expectCompactFrom(started, before)
    expect((await menuItem(app, COMPACT_ID))?.checked).toBe(true)
    await expect.poll(() => trayChecked(app, 'Compact window')).toBe(true)
    expect(prefsFile(dir)).toMatchObject({ compact: true, normalBounds: before.bounds })
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await window.screenshot({ path: join(EVIDENCE_DIR, `US-007-compact-${label}.png`) })
    // 2. Back from the tray: the exact previous bounds.
    expect(await clickTray(app, 'Compact window')).toBe(true)
    await expect.poll(async () => (await winInfo(app)).bounds).toEqual(before.bounds)
    expect((await winInfo(app)).resizable).toBe(true)
    expect((await menuItem(app, COMPACT_ID))?.checked).toBe(false)

    // 3. The drawer checkbox (the drawer closes as the window turns compact).
    await openDrawer(window)
    await window.getByTestId('setting-compact').click()
    await expectCompactFrom(started, before)
    await openDrawer(window)
    await expect(window.getByTestId('setting-compact')).toBeChecked()
    await window.getByTestId('setting-compact').click()
    await expect.poll(async () => (await winInfo(app)).bounds).toEqual(before.bounds)
    expect(prefsFile(dir)['compact']).toBe(false)
  }
})

test('AC3: position, size, compact and always on top survive a relaunch; saved bounds are clamped', async () => {
  test.setTimeout(120_000)
  const first = await start()
  const dir = first.launched.userDataDir
  await setContentBounds(first.app, normalRect((await winInfo(first.app)).display, 900, 600))
  // Saved after the move settles (debounced), not on every event.
  const normal = (await winInfo(first.app)).bounds
  await expect.poll(() => prefsFile(dir)['bounds']).toEqual(normal)
  await clickMenu(first.app, ON_TOP_ID)
  await clickMenu(first.app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(first.app)).resizable).toBe(false)
  const compactBounds = (await winInfo(first.app)).bounds
  await expect.poll(() => prefsFile(dir)['bounds']).toEqual(compactBounds)
  await quit(first)

  const second = await start(dir)
  await expect.poll(async () => (await winInfo(second.app)).bounds).toEqual(compactBounds)
  const info = await winInfo(second.app)
  expect(info.alwaysOnTop).toBe(true)
  expect(info.resizable).toBe(false)
  expect((await menuItem(second.app, COMPACT_ID))?.checked).toBe(true)
  // Leaving compact after the relaunch still restores the bounds from before compact.
  await clickMenu(second.app, COMPACT_ID)
  await expect.poll(async () => (await winInfo(second.app)).bounds).toEqual(normal)
  await quit(second)

  // Off every display / larger than any display: clamped into the matching display's work area.
  for (const bounds of [
    { x: -30_000, y: -20_000, width: 900, height: 600 },
    { x: 50_000, y: 40_000, width: 30_000, height: 20_000 }
  ]) {
    writeFileSync(
      join(dir, 'preferences.json'),
      `${JSON.stringify({ notifications: true, alwaysOnTop: false, compact: false, hideTargets: false, bounds })}\n`,
      { mode: 0o600 }
    )
    const third = await start(dir)
    const placed = await winInfo(third.app)
    const wa = placed.display.workArea
    expect(placed.bounds.x).toBeGreaterThanOrEqual(wa.x)
    expect(placed.bounds.y).toBeGreaterThanOrEqual(wa.y)
    expect(placed.bounds.x + placed.bounds.width).toBeLessThanOrEqual(wa.x + wa.width)
    expect(placed.bounds.y + placed.bounds.height).toBeLessThanOrEqual(wa.y + wa.height)
    if (bounds.width <= wa.width) expect(placed.bounds.width).toBe(bounds.width)
    else expect(placed.bounds.width).toBe(wa.width)
    expect(placed.alwaysOnTop).toBe(false)
    await quit(third)
  }
})

type Box = { x: number; y: number; w: number; h: number }
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Colour of world pixel (wx, wy) on the world canvas. */
function worldPixel(window: Page, wx: number, wy: number): Promise<string> {
  return window.getByTestId('office-canvas').evaluate(
    (el, [x, y]) => {
      const c = el as HTMLCanvasElement
      const s = Number(c.dataset['scale'])
      const d = c
        .getContext('2d')!
        .getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
      return `#${[d[0], d[1], d[2]].map((v) => v!.toString(16).padStart(2, '0')).join('')}`
    },
    [wx, wy] as const
  )
}

/** The drawer toggle's box in overlay device px (where bubbles and labels are measured). */
async function toggleBox(window: Page, dpr: number): Promise<Box> {
  const t = (await window.getByRole('button', { name: 'Toggle panels' }).boundingBox())!
  const area = (await window.getByTestId('office-view').boundingBox())!
  return {
    x: (t.x - area.x) * dpr,
    y: (t.y - area.y) * dpr,
    w: t.width * dpr,
    h: t.height * dpr
  }
}

/**
 * Office-renderer / approval-cue overlap rules on the current scene. `strict`: nameplates inside
 * the canvas, clear of each other and of the toggle; tool bubbles inside and clear of bubbles,
 * nameplates and the toggle; every marker painted, not under a nameplate or the toggle, with its
 * own approval bubble. `crowd`: approval bubbles over each other or under the toggle — approval
 * bubbles are always shown even without a free spot (bubbles.ts; crowding is glanceability US-008
 * m21), so these are compared with a normal window at the same scale instead.
 */
async function overlapProblems(window: Page): Promise<{ strict: string[]; crowd: string[] }> {
  const s = await scene(window)
  const v = s.view!
  const strict: string[] = []
  const crowd: string[] = []
  const toggle = await toggleBox(window, v.dpr)
  const outside = (b: Box): boolean =>
    b.x < 0 || b.y < 0 || b.x + b.w > v.width || b.y + b.h > v.height
  for (const [i, l] of s.labels.entries()) {
    if (outside(l)) strict.push(`label ${l.sessionId} outside the canvas`)
    if (intersects(l, toggle)) strict.push(`label ${l.sessionId} under the toggle`)
    for (const o of s.labels.slice(0, i)) {
      if (intersects(l, o)) strict.push(`labels ${l.sessionId} x ${o.sessionId}`)
    }
  }
  for (const b of s.bubbles) {
    if (outside(b)) strict.push(`bubble ${b.key} outside the canvas`)
    for (const l of s.labels)
      if (intersects(b, l)) strict.push(`bubble ${b.key} over label ${l.sessionId}`)
    for (const o of s.bubbles) {
      if (o.key >= b.key || !intersects(b, o)) continue
      const line = `bubbles ${b.key} x ${o.key}`
      if (b.kind === 'approval' && o.kind === 'approval') crowd.push(line)
      else strict.push(line)
    }
    if (intersects(b, toggle)) {
      if (b.kind === 'approval') crowd.push(`approval bubble ${b.key} under the toggle`)
      else strict.push(`bubble ${b.key} under the toggle`)
    }
  }
  const waiting = s.characters.filter((c) => c.attention === 'waiting')
  if (waiting.length !== 8) strict.push(`${waiting.length} marked (want 8)`)
  for (const c of waiting) {
    const pose = c.pose as Pose
    const top = markerPosition({ x: c.x, y: c.y, pose }, 1)
    const bottom = markerPosition({ x: c.x, y: c.y, pose }, 0)
    const box: Box = {
      x: Math.round(v.left * v.dpr) + top.x * v.scale,
      y: Math.round(v.top * v.dpr) + top.y * v.scale,
      w: MARKER_WIDTH * v.scale,
      h: (bottom.y + MARKER_HEIGHT - top.y) * v.scale
    }
    const colour = await worldPixel(window, bottom.x + 2, bottom.y + 2)
    if (![HIGHLIGHT, HIGHLIGHT_LIGHT].includes(colour))
      strict.push(`${c.key} marker pixel ${colour}`)
    for (const l of s.labels)
      if (intersects(box, l)) strict.push(`label ${l.sessionId} covers ${c.key} marker`)
    if (intersects(box, toggle)) strict.push(`toggle covers ${c.key} marker`)
    if (!s.bubbles.some((b) => b.key === c.key && b.kind === 'approval'))
      strict.push(`${c.key} has no approval bubble`)
  }
  return { strict, crowd }
}

/** Selects a character through the off-canvas keyboard list (same as clicking it). */
function selectCharacter(window: Page, key: string): Promise<void> {
  return window.evaluate((k) => {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[aria-label="Office characters"] button')
    ).find((b) => b.dataset['characterKey'] === k)
    button!.click()
  }, key)
}

/** CSS box of a character on the page. */
async function characterCss(
  window: Page,
  c: SceneSummary['characters'][number]
): Promise<{ x: number; y: number; width: number; height: number }> {
  const v = (await scene(window)).view!
  const area = (await window.getByTestId('office-view').boundingBox())!
  const b = characterBox({ x: c.x, y: c.y, pose: c.pose as Pose })
  const k = v.scale / v.dpr
  return {
    x: area.x + v.left + b.x * k,
    y: area.y + v.top + b.y * k,
    width: b.w * k,
    height: b.h * k
  }
}

test('AC4: compact at scale 1 and 2 keeps cues, nameplates and bubbles readable; panel docks away', async () => {
  test.setTimeout(180_000)
  const started = await start()
  const { app, window, send } = started
  const errors: string[] = []
  window.on('pageerror', (e) => errors.push(String(e)))
  window.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  // A crowded office: 8 sessions, main at the rack (Bash) + a reading subagent each; 4 wait for
  // an approval without agent_id (both agents scoped → 8 markers).
  for (let i = 0; i < 8; i++) {
    const sid = `cw-${i}`
    const base = {
      session_id: sid,
      cwd: `/Users/dev/work/${'long-project-name-'.repeat(2)}${i}`,
      permission_mode: 'default'
    }
    await send({ ...base, hook_event_name: 'SessionStart' })
    await send({
      ...base,
      hook_event_name: 'SubagentStart',
      agent_id: `${sid}-s`,
      agent_type: 'helper'
    })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `${sid}-b`,
      tool_input: { command: 'make' }
    })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: `${sid}-r`,
      tool_input: { file_path: '/x/README.md' },
      agent_id: `${sid}-s`,
      agent_type: 'helper'
    })
    if (i % 2 === 1) {
      await send({
        ...base,
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash'
      })
    }
  }
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '16', {
    timeout: 20_000
  })
  await waitSettled(window, 60_000)
  await expect(window.getByTestId('waiting-chip')).toHaveText('4 waiting')

  const problems: string[] = []
  const scales = new Set<number>()
  for (const [label, size] of [
    ['small', [700, 480]],
    ['large', [1100, 720]]
  ] as const) {
    await setContentBounds(app, normalRect((await winInfo(app)).display, size[0], size[1]))
    await sleep(300)
    const before = await winInfo(app)
    const want = expectedCompact(before)
    scales.add(want.scale)
    // Baseline: the same scale in a normal window just large enough for it (letterboxed).
    const c0 = before.content
    await setContentBounds(app, { ...c0, width: want.width + 16, height: want.height + 18 })
    await sleep(800)
    const baseline = await overlapProblems(window)
    await setContentBounds(app, c0)
    await sleep(300)
    await clickMenu(app, COMPACT_ID)
    await expectCompactFrom(started, before)
    await sleep(800)
    const where = `compact x${want.scale} @${before.display.scaleFactor}`
    const found = await overlapProblems(window)
    problems.push(...found.strict.map((p) => `${where}: ${p}`))
    // Crowded approval bubbles: compact may not hide any under the toggle that a normal window
    // shows, and only adds overlaps between approval bubbles (recorded).
    for (const line of found.crowd) {
      if (line.includes('under the toggle') && !baseline.crowd.includes(line))
        problems.push(`${where}: ${line} (not in the normal window)`)
    }
    const added = found.crowd.filter((line) => !baseline.crowd.includes(line))
    test.info().annotations.push({
      type: `${where} approval crowd (US-008 m21)`,
      description: `normal: ${baseline.crowd.length}, compact: ${found.crowd.length}; new: ${added.join('; ') || 'none'}`
    })
    problems.push(...baseline.strict.map((p) => `normal x${want.scale}: ${p}`))
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await window.getByTestId('office-view').screenshot({
      path: join(EVIDENCE_DIR, `US-007-compact-crowd-${label}.png`)
    })

    // Detail panel: a character on the right → panel on the left (and the other way round);
    // it never covers the selected character or the drawer toggle.
    const s = await scene(window)
    const present = s.characters.filter((c) => c.state === 'seated' || c.state === 'atPlace')
    const right = present.reduce((a, b) => (b.x > a.x ? b : a))
    const left = present.reduce((a, b) => (b.x < a.x ? b : a))
    for (const [c, side] of [
      [right, 'left'],
      [left, 'right']
    ] as const) {
      // The off-canvas keyboard list selects exactly like a click on the character.
      await selectCharacter(window, c.key)
      const panel = window.getByTestId('detail-panel')
      await expect(panel).toHaveAttribute('data-session-id', c.sessionId)
      await expect(panel).toHaveClass(new RegExp(`\\bdetail-panel-${side}\\b`))
      await expect(panel).toHaveClass(/\bdetail-panel-compact\b/)
      const p = (await panel.boundingBox())!
      const ch = await characterCss(window, c)
      const t = (await window.getByRole('button', { name: 'Toggle panels' }).boundingBox())!
      const over = (a: typeof p, b: typeof p): boolean =>
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
      if (over(p, ch)) problems.push(`${where}: panel covers the selected ${c.key}`)
      if (over(p, t)) problems.push(`${where}: panel covers the toggle`)
      await window.screenshot({
        path: join(EVIDENCE_DIR, `US-007-compact-panel-${label}-${side}.png`)
      })
      await window.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
    }
    await clickMenu(app, COMPACT_ID)
    await expect.poll(async () => (await winInfo(app)).bounds).toEqual(before.bounds)
  }
  test.info().annotations.push({ type: 'compact scales', description: [...scales].join(', ') })
  expect(problems).toEqual([])
  expect(errors).toEqual([])
})

test('carry-over QA US-006 m1: a session selected in the office is scrolled into view in the list', async () => {
  test.setTimeout(120_000)
  const { window, send } = await start()
  const ids = Array.from({ length: 40 }, (_, i) => `sc${String(i).padStart(2, '0')}`)
  for (const id of ids) {
    await send({ hook_event_name: 'SessionStart', session_id: id, cwd: `/Users/dev/work/${id}` })
  }
  await expect.poll(async () => (await scene(window)).characters.length).toBeGreaterThan(0)
  await openDrawer(window)
  const rows = window.locator('.sessions-panel .session')
  await expect(rows).toHaveCount(40)
  // The seated session listed last (the list puts the most recent event first).
  const seated = new Set((await scene(window)).characters.map((c) => c.sessionId))
  const order = await rows.evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).dataset['sessionId']!)
  )
  const target = order.filter((id) => seated.has(id)).at(-1)!
  const row = window.locator(`.sessions-panel .session[data-session-id="${target}"]`)
  const visible = (): Promise<boolean> =>
    row.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return !!hit && el.contains(hit)
    })
  expect(await visible()).toBe(false)

  await selectCharacter(window, `${target}/main`)
  await expect(row).toHaveClass(/\bsession-selected\b/)
  await expect.poll(visible).toBe(true)

  // Selected while the drawer is closed: scrolled into view when the drawer opens.
  await window.locator('.sessions-panel').evaluate((el) => (el.scrollTop = 0))
  await window.keyboard.press('Escape') // closes the drawer
  await expect(drawer(window)).toBeHidden()
  const first = order.find((id) => seated.has(id) && id !== target)!
  await selectCharacter(window, `${first}/main`)
  await openDrawer(window)
  const firstRow = window.locator(`.sessions-panel .session[data-session-id="${first}"]`)
  await expect(firstRow).toHaveClass(/\bsession-selected\b/)
  await expect
    .poll(() =>
      firstRow.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return !!hit && el.contains(hit)
      })
    )
    .toBe(true)
})
