// QA (glanceability US-006): probes beyond the sde's session-list.spec.ts.
// - mixed order incl. input waits and the attention-clock offset (input wait turning quiet);
// - a notification click highlights its row; the selected session ending leaves no highlight;
// - 64 sessions: the Sessions panel stays within its 40 % cap, scrolls, and a far row selects;
// - hostile project names render as text, rows do not overflow, aria-labels stay text.
// Isolated userData per test (helpers.makeUserDataDir); notifications go to the test recorder.
import { rmSync } from 'node:fs'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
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
      new Promise((resolve) => setTimeout(resolve, 10_000))
    ])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Body = Record<string, unknown>

interface Hooks {
  notifications: () => Array<{ title: string; body: string }>
  clickNotification: (index: number) => boolean
  overrideFocus: (focused: boolean | null) => void
}

async function start(): Promise<{
  app: ElectronApplication
  window: Page
  send: (b: Body) => Promise<void>
}> {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  const token = readToken(userDataDir)
  const send = async (body: Body): Promise<void> => {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  return { app: launched.app, window, send }
}

const ev = (name: string, sessionId: string, extra: Body = {}): Body => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  ...extra
})
const permission = (sessionId: string, extra: Body = {}): Body[] => [
  ev('PreToolUse', sessionId, {
    tool_name: 'Bash',
    tool_use_id: `tu-${sessionId}`,
    tool_input: { command: 'ls' },
    ...extra
  }),
  ev('Notification', sessionId, { notification_type: 'permission_prompt', ...extra })
]

const panel = (window: Page): ReturnType<Page['getByRole']> =>
  window.getByRole('region', { name: 'Sessions' })
const row = (window: Page, id: string): ReturnType<Page['locator']> =>
  panel(window).locator(`.session[data-session-id="${id}"]`)
const order = (window: Page): Promise<(string | null)[]> =>
  panel(window)
    .locator('.session')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')))
const drawer = (window: Page): ReturnType<Page['getByRole']> =>
  window.getByRole('complementary', { name: 'Panels' })
// Exact: a project may be named like the toggle (see the hostile-names test).
const toggle = (window: Page): ReturnType<Page['getByRole']> =>
  window.getByRole('button', { name: 'Toggle panels', exact: true })

async function openDrawer(window: Page): Promise<void> {
  if ((await toggle(window).getAttribute('aria-expanded')) !== 'true') await toggle(window).click()
  await expect(drawer(window)).toBeVisible()
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.getByTestId('office-canvas').evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

const shown = (app: ElectronApplication): Promise<Array<{ title: string; body: string }>> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.notifications()
  )
const clickNotification = (app: ElectronApplication, index: number): Promise<boolean> =>
  app.evaluate(
    (_electron, i) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.clickNotification(
        i
      ),
    index
  )
const overrideFocus = (app: ElectronApplication, focused: boolean | null): Promise<void> =>
  app.evaluate(
    (_electron, f) =>
      (globalThis as unknown as { __pixelOfficeTest: Hooks }).__pixelOfficeTest.overrideFocus(f),
    focused
  )

test('QA AC1: mixed order — approval waits oldest first, input wait tops active, quiet last; clock offset regroups', async () => {
  const { window, send } = await start()
  await send(ev('UserPromptSubmit', 'act-a'))
  for (const body of permission('wait-1')) await send(body)
  await send(ev('Notification', 'inp', { notification_type: 'idle_prompt' }))
  await send(ev('UserPromptSubmit', 'act-b'))
  for (const body of permission('wait-2')) await send(body)
  for (const body of permission('wait-3')) await send(body)
  // More activity on the oldest wait must not move it.
  await send(ev('SubagentStart', 'wait-1', { agent_id: 'sa', agent_type: 'Explore' }))

  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(6)
  await expect
    .poll(() => order(window))
    .toEqual(['wait-1', 'wait-2', 'wait-3', 'inp', 'act-b', 'act-a'])
  await expect(window.getByTestId('sessions-counts')).toHaveText(
    '6 · 3 need approval · 1 waiting input'
  )
  await expect(row(window, 'inp').locator('.session-status')).toHaveText('waiting input')
  await expect(row(window, 'inp').locator('.session-attention')).toHaveText('active')

  // 16 minutes on the attention clock: all non-approval sessions are quiet (input wait included);
  // approval waits keep their order, are stale, and stay on top.
  await setClockOffset(window, 16 * 60_000)
  await expect(row(window, 'inp')).toHaveClass(/\bsession-attn-quiet\b/)
  await expect(row(window, 'wait-3').locator('.session-attention')).toHaveText(
    'waiting 16m · stale?'
  )
  const quiet = await order(window)
  expect(quiet.slice(0, 3)).toEqual(['wait-1', 'wait-2', 'wait-3'])
  expect(new Set(quiet.slice(3))).toEqual(new Set(['inp', 'act-a', 'act-b']))
  expect(
    await panel(window)
      .locator('.session')
      .evaluateAll((els) => els.map((el) => /session-attn-(\w+)/.exec(el.className)?.[1] ?? ''))
  ).toEqual(['waiting', 'waiting', 'waiting', 'quiet', 'quiet', 'quiet'])

  // Approve the oldest wait (UserPromptSubmit clears it) back at real time: it leaves the top.
  await setClockOffset(window, 0)
  await send(ev('UserPromptSubmit', 'wait-1'))
  await expect
    .poll(() => order(window))
    .toEqual(['wait-2', 'wait-3', 'inp', 'wait-1', 'act-b', 'act-a'])
})

test('QA AC3: a notification click highlights its row; the selected session ending clears it', async () => {
  const { app, window, send } = await start()
  await overrideFocus(app, false)
  await send(ev('UserPromptSubmit', 'alpha'))
  for (const body of permission('gamma')) await send(body)
  await expect.poll(async () => (await shown(app)).map((n) => n.body)).toEqual(['gamma — Bash'])
  expect(await clickNotification(app, 0)).toBe(true)
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'gamma')

  await openDrawer(window)
  await expect(row(window, 'gamma')).toHaveClass(/\bsession-selected\b/)
  await expect(panel(window).locator('.session-selected')).toHaveCount(1)
  await expect(panel(window).locator('[aria-current="true"]')).toHaveCount(1)

  // A row click on another session moves the highlight (store-driven, not local state).
  await row(window, 'alpha').locator('.session-header').click()
  await expect(drawer(window)).toBeHidden()
  await openDrawer(window)
  await expect(row(window, 'alpha')).toHaveClass(/\bsession-selected\b/)
  await expect(row(window, 'gamma')).not.toHaveClass(/\bsession-selected\b/)

  // The selected session ends: its row goes, nothing else is highlighted, the panel survives.
  await send(ev('SessionEnd', 'alpha'))
  await expect(row(window, 'alpha')).toHaveCount(0)
  await expect(panel(window).locator('.session-selected')).toHaveCount(0)
  await expect(row(window, 'gamma')).toBeVisible()
  await overrideFocus(app, null)
})

test('QA AC1/AC2: 64 sessions stay within the 40 % panel cap; the list scrolls and a far row selects', async () => {
  test.setTimeout(120_000)
  const { window, send } = await start()
  const ids = Array.from({ length: 64 }, (_, i) => `s${String(i).padStart(2, '0')}`)
  for (const id of ids) await send(ev('UserPromptSubmit', id))
  for (const body of permission('s63')) await send(body)

  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(64)
  // The newest wait is on top regardless of its id.
  await expect.poll(async () => (await order(window))[0]).toBe('s63')

  const geo = await window.evaluate(() => {
    const p = document.querySelector('.sessions-panel') as HTMLElement
    const d = document.querySelector('.drawer') as HTMLElement
    const rows = Array.from(document.querySelectorAll('.session-header')) as HTMLElement[]
    return {
      panel: p.getBoundingClientRect().height,
      drawer: d.getBoundingClientRect().height,
      scrolls: p.scrollHeight > p.clientHeight,
      overflowing: rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length
    }
  })
  expect(geo.panel).toBeLessThanOrEqual(geo.drawer * 0.4 + 1)
  expect(geo.scrolls).toBe(true)
  expect(geo.overflowing).toBe(0)

  // The last row (the oldest active one) is reachable and selects its session.
  const last = (await order(window))[63]!
  const header = row(window, last).locator('.session-header')
  await header.scrollIntoViewIfNeeded()
  await header.click()
  await expect(drawer(window)).toBeHidden()
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', last)
  await openDrawer(window)
  await expect(row(window, last)).toHaveClass(/\bsession-selected\b/)
  // The sticky counts header is still visible after scrolling.
  await expect(window.getByTestId('sessions-counts')).toBeInViewport()
})

test('QA AC1: hostile project names render as text; rows do not overflow; aria-labels are plain', async () => {
  const { window, send } = await start()
  const names: Record<string, string> = {
    'h-xss': '<img src=x onerror=window.__pwned=1>',
    'h-long': 'x'.repeat(200),
    'h-bidi': 'ab\u202ecd\u200b',
    'h-toggle': 'Toggle panels'
  }
  for (const [id, name] of Object.entries(names)) {
    await send(ev('UserPromptSubmit', id, { cwd: `/Users/dev/work/${name}` }))
  }
  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(4)

  const xss = row(window, 'h-xss')
  await expect(xss.locator('.session-project')).toHaveText('<img src=x onerror=window.__pwned=1>')
  expect(await window.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
    undefined
  )
  expect(await window.evaluate(() => document.querySelectorAll('.sessions-panel img').length)).toBe(
    0
  )
  await expect(xss.locator('.session-header')).toHaveAttribute(
    'aria-label',
    /^Select session <img src=x onerror=window.__pwned=1>, 1 agent, working, active, \d+s ago$/
  )
  // Sanitized at ingest (≤ 64, no bidi / zero-width controls).
  const long = (await row(window, 'h-long').locator('.session-project').textContent()) ?? ''
  expect(long.length).toBeLessThanOrEqual(64)
  const bidi = (await row(window, 'h-bidi').locator('.session-project').textContent()) ?? ''
  expect(bidi).not.toMatch(/[\u202e\u200b]/)

  const overflowing = await window.evaluate(
    () =>
      (Array.from(document.querySelectorAll('.session-header')) as HTMLElement[]).filter(
        (r) => r.scrollWidth > r.clientWidth + 1
      ).length
  )
  expect(overflowing).toBe(0)

  // A project literally named "Toggle panels": the exact toggle lookup stays unique, but the
  // non-exact lookup used by several older specs now also matches the row (test hygiene only).
  await expect(toggle(window)).toHaveCount(1)
  // (the office character list's "main agent, Toggle panels" matches too, pre-existing US-005)
  const loose = window.getByRole('button', { name: 'Toggle panels' })
  await expect(loose).toHaveCount(3)
  await expect(loose.and(panel(window).locator('.session-header'))).toHaveCount(1)
  await expect(
    loose.and(window.getByRole('list', { name: 'Office characters' }).getByRole('button'))
  ).toHaveCount(1)
  // The row still selects its own session, not the drawer toggle.
  await row(window, 'h-toggle').locator('.session-header').click()
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'h-toggle')
})
