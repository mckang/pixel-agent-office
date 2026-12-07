// US-002 (AC1, AC2, AC4-AC7): the local event server running inside the built app.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  appEnv,
  freePort,
  hookBody,
  listeningStatus,
  localFetch,
  socketPathOf,
  type LocalResponse
} from './helpers'

const projectRoot = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
  version: string
}

let electronApp: ElectronApplication | undefined
let userDataDir: string | undefined
let blocker: Server | undefined

async function launch(port: number): Promise<ElectronApplication> {
  userDataDir = mkdtempSync(join(tmpdir(), 'pixel-office-e2e-'))
  const env = appEnv(userDataDir, port)
  electronApp = await electron.launch({ args: [projectRoot], cwd: projectRoot, env })
  return electronApp
}

function postEvent(port: number, token: string, body: string): Promise<LocalResponse> {
  return localFetch(`http://127.0.0.1:${port}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pixel-Office-Token': token },
    body
  })
}

test.afterEach(async () => {
  await electronApp?.close()
  electronApp = undefined
  if (blocker) await new Promise<void>((done) => blocker!.close(() => done()))
  blocker = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = undefined
})

test('serves /health and accepts authenticated events on PIXEL_OFFICE_PORT', async () => {
  const port = await freePort()
  const app = await launch(port)
  const window = await app.firstWindow()

  // The status line appears once the server is listening on the configured port (AC2).
  const socketPath = socketPathOf(userDataDir!)
  await expect(window.getByRole('status')).toHaveText(listeningStatus(port, socketPath))
  const status = await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getStatus()
  )
  expect(status).toEqual({
    state: 'listening',
    tcp: { state: 'listening', host: '127.0.0.1', port },
    socket: { state: 'listening', path: socketPath }
  })

  const health = await localFetch(`http://127.0.0.1:${port}/health`)
  expect(health.status).toBe(200)
  expect(await health.json()).toEqual({ ok: true, app: 'pixel-office', version: pkg.version })

  // Token persisted in the isolated userData dir, owner-only (AC4).
  const tokenFile = join(userDataDir!, 'token')
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  const token = readFileSync(tokenFile, 'utf8').trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)

  // AC5 (bus hand-off is unit-tested; the renderer event list arrives in US-003).
  const accepted = await postEvent(port, token, hookBody('e2e'))
  expect(accepted.status).toBe(202)
  expect(await accepted.json()).toEqual({ accepted: true })

  const wrongToken = await postEvent(port, 'f'.repeat(64), '{"a":1}')
  expect(wrongToken.status).toBe(401)
  const notJson = await postEvent(port, token, '{nope')
  expect(notJson.status).toBe(400)
  const noSession = await postEvent(port, token, '{"hook_event_name":"Stop"}')
  expect(noSession.status).toBe(400)
  const unknown = await localFetch(`http://127.0.0.1:${port}/nope`)
  expect(unknown.status).toBe(404)

  // Still serving after the error responses (AC6).
  expect((await localFetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
})

test('reuses the token across launches', async () => {
  const port = await freePort()
  const first = await launch(port)
  await expect((await first.firstWindow()).getByRole('status')).toHaveText(/^listening on/)
  const dir = userDataDir!
  const token = readFileSync(join(dir, 'token'), 'utf8')
  await first.close()

  // Relaunch on the same userData dir (keep it; afterEach removes it).
  const env = appEnv(dir, port)
  electronApp = await electron.launch({ args: [projectRoot], cwd: projectRoot, env })
  await expect((await electronApp.firstWindow()).getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(dir))
  )
  expect(readFileSync(join(dir, 'token'), 'utf8')).toBe(token)
  expect((await postEvent(port, token.trim(), hookBody('Relaunched'))).status).toBe(202)
})

test('shows "port <n> in use" and keeps the window when the port is taken', async () => {
  const port = await freePort()
  blocker = createServer()
  await new Promise<void>((done) => blocker!.listen(port, '127.0.0.1', done))

  const app = await launch(port)
  const window = await app.firstWindow()
  await expect(window).toHaveTitle('Pixel Office')
  await expect(window.getByRole('status')).toHaveText(
    `port ${port} in use · socket ${socketPathOf(userDataDir!)}`
  )
  const status = await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getStatus()
  )
  expect(status).toMatchObject({
    state: 'error',
    tcp: { state: 'error', code: 'EADDRINUSE', port },
    socket: { state: 'listening' }
  })
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('pixel:get-status only answers the app page', async () => {
  const app = await launch(await freePort())
  const window = await app.firstWindow()
  await window.waitForLoadState('domcontentloaded')
  // Calls the registered handler with forged senders. `_invokeHandlers` is Electron-internal
  // (no public way to fake a sender frame); if it disappears, update this test.
  const results = await app.evaluate(async ({ ipcMain, BrowserWindow }) => {
    const handlers = (
      ipcMain as unknown as {
        _invokeHandlers: Map<string, (event: unknown) => Promise<unknown>>
      }
    )._invokeHandlers
    const handler = handlers.get('pixel:get-status')!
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
        const status = (await handler({ senderFrame: url === null ? null : { url } })) as {
          state: string
        }
        out[label] = status.state
      } catch (error) {
        out[label] = error instanceof Error ? error.message : String(error)
      }
    }
    return out
  })
  expect(results).toEqual({
    app: 'listening',
    web: 'forbidden sender',
    otherFile: 'forbidden sender',
    noFrame: 'forbidden sender'
  })
})
