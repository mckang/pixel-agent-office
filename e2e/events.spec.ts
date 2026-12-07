// foundation US-003 (AC1-AC5) + event-ingest US-002: validated events posted to the running app
// appear in the Debug event log; dropped fields and invalid events never reach the page.
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  E2E_PROJECT,
  hookEvent,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  localFetch,
  openDrawer,
  postEvent,
  readToken,
  socketPathOf
} from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

/** Launches the app and waits until the window shows the server listening (AC4). */
async function start(): Promise<{ window: Page; port: number; token: string }> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await openDrawer(window)
  return { window, port: launched.port, token: readToken(launched.userDataDir) }
}

const rows = (window: Page): Locator => window.locator('.debug-log-row')

test('a posted event appears at the top of the Debug event log within 1 s @perf', async () => {
  const { window, port, token } = await start()
  await expect(window.getByRole('heading', { name: 'Debug event log' })).toBeVisible()

  expect((await postEvent(port, token, hookEvent('SessionStart'))).status).toBe(202)
  const event = hookEvent('PreToolUse', {
    agent_id: 'agent-1',
    agent_type: 'code-reviewer',
    tool_name: 'Bash',
    tool_use_id: 'toolu_e2e',
    tool_input: { command: 'npm publish --otp=SECRET-OTP' },
    prompt: 'SECRET-PROMPT',
    transcript_path: '/Users/someone/.claude/SECRET-TRANSCRIPT.jsonl'
  })
  expect((await postEvent(port, token, event)).status).toBe(202)

  const top = rows(window).first()
  await expect(top.locator('.debug-log-name')).toHaveText('PreToolUse', { timeout: 1_000 })
  await expect(top.locator('.debug-log-project')).toHaveText(E2E_PROJECT)
  await expect(top.locator('.debug-log-agent')).toHaveText('code-reviewer')
  await expect(top.locator('.debug-log-detail')).toHaveText('Bash · npm publish')
  await expect(top.locator('.debug-log-time')).toHaveText(/^\d{2}:\d{2}:\d{2}$/)
  await expect(rows(window).nth(1).locator('.debug-log-name')).toHaveText('SessionStart')
  await expect(rows(window).nth(1).locator('.debug-log-agent')).toHaveText('main')
  // Dropped fields never reach the page.
  expect(await window.locator('body').textContent()).not.toContain('SECRET')

  // Invalid events are rejected with 400 and not shown.
  expect((await postEvent(port, token, { hook_event_name: 'NoSession' })).status).toBe(400)
  const deep = `{"hook_event_name":"Deep","session_id":"s","d":${'['.repeat(40)}${']'.repeat(40)}}`
  expect((await postEvent(port, token, deep)).status).toBe(400)
  await postEvent(port, token, hookEvent('Stop'))
  await expect(top.locator('.debug-log-name')).toHaveText('Stop')
  await expect(rows(window)).toHaveCount(3)

  // The status line is still there (AC4).
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(launched!.userDataDir))
  )
})

test('keeps only the latest 200 events, newest first', async () => {
  const { window, port, token } = await start()
  for (let i = 0; i < 205; i++) {
    expect((await postEvent(port, token, hookEvent(`e-${i}`))).status).toBe(202)
  }
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('e-204')
  await expect(rows(window)).toHaveCount(200)
  await expect(rows(window).last().locator('.debug-log-name')).toHaveText('e-5')
})

test('renders markup in events as literal text', async () => {
  const { window, port, token } = await start()
  const payload = '<img src=x onerror="window.__pixelXss=1">'
  await postEvent(port, token, hookEvent(payload, { message: `<b>${payload}</b>` }))
  // The notification type is shown verbatim in the detail cell (Grep patterns no longer are).
  const markup = '<b>bold</b><script>window.__pixelXss=2</script>'
  await postEvent(port, token, hookEvent('Notification', { notification_type: markup }))

  await expect(rows(window).first().locator('.debug-log-detail')).toHaveText(markup)
  await expect(rows(window).nth(1).locator('.debug-log-name')).toHaveText(payload)
  const injected = await window.evaluate(() => ({
    elements: document.querySelectorAll('.debug-log img, .debug-log b, .debug-log script').length,
    ran: (window as unknown as Record<string, unknown>)['__pixelXss'] !== undefined
  }))
  expect(injected).toEqual({ elements: 0, ran: false })
})

test('bidi, zero-width and control characters are stripped before display', async () => {
  const { window, port, token } = await start()
  await postEvent(
    port,
    token,
    hookEvent('PreToolUse', {
      cwd: '/tmp/ac\u202eme\u200b-api',
      agent_type: 'rev\u2066iewer\u0007',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/in\u202evoice\u0000.ts\n\tx' }
    })
  )
  const top = rows(window).first()
  await expect(top.locator('.debug-log-project')).toHaveText('acme-api')
  await expect(top.locator('.debug-log-agent')).toHaveText('reviewer')
  await expect(top.locator('.debug-log-detail')).toHaveText('Read · invoice.ts x')
  const text = (await top.textContent())!
  // eslint-disable-next-line no-control-regex
  expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u0000-\u001f]/)
})

test('review fixes: no secret in targets, mark floods clipped, unknown look-alikes marked', async () => {
  const { window, port, token } = await start()
  const key = 'sk-ant-api03-SECRETAbCdEfGhIjKlMnOp'
  const tool = (name: string, input: Record<string, unknown>): Record<string, unknown> =>
    hookEvent('PreToolUse', { tool_name: name, tool_input: input })
  // EI-US002-L1
  await postEvent(port, token, tool('Bash', { command: `echo ${key}` }))
  await postEvent(port, token, tool('Bash', { command: `${key} | pbcopy` }))
  await postEvent(port, token, tool('Bash', { command: "PGPASSWORD='SECRET pw' psql" }))
  await postEvent(port, token, tool('Grep', { pattern: 'AKIASECRETEXAMPLE', path: '/r/src' }))
  // EI-US002-L2: a 120-unit "Zalgo" name and a Hangul-filler-only agent type.
  await postEvent(
    port,
    token,
    hookEvent(`Z${'\u0301'.repeat(119)}`, { agent_type: '\u3164\u3164' })
  )
  // EI-US002-I1: displays as "PreToolUse" but is not the known event.
  await postEvent(port, token, hookEvent('Pre\u200bToolUse'))

  await expect(rows(window)).toHaveCount(6)
  await expect(rows(window).locator('.debug-log-detail')).toHaveText([
    '\u2014',
    '\u2014',
    'Grep \u00b7 src',
    'Bash \u00b7 (command)',
    'Bash \u00b7 (command)',
    'Bash \u00b7 echo'
  ])
  expect(await window.locator('body').textContent()).not.toMatch(/SECRET|sk-ant|AKIA/)

  const lookAlike = rows(window).first()
  await expect(lookAlike.locator('.debug-log-name')).toHaveText('PreToolUse')
  await expect(lookAlike).toHaveClass(/\bdebug-log-row-unknown\b/)
  expect(
    await lookAlike
      .locator('.debug-log-name')
      .evaluate((el) => getComputedStyle(el, '::before').content)
  ).toBe('"? "')
  // A known event is not marked.
  await expect(rows(window).nth(2)).not.toHaveClass(/\bdebug-log-row-unknown\b/)

  const zalgo = rows(window).nth(1)
  await expect(zalgo.locator('.debug-log-name')).toHaveText('Z\u0301\u0301')
  await expect(zalgo.locator('.debug-log-agent')).toHaveText('main')
  // Rows clip their content: nothing paints outside the row box.
  for (const row of [zalgo, rows(window).nth(2)]) {
    expect(await row.evaluate((el) => getComputedStyle(el).overflow)).toBe('hidden')
  }
  expect(
    await rows(window)
      .nth(2)
      .locator('.debug-log-detail')
      .evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.overflow, style.whiteSpace, style.textOverflow]
      })
  ).toEqual(['hidden', 'nowrap', 'ellipsis'])
})

test('an event received before the page has loaded is still shown', async () => {
  // Post as soon as the server answers, without waiting for the window.
  launched = await launchApp()
  const { app, port, userDataDir } = launched
  await expect
    .poll(
      async () => {
        try {
          return (await localFetch(`http://127.0.0.1:${port}/health`)).status
        } catch {
          return 0
        }
      },
      { intervals: [10] }
    )
    .toBe(200)
  const token = readToken(userDataDir)
  expect((await postEvent(port, token, hookEvent('Early'))).status).toBe(202)

  const window = await app.firstWindow()
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('Early')
  await expect(rows(window)).toHaveCount(1)
})

test('a reload replays the buffer once, including events received while loading', async () => {
  const { window, port, token } = await start()
  for (const name of ['A', 'B', 'C']) await postEvent(port, token, hookEvent(name))
  await expect(rows(window)).toHaveCount(3)

  // Reload, then post from main while the page is still loading.
  const status = await launched!.app.evaluate(
    async ({ BrowserWindow }, { port: p, token: t }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.reload()
      // node:http, not fetch: Node's fetch sends Sec-Fetch-Mode, which TCP rejects (EPIC-L1).
      const http = process.getBuiltinModule('node:http')
      return await new Promise<number | undefined>((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${p}/events`,
          { method: 'POST', headers: { 'X-Pixel-Office-Token': t } },
          (res) => {
            res.resume()
            resolve(res.statusCode)
          }
        )
        req.on('error', reject)
        req.end('{"hook_event_name":"D","session_id":"s"}')
      })
    },
    { port, token }
  )
  expect(status).toBe(202)

  await expect(rows(window).locator('.debug-log-name')).toHaveText(['D', 'C', 'B', 'A'])
  // A later live event is delivered exactly once too.
  await postEvent(port, token, hookEvent('E'))
  await expect(rows(window).locator('.debug-log-name')).toHaveText(['E', 'D', 'C', 'B', 'A'])
})

test('events reach the renderer only through window.pixelOffice.onEvent, as IngestEvents', async () => {
  const { window, port, token } = await start()
  // Subscribe from the page like the UI does; unsubscribing stops delivery (AC3).
  await window.evaluate(() => {
    const w = window as unknown as Record<string, unknown> & {
      pixelOffice: { onEvent: (cb: (e: Record<string, unknown>) => void) => () => void }
    }
    const seen: unknown[] = []
    w['__seen'] = seen
    w['__off'] = w.pixelOffice.onEvent((event) => seen.push(event))
  })
  await postEvent(port, token, hookEvent('SubagentStop', { agent_id: 'a-1', prompt: 'dropped' }))
  await expect
    .poll(() => window.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen))
    .toEqual([
      {
        kind: 'SubagentStop',
        name: 'SubagentStop',
        sessionId: 'e2e-session',
        project: E2E_PROJECT,
        agentId: 'a-1',
        receivedAt: expect.any(Number)
      }
    ])

  await window.evaluate(() => (window as unknown as { __off: () => void }).__off())
  await postEvent(port, token, hookEvent('Unseen'))
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('Unseen')
  const seen = await window.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen)
  expect(seen).toHaveLength(1)
})
