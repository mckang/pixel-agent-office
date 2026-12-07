// event-ingest US-007 (QA) on the built app: ingest counters for a scripted 202/400/401/403/413
// mix on both listeners with real curl (debug line, IPC snapshot, last-event time, /health on both
// listeners free of counters); token regeneration "not-regular" (symlink) and "missing" with hooks
// installed (warning without any token value, notice text, hook still delivers); QA M1 with 70
// sessions (approval → input → recency, sticky header counts, counts follow a resolved wait).
import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { lstatSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { IngestStats, PixelOfficeApi } from '../src/shared/types'
import {
  appEnv,
  freePort,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  localFetch,
  makeUserDataDir,
  openDrawer,
  projectRoot,
  readToken,
  settingsPathOf,
  socketPathOf
} from './helpers'

const APP_VERSION = (
  JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as { version: string }
).version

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

/** Real curl, like a hook or a user script; returns the HTTP status code. */
function curl(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      ['-q', '-s', '-o', '/dev/null', '-w', '%{http_code}', ...args],
      (error, out) => (error ? reject(error) : resolve(Number(out)))
    )
  })
}

function curlBody(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-q', '-s', ...args], (error, out) => (error ? reject(error) : resolve(out)))
  })
}

const event = (session: string): string =>
  JSON.stringify({ hook_event_name: 'Stop', session_id: session, cwd: '/tmp/qa-counters' })

test('QA AC2: 202/400/401/403/413 on socket and TCP → exact counters, UI line, IPC; /health on both has none', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const window = await ready(launched)
  const sock = socketPathOf(launched.userDataDir)
  const token = readToken(launched.userDataDir)
  const big = join(launched.userDataDir, 'big.json')
  writeFileSync(
    big,
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'big', pad: 'x'.repeat(300_000) })
  )
  const tcpUrl = `http://127.0.0.1:${launched.port}`
  const common = ['-H', 'Content-Type: application/json']
  const auth = [...common, '-H', `X-Pixel-Office-Token: ${token}`]
  const onSocket = ['--unix-socket', sock]
  const before = Date.now()

  // Socket (the hooks' transport).
  for (const s of ['qa-c1', 'qa-c2'])
    expect(
      await curl([...onSocket, ...auth, '--data-binary', event(s), 'http://localhost/events'])
    ).toBe(202)
  expect(
    await curl([...onSocket, ...auth, '--data-binary', '{oops', 'http://localhost/events'])
  ).toBe(400)
  expect(
    await curl([
      ...onSocket,
      ...common,
      '-H',
      `X-Pixel-Office-Token: ${'0'.repeat(64)}`,
      '--data-binary',
      event('x'),
      'http://localhost/events'
    ])
  ).toBe(401)
  expect(
    await curl([
      ...onSocket,
      ...auth,
      '-H',
      'Origin: https://evil.invalid',
      '--data-binary',
      event('x'),
      'http://localhost/events'
    ])
  ).toBe(403)
  expect(
    await curl([...onSocket, ...auth, '--data-binary', `@${big}`, 'http://localhost/events'])
  ).toBe(413)

  // TCP (manual/debug).
  expect(await curl([...auth, '--data-binary', event('qa-c3'), `${tcpUrl}/events`])).toBe(202)
  expect(await curl([...auth, '--data-binary', '[1]', `${tcpUrl}/events`])).toBe(400)
  expect(await curl([...common, '--data-binary', event('x'), `${tcpUrl}/events`])).toBe(401)
  expect(await curl([...common, '--data-binary', event('x'), `${tcpUrl}/events`])).toBe(401)
  expect(
    await curl([
      ...auth,
      '-H',
      'Host: evil.invalid',
      '--data-binary',
      event('x'),
      `${tcpUrl}/events`
    ])
  ).toBe(403)
  expect(await curl(['-H', 'Sec-Fetch-Site: cross-site', `${tcpUrl}/health`])).toBe(403)
  expect(await curl([...auth, '--data-binary', `@${big}`, `${tcpUrl}/events`])).toBe(413)
  const after = Date.now()

  // /health on both listeners: unchanged body, no counters, and not counted itself.
  for (const body of [
    await curlBody([`${tcpUrl}/health`]),
    await curlBody([...onSocket, 'http://localhost/health'])
  ]) {
    expect(JSON.parse(body)).toEqual({ ok: true, app: 'pixel-office', version: APP_VERSION })
    expect(body).not.toMatch(/accept|reject|last|count/i)
  }
  expect((await localFetch(`${tcpUrl}/health`)).status).toBe(200)

  const stats = window.getByTestId('ingest-stats')
  await expect(stats.locator('[data-transport="socket"]')).toHaveText(
    /^socket: 2 accepted · rejected 400×1, 401×1, 403×1, 413×1 · last \ds ago$/
  )
  await expect(stats.locator('[data-transport="tcp"]')).toHaveText(
    /^tcp: 1 accepted · rejected 400×1, 401×2, 403×2, 413×1 · last \ds ago$/
  )
  const snap = await window.evaluate(async () =>
    (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getIngestStats()
  )
  expect(snap).toEqual({
    socket: {
      accepted: 2,
      rejected: { '400': 1, '401': 1, '403': 1, '413': 1 },
      lastEventAt: expect.any(Number)
    },
    tcp: {
      accepted: 1,
      rejected: { '400': 1, '401': 2, '403': 2, '413': 1 },
      lastEventAt: expect.any(Number)
    }
  } satisfies Record<keyof IngestStats, unknown>)
  for (const t of ['socket', 'tcp'] as const) {
    expect(snap[t].lastEventAt).toBeGreaterThanOrEqual(before)
    expect(snap[t].lastEventAt).toBeLessThanOrEqual(after)
  }
  // Socket's last 202 came before TCP's.
  expect(snap.socket.lastEventAt).toBeLessThanOrEqual(snap.tcp.lastEventAt)
})

/** Runs the app outside Playwright to read its startup log. */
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
    await expect.poll(() => output, { timeout: 5_000 }).toContain('claude settings path')
    // eslint-disable-next-line no-control-regex
    return output.replace(/\x1b\[[0-9;]*m/g, '')
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await closed
    clearTimeout(timer)
  }
}

async function runInstalledHook(userDataDir: string, session: string): Promise<void> {
  const settings = JSON.parse(readFileSync(settingsPathOf(userDataDir), 'utf8')) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>
  }
  const command = settings.hooks['Stop']!.at(-1)!.hooks[0]!.command
  await new Promise<void>((resolve, reject) => {
    const child = execFile('/bin/sh', ['-c', command], (error, stdout, stderr) =>
      error || stdout || stderr ? reject(error ?? new Error(stdout + stderr)) : resolve()
    )
    child.stdin!.end(event(session))
  })
}

test('QA AC1: symlinked token ("not-regular") and deleted token ("missing") with hooks installed', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const port = await freePort()
  const tokenFile = join(userDataDir, 'token')

  // Install hooks.
  const first = await launchApp({ userDataDir, port })
  let window = await ready(first)
  const installed = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const plan = await api.planHooks('install')
    return plan.ok ? (await api.applyHooks(plan.plan.id)).ok : false
  })
  expect(installed).toBe(true)
  await first.app.close()

  // A symlink pointing at a file that holds a well-formed value: refused, never logged.
  const SECRET = 'ab'.repeat(32)
  const target = join(userDataDir, 'elsewhere')
  writeFileSync(target, `${SECRET}\n`)
  unlinkSync(tokenFile)
  symlinkSync(target, tokenFile)
  const log = await runAndCaptureLog(userDataDir)
  const regenerated = readToken(userDataDir)
  expect(log).toContain('new auth token written; clients holding an old token get 401')
  expect(log).toContain(`reason: 'not-regular'`)
  expect(log).not.toContain(SECRET)
  expect(log).not.toContain(regenerated)
  expect(lstatSync(tokenFile).isFile()).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe(`${SECRET}\n`)

  // Again a symlink, now in the UI: notice names the reason; the installed hook delivers.
  unlinkSync(tokenFile)
  symlinkSync(target, tokenFile)
  const second = await launchApp({ userDataDir, port })
  window = await ready(second)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await expect(window.getByTestId('hooks-token-notice')).toContainText(
    'the token path was not a regular file'
  )
  const html = await window.content()
  expect(html).not.toContain(SECRET)
  expect(html).not.toContain(readToken(userDataDir))
  await runInstalledHook(userDataDir, 'qa-after-symlink')
  await expect(window.locator('[data-session-id="qa-after-symlink"]')).toBeVisible()
  await second.app.close()

  // Deleted token file while hooks are installed: notice "missing"; hook delivers.
  unlinkSync(tokenFile)
  const third = await launchApp({ userDataDir, port })
  apps.push(third)
  window = await ready(third)
  await expect(window.getByTestId('hooks-token-notice')).toContainText('the token file was missing')
  await runInstalledHook(userDataDir, 'qa-after-missing')
  await expect(window.locator('[data-session-id="qa-after-missing"]')).toBeVisible()
  // The counters saw the hook's event on the socket.
  await expect(window.getByTestId('ingest-stats').locator('[data-transport="socket"]')).toHaveText(
    /^socket: 1 accepted · rejected none · /
  )
})

test('QA M1: 70 sessions posted (cap 64) — waits survive eviction and sort first; header counts follow', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const window = await ready(launched)
  const sock = socketPathOf(launched.userDataDir)
  const token = readToken(launched.userDataDir)
  const post = async (
    session: string,
    name: string,
    extra: Record<string, unknown> = {}
  ): Promise<void> => {
    const body = JSON.stringify({
      hook_event_name: name,
      session_id: session,
      cwd: `/p/${session}`,
      ...extra
    })
    expect(
      await curl([
        '--unix-socket',
        sock,
        '-H',
        'Content-Type: application/json',
        '-H',
        `X-Pixel-Office-Token: ${token}`,
        '--data-binary',
        body,
        'http://localhost/events'
      ])
    ).toBe(202)
  }
  const busy = async (from: number, to: number): Promise<void> => {
    for (let i = from; i < to; i++)
      await post(`busy-${String(i).padStart(2, '0')}`, 'UserPromptSubmit')
  }

  await post('appr-old', 'Notification', { notification_type: 'permission_prompt' })
  await busy(0, 30)
  await post('input-1', 'Notification', { notification_type: 'idle_prompt' })
  await busy(30, 60)
  await post('appr-mid', 'Notification', { notification_type: 'permission_prompt' })
  await busy(60, 67)

  const panel = window.getByRole('region', { name: 'Sessions' })
  const rows = panel.locator('.session')
  // Cap 64: the six oldest busy sessions are evicted, never the waiting ones.
  await expect(rows).toHaveCount(64)
  await expect(panel.locator('[data-session-id="busy-05"]')).toHaveCount(0)
  await expect(panel.locator('[data-session-id="busy-06"]')).toHaveCount(1)
  const order = async (): Promise<(string | null)[]> =>
    rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')))
  // glanceability US-006 AC1: approval waits oldest wait first (was most recent first).
  expect((await order()).slice(0, 4)).toEqual(['appr-old', 'appr-mid', 'input-1', 'busy-66'])
  const counts = window.getByTestId('sessions-counts')
  await expect(counts).toHaveText('64 · 2 need approval · 1 waiting input')

  // Scrolled to the bottom: approval rows are out of view, the header with counts is not.
  await rows.last().scrollIntoViewIfNeeded()
  await expect(panel.locator('[data-session-id="appr-old"]')).not.toBeInViewport()
  await expect(counts).toBeInViewport()
  await expect(panel.getByRole('heading', { name: 'Sessions' })).toBeInViewport()
  // The sticky header covers no row permanently: the first row is reachable again.
  await rows.first().scrollIntoViewIfNeeded()
  await expect(rows.first()).toBeInViewport()

  // Resolving one wait: counts update and that session falls back into recency order.
  await post('appr-mid', 'Stop')
  await expect(counts).toHaveText('64 · 1 needs approval · 1 waiting input')
  await expect
    .poll(async () => (await order()).slice(0, 4))
    .toEqual(['appr-old', 'input-1', 'appr-mid', 'busy-66'])
})

// QA-US007-F1 (fixed in US-007 T2): on a first launch the token is "missing" (regenerated);
// installing hooks in that same launch must not show the notice. The notice only covers hooks
// that were installed when the token was regenerated (decided by main at startup).
test('QA AC1: fresh install → Install hooks in the same launch → no token notice', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const window = await ready(launched)
  await expect(window.getByTestId('hooks-status')).toHaveText('Not installed')
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  await window.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await window.waitForTimeout(500)
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0, { timeout: 1_000 })
})

// QA re-verify (US-007 T2, F1/F2): hooks installed but *outdated* when the token is regenerated
// → notice; the new `pixel:hooks-dismiss-token-notice` answers the app's own page only, rejects
// arguments, and can only clear the notice (settings bytes and hooks state unchanged).
test('QA AC1/F1/F2: outdated hooks at startup → notice; dismiss IPC trusted-only, no args, clears only the notice', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const port = await freePort()
  const first = await launchApp({ userDataDir, port })
  let window = await ready(first)
  const installed = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const plan = await api.planHooks('install')
    return plan.ok ? (await api.applyHooks(plan.plan.id)).ok : false
  })
  expect(installed).toBe(true)
  await first.app.close()

  // Outdated: one of our events removed. Token damaged while the app is closed.
  const settingsPath = settingsPathOf(userDataDir)
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
    hooks: Record<string, unknown>
  }
  delete settings.hooks['Stop']
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
  writeFileSync(join(userDataDir, 'token'), 'garbage\n')

  const second = await launchApp({ userDataDir, port })
  apps.push(second)
  window = await ready(second)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (outdated)')
  const notice = window.getByTestId('hooks-token-notice')
  await expect(notice).toContainText('the token file was malformed')
  const settingsBefore = readFileSync(settingsPath)

  const results = await second.app.evaluate(async ({ ipcMain, BrowserWindow }) => {
    const handlers = (
      ipcMain as unknown as {
        _invokeHandlers: Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>
      }
    )._invokeHandlers
    const handler = handlers.get('pixel:hooks-dismiss-token-notice')!
    const appUrl = BrowserWindow.getAllWindows()[0]!.webContents.getURL()
    const call = async (url: string | null, ...args: unknown[]): Promise<string> => {
      try {
        const value = (await handler({ senderFrame: url === null ? null : { url } }, ...args)) as {
          state: string
          tokenRegenerated?: string
        }
        return `ok:${value.state}:${value.tokenRegenerated ?? '-'}`
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    return {
      web: await call('https://evil.invalid/'),
      file: await call('file:///etc/passwd'),
      noFrame: await call(null),
      withArg: await call(appUrl, 'install'),
      withUndefinedArg: await call(appUrl, undefined)
    }
  })
  expect(results.web).toContain('forbidden sender')
  expect(results.file).toContain('forbidden sender')
  expect(results.noFrame).toContain('forbidden sender')
  expect(results.withArg).toContain('unexpected arguments')
  expect(results.withUndefinedArg).toContain('unexpected arguments')
  // None of the rejected calls cleared the notice: a reload still shows it.
  await window.reload()
  await ready(second)
  await expect(notice).toContainText('the token file was malformed')

  // The page's own call (preload, no args): clears the notice only.
  const after = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    // Extra arguments from the page are not forwarded by the preload.
    const first = await (api.dismissTokenNotice as (...a: unknown[]) => Promise<unknown>)('x')
    const second = await api.dismissTokenNotice()
    return [first, second] as { state: string; tokenRegenerated?: string }[]
  })
  expect(after[0]!.state).toBe('installed-outdated')
  expect(after[0]!.tokenRegenerated).toBeUndefined()
  expect(after[1]!.tokenRegenerated).toBeUndefined()
  expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true)
  await window.reload()
  await ready(second)
  await expect(window.getByTestId('hooks-status')).toHaveText('Installed (outdated)')
  await window.waitForTimeout(500)
  await expect(notice).toHaveCount(0)
  // The server keeps serving with the new token (dismiss touched nothing else).
  const token = readToken(userDataDir)
  expect(
    await curl([
      '--unix-socket',
      socketPathOf(userDataDir),
      '-H',
      'Content-Type: application/json',
      '-H',
      `X-Pixel-Office-Token: ${token}`,
      '--data-binary',
      event('after-dismiss'),
      'http://localhost/events'
    ])
  ).toBe(202)
})

// QA re-verify (F3): a FIFO at the token path in the built app — no crash, clear status, FIFO
// untouched and never opened (a blocking open would hang startup), nothing listens on either
// listener, the window opens, the log says `reason: 'not-regular'` and holds no token.
test('QA F3: FIFO at the token path → error status, FIFO kept, nothing listening, window opens, log reason', async () => {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  const tokenPath = join(userDataDir, 'token')
  await new Promise<void>((resolve, reject) =>
    execFile('mkfifo', [tokenPath], (error) => (error ? reject(error) : resolve()))
  )
  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText(
    `cannot load auth token: the token path is a FIFO, not a file: ${tokenPath}; move it aside and restart Pixel Office`
  )
  expect(lstatSync(tokenPath).isFIFO()).toBe(true)
  await expect(localFetch(`http://127.0.0.1:${launched.port}/health`)).rejects.toThrow()
  expect(
    await curl(['--unix-socket', socketPathOf(userDataDir), 'http://localhost/health']).catch(
      () => 0
    )
  ).toBe(0)
  await expect(window.getByTestId('hooks-token-notice')).toHaveCount(0)
  // The window is usable (hooks panel answers).
  await expect(window.getByTestId('hooks-status')).toHaveText('Not installed')
  await launched.app.close()

  // Log from a spawned process (Playwright attaches too late for startup lines).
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
    await expect.poll(() => output, { timeout: 15_000 }).toContain('event server not started')
    await expect.poll(() => output, { timeout: 5_000 }).toContain('not-regular')
    // eslint-disable-next-line no-control-regex
    const clean = output.replace(/\x1b\[[0-9;]*m/g, '')
    expect(clean).toContain('event server not started')
    expect(clean).toContain(`reason: 'not-regular'`)
    expect(clean).not.toContain('new auth token written')
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await closed
    clearTimeout(timer)
  }
  expect(lstatSync(tokenPath).isFIFO()).toBe(true)
})
