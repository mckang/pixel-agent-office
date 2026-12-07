// glanceability US-009: the hook-silence marker in the built app (isolated userData and Claude
// settings; hook events over the Unix socket like the real hooks). The renderer's attention clock
// is shifted with the scene-probe test hook (`pixelOfficeSetClockOffset`).
// Screenshot: .10x/evidence/glanceability/US-009-hook-silence.png.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { HOOK_SILENCE_MS } from '../src/shared/attention'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  curlSocketPost,
  launchApp,
  listeningStatus,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')
const SESSION = 'silence-session'
const MIN = 60_000
/** The marker's muted text colour (#a8a6b8): informational, not an alert colour. */
const MUTED = 'rgb(168, 166, 184)'

let launched: LaunchedApp | undefined
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  expect(errors).toEqual([])
})

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const bar = (window: Page): Locator => window.getByTestId('hook-silence')
const panel = (window: Page): Locator => window.getByTestId('hooks-silence')

async function start(): Promise<Page> {
  errors.length = 0
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  return window
}

async function sendSocket(name: string, extra: Record<string, unknown> = {}): Promise<void> {
  const body = JSON.stringify({
    hook_event_name: name,
    session_id: SESSION,
    cwd: '/Users/dev/work/silence',
    ...extra
  })
  const code = await curlSocketPost(
    socketPathOf(launched!.userDataDir),
    readToken(launched!.userDataDir),
    body
  )
  expect(code).toBe(202)
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.getByTestId('office-canvas').evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

const sessionCount = (window: Page): Promise<number> =>
  window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return Object.keys((await api.getState()).sessions).length
  })
const socketLastEventAt = (window: Page): Promise<number> =>
  window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await api.getIngestStats()).socket.lastEventAt
  })

async function installHooks(window: Page): Promise<void> {
  await openDrawer(window)
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  const dialog = window.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
}

test('AC1/AC2: shown only for installed hooks + sessions + 10 min of socket silence; an event or the last session ending removes it', async () => {
  const window = await start()

  // No session, hooks not installed: never shown, however long the silence.
  await setClockOffset(window, 30 * MIN)
  await sleep(1_000)
  await expect(bar(window)).toHaveCount(0)

  // A session, hooks still not installed: not shown.
  await sendSocket('SessionStart', { source: 'startup' })
  await expect.poll(() => sessionCount(window)).toBe(1)
  await sleep(1_000)
  await expect(bar(window)).toHaveCount(0)

  // Installed (current): status bar and Hooks panel both show it, in a muted colour.
  await installHooks(window)
  await expect(bar(window)).toHaveText('no hook events for 30m')
  await expect(panel(window)).toHaveText('no hook events for 30m')

  await setClockOffset(window, 12 * MIN)
  await expect(bar(window)).toHaveText('no hook events for 12m')
  await expect(panel(window)).toHaveText('no hook events for 12m')
  for (const marker of [bar(window), panel(window)]) {
    expect(await marker.evaluate((el) => getComputedStyle(el).color)).toBe(MUTED)
    await expect(marker).not.toHaveAttribute('role', /.+/)
  }
  // The status line itself is unchanged (the marker is a sibling).
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched!.port, socketPathOf(launched!.userDataDir))
  )
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-009-hook-silence.png') })
  await openDrawer(window)

  // Below the threshold: hidden.
  await setClockOffset(window, 9 * MIN)
  await expect(bar(window)).toHaveCount(0)
  await expect(panel(window)).toHaveCount(0)

  // Any event removes it. Shift the clock so the silence since the last socket event is just
  // past 10 min, then send an event: the silence restarts below the threshold (hidden), and the
  // marker comes back on its own once 10 min are reached again (the store's timer, no polling).
  const first = await socketLastEventAt(window)
  expect(first).toBeGreaterThan(0)
  const GAP = 12_000
  const elapsed = Date.now() - first
  if (elapsed < GAP) await sleep(GAP - elapsed)
  const offset = HOOK_SILENCE_MS - (Date.now() - first) / 2
  await setClockOffset(window, offset)
  await expect(bar(window)).toHaveText('no hook events for 10m')
  await sendSocket('UserPromptSubmit', { prompt: 'go' })
  await expect(bar(window)).toHaveCount(0, { timeout: 3_000 })
  await expect(panel(window)).toHaveCount(0)
  expect(await socketLastEventAt(window)).toBeGreaterThan(first)
  await expect(bar(window)).toHaveText('no hook events for 10m', { timeout: 15_000 })

  // The last session ends: never shown with no sessions.
  await sendSocket('SessionEnd', { reason: 'exit' })
  await expect.poll(() => sessionCount(window)).toBe(0)
  await setClockOffset(window, 30 * MIN)
  await sleep(1_000)
  await expect(bar(window)).toHaveCount(0)
  await expect(panel(window)).toHaveCount(0)
})

test('a session known only from the TCP debug listener counts silence from its last event', async () => {
  const window = await start()
  await installHooks(window)
  const port = launched!.port
  const token = readToken(launched!.userDataDir)
  const response = await postEvent(port, token, {
    hook_event_name: 'SessionStart',
    session_id: 'tcp-only',
    cwd: '/Users/dev/work/tcp'
  })
  expect(response.status).toBe(202)
  await expect.poll(() => sessionCount(window)).toBe(1)
  expect(await socketLastEventAt(window)).toBe(0)
  await setClockOffset(window, 9 * MIN)
  await sleep(1_000)
  await expect(bar(window)).toHaveCount(0)
  await setClockOffset(window, 11 * MIN)
  await expect(bar(window)).toHaveText('no hook events for 11m')
  await expect(panel(window)).toHaveText('no hook events for 11m')
})
