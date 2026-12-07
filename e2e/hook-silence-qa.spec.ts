// glanceability US-009 QA: probes of the hook-silence marker beyond the sde spec, in the built app
// (isolated userData and Claude settings; hook events over the Unix socket like the real hooks).
// - the marker hides when the hooks stop being current (external edit → outdated / removed,
//   picked up on focus / visibility; uninstall from the panel), and comes back on reinstall;
// - no stale flash when a new session's first socket event arrives after a long silence with no
//   sessions (a MutationObserver records any insertion of the marker);
// - the marker is not inside an aria-live / role=status|alert region.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { buildHookCommand } from '../src/main/hooks/command'
import { HOOK_SILENCE_MS } from '../src/shared/attention'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  curlSocketPost,
  launchApp,
  listeningStatus,
  openDrawer,
  readToken,
  settingsPathOf,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const MIN = 60_000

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
const hooksStatus = (window: Page): Locator => window.getByTestId('hooks-status')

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

async function sendSocket(
  session: string,
  name: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const body = JSON.stringify({
    hook_event_name: name,
    session_id: session,
    cwd: '/Users/dev/work/silence-qa',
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

async function clickInstall(
  window: Page,
  action: 'Install hooks' | 'Uninstall hooks'
): Promise<void> {
  await openDrawer(window)
  await window.getByRole('button', { name: action, exact: true }).click()
  const dialog = window.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(dialog).toBeHidden()
}

test('QA: the marker hides when hooks become outdated / removed (focus, visibility, uninstall) and returns on reinstall', async () => {
  const window = await start()
  await clickInstall(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await sendSocket('qa-a', 'SessionStart', { source: 'startup' })
  await expect.poll(() => sessionCount(window)).toBe(1)
  await setClockOffset(window, 15 * MIN)
  await expect(bar(window)).toHaveText('no hook events for 15m')
  await expect(panel(window)).toHaveText('no hook events for 15m')

  // Not inside any live region: the status line's role=status / aria-live must not announce it.
  for (const marker of [bar(window), panel(window)]) {
    const live = await marker.evaluate((el) => {
      for (let n: Element | null = el; n; n = n.parentElement) {
        const role = n.getAttribute('role')
        if (n.hasAttribute('aria-live') || role === 'status' || role === 'alert') {
          return `${n.tagName}[role=${role}][aria-live=${n.getAttribute('aria-live')}]`
        }
      }
      return ''
    })
    expect(live).toBe('')
  }

  // External edit → outdated (the command points at another socket); the app notices on focus.
  const settings = settingsPathOf(launched!.userDataDir)
  const original = readFileSync(settings, 'utf8')
  const old = buildHookCommand({
    tokenPath: join(launched!.userDataDir, 'token'),
    socketPath: '/old/place/pixel.sock'
  })
  writeFileSync(
    settings,
    JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: old, async: true, timeout: 5 }] }] }
    })
  )
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
  await expect(hooksStatus(window)).toHaveText('Installed (outdated)')
  await expect(bar(window)).toHaveCount(0, { timeout: 2_000 })
  await expect(panel(window)).toHaveCount(0)

  // Back to current (external), picked up on visibility: the marker returns.
  writeFileSync(settings, original)
  await window.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(bar(window)).toHaveText('no hook events for 15m')

  // Removed externally → not installed.
  writeFileSync(settings, '{}')
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await expect(bar(window)).toHaveCount(0, { timeout: 2_000 })

  // Reinstall from the panel (publish) → shown; uninstall from the panel → hidden at once.
  await clickInstall(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(bar(window)).toHaveText('no hook events for 15m')
  await expect(panel(window)).toHaveText('no hook events for 15m')
  await clickInstall(window, 'Uninstall hooks')
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await expect(bar(window)).toHaveCount(0, { timeout: 2_000 })
  await expect(panel(window)).toHaveCount(0)

  // Still not installed: events from a session never bring it back.
  await sleep(1_000)
  await expect(bar(window)).toHaveCount(0)
})

test('QA: no stale flash when a new session starts after a long silence with no sessions', async () => {
  const window = await start()
  await clickInstall(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')

  // A session comes and goes: the socket's last event is its SessionEnd.
  await sendSocket('qa-old', 'SessionStart', { source: 'startup' })
  await sendSocket('qa-old', 'SessionEnd', { reason: 'exit' })
  await expect.poll(() => sessionCount(window)).toBe(0)
  const ended = await socketLastEventAt(window)
  expect(ended).toBeGreaterThan(0)

  // Shift the renderer clock so the silence since that SessionEnd is past 10 min, but a fresh
  // event would leave it ~10 s below the threshold (the clock offset shifts every age alike).
  const GAP = 20_000
  const elapsed = Date.now() - ended
  if (elapsed < GAP) await sleep(GAP - elapsed)
  await setClockOffset(window, HOOK_SILENCE_MS - 10_000)
  await sleep(500)
  await expect(bar(window)).toHaveCount(0)

  // Record any insertion of either marker from now on.
  await window.evaluate(() => {
    const w = window as unknown as { qaSilenceSeen: string[] }
    w.qaSilenceSeen = []
    const check = (): void => {
      for (const id of ['hook-silence', 'hooks-silence']) {
        const el = document.querySelector(`[data-testid="${id}"]`)
        if (el) w.qaSilenceSeen.push(`${id}: ${el.textContent ?? ''}`)
      }
    }
    new MutationObserver(check).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    })
  })

  // The new session's first socket event: the stale silence must never be shown.
  await sendSocket('qa-new', 'SessionStart', { source: 'startup' })
  await expect.poll(() => sessionCount(window)).toBe(1)
  await sleep(3_000)
  const seen = await window.evaluate(
    () => (window as unknown as { qaSilenceSeen: string[] }).qaSilenceSeen
  )
  expect(seen).toEqual([])

  // And it does appear by itself once the new silence reaches 10 min (sanity of the setup).
  await expect(bar(window)).toHaveText('no hook events for 10m', { timeout: 15_000 })
})
