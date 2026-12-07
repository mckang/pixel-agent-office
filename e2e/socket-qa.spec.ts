// event-ingest US-001 (QA): risk paths of the Unix-socket endpoint in the built app that the
// story spec does not cover — pre-existing loose userData, a second instance, open connections
// at quit, SIGTERM, startup logging, per-endpoint error states and concurrent hook posts.
import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  appEnv,
  curlSocketPost,
  freePort,
  hookBody,
  launchApp,
  listeningStatus,
  localFetch,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const electronBinary = createRequire(import.meta.url)('electron') as string

const apps: LaunchedApp[] = []
const dirs: string[] = []
const servers: Server[] = []
const children: ChildProcess[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'po-qa-'))
  dirs.push(dir)
  return dir
}

test.afterEach(async () => {
  for (const launched of apps.splice(0)) await launched.dispose()
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL')
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()))
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Spawns the built app directly (no Playwright) so stdout and signals are ours. */
function spawnApp(env: Record<string, string>): { child: ChildProcess; output: () => string } {
  const child = spawn(electronBinary, [projectRoot], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  children.push(child)
  let output = ''
  child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  return { child, output: () => output }
}

function exited(child: ChildProcess, timeoutMs: number): Promise<number | string> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return done(child.exitCode ?? child.signalCode ?? 'unknown')
    }
    const timer = setTimeout(() => done('timeout'), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      done(code ?? signal ?? 'unknown')
    })
  })
}

async function waitForSocket(path: string): Promise<void> {
  await expect
    .poll(() => existsSync(path) && lstatSync(path).isSocket(), { timeout: 15_000 })
    .toBe(true)
}

test('AC1: an existing world-readable userData dir is tightened to 0700', async () => {
  const userDataDir = tempDir()
  chmodSync(userDataDir, 0o755)
  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  expect(statSync(userDataDir).mode & 0o777).toBe(0o700)
})

test('AC2: a second instance on the same userData does not touch the live socket', async () => {
  const first = await launchApp()
  apps.push(first)
  const socketPath = socketPathOf(first.userDataDir)
  const window = await first.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(listeningStatus(first.port, socketPath))
  const inode = lstatSync(socketPath).ino

  const second = spawnApp(appEnv(first.userDataDir, await freePort()))
  expect(await exited(second.child, 15_000)).toBe(0)

  expect(lstatSync(socketPath).ino).toBe(inode)
  const token = readToken(first.userDataDir)
  expect(await curlSocketPost(socketPath, token, hookBody('AfterSecond'))).toBe(202)
  await expect(window.locator('.debug-log-name').first()).toHaveText('AfterSecond')
})

test('AC4: the socket path in use is logged (primary and fallback)', async () => {
  const userDataDir = tempDir()
  const primary = spawnApp(appEnv(userDataDir, await freePort()))
  await waitForSocket(socketPathOf(userDataDir))
  await expect.poll(primary.output).toContain('event socket path')
  expect(primary.output()).toContain(socketPathOf(userDataDir))
  primary.child.kill('SIGKILL')
  await exited(primary.child, 5_000)

  const longUserData = join(tempDir(), 'q'.repeat(100))
  mkdirSync(longUserData)
  const tmp = tempDir()
  const fallbackSocket = join(tmp, `pixel-office-${process.getuid!()}`, 'pixel.sock')
  const fallback = spawnApp({ ...appEnv(longUserData, await freePort()), TMPDIR: tmp })
  await waitForSocket(fallbackSocket)
  await expect.poll(fallback.output).toContain('userData path too long')
  expect(fallback.output()).toContain(fallbackSocket)
})

test('AC5: quit with idle and half-sent socket connections open is prompt and removes the socket @perf', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const socketPath = socketPathOf(launched.userDataDir)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, socketPath))

  const open: Socket[] = []
  const idle = connect({ path: socketPath })
  const partial = connect({ path: socketPath })
  open.push(idle, partial)
  await Promise.all(open.map((s) => new Promise((done) => s.once('connect', done))))
  partial.write('POST /events HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{"a":')
  for (const s of open) s.on('error', () => undefined)

  const started = Date.now()
  await launched.app.close()
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(existsSync(socketPath)).toBe(false)
  for (const s of open) s.destroy()
})

test('AC5: SIGTERM quits cleanly and removes the socket file', async () => {
  const userDataDir = tempDir()
  const socketPath = socketPathOf(userDataDir)
  const app = spawnApp(appEnv(userDataDir, await freePort()))
  await waitForSocket(socketPath)
  app.child.kill('SIGTERM')
  expect(await exited(app.child, 10_000)).not.toBe('timeout')
  expect(existsSync(socketPath)).toBe(false)
})

test('AC7: TCP port in use is shown next to a working socket', async () => {
  const blocker = createServer()
  servers.push(blocker)
  const port = await freePort()
  await new Promise<void>((done) => blocker.listen(port, '127.0.0.1', done))

  const launched = await launchApp({ port })
  apps.push(launched)
  const socketPath = socketPathOf(launched.userDataDir)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(`port ${port} in use · socket ${socketPath}`)
  await expect(window.locator('.status')).toHaveClass(/status-error/)
  const token = readToken(launched.userDataDir)
  expect(await curlSocketPost(socketPath, token, hookBody('SocketOnly'))).toBe(202)
})

test('AC7: a symlinked fallback dir disables only the socket and says so', async () => {
  const longUserData = join(tempDir(), 'r'.repeat(100))
  mkdirSync(longUserData)
  const tmp = tempDir()
  const target = tempDir()
  const fallbackDir = join(tmp, `pixel-office-${process.getuid!()}`)
  symlinkSync(target, fallbackDir)

  const launched = await launchApp({ userDataDir: longUserData, env: { TMPDIR: tmp } })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  const status = window.getByRole('status')
  await expect(status).toContainText(
    `listening on 127.0.0.1:${launched.port} · socket not started:`
  )
  await expect(status).toContainText('refusing symlinked directory')
  expect(existsSync(join(target, 'pixel.sock'))).toBe(false)
  expect((await localFetch(`http://127.0.0.1:${launched.port}/health`)).status).toBe(200)
})

test('AC2: a regular file at the socket path is left untouched and reported', async () => {
  const userDataDir = tempDir()
  const socketPath = socketPathOf(userDataDir)
  writeFileSync(socketPath, 'not a socket')

  const launched = await launchApp({ userDataDir })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    `listening on 127.0.0.1:${launched.port} · ${socketPath} exists and is not a socket`
  )
  await launched.app.close()
  expect(readFileSync(socketPath, 'utf8')).toBe('not a socket')
})

test('AC3: concurrent hook posts over the socket are all accepted', async () => {
  const launched = await launchApp()
  apps.push(launched)
  const socketPath = socketPathOf(launched.userDataDir)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, socketPath))
  const token = readToken(launched.userDataDir)
  const codes = await Promise.all(
    Array.from({ length: 30 }, (_, i) => curlSocketPost(socketPath, token, hookBody(`Burst${i}`)))
  )
  expect(codes).toEqual(Array(30).fill(202))
  await expect(window.locator('.debug-log-row')).toHaveCount(30)
})
