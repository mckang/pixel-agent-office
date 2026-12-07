// event-ingest US-007 (SRE G4–G6) on the built app: /health within 5 s of launch (AC3), ingest
// counters in the debug view and never on /health (AC2), token regeneration warning + one-time
// notice while hooks are installed, which keep working with the new token (AC1; the dismissal
// survives a reload, a directory at the token path is refused — QA-US007-F2/F3); plus the
// sessions order / header counts (QA M1).
import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  appEnv,
  curlSocketPost,
  freePort,
  hookBody,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  localFetch,
  makeUserDataDir,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  settingsPathOf,
  socketPathOf
} from './helpers'

const APP_VERSION = (
  JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as { version: string }
).version

/** SRE SLO-2 for unpackaged builds (packaged target is 3 s). */
const STARTUP_SLO_MS = 5_000
const electronBinary = createRequire(import.meta.url)('electron') as string

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) await launched.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function ready(launched: LaunchedApp): Promise<Page> {
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await openDrawer(window)
  return window
}

test('AC3: /health answers 200 within 5 s of launch (built app) @perf', async () => {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const started = performance.now()
  const launching = launchApp({ userDataDir, port })
  launching.then((launched) => apps.push(launched)).catch(() => undefined)

  let firstOkMs: number | undefined
  while (performance.now() - started < STARTUP_SLO_MS + 1_000) {
    try {
      const response = await localFetch(`http://127.0.0.1:${port}/health`)
      if (response.status === 200) {
        firstOkMs = performance.now() - started
        expect(await response.json()).toMatchObject({ ok: true, app: 'pixel-office' })
        break
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await launching
  console.log(`US-007 AC3: /health 200 after ${firstOkMs?.toFixed(0)} ms (from launch call)`)
  expect(firstOkMs, 'no /health 200 at all').toBeDefined()
  expect(firstOkMs!).toBeLessThanOrEqual(STARTUP_SLO_MS)
})

test('AC2: ingest counters per listener in the debug view; /health unchanged; trusted IPC only', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const window = await ready(launched)
  const sock = socketPathOf(launched.userDataDir)
  const token = readToken(launched.userDataDir)
  const stats = window.getByTestId('ingest-stats')
  await expect(stats.locator('[data-transport="socket"]')).toHaveText(
    'socket: 0 accepted · rejected none · last never'
  )

  expect(await curlSocketPost(sock, token, hookBody('Stop'))).toBe(202)
  expect(await curlSocketPost(sock, token, hookBody('Stop'))).toBe(202)
  expect(await curlSocketPost(sock, 'f'.repeat(64), hookBody('Stop'))).toBe(401)
  expect(await curlSocketPost(sock, token, '[1]')).toBe(400)
  expect((await postEvent(launched.port, token, hookBody('Stop'))).status).toBe(202)
  expect((await localFetch(`http://127.0.0.1:${launched.port}/nope`)).status).toBe(404)
  const health = await localFetch(`http://127.0.0.1:${launched.port}/health`)
  expect(health.status).toBe(200)
  // Not exposed on the unauthenticated endpoint (G5).
  expect(await health.json()).toEqual({ ok: true, app: 'pixel-office', version: APP_VERSION })

  await expect(stats.locator('[data-transport="socket"]')).toHaveText(
    /^socket: 2 accepted · rejected 400×1, 401×1 · last \d+s ago$/
  )
  await expect(stats.locator('[data-transport="tcp"]')).toHaveText(
    /^tcp: 1 accepted · rejected 404×1 · last \d+s ago$/
  )
  // The line stays visible while the log is collapsed.
  await window.getByRole('button', { name: 'Hide' }).click()
  await expect(stats).toBeVisible()

  const fromPage = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return api.getIngestStats()
  })
  expect(fromPage).toMatchObject({
    socket: { accepted: 2, rejected: { '400': 1, '401': 1 } },
    tcp: { accepted: 1, rejected: { '404': 1 } }
  })

  const results = await launched.app.evaluate(async ({ ipcMain, BrowserWindow }) => {
    const handlers = (
      ipcMain as unknown as {
        _invokeHandlers: Map<string, (event: unknown) => Promise<unknown>>
      }
    )._invokeHandlers
    const handler = handlers.get('pixel:get-ingest-stats')!
    const appUrl = BrowserWindow.getAllWindows()[0]!.webContents.getURL()
    const out: Record<string, string> = {}
    for (const [label, url] of [
      ['app', appUrl],
      ['web', 'https://evil.invalid/'],
      ['noFrame', null]
    ] as const) {
      try {
        const value = (await handler({ senderFrame: url === null ? null : { url } })) as object
        out[label] = Object.keys(value).sort().join(',')
      } catch (error) {
        out[label] = error instanceof Error ? error.message : String(error)
      }
    }
    return out
  })
  expect(results).toEqual({
    app: 'socket,tcp',
    web: 'forbidden sender',
    noFrame: 'forbidden sender'
  })
})

/** Runs the app outside Playwright to read its startup log (Playwright attaches too late). */
async function runAndCaptureLog(userDataDir: string): Promise<string> {
  const port = await freePort()
  const child = spawn(electronBinary, [projectRoot], {
    cwd: projectRoot,
    env: appEnv(userDataDir, port),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  try {
    await expect
      .poll(
        async () => {
          try {
            return (await localFetch(`http://127.0.0.1:${port}/health`)).status
          } catch {
            return 0
          }
        },
        { timeout: 15_000 }
      )
      .toBe(200)
    // Pipes are asynchronous on macOS: wait for a line logged after the token step.
    await expect.poll(() => output, { timeout: 5_000 }).toContain('claude settings path')
    // util.inspect colours the meta object when FORCE_COLOR is set (Playwright sets it).
    // eslint-disable-next-line no-control-regex
    return output.replace(/\x1b\[[0-9;]*m/g, '')
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await closed
    clearTimeout(timer)
  }
}

test('AC1: token regeneration logs a warning with the reason, never the value', async () => {
  for (const [reason, breakToken] of [
    ['malformed', (dir: string) => writeFileSync(join(dir, 'token'), 'not-a-token\n')],
    ['missing', () => undefined]
  ] as const) {
    const userDataDir = makeUserDataDir()
    dirs.push(userDataDir)
    breakToken(userDataDir)
    const output = await runAndCaptureLog(userDataDir)
    const token = readToken(userDataDir)
    expect(output).toContain('new auth token written; clients holding an old token get 401')
    expect(output).toContain(`reason: '${reason}'`)
    expect(output).not.toContain(token)
    expect(output).not.toContain('not-a-token')
  }
  // A valid token: no warning.
  const userDataDir = dirs.at(-1)!
  const again = await runAndCaptureLog(userDataDir)
  expect(again).not.toContain('new auth token written')
})

test('AC1: hooks installed + token regenerated → one-time notice; installed hooks keep working', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const port = await freePort()
  const first = await launchApp({ userDataDir, port })
  let window = await ready(first)
  // A fresh install: no notice without hooks, even though the token was just created.
  await expect(window.getByTestId('hooks-status')).toHaveText('Not installed')
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
  const installed = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const plan = await api.planHooks('install')
    return plan.ok ? (await api.applyHooks(plan.plan.id)).ok : false
  })
  expect(installed).toBe(true)
  await first.app.close()
  const oldToken = readToken(userDataDir)

  // The token file is damaged while the app is closed.
  writeFileSync(join(userDataDir, 'token'), 'garbage\n')
  const second = await launchApp({ userDataDir, port })
  window = await ready(second)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  const notice = window.getByTestId('hooks-token-notice')
  await expect(notice).toContainText('A new auth token was written at startup')
  await expect(notice).toContainText('the token file was malformed')
  await expect(notice).toContainText('keep working')
  const newToken = readToken(userDataDir)
  expect(newToken).not.toBe(oldToken)
  expect(await window.content()).not.toContain(newToken)

  // The installed hook command (from settings.json) reads the new token at run time: delivered.
  const settings = JSON.parse(readFileSync(settingsPathOf(userDataDir), 'utf8')) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>
  }
  const command = settings.hooks['Stop']!.at(-1)!.hooks[0]!.command
  await new Promise<void>((resolve, reject) => {
    const child = execFile('/bin/sh', ['-c', command], (error) =>
      error ? reject(error) : resolve()
    )
    child.stdin!.end(hookBody('Stop', { session_id: 'after-regen', cwd: '/tmp/regen' }))
  })
  await expect(
    window.getByRole('region', { name: 'Sessions' }).locator('[data-session-id="after-regen"]')
  ).toBeVisible()
  // Old clients get 401 (what the notice says).
  expect((await postEvent(second.port, oldToken, hookBody('Stop'))).status).toBe(401)

  // Dismissed: stays hidden across status refreshes (focus).
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await expect(notice).toHaveCount(0)
  // ...and across a page reload (View → Reload): the dismissal is kept in main (QA-US007-F2).
  await window.reload()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(second.port, socketPathOf(userDataDir))
  )
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await window.waitForTimeout(500)
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
  await second.app.close()

  // Next launch with the (now valid) token: no notice.
  const third = await launchApp({ userDataDir, port })
  apps.push(third)
  window = await ready(third)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
})

test('AC1: the dismissed notice stays dismissed after a reload; an undismissed one comes back', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const port = await freePort()
  const first = await launchApp({ userDataDir, port })
  let window = await ready(first)
  await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const plan = await api.planHooks('install')
    if (plan.ok) await api.applyHooks(plan.plan.id)
  })
  await first.app.close()
  rmSync(join(userDataDir, 'token'))

  const second = await launchApp({ userDataDir, port })
  apps.push(second)
  window = await ready(second)
  const notice = window.getByTestId('hooks-token-notice')
  await expect(notice).toContainText('the token file was missing')
  // Not dismissed: a reload shows it again (it is per launch, not per page).
  await window.reload()
  await ready(second)
  await expect(notice).toContainText('the token file was missing')
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await window.reload()
  await ready(second)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await window.waitForTimeout(500)
  await expect(notice).toHaveCount(0)
})

test('AC1: a directory at the token path is refused (error status), never removed', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const tokenPath = join(userDataDir, 'token')
  mkdirSync(tokenPath)
  writeFileSync(join(tokenPath, 'keep.txt'), 'data')
  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText(
    `cannot load auth token: the token path is a directory, not a file: ${tokenPath}; move it aside and restart Pixel Office`
  )
  expect(lstatSync(tokenPath).isDirectory()).toBe(true)
  expect(readFileSync(join(tokenPath, 'keep.txt'), 'utf8')).toBe('data')
  // Nothing listens: the server was not started.
  await expect(localFetch(`http://127.0.0.1:${launched.port}/health`)).rejects.toThrow()
  // The window is still usable: no token notice (no token was written).
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
})

test('QA M1: approval sessions sort first; sticky header with counts stays visible while scrolling', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const window = await ready(launched)
  const sock = socketPathOf(launched.userDataDir)
  const token = readToken(launched.userDataDir)
  const post = async (
    session: string,
    name: string,
    extra: Record<string, unknown> = {}
  ): Promise<void> =>
    expect(
      await curlSocketPost(
        sock,
        token,
        JSON.stringify({
          hook_event_name: name,
          session_id: session,
          cwd: `/p/${session}`,
          ...extra
        })
      )
    ).toBe(202)

  await post('needs-ok', 'Notification', { notification_type: 'permission_prompt' })
  await post('asks-input', 'Notification', { notification_type: 'idle_prompt' })
  for (let i = 0; i < 20; i++) await post(`busy-${String(i).padStart(2, '0')}`, 'UserPromptSubmit')

  const panel = window.getByRole('region', { name: 'Sessions' })
  await expect(panel.locator('.session')).toHaveCount(22)
  const keys = await panel
    .locator('.session')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id')))
  expect(keys.slice(0, 3)).toEqual(['needs-ok', 'asks-input', 'busy-19'])
  await expect(window.getByTestId('sessions-counts')).toHaveText(
    '22 · 1 needs approval · 1 waiting input'
  )

  // Scroll the panel to the bottom: the header (with counts) is still in view.
  await panel.locator('.session').last().scrollIntoViewIfNeeded()
  await expect(panel.locator('.session').first()).not.toBeInViewport()
  await expect(window.getByTestId('sessions-counts')).toBeInViewport()
  await expect(panel.getByRole('heading', { name: 'Sessions' })).toBeInViewport()
})
