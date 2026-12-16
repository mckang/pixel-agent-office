// replay integration QA on the packaged app: the recorder's E2E overrides
// (PIXEL_OFFICE_TEST_RECORD_NOW / _FLUSH_MS / _CAPS) must be inert in a packaged build even with
// userData isolated and the scene probe on. Proof: the override warning is never logged, the
// day file is named after the real local day (not the fake 2030 clock), and a tiny day cap is
// not applied (the file grows past it). Recording itself works packaged (on by default, 0600).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { localDay } from '../../src/main/replay/retention'
import {
  appEnv,
  freePort,
  hookEvent,
  localFetch,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken
} from '../helpers'

const PRODUCT_NAME = 'Pixel Office'

function findPackagedApp(): string {
  const dist = join(projectRoot, 'dist')
  const candidates = existsSync(dist)
    ? readdirSync(dist)
        .filter((name) => name.startsWith('mac'))
        .map((name) => join(dist, name, `${PRODUCT_NAME}.app`))
        .filter((path) => existsSync(path))
    : []
  if (candidates.length === 0) throw new Error('no packaged app in dist/ — run `npm run package`')
  return candidates[0]!
}

const executable = join(findPackagedApp(), 'Contents', 'MacOS', PRODUCT_NAME)

let child: ChildProcess | undefined
let userDataDir = ''

test.afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((done) => child!.once('exit', () => done()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child?.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  child = undefined
  rmSync(userDataDir, { recursive: true, force: true })
})

test('packaged: recorder test overrides (fake clock, flush, caps) are inert; recording works', async () => {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  const fakeNow = new Date(2030, 0, 15, 12, 0, 0).getTime()
  child = spawn(executable, [], {
    env: {
      ...appEnv(userDataDir, port),
      PIXEL_OFFICE_TEST_RECORD_NOW: String(fakeNow),
      PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
      PIXEL_OFFICE_TEST_RECORD_CAPS: '256,256'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout?.on('data', (c: Buffer) => (output += c.toString()))
  child.stderr?.on('data', (c: Buffer) => (output += c.toString()))
  await expect
    .poll(
      async () => {
        if (child!.exitCode !== null) throw new Error(`app exited: ${output}`)
        try {
          return (await localFetch(`http://127.0.0.1:${port}/health`)).status
        } catch {
          return 0
        }
      },
      { timeout: 20_000 }
    )
    .toBe(200)
  const token = readToken(userDataDir)
  for (let i = 0; i < 10; i++) {
    const body = hookEvent('PreToolUse', {
      session_id: 'pkg-rec',
      cwd: '/Users/someone/pkg-project',
      tool_name: 'Read',
      tool_use_id: `tu-${i}`
    })
    expect((await postEvent(port, token, body)).status).toBe(202)
  }
  const dir = join(userDataDir, 'recordings')
  const today = join(dir, `${localDay(Date.now())}.ndjson`)
  // Default 1 s flush (the 50 ms override is ignored).
  await expect
    .poll(() => (existsSync(today) ? readFileSync(today, 'utf8').split('\n').length - 1 : 0), {
      timeout: 10_000
    })
    .toBe(10)
  expect(readdirSync(dir)).toEqual([`${localDay(Date.now())}.ndjson`])
  expect(statSync(today).size).toBeGreaterThan(256)
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(today).mode & 0o777).toBe(0o600)
  expect(readFileSync(today, 'utf8')).not.toContain('/Users/someone')
  const log = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  expect(log).not.toContain('recorder test override enabled')
  expect(log).not.toContain('recording paused')
})
