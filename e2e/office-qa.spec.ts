// QA (office-renderer US-001): gaps beyond e2e/office.spec.ts — HiDPI / fractional DPR integer
// scaling with device-pixel-aligned placement, tiny windows, Hooks-preview state across the
// drawer, the shipped bundle having no image assets, and AC4 observed for real (hide/minimize
// with Chromium's normal backgrounding, i.e. launched without Playwright's switches).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import {
  appEnv,
  freePort,
  listeningStatus,
  localFetch,
  makeUserDataDir,
  openDrawer,
  projectRoot,
  socketPathOf
} from './helpers'

const WORLD = { width: 480, height: 272 }

interface Launched {
  app: ElectronApplication
  window: Page
  userDataDir: string
  port: number
}

let current: Launched | undefined

test.afterEach(async () => {
  if (!current) return
  await current.app.close()
  rmSync(current.userDataDir, { recursive: true, force: true })
  current = undefined
})

/** Like helpers.launchApp, with extra Chromium switches (e.g. a forced device scale factor). */
async function start(extraArgs: string[] = []): Promise<Page> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [...extraArgs, projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  current = { app, window, userDataDir, port }
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle')
  return window
}

async function setContentSize(width: number, height: number): Promise<void> {
  await current!.app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.w, size.h),
    { w: width, h: height }
  )
  await expect
    .poll(() => current!.window.evaluate(() => [innerWidth, innerHeight]))
    .toEqual([width, height])
}

interface Fit {
  dpr: number
  scale: number
  expected: number
  backing: [number, number]
  cssTimesDpr: [number, number]
  deviceOffset: [number, number]
  centredError: [number, number]
  crispMismatches: number
  smoothing: boolean
  statusVisible: boolean
}

/** Measures the world canvas against AC1 at the current size and DPR. */
function measure(window: Page): Promise<Fit> {
  return window.evaluate((world) => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const view = document.querySelector<HTMLElement>('[data-testid="office-view"]')!
    const status = document.querySelector<HTMLElement>('.status-bar')!
    const dpr = devicePixelRatio
    const c = canvas.getBoundingClientRect()
    const v = view.getBoundingClientRect()
    const s = status.getBoundingClientRect()
    const scale = Number(canvas.dataset['scale'])
    const expected = Math.max(
      1,
      Math.floor(Math.min((v.width * dpr) / world.width, (v.height * dpr) / world.height) + 1e-9)
    )
    const ctx = canvas.getContext('2d')!
    let crispMismatches = 0
    for (let wy = 2; wy < world.height; wy += 11) {
      for (let wx = 3; wx < world.width; wx += 17) {
        const d = ctx.getImageData(wx * scale, wy * scale, scale, scale).data
        for (let i = 4; i < d.length; i += 4) {
          if (d[i] !== d[0] || d[i + 1] !== d[1] || d[i + 2] !== d[2]) {
            crispMismatches++
            break
          }
        }
      }
    }
    const left = c.x - v.x
    const top = c.y - v.y
    return {
      dpr,
      scale,
      expected,
      backing: [canvas.width, canvas.height] as [number, number],
      cssTimesDpr: [c.width * dpr, c.height * dpr] as [number, number],
      // Fractional part of the canvas origin in device pixels (0 = aligned, no resampling).
      deviceOffset: [
        Math.abs(c.x * dpr - Math.round(c.x * dpr)),
        Math.abs(c.y * dpr - Math.round(c.y * dpr))
      ] as [number, number],
      centredError: [
        Math.abs(left - (v.width - c.width) / 2),
        Math.abs(top - (v.height - c.height) / 2)
      ] as [number, number],
      crispMismatches,
      smoothing: ctx.imageSmoothingEnabled,
      statusVisible: s.height > 0 && s.bottom <= innerHeight + 0.5
    }
  }, WORLD)
}

function expectFit(fit: Fit, dpr: number): void {
  expect(fit.dpr).toBe(dpr)
  expect(fit.scale).toBe(fit.expected)
  expect(Number.isInteger(fit.scale)).toBe(true)
  expect(fit.backing).toEqual([WORLD.width * fit.scale, WORLD.height * fit.scale])
  expect(fit.cssTimesDpr[0]).toBeCloseTo(fit.backing[0], 2)
  expect(fit.cssTimesDpr[1]).toBeCloseTo(fit.backing[1], 2)
  expect(fit.deviceOffset[0]).toBeLessThan(0.01)
  expect(fit.deviceOffset[1]).toBeLessThan(0.01)
  expect(fit.centredError[0]).toBeLessThanOrEqual(1)
  expect(fit.centredError[1]).toBeLessThanOrEqual(1)
  expect(fit.crispMismatches).toBe(0)
  expect(fit.smoothing).toBe(false)
  expect(fit.statusVisible).toBe(true)
}

async function settledFit(window: Page, dpr: number): Promise<Fit> {
  await expect
    .poll(async () => {
      const fit = await measure(window)
      return (
        fit.scale === fit.expected &&
        fit.backing[0] === WORLD.width * fit.scale &&
        fit.centredError[0] <= 1 &&
        fit.centredError[1] <= 1
      )
    })
    .toBe(true)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle')
  const fit = await measure(window)
  expectFit(fit, dpr)
  return fit
}

for (const dpr of [2, 1.5]) {
  test(`QA AC1: devicePixelRatio ${dpr} — integer device-pixel scale, aligned, crisp, letterboxed across resizes`, async () => {
    const window = await start([`--force-device-scale-factor=${dpr}`])
    const scales: number[] = []
    for (const [w, h] of [
      [1100, 720],
      [740, 440],
      [981, 563],
      [1333, 777],
      [600, 380]
    ]) {
      await setContentSize(w, h)
      scales.push((await settledFit(window, dpr)).scale)
    }
    // Several scale steps, including an odd one (not reachable at CSS-integer scales on 2×).
    expect(new Set(scales).size).toBeGreaterThan(2)
    if (dpr === 2) expect(scales.some((s) => s % 2 === 1)).toBe(true)
  })
}

// Amended for US-002/T1 (QA m1): the window now has a minimum content size, so it can no
// longer shrink below the room at scale 1 + status bar; the room is never clipped.
test('QA AC1: a window cannot shrink below the room at scale 1; the room is not clipped', async () => {
  const window = await start()
  // Not setContentSize(): it waits for the exact size, which the minimum now prevents.
  await current!.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(320, 200)
  )
  await expect.poll(() => window.evaluate(() => innerWidth)).toBeLessThan(1100)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-scale', '1')
  const tiny = await window.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const r = c.getBoundingClientRect()
    const v = document
      .querySelector<HTMLElement>('[data-testid="office-view"]')!
      .getBoundingClientRect()
    const s = document.querySelector<HTMLElement>('.status-bar')!.getBoundingClientRect()
    return {
      w: c.width,
      h: c.height,
      rect: r.toJSON() as DOMRect,
      view: v.toJSON() as DOMRect,
      statusTop: s.top,
      statusBottom: s.bottom,
      innerW: innerWidth,
      inner: innerHeight
    }
  })
  const content = await current!.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getContentSize()
  )
  expect(content[0]).toBeGreaterThanOrEqual(480)
  expect(content[1]).toBeGreaterThan(272)
  expect([tiny.w, tiny.h]).toEqual([WORLD.width, WORLD.height])
  // The whole world is inside the view, above the status bar.
  expect(tiny.rect.x).toBeGreaterThanOrEqual(0)
  expect(tiny.rect.y).toBeGreaterThanOrEqual(0)
  expect(tiny.rect.right).toBeLessThanOrEqual(tiny.view.right + 0.5)
  expect(tiny.rect.bottom).toBeLessThanOrEqual(tiny.statusTop + 0.5)
  expect(Math.abs(tiny.statusBottom - tiny.inner)).toBeLessThanOrEqual(1)
  await expect(window.getByRole('status')).toBeVisible()
  // Growing again restores a letterboxed integer fit.
  await setContentSize(1100, 720)
  await settledFit(window, 1)
})

// Amended for US-002/T1 (QA m2): Escape now cancels an open preview first (nothing written)
// and closes the drawer only on the next press; the preview still survives drawer toggling.
test('QA AC3: an open Hooks preview survives Cmd+\\ / the button; Escape cancels it first', async () => {
  const window = await start()
  await openDrawer(window)
  const drawer = window.getByRole('complementary', { name: 'Panels' })
  const install = drawer.getByRole('button', { name: 'Install hooks', exact: true })
  await install.click()
  const preview = drawer.getByRole('dialog')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('preview')

  await window.keyboard.press('Meta+Backslash')
  await expect(drawer).toBeHidden()
  await window.keyboard.press('Meta+Backslash')
  await expect(drawer).toBeVisible()
  await expect(preview).toBeVisible()

  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await expect(drawer).toBeHidden()
  await window.keyboard.press('Control+Backslash')
  await expect(drawer).toBeVisible()
  await expect(preview).toBeVisible()

  await window.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expect(drawer).toBeVisible()
  await expect(install).toBeFocused()
  // Nothing was written while the preview was open.
  await expect(drawer.getByText('Not installed')).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(window.getByRole('status')).toBeVisible()
})

test('QA AC2: the shipped renderer bundle contains no image/font assets', () => {
  const root = join(projectRoot, 'out', 'renderer')
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files.push(relative(root, path))
    }
  }
  walk(root)
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) expect(file).toMatch(/\.(html|js|css)$/)
})

// ---------------------------------------------------------------------------------------------
// AC4 for real. Playwright's Electron loader appends --disable-renderer-backgrounding and
// --disable-backgrounding-occluded-windows, which keep a hidden window "visible". Here the built
// app is spawned directly (normal Chromium backgrounding) and main is driven over the Node
// inspector (`--inspect=0`, allowed for the unpackaged dev binary only).

interface Inspected {
  child: ChildProcess
  ws: WebSocket
  userDataDir: string
  evaluate: <T>(expression: string) => Promise<T>
}

let inspected: Inspected | undefined

test.afterEach(async () => {
  if (!inspected) return
  const { child, ws, userDataDir } = inspected
  inspected = undefined
  ws.close()
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((done) => child.once('exit', () => done()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  rmSync(userDataDir, { recursive: true, force: true })
})

async function spawnInspected(): Promise<Inspected> {
  const electronBin = createRequire(join(projectRoot, 'package.json'))('electron') as string
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const child = spawn(electronBin, ['--inspect=0', projectRoot], {
    cwd: projectRoot,
    env: appEnv(userDataDir, port),
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error(`no inspector URL: ${buffer}`)), 20_000)
    child.stderr!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      const match = buffer.match(/Debugger listening on (ws:\/\/\S+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1]!)
      }
    })
  })
  // Touch main only once it is fully up: an early `require('electron')` from the inspector would
  // resolve (and cache) the npm package instead of Electron's built-in module.
  await expect
    .poll(
      async () => (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status,
      {
        timeout: 20_000
      }
    )
    .toBe(200)
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  let nextId = 0
  const pending = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: unknown
    }
    if (message.id !== undefined) pending.get(message.id)?.(message)
  })
  const evaluate = async <T>(expression: string): Promise<T> => {
    const id = ++nextId
    const reply = new Promise<{ result?: unknown; error?: unknown }>((done) =>
      pending.set(id, done)
    )
    ws.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, includeCommandLineAPI: true, awaitPromise: true, returnByValue: true }
      })
    )
    const message = (await Promise.race([
      reply,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`inspector timeout: ${expression.slice(0, 80)}`)), 5_000)
      )
    ])) as {
      result?: { result?: { value?: T }; exceptionDetails?: unknown }
      error?: unknown
    }
    if (message.error || message.result?.exceptionDetails) {
      throw new Error(JSON.stringify(message.error ?? message.result?.exceptionDetails))
    }
    return message.result!.result!.value as T
  }
  inspected = { child, ws, userDataDir, evaluate }
  return inspected
}

interface PageState {
  vis: string
  loop: string | undefined
  /** drawImage calls onto the visible world canvas since the counter was installed. */
  draws: number
  trace: string
}

const PAGE_STATE = `(async () => {
  const w = require('electron').BrowserWindow.getAllWindows()[0]
  if (!w || w.webContents.isLoading()) return null
  return w.webContents.executeJavaScript(\`(() => {
    const c = document.querySelector('[data-testid="office-canvas"]')
    return { vis: document.visibilityState, loop: c ? c.dataset.loop : undefined,
             draws: window.__qaDraws ?? -1, trace: (window.__qaTrace || []).join(', ') }
  })()\`)
})()`

// Counts frames the app actually draws: blits onto the visible world canvas.
const COUNT_DRAWS = `
  window.__qaDraws = 0
  window.__qaTrace = []
  const t0 = performance.now()
  const note = (what) => window.__qaTrace.push(Math.round(performance.now() - t0) + ' ' + what)
  document.addEventListener('visibilitychange', () => note('vis:' + document.visibilityState))
  new MutationObserver(() => note('loop:' + document.querySelector('[data-testid="office-canvas"]').dataset.loop))
    .observe(document.querySelector('[data-testid="office-canvas"]'), { attributes: true, attributeFilter: ['data-loop'] })
  const original = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    if (this.canvas && this.canvas.dataset && this.canvas.dataset.testid === 'office-canvas') { window.__qaDraws++; note('draw') }
    return original.apply(this, args)
  }
  true`

const onWindow = (code: string): string =>
  `(() => { const w = require('electron').BrowserWindow.getAllWindows()[0]; ${code}; return true })()`

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/**
 * Real window focus / occlusion needs an unlocked console session: with the screen locked macOS
 * refuses activation and Chromium stops tracking occlusion, so these tests would fail for reasons
 * unrelated to the app.
 */
function screenLocked(): boolean {
  try {
    const out = execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' })
    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)
  } catch {
    return false
  }
}

test('QA AC4: with normal backgrounding, hide()/minimize() stop the loop and show()/restore() resume it @perf', async () => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide/occlusion cannot be observed')
  test.setTimeout(90_000)
  const app = await spawnInspected()
  await expect
    .poll(async () => (await app.evaluate<PageState | null>(PAGE_STATE).catch(() => null))?.loop, {
      timeout: 30_000
    })
    .toBe('idle')
  await app.evaluate(
    `require('electron').BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(COUNT_DRAWS)})`
  )
  const state = (): Promise<PageState> => app.evaluate<PageState>(PAGE_STATE)

  // Sanity: while visible, a resize redraws (the counter works).
  await app.evaluate(onWindow('w.setContentSize(1000, 650)'))
  await expect.poll(async () => (await state()).draws).toBeGreaterThan(0)
  await expect.poll(async () => (await state()).loop).toBe('idle')

  for (const [hide, show] of [
    ['w.hide()', 'w.show()'],
    ['w.minimize()', 'w.restore()']
  ] as const) {
    await app.evaluate(onWindow(hide))
    // Real Chromium backgrounding: the page itself reports hidden (no emulation).
    await expect.poll(async () => (await state()).vis, { timeout: 10_000 }).toBe('hidden')
    await expect.poll(async () => (await state()).loop).toBe('stopped')
    // Hidden and left alone: nothing is drawn for a while.
    const before = (await state()).draws
    await sleep(1_500)
    const idle = await state()
    expect(idle.loop).toBe('stopped')
    expect(idle.draws, idle.trace).toBe(before)
    // Resizing a hidden window: Chromium briefly reports the page visible again (observed
    // ~270 ms on macOS), the loop follows it and redraws once at the new size, then stops.
    // At most one frame — within AC4's "≤ 1 fps".
    await app.evaluate(onWindow('w.setContentSize(900, 600)'))
    await sleep(1_000)
    const resized = await state()
    expect(resized.vis).toBe('hidden')
    expect(resized.loop).toBe('stopped')
    expect(resized.draws - idle.draws, resized.trace).toBeLessThanOrEqual(1)
    const afterResize = resized.draws
    await sleep(1_000)
    expect((await state()).draws).toBe(afterResize)
    const hiddenDraws = afterResize

    // moveTop(): with normal backgrounding a shown window that ends up fully behind another
    // app's window is occluded and stays `hidden` (flaked once in a full run, QA US-002).
    await app.evaluate(onWindow(`${show}; w.moveTop()`))
    await expect.poll(async () => (await state()).vis, { timeout: 10_000 }).toBe('visible')
    // Resumed: redrawn (at the new size), then asleep again — nothing animates yet.
    await expect.poll(async () => (await state()).draws).toBeGreaterThan(hiddenDraws)
    await expect.poll(async () => (await state()).loop).toBe('idle')
    const settled = (await state()).draws
    await sleep(500)
    expect((await state()).draws).toBe(settled)
    await app.evaluate(onWindow('w.setContentSize(1000, 650)'))
    await expect.poll(async () => (await state()).loop).toBe('idle')
  }
})

test('QA AC3: in a small window the open drawer keeps the Hooks preview actions reachable', async () => {
  const window = await start()
  await setContentSize(640, 400)
  await openDrawer(window)
  const drawer = window.getByRole('complementary', { name: 'Panels' })
  await drawer.getByRole('button', { name: 'Install hooks', exact: true }).click()
  const confirm = drawer.getByRole('dialog').getByRole('button', { name: 'Confirm' })
  await expect(confirm).toBeVisible()
  // Reachable: inside the window above the status bar, or scrollable into view.
  await confirm.scrollIntoViewIfNeeded()
  const box = await confirm.boundingBox()
  const statusTop = await window.evaluate(
    () => document.querySelector('.status-bar')!.getBoundingClientRect().top
  )
  expect(box).not.toBeNull()
  expect(box!.y + box!.height).toBeLessThanOrEqual(statusTop + 0.5)
  await expect(window.getByRole('status')).toBeVisible()
})
