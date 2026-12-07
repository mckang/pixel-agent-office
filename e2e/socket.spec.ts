// event-ingest US-001: the Unix-socket endpoint inside the built app (AC1-AC7).
// Every launch uses a short temp userData dir (socket paths must stay under 104 bytes) and a
// free port; the fallback test also points TMPDIR at a temp dir.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  curlSocketPost,
  hookBody,
  launchApp,
  listeningStatus,
  localFetch,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const apps: LaunchedApp[] = []
const dirs: string[] = []
const blockers: Server[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'po-e2e-'))
  dirs.push(dir)
  return dir
}

test.afterEach(async () => {
  for (const launched of apps.splice(0)) await launched.dispose()
  for (const blocker of blockers.splice(0)) {
    await new Promise<void>((done) => blocker.close(() => done()))
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('hooks can POST over the socket; private modes; socket removed on quit @perf', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const { app, port, userDataDir } = launched
  const socketPath = socketPathOf(userDataDir)
  const window = await app.firstWindow()
  // AC7: both endpoints in the status line.
  await expect(window.getByRole('status')).toHaveText(listeningStatus(port, socketPath))

  // AC1: userData 0700, socket 0600.
  expect(statSync(userDataDir).mode & 0o777).toBe(0o700)
  expect(lstatSync(socketPath).isSocket()).toBe(true)
  expect(statSync(socketPath).mode & 0o777).toBe(0o600)

  // AC3: curl --unix-socket with the token → 202 and the event reaches the Debug log.
  const token = readToken(userDataDir)
  expect(await curlSocketPost(socketPath, token, hookBody('ViaSocket'))).toBe(202)
  await expect(window.locator('.debug-log-row').first().locator('.debug-log-name')).toHaveText(
    'ViaSocket',
    { timeout: 1_000 }
  )
  expect(await curlSocketPost(socketPath, 'f'.repeat(64), hookBody('Nope'))).toBe(401)
  expect(await curlSocketPost(socketPath, token, '{nope')).toBe(400)
  await expect(window.locator('.debug-log-row')).toHaveCount(1)

  // AC6: browser fetch metadata is refused on TCP, plain clients still pass.
  const health = `http://127.0.0.1:${port}/health`
  expect((await localFetch(health)).status).toBe(200)
  expect((await localFetch(health, { headers: { 'Sec-Fetch-Mode': 'no-cors' } })).status).toBe(403)
  expect((await localFetch(health, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(
    403
  )

  // AC5: quit removes the socket file.
  await app.close()
  expect(existsSync(socketPath)).toBe(false)
})

test('a too-long userData path falls back to a private dir under $TMPDIR', async () => {
  const userDataDir = join(tempDir(), 'u'.repeat(100))
  mkdirSync(userDataDir)
  expect(Buffer.byteLength(socketPathOf(userDataDir))).toBeGreaterThan(103)
  const tmp = tempDir()
  const fallbackDir = join(tmp, `pixel-office-${process.getuid!()}`)
  const socketPath = join(fallbackDir, 'pixel.sock')

  const launched = await launchApp({ userDataDir, env: { TMPDIR: tmp } })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  // AC4: the path in use is exposed in the status.
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, socketPath))
  expect(statSync(fallbackDir).mode & 0o777).toBe(0o700)
  expect(statSync(socketPath).mode & 0o777).toBe(0o600)
  expect(existsSync(socketPathOf(userDataDir))).toBe(false)

  const token = readToken(userDataDir)
  expect(await curlSocketPost(socketPath, token, hookBody('Fallback'))).toBe(202)
  await expect(window.locator('.debug-log-name').first()).toHaveText('Fallback')

  await launched.app.close()
  expect(existsSync(socketPath)).toBe(false)
})

test('a stale socket from a crashed run is replaced', async () => {
  const userDataDir = tempDir()
  const socketPath = socketPathOf(userDataDir)
  // A socket file nobody listens on, as a crashed run leaves it. Closing a net.Server unlinks
  // its own path, so listen under another name, rename the file into place, then close.
  const other = createServer()
  const temp = join(userDataDir, 'old.sock')
  await new Promise<void>((done) => other.listen(temp, done))
  renameSync(temp, socketPath)
  await new Promise<void>((done) => other.close(() => done()))
  expect(lstatSync(socketPath).isSocket()).toBe(true)

  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, socketPath))
  const token = readToken(userDataDir)
  expect(await curlSocketPost(socketPath, token, hookBody('AfterStale'))).toBe(202)
})

test('a live listener on the socket path is left alone and shown as an error', async () => {
  const userDataDir = tempDir()
  const socketPath = socketPathOf(userDataDir)
  const other = createServer((connection) => connection.end())
  blockers.push(other)
  await new Promise<void>((done) => other.listen(socketPath, done))
  const inode = lstatSync(socketPath).ino

  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  // AC2 + AC7: TCP still listens, the socket error is shown next to it.
  await expect(window.getByRole('status')).toHaveText(
    `listening on 127.0.0.1:${launched.port} · socket ${socketPath} in use by another process`
  )
  await expect(window.locator('.status')).toHaveClass(/status-error/)

  await launched.app.close()
  expect(lstatSync(socketPath).ino).toBe(inode)
  expect(other.listening).toBe(true)
})
