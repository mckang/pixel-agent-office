// office-renderer US-001: office canvas (integer scale, letterbox, code-drawn room), panel
// drawer (button + shortcut, state kept), loop paused while hidden. Built app, isolated userData.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  hookEvent,
  launchApp,
  listeningStatus,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const WORLD = { width: 480, height: 272 }

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(): Promise<Page> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  // The first frame has been drawn once the loop went to sleep.
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')
  return window
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')
const drawer = (window: Page): Locator => window.getByRole('complementary', { name: 'Panels' })
const toggle = (window: Page): Locator => window.getByRole('button', { name: 'Toggle panels' })

interface Geometry {
  dpr: number
  scale: number
  canvas: { width: number; height: number; css: DOMRect }
  view: DOMRect
  statusBar: DOMRect
  inner: { width: number; height: number }
}

function geometry(window: Page): Promise<Geometry> {
  return window.evaluate(() => {
    const world = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const view = document.querySelector<HTMLElement>('[data-testid="office-view"]')!
    const status = document.querySelector<HTMLElement>('.status-bar')!
    return {
      dpr: globalThis.devicePixelRatio,
      scale: Number(world.dataset['scale']),
      canvas: {
        width: world.width,
        height: world.height,
        css: world.getBoundingClientRect().toJSON() as DOMRect
      },
      view: view.getBoundingClientRect().toJSON() as DOMRect,
      statusBar: status.getBoundingClientRect().toJSON() as DOMRect,
      inner: { width: globalThis.innerWidth, height: globalThis.innerHeight }
    }
  })
}

/** Checks AC1 for the current window size; returns the scale. */
async function expectIntegerFit(window: Page): Promise<number> {
  const g = await geometry(window)
  // The office fills the window above the status bar.
  expect(g.view.x).toBe(0)
  expect(g.view.y).toBe(0)
  expect(g.view.width).toBe(g.inner.width)
  expect(Math.abs(g.view.bottom - g.statusBar.top)).toBeLessThanOrEqual(1)
  expect(Math.abs(g.statusBar.bottom - g.inner.height)).toBeLessThanOrEqual(1)
  // Largest whole scale (device pixels) that fits; backing store = world × scale.
  const expected = Math.max(
    1,
    Math.floor(
      Math.min((g.view.width * g.dpr) / WORLD.width, (g.view.height * g.dpr) / WORLD.height)
    )
  )
  expect(g.scale).toBe(expected)
  expect(Number.isInteger(g.scale)).toBe(true)
  expect(g.canvas.width).toBe(WORLD.width * g.scale)
  expect(g.canvas.height).toBe(WORLD.height * g.scale)
  expect(g.canvas.css.width * g.dpr).toBeCloseTo(g.canvas.width, 3)
  expect(g.canvas.css.height * g.dpr).toBeCloseTo(g.canvas.height, 3)
  // Letterboxed: centred within a device pixel, inside the view.
  const left = g.canvas.css.x - g.view.x
  const top = g.canvas.css.y - g.view.y
  expect(Math.abs(left - (g.view.width - g.canvas.css.width) / 2)).toBeLessThanOrEqual(1)
  expect(Math.abs(top - (g.view.height - g.canvas.css.height) / 2)).toBeLessThanOrEqual(1)
  expect(left).toBeGreaterThanOrEqual(0)
  expect(top).toBeGreaterThanOrEqual(0)
  return g.scale
}

/** Every world pixel is a uniform scale × scale block (nearest-neighbour, no smoothing). */
async function expectCrispBlocks(window: Page, scale: number): Promise<void> {
  const result = await window.evaluate((s) => {
    const world = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const ctx = world.getContext('2d')!
    let mismatches = 0
    let blocks = 0
    // Sample world pixels across the room (bookshelf, desks, door, walls, floor).
    for (let wy = 1; wy < 272; wy += 9) {
      for (let wx = 1; wx < 480; wx += 13) {
        const data = ctx.getImageData(wx * s, wy * s, s, s).data
        blocks++
        for (let i = 4; i < data.length; i += 4) {
          if (
            data[i] !== data[0] ||
            data[i + 1] !== data[1] ||
            data[i + 2] !== data[2] ||
            data[i + 3] !== 255
          ) {
            mismatches++
            break
          }
        }
      }
    }
    return { mismatches, blocks, smoothing: ctx.imageSmoothingEnabled }
  }, scale)
  expect(result.blocks).toBeGreaterThan(500)
  expect(result.mismatches).toBe(0)
  expect(result.smoothing).toBe(false)
}

async function setContentSize(width: number, height: number): Promise<void> {
  await launched!.app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.w, size.h),
    { w: width, h: height }
  )
}

test('AC1/AC2: the code-drawn office fills the window above the status bar at an integer scale', async () => {
  const window = await start()
  await expect(window.getByRole('status')).toBeVisible()
  const scale = await expectIntegerFit(window)
  await expectCrispBlocks(window, scale)

  // The room is drawn: many distinct colours, and the doorway (dark) differs from the wall.
  const colours = await window.evaluate((s) => {
    const world = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const data = world.getContext('2d')!.getImageData(0, 0, world.width, world.height).data
    const seen = new Set<number>()
    for (let i = 0; i < data.length; i += 4 * 7) {
      seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2])
    }
    const at = (wx: number, wy: number): number[] => {
      const p = world.getContext('2d')!.getImageData(wx * s, wy * s, 1, 1).data
      return [p[0], p[1], p[2]]
    }
    return { distinct: seen.size, doorway: at(28, 266), wall: at(160, 266) }
  }, scale)
  expect(colours.distinct).toBeGreaterThan(30)
  expect(colours.doorway).toEqual([0x14, 0x10, 0x18])
  expect(colours.wall).not.toEqual(colours.doorway)

  // No external assets: nothing but the bundle's own script/style was fetched, no images.
  const resources = await window.evaluate(() =>
    performance.getEntriesByType('resource').map((entry) => entry.name)
  )
  const origin = new URL(window.url()).origin
  for (const url of resources) {
    // Only the app origin (app://pixel-office): no file: or other-origin loads (QA m4).
    expect(url.startsWith(`${origin}/`)).toBe(true)
    expect(url).not.toMatch(/^file:/i)
    expect(url).not.toMatch(/\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i)
  }
  expect(await window.locator('img').count()).toBe(0)

  // The text overlay covers the office at device-pixel resolution.
  const overlay = await window.evaluate(() => {
    const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
    const view = document.querySelector<HTMLElement>('[data-testid="office-view"]')!
    return {
      width: el.width,
      height: el.height,
      expectedWidth: Math.round(view.clientWidth * globalThis.devicePixelRatio),
      expectedHeight: Math.round(view.clientHeight * globalThis.devicePixelRatio)
    }
  })
  expect([overlay.width, overlay.height]).toEqual([overlay.expectedWidth, overlay.expectedHeight])

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-room.png') })
})

test('AC1: the scale stays an integer (and the world letterboxed) across window resizes', async () => {
  const window = await start()
  const scales: number[] = []
  for (const [w, h] of [
    [700, 420],
    [1000, 640],
    [1290, 650],
    [520, 330],
    [1100, 720]
  ]) {
    await setContentSize(w, h)
    await expect
      .poll(async () => {
        const g = await geometry(window)
        return g.inner.width === w && g.inner.height === h
      })
      .toBe(true)
    // Wait for the ResizeObserver → layout → redraw to settle.
    await expect
      .poll(async () => {
        try {
          await expectIntegerFit(window)
          return true
        } catch {
          return false
        }
      })
      .toBe(true)
    const scale = await expectIntegerFit(window)
    await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')
    await expectCrispBlocks(window, scale)
    scales.push(scale)
  }
  // The sizes above span more than one scale step.
  expect(new Set(scales).size).toBeGreaterThan(1)
})

test('AC3: the drawer toggles via [≡] and Cmd+\\, closes on Escape, and keeps panel state', async () => {
  const window = await start()
  const status = window.getByRole('status')

  // Closed at start: the office is the main view.
  await expect(drawer(window)).toBeHidden()
  await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
  await expect(status).toBeVisible()

  await toggle(window).click()
  await expect(drawer(window)).toBeVisible()
  await expect(toggle(window)).toHaveAttribute('aria-expanded', 'true')
  await expect(drawer(window).getByRole('heading', { name: 'Sessions' })).toBeVisible()
  await expect(drawer(window).getByRole('heading', { name: 'Claude Code hooks' })).toBeVisible()
  await expect(drawer(window).getByRole('heading', { name: 'Debug event log' })).toBeVisible()
  await expect(drawer(window).locator('.version')).toHaveText(/^v\d+\.\d+\.\d+/)
  await expect(status).toBeVisible()

  // Local panel state: collapse the debug log, then close and reopen the drawer.
  await drawer(window).getByRole('button', { name: 'Hide', exact: true }).click()
  await expect(drawer(window).getByRole('button', { name: 'Show', exact: true })).toBeVisible()

  await window.keyboard.press('Meta+Backslash')
  await expect(drawer(window)).toBeHidden()
  await expect(status).toBeVisible()

  // Events keep flowing into the (mounted) panels while the drawer is closed.
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, hookEvent('SessionStart'))).status).toBe(202)
  expect(
    (
      await postEvent(
        launched!.port,
        token,
        hookEvent('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/tmp/a.ts' } })
      )
    ).status
  ).toBe(202)
  await expect(window.locator('.debug-log-row')).toHaveCount(2)

  await window.keyboard.press('Meta+Backslash')
  await expect(drawer(window)).toBeVisible()
  await expect(drawer(window).getByRole('button', { name: 'Show', exact: true })).toBeVisible()
  await expect(drawer(window).locator('[data-session-id="e2e-session"]')).toBeVisible()
  await drawer(window).getByRole('button', { name: 'Show', exact: true }).click()
  await expect(drawer(window).locator('.debug-log-row')).toHaveCount(2)
  await expect(drawer(window).locator('.debug-log-row').first()).toBeVisible()

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-drawer.png') })

  // Focus was inside the drawer (the Show button): Escape moves it to the toggle (QA m2).
  await expect(drawer(window).getByRole('button', { name: 'Hide', exact: true })).toBeFocused()
  await window.keyboard.press('Escape')
  await expect(drawer(window)).toBeHidden()
  await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle(window)).toBeFocused()
  // Escape on a closed drawer does nothing; the button opens it again.
  await window.keyboard.press('Escape')
  await expect(drawer(window)).toBeHidden()
  await toggle(window).click()
  await expect(drawer(window)).toBeVisible()
  await toggle(window).click()
  await expect(drawer(window)).toBeHidden()
  await expect(status).toBeVisible()
})

test('QA m2: Escape cancels an open Hooks preview first, then closes the drawer', async () => {
  const window = await start()
  await toggle(window).click()
  const install = drawer(window).getByRole('button', { name: 'Install hooks', exact: true })
  await install.click()
  const preview = drawer(window).getByRole('dialog')
  await expect(preview).toBeVisible()

  await window.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expect(drawer(window)).toBeVisible()
  await expect(install).toBeFocused()
  await expect(drawer(window).getByTestId('hooks-status')).toHaveText('Not installed')

  await window.keyboard.press('Escape')
  await expect(drawer(window)).toBeHidden()
  await expect(toggle(window)).toBeFocused()
})

test('QA m1: the window keeps a minimum content size that fits the room at scale 1', async () => {
  const window = await start()
  await setContentSize(200, 150)
  const size = await launched!.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getContentSize()
  )
  expect(size[0]).toBeGreaterThanOrEqual(496)
  expect(size[1]).toBeGreaterThanOrEqual(320)
  await expect(canvas(window)).toHaveAttribute('data-scale', /^[1-9]\d*$/)
  await expect
    .poll(async () => {
      try {
        await expectIntegerFit(window)
        return true
      } catch {
        return false
      }
    })
    .toBe(true)
})

/** Overrides what the page reports for document.visibilityState and fires visibilitychange. */
async function emulateVisibility(window: Page, state: 'hidden' | 'visible'): Promise<void> {
  await window.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => next === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

// Playwright's Electron loader appends --disable-renderer-backgrounding and
// --disable-backgrounding-occluded-windows, so under test a hidden/minimised BrowserWindow keeps
// reporting 'visible'. The page's visibility signal is therefore emulated here; the loop's
// reaction to it is unit-tested (tests/unit/engine.loop.test.ts). In a normal launch Electron
// (backgroundThrottling on by default) reports 'hidden' for hidden/minimised windows.
test('AC4: the render loop stops while the page is hidden and resumes when visible @perf', async () => {
  const window = await start()
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide())
  await emulateVisibility(window, 'hidden')
  await expect(canvas(window)).toHaveAttribute('data-loop', 'stopped')
  // A resize while hidden schedules nothing.
  await setContentSize(900, 600)
  await window.waitForTimeout(300)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'stopped')

  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show())
  await emulateVisibility(window, 'visible')
  // Redrawn once (at the new size), then asleep again: nothing animates yet.
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')
  await expect
    .poll(async () => {
      try {
        await expectIntegerFit(window)
        return true
      } catch {
        return false
      }
    })
    .toBe(true)
  await expectCrispBlocks(window, await expectIntegerFit(window))
})
