// event-ingest US-006: the Sessions panel follows a scripted hook sequence posted over the Unix
// socket (AC2, AC3: each change within 1 s of the POST), `pixel:state` / `pixel:get-state`
// (AC1) and the collapsible Debug event log (AC4).
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  curlSocketPost,
  E2E_PROJECT,
  hookBody,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  openDrawer,
  readToken,
  socketPathOf
} from './helpers'
import type { PixelOfficeApi } from '../src/shared/types'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

interface Started {
  window: Page
  sock: string
  token: string
}

async function start(): Promise<Started> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  const sock = socketPathOf(launched.userDataDir)
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, sock))
  await openDrawer(window)
  return { window, sock, token: readToken(launched.userDataDir) }
}

const AGENT = { agent_id: 'agent-A', agent_type: 'Explore' }

test('a scripted hook sequence over the socket shows in the Sessions panel within 1 s each @perf', async () => {
  const { window, sock, token } = await start()
  const panel = window.getByRole('region', { name: 'Sessions' })
  await expect(panel.locator('.sessions-empty')).toHaveText(/No Claude Code sessions yet/)
  const session = panel.locator('.session')
  const agents = session.locator('.agent')

  /** POSTs one hook over the socket, then runs `check` with the rest of a 1 s budget. */
  async function step(
    name: string,
    extra: Record<string, unknown>,
    check: (timeout: number) => Promise<void>
  ): Promise<void> {
    const postedAt = Date.now()
    expect(await curlSocketPost(sock, token, hookBody(name, extra))).toBe(202)
    // Measured from before the POST: the curl round trip counts against the 1 s.
    await check(Math.max(1, 1_000 - (Date.now() - postedAt)))
  }
  const text = (locator: Locator, value: string | RegExp, timeout: number): Promise<void> =>
    expect(locator).toHaveText(value, { timeout })

  await step('SessionStart', { source: 'startup' }, async (timeout) => {
    await text(session.locator('.session-project'), E2E_PROJECT, timeout)
    await expect(session.locator('.session-status')).toHaveText('idle')
    await expect(session.locator('.session-age')).toHaveText(/^\d+s ago$/)
    await expect(agents).toHaveCount(1)
    await expect(agents.first().locator('.agent-type')).toHaveText('main')
  })

  await step(
    'PreToolUse',
    { tool_name: 'Bash', tool_use_id: 'toolu_M1', tool_input: { command: 'npm test' } },
    async (timeout) => {
      await text(session.locator('.session-status'), 'working', timeout)
      await expect(agents.first().locator('.agent-activity')).toHaveText('Bash · npm test')
    }
  )

  await step('SubagentStart', AGENT, async (timeout) => {
    await expect(agents).toHaveCount(2, { timeout })
    await expect(agents.nth(1).locator('.agent-type')).toHaveText('Explore')
    await expect(agents.nth(1).locator('.agent-activity')).toHaveText('—')
  })

  await step(
    'PreToolUse',
    {
      ...AGENT,
      tool_name: 'Read',
      tool_use_id: 'toolu_A1',
      tool_input: { file_path: '/tmp/e2e-project/src/app.ts' }
    },
    async (timeout) => {
      await text(agents.nth(1).locator('.agent-activity'), 'Read · app.ts', timeout)
    }
  )

  await step(
    'Notification',
    { ...AGENT, notification_type: 'permission_prompt', message: 'Claude needs permission' },
    async (timeout) => {
      await text(session.locator('.session-status'), 'waiting approval', timeout)
      await expect(session).toHaveClass(/\bsession-approval\b/)
      // Only the blocked agent is highlighted.
      await expect(agents.nth(1)).toHaveClass(/\bagent-blocked\b/)
      await expect(agents.nth(1).locator('.agent-badge')).toHaveText('needs approval')
      await expect(agents.first()).not.toHaveClass(/\bagent-blocked\b/)
    }
  )
  // The highlight is visible, not just a class name.
  const highlighted = await session.evaluate((el) => getComputedStyle(el).backgroundColor)
  const blockedBg = await agents.nth(1).evaluate((el) => getComputedStyle(el).backgroundColor)
  const mainBg = await agents.first().evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(highlighted).not.toBe('rgba(0, 0, 0, 0)')
  expect(blockedBg).not.toBe(mainBg)

  await step(
    'PostToolUse',
    { ...AGENT, tool_name: 'Read', tool_use_id: 'toolu_A1' },
    async (timeout) => {
      await text(session.locator('.session-status'), 'working', timeout)
      await expect(session).not.toHaveClass(/\bsession-approval\b/)
      await expect(agents.nth(1)).not.toHaveClass(/\bagent-blocked\b/)
      await expect(agents.nth(1).locator('.agent-activity')).toHaveText('—')
      await expect(agents.first().locator('.agent-activity')).toHaveText('Bash · npm test')
    }
  )

  await step('Stop', {}, async (timeout) => {
    await text(session.locator('.session-status'), 'idle', timeout)
    // The main turn is over: its open call is no longer shown.
    await expect(agents.first().locator('.agent-activity')).toHaveText('—')
  })

  await step('SessionEnd', { reason: 'exit' }, async (timeout) => {
    await expect(session).toHaveCount(0, { timeout })
    await expect(panel.locator('.sessions-empty')).toBeVisible()
  })

  // Nothing the panel shows was ever parsed as markup.
  expect(await panel.evaluate((el) => el.querySelectorAll('script, img, b, iframe').length)).toBe(0)
})

test('parallel calls show "+N"; waiting input; markup in ids and types stays text', async () => {
  const { window, sock, token } = await start()
  const panel = window.getByRole('region', { name: 'Sessions' })
  const markup = '<img src=x onerror="window.__pixelXss=1">'
  const post = (name: string, extra: Record<string, unknown>): Promise<number> =>
    curlSocketPost(sock, token, hookBody(name, extra))
  expect(await post('SubagentStart', { agent_id: markup, agent_type: `<b>${markup}</b>` })).toBe(
    202
  )
  for (const [id, file] of [
    ['t1', 'a.ts'],
    ['t2', 'b.ts'],
    ['t3', 'c.ts']
  ]) {
    expect(
      await post('PreToolUse', {
        tool_name: 'Read',
        tool_use_id: id,
        tool_input: { file_path: `/tmp/${file}` }
      })
    ).toBe(202)
  }
  const agents = panel.locator('.agent')
  await expect(agents.first().locator('.agent-activity')).toHaveText('Read · c.ts +2')
  await expect(agents.nth(1).locator('.agent-type')).toHaveText(`<b>${markup}</b>`)
  expect(await post('Notification', { notification_type: 'idle_prompt' })).toBe(202)
  await expect(panel.locator('.session-status')).toHaveText('waiting input')
  await expect(panel.locator('.session')).toHaveClass(/\bsession-input\b/)
  expect(
    await window.evaluate(() => ({
      elements: document.querySelectorAll('.sessions-panel img, .sessions-panel b').length,
      ran: (window as unknown as Record<string, unknown>)['__pixelXss'] !== undefined
    }))
  ).toEqual({ elements: 0, ran: false })
})

test('getState returns the current plain snapshot; pixel:state is throttled to ≤ 10/s', async () => {
  const { window, sock, token } = await start()
  // Record every pixel:state push at the IPC boundary (time + payload).
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __statePushes: { at: number; json: string }[] }
    g.__statePushes = []
    for (const win of BrowserWindow.getAllWindows()) {
      const contents = win.webContents
      const original = contents.send.bind(contents)
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state') {
          g.__statePushes.push({ at: Date.now(), json: JSON.stringify(args) })
        }
        original(channel, ...args)
      }
    }
  })

  // A burst of 60 events, as fast as curl goes.
  for (let i = 0; i < 60; i++) {
    const body = hookBody('PreToolUse', {
      session_id: i === 59 ? '__proto__' : 'burst',
      tool_name: 'Read',
      tool_use_id: `t${i}`,
      tool_input: { file_path: `/tmp/f${i}.ts` }
    })
    expect(await curlSocketPost(sock, token, body)).toBe(202)
  }
  const panel = window.getByRole('region', { name: 'Sessions' })
  await expect(panel.locator('.session')).toHaveCount(2)

  const pushes = await launched!.app.evaluate(
    () => (globalThis as unknown as { __statePushes: { at: number; json: string }[] }).__statePushes
  )
  expect(pushes.length).toBeGreaterThan(0)
  for (let i = 1; i < pushes.length; i++) {
    // Timer slack: pushes are scheduled 100 ms apart; allow a few ms of clock rounding.
    expect(pushes[i]!.at - pushes[i - 1]!.at).toBeGreaterThanOrEqual(95)
  }
  for (const push of pushes) {
    const args = JSON.parse(push.json) as unknown[]
    expect(args).toHaveLength(1)
    expect(Object.keys(args[0] as object).sort()).toEqual(['sessions', 'updatedAt'])
  }

  // getState from the page: the same state the last push carried, plain objects only.
  const fromPage = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const state = await api.getState()
    const plain = (value: unknown): boolean =>
      value === null ||
      typeof value !== 'object' ||
      ((Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) &&
        Object.keys(value).every((key) => plain((value as Record<string, unknown>)[key])))
    return {
      json: JSON.stringify(state),
      plain: plain(state),
      protoIsOwn: Object.hasOwn(state.sessions, '__proto__'),
      burstAgents: Object.keys(state.sessions['burst']!.agents),
      activities: state.sessions['burst']!.agents['main']!.activities!.length
    }
  })
  expect(fromPage.plain).toBe(true)
  expect(fromPage.protoIsOwn).toBe(true)
  expect(fromPage.burstAgents).toEqual(['main'])
  expect(fromPage.activities).toBe(16)
  expect(JSON.parse(pushes.at(-1)!.json)[0]).toEqual(JSON.parse(fromPage.json))
})

test('pixel:get-state only answers the app page', async () => {
  const { window } = await start()
  await window.waitForLoadState('domcontentloaded')
  // Same forged-sender technique as the pixel:get-status test (Electron-internal map).
  const results = await launched!.app.evaluate(async ({ ipcMain, BrowserWindow }) => {
    const handlers = (
      ipcMain as unknown as {
        _invokeHandlers: Map<string, (event: unknown) => Promise<unknown>>
      }
    )._invokeHandlers
    const handler = handlers.get('pixel:get-state')!
    const appUrl = BrowserWindow.getAllWindows()[0]!.webContents.getURL()
    const senders: Array<[string, string | null]> = [
      ['app', appUrl],
      ['web', 'https://evil.invalid/'],
      ['otherFile', 'file:///etc/hosts'],
      ['noFrame', null]
    ]
    const out: Record<string, string> = {}
    for (const [label, url] of senders) {
      try {
        const state = (await handler({ senderFrame: url === null ? null : { url } })) as object
        out[label] = Object.keys(state).sort().join(',')
      } catch (error) {
        out[label] = error instanceof Error ? error.message : String(error)
      }
    }
    return out
  })
  expect(results).toEqual({
    app: 'sessions,updatedAt',
    web: 'forbidden sender',
    otherFile: 'forbidden sender',
    noFrame: 'forbidden sender'
  })
})

test('the Debug event log collapses and expands; events keep arriving while collapsed', async () => {
  const { window, sock, token } = await start()
  const toggle = window.getByRole('button', { name: 'Hide' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(window.getByRole('heading', { name: 'Debug event log' })).toBeVisible()
  expect(await curlSocketPost(sock, token, hookBody('UserPromptSubmit'))).toBe(202)
  await expect(window.locator('.debug-log-row')).toHaveCount(1)

  await toggle.click()
  const show = window.getByRole('button', { name: 'Show' })
  await expect(show).toHaveAttribute('aria-expanded', 'false')
  await expect(window.locator('.debug-log-rows')).toBeHidden()
  await expect(window.getByRole('heading', { name: 'Debug event log' })).toBeVisible()
  expect(await curlSocketPost(sock, token, hookBody('Stop'))).toBe(202)
  // The Sessions panel still updates while the log is collapsed.
  await expect(window.locator('.session-status')).toHaveText('idle')

  await show.click()
  await expect(window.getByRole('button', { name: 'Hide' })).toHaveAttribute(
    'aria-expanded',
    'true'
  )
  await expect(window.locator('.debug-log-name')).toHaveText(['Stop', 'UserPromptSubmit'])
})
