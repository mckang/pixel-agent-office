// QA (maintenance US-001): file logging and crash recovery edges in the built app, each with an
// isolated temp userData (logs under <userData>/logs, never the real ~/Library/Logs).
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import { LOG_MAX_BYTES } from '../src/main/logger'
import {
  curlSocketPost,
  hookBody,
  launchApp,
  listeningStatus,
  localFetch,
  makeUserDataDir,
  postEvent,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

let launched: LaunchedApp | undefined
const cleanups: (() => void)[] = []
/** Run before dispose (e.g. restore a dir mode so userData can be removed). */
const restores: (() => void)[] = []

test.afterEach(async () => {
  for (const fn of restores.splice(0)) fn()
  await launched?.dispose()
  launched = undefined
  for (const fn of cleanups.splice(0)) fn()
})

interface LogLine {
  level: string
  scope?: string
  msg: string
  meta?: Record<string, unknown>
}

const logPathOf = (userDataDir: string): string => join(userDataDir, 'logs', 'main.log')

function readLog(path: string): LogLine[] {
  // The log can be moved aside (rotation / the test's own rename) between any two calls here:
  // a vanished file reads as empty instead of failing the poll with ENOENT.
  let text: string
  try {
    if (!existsSync(path) || !lstatSync(path).isFile()) return []
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as LogLine)
}

const countMsg = (path: string, msg: string): number =>
  readLog(path).filter((l) => l.msg === msg).length

async function expectAppHealthy(l: LaunchedApp): Promise<void> {
  const window = await l.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(l.port, socketPathOf(l.userDataDir))
  )
  expect((await postEvent(l.port, readToken(l.userDataDir), hookBody('Stop'))).status).toBe(202)
}

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const rejectInMain = (app: ElectronApplication, message: string): Promise<void> =>
  app.evaluate((_electron, m) => {
    void Promise.reject(new Error(m))
  }, message)

test('hostile and token-bearing requests never put the token, bodies or prompts in main.log', async () => {
  launched = await launchApp()
  const { userDataDir, port } = launched
  await expectAppHealthy(launched)
  const token = readToken(userDataDir)
  const secret = 'QA-SECRET-PROMPT-7f3a'
  const url = `http://127.0.0.1:${port}/events`
  const post = (headers: Record<string, string>, body: string): ReturnType<typeof localFetch> =>
    localFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body
    })

  // valid events carrying prompt/tool inputs
  expect(
    (await postEvent(port, token, hookBody('UserPromptSubmit', { prompt: secret }))).status
  ).toBe(202)
  expect(
    (
      await postEvent(
        port,
        token,
        hookBody('PreToolUse', { tool_name: 'Bash', tool_input: { command: secret } })
      )
    ).status
  ).toBe(202)
  // malformed / hostile bodies
  expect((await post({ 'X-Pixel-Office-Token': token }, `{"prompt":"${secret}`)).status).toBe(400)
  expect(
    (await post({ 'X-Pixel-Office-Token': token }, `[${JSON.stringify(secret)}]`)).status
  ).toBe(400)
  expect(
    (await post({ 'X-Pixel-Office-Token': token }, `${'['.repeat(500)}"${secret}"`)).status
  ).toBe(400)
  expect(
    (await post({ 'X-Pixel-Office-Token': token }, JSON.stringify({ prompt: secret }))).status
  ).toBe(400)
  expect(
    (await post({ 'X-Pixel-Office-Token': token }, `"${secret}${'x'.repeat(2 * 1024 * 1024)}"`))
      .status
  ).toBe(413)
  // wrong / leaked token shapes
  expect((await post({ 'X-Pixel-Office-Token': `bad-${secret}` }, hookBody('Stop'))).status).toBe(
    401
  )
  expect((await post({ Authorization: `Bearer ${token}` }, hookBody('Stop'))).status).toBe(401)
  expect(
    (await localFetch(`${url}?token=${token}&p=${secret}`, { method: 'GET' })).status
  ).toBeGreaterThanOrEqual(400)
  // socket transport too
  expect(
    await curlSocketPost(
      socketPathOf(userDataDir),
      token,
      hookBody('UserPromptSubmit', { prompt: secret })
    )
  ).toBe(202)
  // an unhandled rejection whose message carries the token: masked in the file
  await rejectInMain(launched.app, `leaked ${token}`)
  await expect.poll(() => countMsg(logPathOf(userDataDir), 'unhandled promise rejection')).toBe(1)

  const text = readFileSync(logPathOf(userDataDir), 'utf8')
  expect(text).not.toContain(token)
  expect(text).not.toContain(secret)
  expect(text).toContain('[redacted]')
})

test('a near-full main.log from a previous run rotates at startup; old .1 replaced; modes tightened', async () => {
  const userDataDir = makeUserDataDir()
  const logsDir = join(userDataDir, 'logs')
  mkdirSync(logsDir, { mode: 0o755 })
  chmodSync(logsDir, 0o755)
  const seed = 'x'.repeat(LOG_MAX_BYTES - 10)
  writeFileSync(join(logsDir, 'main.log'), seed, { mode: 0o644 })
  chmodSync(join(logsDir, 'main.log'), 0o644)
  writeFileSync(join(logsDir, 'main.log.1'), 'OLD')
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)

  const logPath = logPathOf(userDataDir)
  await expect.poll(() => countMsg(logPath, 'event server listening')).toBe(1)
  expect(readFileSync(`${logPath}.1`, 'utf8')).toBe(seed)
  expect(readLog(logPath)[0]).toMatchObject({ msg: 'logging to file' })
  expect(readdirSync(logsDir).sort()).toEqual(['main.log', 'main.log.1'])
  expect(statSync(logsDir).mode & 0o777).toBe(0o700)
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600)
})

test('a symlinked main.log is refused: target untouched, app and server keep working', async () => {
  const userDataDir = makeUserDataDir()
  const outside = scratch('pixel-office-qa-victim-')
  const target = join(outside, 'victim.txt')
  writeFileSync(target, 'keep')
  mkdirSync(join(userDataDir, 'logs'), { mode: 0o700 })
  symlinkSync(target, logPathOf(userDataDir))
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)
  await rejectInMain(launched.app, 'qa-after-symlink')
  expect(readFileSync(target, 'utf8')).toBe('keep')
  expect(lstatSync(logPathOf(userDataDir)).isSymbolicLink()).toBe(true)
  expect((await postEvent(launched.port, readToken(userDataDir), hookBody('Stop'))).status).toBe(
    202
  )
})

test('a symlinked logs dir is refused: nothing written through it, app keeps working', async () => {
  const userDataDir = makeUserDataDir()
  const outside = scratch('pixel-office-qa-logs-target-')
  symlinkSync(outside, join(userDataDir, 'logs'))
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)
  await rejectInMain(launched.app, 'qa-after-symlinked-dir')
  expect(readdirSync(outside)).toEqual([])
})

test('an unusable logs path (a regular file) degrades to console only; server still accepts events', async () => {
  const userDataDir = makeUserDataDir()
  writeFileSync(join(userDataDir, 'logs'), 'not a dir')
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)
  expect(readFileSync(join(userDataDir, 'logs'), 'utf8')).toBe('not a dir')
})

test('a write failure mid-run (rotation into a read-only dir) disables file logging; app keeps serving', async () => {
  const userDataDir = makeUserDataDir()
  const logsDir = join(userDataDir, 'logs')
  mkdirSync(logsDir, { mode: 0o700 })
  writeFileSync(join(logsDir, 'main.log'), `${'x'.repeat(LOG_MAX_BYTES - 8001)}\n`, { mode: 0o600 })
  launched = await launchApp({ userDataDir })
  const stderr: string[] = []
  launched.app.process().stderr?.on('data', (d: Buffer) => stderr.push(d.toString()))
  launched.app.process().stdout?.on('data', (d: Buffer) => stderr.push(d.toString()))
  await expectAppHealthy(launched)
  const logPath = logPathOf(userDataDir)
  await expect.poll(() => countMsg(logPath, 'event server listening')).toBe(1)
  expect(existsSync(`${logPath}.1`)).toBe(false)

  chmodSync(logsDir, 0o500) // rename for rotation now fails (same path as a full disk)
  restores.push(() => chmodSync(logsDir, 0o700))
  for (let i = 0; i < 16; i++) await rejectInMain(launched.app, `qa-fill-${i}-${'y'.repeat(480)}`)
  await expect.poll(() => stderr.join('')).toContain('file logging disabled')
  // AC2: Electron's default warning for an unhandled rejection is still printed.
  expect(stderr.join('')).toContain('UnhandledPromiseRejectionWarning')
  const frozen = statSync(logPath).size
  await rejectInMain(launched.app, 'qa-after-disable')
  await new Promise((done) => setTimeout(done, 300))
  expect(statSync(logPath).size).toBe(frozen)
  expect(existsSync(`${logPath}.1`)).toBe(false)
  expect(stderr.join('').split('file logging disabled').length - 1).toBe(1)
  chmodSync(logsDir, 0o700)
  await expectAppHealthy(launched)
})

test('an uncaught exception in main is logged as {name, message, origin} (monitor) and the app keeps running', async () => {
  launched = await launchApp()
  await expectAppHealthy(launched)
  // A test-owned handler stands in for Electron's dialog so the run is not blocked by it.
  await launched.app.evaluate(() => {
    process.on('uncaughtException', () => {})
    setTimeout(() => {
      throw new TypeError('qa-uncaught')
    }, 0)
  })
  const logPath = logPathOf(launched.userDataDir)
  await expect
    .poll(() => readLog(logPath).find((l) => l.msg === 'uncaught exception')?.meta)
    .toEqual({ name: 'TypeError', message: 'qa-uncaught', origin: 'uncaughtException' })
  const line = readLog(logPath).find((l) => l.msg === 'uncaught exception')!
  expect(line.level).toBe('error')
  expect(JSON.stringify(line)).not.toContain('at ') // no stack
  await expectAppHealthy(launched)
})

test('a crash at least 10 s after the previous one is reloaded again (no give-up)', async () => {
  test.setTimeout(90_000)
  launched = await launchApp()
  const { app, userDataDir } = launched
  await expectAppHealthy(launched)
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as { qaLoads?: number }
    g.qaLoads = 0
    BrowserWindow.getAllWindows()[0]!.webContents.on('did-finish-load', () => {
      g.qaLoads = (g.qaLoads ?? 0) + 1
    })
  })
  const loads = (): Promise<number> =>
    app.evaluate(() => (globalThis as { qaLoads?: number }).qaLoads ?? 0)
  const crash = (): Promise<void> =>
    app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer()
    })
  const logPath = logPathOf(userDataDir)

  await crash()
  await expect.poll(loads, { timeout: 15_000 }).toBe(1)
  await new Promise((done) => setTimeout(done, 10_500))
  await crash()
  await expect.poll(loads, { timeout: 15_000 }).toBe(2)
  expect(countMsg(logPath, 'renderer process gone')).toBe(2)
  expect(countMsg(logPath, 'reloading the window after a renderer crash')).toBe(2)
  expect(countMsg(logPath, 'renderer crashed again within 10 s; not reloading')).toBe(0)
  const title = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getTitle()
  )
  expect(title).toBe('Pixel Office')
  // Polled: right after did-finish-load the status bar may still show "starting…" until its
  // getStatus() resolves (QA US-002: flaked once in a full run).
  const status = (): Promise<string | null> =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(
        `document.querySelector('[role="status"]')?.textContent ?? null`
      )
    )
  await expect
    .poll(status, { timeout: 5_000 })
    .toBe(listeningStatus(launched.port, socketPathOf(userDataDir)))
})

// Re-verification (QA m1, m2, security MT-US001-L1), built app.

/** Collects the app's stdout+stderr from launch on (the console-only "file logging disabled"). */
function captureConsole(l: LaunchedApp): () => string {
  const out: string[] = []
  l.app.process().stderr?.on('data', (d: Buffer) => out.push(d.toString()))
  l.app.process().stdout?.on('data', (d: Buffer) => out.push(d.toString()))
  return () => out.join('')
}

test('m1: a previous main.log without a trailing newline keeps its partial line; every new line is valid JSON', async () => {
  const userDataDir = makeUserDataDir()
  const logsDir = join(userDataDir, 'logs')
  mkdirSync(logsDir, { mode: 0o700 })
  const partial = '{"time":"2026-12-05T00:00:00.000Z","level":"info","msg":"cut mid-wri'
  writeFileSync(join(logsDir, 'main.log'), `{"level":"info","msg":"whole"}\n${partial}`, {
    mode: 0o600
  })
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)
  const logPath = logPathOf(userDataDir)
  await expect.poll(() => readFileSync(logPath, 'utf8')).toContain('"msg":"event server listening"')
  const lines = readFileSync(logPath, 'utf8').split('\n')
  expect(lines[0]).toBe('{"level":"info","msg":"whole"}')
  expect(lines[1]).toBe(partial) // left alone, on its own line
  const rest = lines.slice(2).filter((l) => l !== '')
  expect(rest.length).toBeGreaterThan(1)
  for (const l of rest) expect(() => JSON.parse(l)).not.toThrow()
  expect(JSON.parse(rest[0]!)).toMatchObject({ msg: 'logging to file' })
})

test('m2: main.log deleted mid-run is reopened (fresh 0600 file), not disabled', async () => {
  launched = await launchApp()
  const consoleText = captureConsole(launched)
  await expectAppHealthy(launched)
  const logPath = logPathOf(launched.userDataDir)
  await expect.poll(() => countMsg(logPath, 'event server listening')).toBe(1)
  unlinkSync(logPath)
  await rejectInMain(launched.app, 'qa-after-delete')
  await expect
    .poll(() => readLog(logPath).find((l) => l.msg === 'unhandled promise rejection')?.meta)
    .toEqual({ name: 'Error', message: 'qa-after-delete' })
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  expect(readLog(logPath)[0]).toMatchObject({ msg: 'unhandled promise rejection' })
  await rejectInMain(launched.app, 'qa-after-delete-2')
  await expect.poll(() => countMsg(logPath, 'unhandled promise rejection')).toBe(2)
  expect(consoleText()).not.toContain('file logging disabled')
  await expectAppHealthy(launched)
})

test('m2: the whole logs dir deleted mid-run is re-created 0700 and logging continues', async () => {
  launched = await launchApp()
  const consoleText = captureConsole(launched)
  await expectAppHealthy(launched)
  const logsDir = join(launched.userDataDir, 'logs')
  const logPath = logPathOf(launched.userDataDir)
  await expect.poll(() => countMsg(logPath, 'event server listening')).toBe(1)
  rmSync(logsDir, { recursive: true, force: true })
  await rejectInMain(launched.app, 'qa-after-rmdir')
  await expect.poll(() => countMsg(logPath, 'unhandled promise rejection')).toBe(1)
  expect(statSync(logsDir).mode & 0o777).toBe(0o700)
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  expect(consoleText()).not.toContain('file logging disabled')
})

test('L1: a hard-linked main.log is refused at startup: linked file content and mode untouched, app serves', async () => {
  const userDataDir = makeUserDataDir()
  const outside = scratch('pixel-office-qa-hardlink-')
  const victim = join(outside, 'victim.txt')
  writeFileSync(victim, 'keep', { mode: 0o644 })
  chmodSync(victim, 0o644)
  mkdirSync(join(userDataDir, 'logs'), { mode: 0o700 })
  linkSync(victim, logPathOf(userDataDir))
  launched = await launchApp({ userDataDir })
  await expectAppHealthy(launched)
  await rejectInMain(launched.app, 'qa-after-hardlink')
  await new Promise((done) => setTimeout(done, 300))
  expect(readFileSync(victim, 'utf8')).toBe('keep')
  expect(statSync(victim).mode & 0o777).toBe(0o644)
  expect(statSync(victim).nlink).toBe(2)
  expect(readdirSync(join(userDataDir, 'logs'))).toEqual(['main.log'])
})

test('L1: a hard link swapped in at main.log mid-run is moved aside, never written; logging continues', async () => {
  launched = await launchApp()
  const consoleText = captureConsole(launched)
  await expectAppHealthy(launched)
  const logPath = logPathOf(launched.userDataDir)
  await expect.poll(() => countMsg(logPath, 'event server listening')).toBe(1)
  const outside = scratch('pixel-office-qa-hardlink2-')
  const victim = join(outside, 'victim.txt')
  writeFileSync(victim, 'keep', { mode: 0o644 })
  chmodSync(victim, 0o644)
  unlinkSync(logPath)
  linkSync(victim, logPath)
  await rejectInMain(launched.app, 'qa-after-planted-link')
  // "replaced main.log" path: the planted entry is renamed to .1 and a fresh file is opened.
  await expect.poll(() => countMsg(logPath, 'unhandled promise rejection')).toBe(1)
  expect(readFileSync(victim, 'utf8')).toBe('keep')
  expect(statSync(victim).mode & 0o777).toBe(0o644)
  expect(statSync(logPath).nlink).toBe(1)
  expect(statSync(logPath).mode & 0o777).toBe(0o600)
  expect(consoleText()).not.toContain('file logging disabled')
  await expectAppHealthy(launched)
})
