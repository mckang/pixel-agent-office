// maintenance US-006 QA (built app): edges of the window-state reconciler that the SDE spec does
// not drive on real windows.
// - Clicks on an already visible window (tray / notification / second launch run show() + focus())
//   must not cause a push storm: state sends settle.
// - A real minimise holds pushes (isMinimized() wins over isVisible()); restore resumes them.
// - A covering window (macOS occlusion): measured, not asserted strictly. Records how many `hide` /
//   `show` events and re-run snapshots the reconciler produces when the window is covered and
//   uncovered, and asserts it stays bounded.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import { screenLocked } from './inspected'

let launched: LaunchedApp | undefined
let window: Page
let token = ''

async function send(sessionId: string): Promise<void> {
  const body = hookEvent('SessionStart', { session_id: sessionId, cwd: '/tmp/wv-qa' })
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

/** Main-side count of `pixel:state` sends to the app window since the last reset. */
async function statePushes(reset = false): Promise<number> {
  return launched!.app.evaluate(({ BrowserWindow }, doReset) => {
    const win = BrowserWindow.getAllWindows().find(
      (w) => !(w as unknown as { __qaOther?: boolean }).__qaOther
    )!
    const wc = win.webContents as unknown as {
      send: (channel: string, ...args: unknown[]) => void
      __qaStates?: number
    }
    if (wc.__qaStates === undefined) {
      wc.__qaStates = 0
      const original = wc.send.bind(wc)
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state') wc.__qaStates!++
        original(channel, ...args)
      }
    }
    if (doReset) wc.__qaStates = 0
    return wc.__qaStates
  }, reset)
}

const mismatchLines = (): string[] =>
  readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('window visibility event mismatch'))

test.beforeEach(async () => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide/show cannot be observed')
  launched = await launchApp()
  window = await launched.app.firstWindow()
  token = readToken(launched.userDataDir)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', /.+/, {
    timeout: 15_000
  })
  await expect
    .poll(() =>
      launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())
    )
    .toBe(true)
  await statePushes(true)
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

test('QA: repeated show()+focus() on a visible window settles (no push storm)', async () => {
  await window.waitForTimeout(1_500) // past the startup grace window
  await statePushes(true)
  for (let i = 0; i < 5; i++) {
    await launched!.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!
      win.show()
      win.focus()
    })
    await window.waitForTimeout(100)
  }
  await window.waitForTimeout(1_500)
  const afterClicks = await statePushes()
  // At most one snapshot per click (a `show` re-run), never a loop.
  expect(afterClicks).toBeLessThanOrEqual(5)
  await window.waitForTimeout(2_000)
  expect(await statePushes()).toBe(afterClicks) // quiet: nothing keeps pushing
  test.info().annotations.push({ type: 'show-clicks-snapshots', description: String(afterClicks) })
})

test('QA: a real minimise holds pushes; restore resumes them with a snapshot', async () => {
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize())
  await expect
    .poll(() =>
      launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())
    )
    .toBe(true)
  await window.waitForTimeout(500)
  await statePushes(true)
  await send('wv-qa-min1')
  await window.waitForTimeout(1_000)
  // The renderer's getState on a minimised window must not open the gate either.
  await window.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<unknown> } }
    ).pixelOffice.getState()
  )
  await send('wv-qa-min2')
  await window.waitForTimeout(1_000)
  expect(await statePushes()).toBe(0)
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.restore())
  await expect.poll(() => statePushes(), { timeout: 5_000 }).toBeGreaterThan(0)
})

test('QA: covering and uncovering the window (occlusion) stays bounded and keeps pushes', async () => {
  await window.waitForTimeout(1_500)
  // Count the window events main receives from here on.
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]! as unknown as {
      on: (n: string, f: () => void) => void
      __qaEvents?: string[]
    }
    win.__qaEvents = []
    for (const name of ['hide', 'show', 'blur', 'focus']) {
      win.on(name, () => win.__qaEvents!.push(name))
    }
  })
  await statePushes(true)
  for (let round = 0; round < 3; round++) {
    await launched!.app.evaluate(({ BrowserWindow, screen }) => {
      const area = screen.getPrimaryDisplay().bounds
      const cover = new BrowserWindow({
        ...area,
        show: false,
        frame: false,
        alwaysOnTop: true,
        backgroundColor: '#000000'
      }) as unknown as { __qaOther?: boolean; show: () => void }
      cover.__qaOther = true
      cover.show()
    })
    await window.waitForTimeout(1_500)
    // Covered: the office window still counts as visible (ADR-006: occluded = visible).
    await send(`wv-qa-occ-${round}`)
    await window.waitForTimeout(800)
    await launched!.app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if ((w as unknown as { __qaOther?: boolean }).__qaOther) w.destroy()
      }
    })
    await window.waitForTimeout(1_500)
  }
  const events = await launched!.app.evaluate(
    ({ BrowserWindow }) =>
      (BrowserWindow.getAllWindows()[0]! as unknown as { __qaEvents: string[] }).__qaEvents
  )
  const pushes = await statePushes()
  test.info().annotations.push({
    type: 'occlusion',
    description: JSON.stringify({ events, pushes, mismatches: mismatchLines().length })
  })
  // Pushes kept flowing while covered (3 sessions posted) and nothing ran away.
  expect(pushes).toBeGreaterThanOrEqual(3)
  expect(pushes).toBeLessThanOrEqual(3 * 4)
  await window.waitForTimeout(2_000)
  expect(await statePushes()).toBe(pushes)
  // Every mismatch kind at most once.
  const kinds = mismatchLines().map(
    (l) => (JSON.parse(l) as { meta: { event: string } }).meta.event
  )
  expect(new Set(kinds).size).toBe(kinds.length)
})
