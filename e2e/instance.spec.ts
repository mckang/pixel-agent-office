// US-003 carry-over (security US002-L2): one running instance per userData dir.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  appEnv,
  freePort,
  launchApp,
  listeningStatus,
  localFetch,
  projectRoot,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const electronBinary = createRequire(import.meta.url)('electron') as string

const apps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) await launched.dispose()
})

/** Runs a second app process to completion; resolves its exit code (or 'timeout') and output. */
function runSecondInstance(
  env: Record<string, string>
): Promise<{ exit: number | string; output: string }> {
  return new Promise((done) => {
    const child = spawn(electronBinary, [projectRoot], {
      cwd: projectRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done({ exit: 'timeout', output })
    }, 10_000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      done({ exit: code ?? signal ?? 'unknown', output })
    })
  })
}

test('a second instance on the same userData exits and the first keeps serving', async () => {
  const first = await launchApp()
  apps.push(first)
  const window = await first.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(first.port, socketPathOf(first.userDataDir))
  )
  const tokenFile = join(first.userDataDir, 'token')
  const token = readFileSync(tokenFile, 'utf8')
  await first.app.evaluate(({ app }) => {
    app.once('second-instance', () => {
      ;(globalThis as Record<string, unknown>)['__secondInstance'] = true
    })
  })

  // Same userData, different port: if the lock failed it would start its own server there.
  const otherPort = await freePort()
  const second = await runSecondInstance(appEnv(first.userDataDir, otherPort))
  expect(second.exit).toBe(0)
  // US-005 AC2: the blocked launch says why it quits instead of exiting silently.
  const expectedLine = `Pixel Office is already running (userData: ${first.userDataDir}) — focusing the existing window`
  expect(second.output).toContain(expectedLine)
  expect(second.output.split(expectedLine)).toHaveLength(2)

  await expect
    .poll(() =>
      first.app.evaluate(() => (globalThis as Record<string, unknown>)['__secondInstance'] === true)
    )
    .toBe(true)
  expect(readFileSync(tokenFile, 'utf8')).toBe(token)
  expect((await localFetch(`http://127.0.0.1:${first.port}/health`)).status).toBe(200)
  await expect(localFetch(`http://127.0.0.1:${otherPort}/health`)).rejects.toThrow()
  expect(
    await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  ).toBe(1)
})

test('instances with different userData dirs run side by side', async () => {
  const first = await launchApp()
  apps.push(first)
  const second = await launchApp()
  apps.push(second)
  for (const { app, port, userDataDir } of [first, second]) {
    await expect((await app.firstWindow()).getByRole('status')).toHaveText(
      listeningStatus(port, socketPathOf(userDataDir))
    )
    expect((await localFetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
  }
})
