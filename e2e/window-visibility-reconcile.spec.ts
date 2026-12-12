// maintenance US-006 (built app): main's push gate follows the window's real state
// (`isVisible() && !isMinimized()`), not the window event's name. The three disagreements seen on
// macOS are reproduced in main:
// - (b) a `hide` event while the window stays on screen → pushes keep flowing;
// - (a) `win.hide()` that sends no `hide` event → the next check holds pushes;
// - OL-SRE-7: shown while main misses `show` / `restore` / `focus` → the renderer's `getState`
//   on show (or the next push check) un-gates it and live pushes flow again.
// Each case logs one `window visibility event mismatch` line with booleans only.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import { screenLocked } from './inspected'

let launched: LaunchedApp | undefined
let window: Page
let token = ''

const MISMATCH = 'window visibility event mismatch'

interface Mismatch {
  event: string
  visible: boolean
  minimized: boolean
}

function mismatches(): Mismatch[] {
  return readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
    .split('\n')
    .filter((l) => l.includes(MISMATCH))
    .map((l) => (JSON.parse(l) as { meta: Mismatch }).meta)
}

async function send(sessionId: string): Promise<void> {
  const body = hookEvent('SessionStart', { session_id: sessionId, cwd: '/tmp/wv-e2e' })
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

/** Main-side count of `pixel:state` pushes to the window since the last reset. */
async function statePushes(reset = false): Promise<number> {
  return launched!.app.evaluate(({ BrowserWindow }, doReset) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
      send: (channel: string, ...args: unknown[]) => void
      __wvStates?: number
    }
    if (wc.__wvStates === undefined) {
      wc.__wvStates = 0
      const original = wc.send.bind(wc)
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state') wc.__wvStates!++
        original(channel, ...args)
      }
    }
    if (doReset) wc.__wvStates = 0
    return wc.__wvStates
  }, reset)
}

const visible = (): Promise<boolean> =>
  launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())

test.beforeEach(async () => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide/show cannot be observed')
  launched = await launchApp()
  window = await launched.app.firstWindow()
  token = readToken(launched.userDataDir)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', /.+/, {
    timeout: 15_000
  })
  await expect.poll(visible).toBe(true)
  await statePushes(true)
})

test.afterEach(async () => {
  const dir = launched?.userDataDir ?? ''
  const text = launched ? readFileSync(join(dir, 'logs', 'main.log'), 'utf8') : ''
  await launched?.dispose()
  launched = undefined
  // Booleans and the trigger name only: no path in the mismatch lines.
  for (const line of text.split('\n').filter((l) => l.includes(MISMATCH))) {
    expect(Object.keys(JSON.parse(line).meta as object).sort()).toEqual([
      'event',
      'minimized',
      'visible'
    ])
    expect(line).not.toContain('/')
  }
})

test('(b) a hide event while the window is visible keeps the pushes flowing; one log line', async () => {
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.emit('hide')
    win.emit('hide')
  })
  expect(await visible()).toBe(true)
  await send('wv-b')
  await expect.poll(() => statePushes(), { timeout: 5_000 }).toBeGreaterThan(0)
  // Two spurious hides, one line (other kinds may appear under parallel launches).
  expect(mismatches().filter((m) => m.event === 'hide')).toEqual([
    { event: 'hide', visible: true, minimized: false }
  ])
})

test('(a) win.hide() without a hide event: the next push check holds the pushes', async () => {
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    // Every `hide` / `blur` listener is gone, so main is not told by any event.
    win.removeAllListeners('hide')
    win.removeAllListeners('blur')
    win.hide()
  })
  expect(await visible()).toBe(false)
  await statePushes(true)
  // The first state notification after the hide is checked against the real state and held.
  await send('wv-a1')
  await window.waitForTimeout(1_000)
  await send('wv-a2')
  await window.waitForTimeout(1_000)
  expect(await statePushes()).toBe(0)
  // A late `show` event from the launch may also be logged (macOS delivers it after the hide).
  await expect
    .poll(mismatches, { timeout: 3_000 })
    .toContainEqual({ event: 'push', visible: false, minimized: false })
  // A real show un-gates as before: snapshot, then live pushes.
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
  await expect.poll(() => statePushes(), { timeout: 3_000 }).toBeGreaterThan(0)
})

test('OL-SRE-7: shown while main misses show / restore / focus → getState un-gates it', async () => {
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  await expect.poll(visible).toBe(false)
  await window.waitForTimeout(300)
  await send('wv-hidden')
  await window.waitForTimeout(800)
  await statePushes(true)
  expect(await statePushes()).toBe(0)
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    for (const name of ['show', 'restore', 'focus'] as const) win.removeAllListeners(name)
    win.show()
  })
  expect(await statePushes()).toBe(0)
  // The renderer's fetch on show (stateFeed). Under Playwright the page's visibilityState does not
  // follow hide/show, so the test makes that same call itself; no event is posted.
  await window.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<unknown> } }
    ).pixelOffice.getState()
  )
  await expect.poll(() => statePushes(), { timeout: 3_000 }).toBeGreaterThan(0)
  // Reported once no `show` explained the flip within the grace period. Parallel launches can add
  // other (real) mismatch lines, so only this one is required.
  const unGated = (): Mismatch | undefined =>
    mismatches().find((m) => (m.event === 'getState' || m.event === 'push') && m.visible)
  await expect.poll(unGated, { timeout: 3_000 }).toBeDefined()
  expect(unGated()).toMatchObject({ visible: true, minimized: false })
  // Later live pushes flow (the gate stays open).
  const before = await statePushes()
  await send('wv-after')
  await expect.poll(() => statePushes(), { timeout: 5_000 }).toBeGreaterThan(before)
})
