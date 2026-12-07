// glanceability US-006: the drawer's Sessions list — waiting first (oldest wait first), then
// active, then quiet; rows show project, agent count, state and age; a row click selects the
// session's lead character (detail panel opens, drawer closes); a selection made elsewhere
// (office, tray) highlights its row.
import { rmSync } from 'node:fs'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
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
  for (const launched of apps.splice(0)) await launched.app.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Body = Record<string, unknown>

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
const permission = (sessionId: string): Body[] => [
  ev('PreToolUse', sessionId, {
    tool_name: 'Bash',
    tool_use_id: `tu-${sessionId}`,
    tool_input: { command: 'cat SECRET-TARGET-FILE' }
  }),
  ev('Notification', sessionId, { notification_type: 'permission_prompt' })
]

const panel = (window: Page): ReturnType<Page['getByRole']> =>
  window.getByRole('region', { name: 'Sessions' })
const row = (window: Page, id: string): ReturnType<Page['locator']> =>
  panel(window).locator(`.session[data-session-id="${id}"]`)
const order = (window: Page): Promise<(string | null)[]> =>
  panel(window)
    .locator('.session')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')))

async function openDrawer(window: Page): Promise<void> {
  const toggle = window.getByRole('button', { name: 'Toggle panels' })
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeVisible()
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.getByTestId('office-canvas').evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

function trayLabels(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () =>
      (
        globalThis as unknown as { __pixelOfficeTest: { tray: () => TrayProbe | undefined } }
      ).__pixelOfficeTest.tray()?.labels ?? []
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

test('AC1: waiting (oldest wait first) → active → quiet; project, agent count, state, age', async () => {
  const { window, send } = await start()
  await send(ev('UserPromptSubmit', 'active-old'))
  for (const body of permission('wait-old')) await send(body)
  await send(ev('UserPromptSubmit', 'active-new'))
  await send(ev('SubagentStart', 'active-new', { agent_id: 'sa-1', agent_type: 'Explore' }))
  for (const body of permission('wait-new')) await send(body)
  // A later event of the older wait does not move it behind the newer one.
  await send(ev('SubagentStart', 'wait-old', { agent_id: 'sa-2', agent_type: 'Plan' }))

  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(4)
  await expect
    .poll(() => order(window))
    .toEqual(['wait-old', 'wait-new', 'active-new', 'active-old'])

  const waitOld = row(window, 'wait-old')
  await expect(waitOld.locator('.session-project')).toHaveText('wait-old')
  await expect(waitOld.locator('.session-agent-count')).toHaveText('2 agents')
  await expect(waitOld.locator('.session-status')).toHaveText('waiting approval')
  await expect(waitOld.locator('.session-attention')).toHaveText(/^waiting 0:\d\d$/)
  await expect(waitOld.locator('.session-age')).toHaveText(/^\d+s ago$/)
  const activeNew = row(window, 'active-new')
  await expect(activeNew.locator('.session-agent-count')).toHaveText('2 agents')
  await expect(activeNew.locator('.session-attention')).toHaveText('active')
  await expect(row(window, 'active-old').locator('.session-agent-count')).toHaveText('1 agent')

  // 20 minutes later (attention clock): waits are stale but stay first; the rest turn quiet.
  await setClockOffset(window, 20 * 60_000)
  await expect(waitOld.locator('.session-attention')).toHaveText('waiting 20m · stale?')
  await expect(activeNew.locator('.session-attention')).toHaveText('quiet 20m')
  await expect(activeNew).toHaveClass(/\bsession-attn-quiet\b/)
  // Integration e2e-m2: a quiet row never reads a green "working" next to "quiet 20m".
  await expect(activeNew.locator('.session-status')).toHaveText('was working')
  expect(
    await activeNew
      .locator('.session-status')
      .evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).opacity])
  ).toEqual(['rgb(232, 230, 240)', '0.6'])
  await expect(activeNew.locator('.session-age')).toHaveText('20m ago')
  expect(await order(window)).toEqual(['wait-old', 'wait-new', 'active-new', 'active-old'])

  // Back to now, new activity on active-old: both active, most recent first.
  await setClockOffset(window, 0)
  await send(ev('UserPromptSubmit', 'active-old'))
  await expect
    .poll(() => order(window))
    .toEqual(['wait-old', 'wait-new', 'active-old', 'active-new'])
  await expect(row(window, 'active-old').locator('.session-attention')).toHaveText('active')
  await expect(row(window, 'active-old').locator('.session-status')).toHaveText('working')

  // Muted sessions say so; text nodes only.
  await window.evaluate(async () => {
    await (
      window as unknown as {
        pixelOffice: { muteSession: (id: string, m: boolean) => Promise<void> }
      }
    ).pixelOffice.muteSession('wait-new', true)
  })
  await expect(row(window, 'wait-new').locator('.session-muted')).toHaveText(' · muted')
  expect(
    await window.evaluate(
      () =>
        document.querySelectorAll('.sessions-panel img, .sessions-panel b, .sessions-panel script')
          .length
    )
  ).toBe(0)
})

test('AC2: a row click (and Enter) selects the lead character, opens its panel, closes the drawer', async () => {
  const { window, send } = await start()
  await send(ev('SessionStart', 'alpha'))
  await send(ev('SubagentStart', 'alpha', { agent_id: 'sa-1', agent_type: 'Explore' }))
  await send(ev('SessionStart', 'beta'))
  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(2)

  const detail = window.getByTestId('detail-panel')
  const drawer = window.getByRole('complementary', { name: 'Panels' })
  await row(window, 'beta').locator('.session-header').click()
  await expect(drawer).toBeHidden()
  await expect(detail).toBeVisible()
  await expect(detail).toHaveAttribute('data-session-id', 'beta')
  await expect(detail).toHaveAttribute('data-agent-id', 'main')
  // Focus left the hidden drawer for the toggle.
  await expect(window.getByRole('button', { name: 'Toggle panels' })).toBeFocused()
  // Nothing covers the panel: its close button is the top element at its centre.
  const hit = await window.evaluate(() => {
    const el = document.querySelector('.detail-close') as HTMLElement
    const r = el.getBoundingClientRect()
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el
  })
  expect(hit).toBe(true)

  // Keyboard: the row header is a button.
  await openDrawer(window)
  const alpha = panel(window).getByRole('button', { name: /^Select session alpha, 2 agents, / })
  await alpha.focus()
  await window.keyboard.press('Enter')
  await expect(drawer).toBeHidden()
  await expect(detail).toHaveAttribute('data-session-id', 'alpha')
  await expect(detail).toHaveAttribute('data-agent-id', 'main')
})

test('AC3: a session selected in the office or from the tray highlights its row', async () => {
  const { app, window, send } = await start()
  await send(ev('SessionStart', 'alpha'))
  for (const body of permission('gamma')) await send(body)
  await openDrawer(window)
  await expect(panel(window).locator('.session')).toHaveCount(2)
  await expect(panel(window).locator('.session-selected')).toHaveCount(0)

  // Tray item → selects gamma.
  await expect
    .poll(async () => (await trayLabels(app)).some((l) => l.startsWith('gamma · ')))
    .toBe(true)
  const label = (await trayLabels(app)).find((l) => l.startsWith('gamma · '))!
  expect(await clickTray(app, label)).toBe(true)
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'gamma')
  await expect(row(window, 'gamma')).toHaveClass(/\bsession-selected\b/)
  await expect(row(window, 'gamma').locator('.session-header')).toHaveAttribute(
    'aria-current',
    'true'
  )
  await expect(panel(window).locator('.session-selected')).toHaveCount(1)

  // Office (keyboard character list) → selects alpha's main agent.
  await window.keyboard.press('Escape') // close the drawer
  const character = window
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button', { name: 'main agent, alpha' })
  await character.focus()
  await window.keyboard.press('Enter')
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'alpha')
  await openDrawer(window)
  await expect(row(window, 'alpha')).toHaveClass(/\bsession-selected\b/)
  await expect(row(window, 'gamma')).not.toHaveClass(/\bsession-selected\b/)
  await expect(row(window, 'gamma').locator('.session-header')).not.toHaveAttribute('aria-current')

  // Cleared selection → no highlight.
  await window.keyboard.press('Escape') // drawer
  await window.keyboard.press('Escape') // selection
  await expect(window.getByTestId('detail-panel')).toHaveCount(0)
  await openDrawer(window)
  await expect(panel(window).locator('.session-selected')).toHaveCount(0)
})
