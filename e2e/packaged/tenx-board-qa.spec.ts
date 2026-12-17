// maintenance US-010 AC3 (TX-SRE-7): the 10x board works in the packaged app. A fixture project
// with `.10x/state.json` is fed through the Unix socket (the hook transport); the board shows its
// row, getState() carries no full path, and no tenx line in main.log carries a path. The packaged
// binary is spawned directly and driven over CDP (pattern of the other packaged specs); userData
// is a temp dir. No test override is used.
import { spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import type { SceneSummary } from '../../src/renderer/engine/scene'
import type { OfficeState } from '../../src/shared/types'
import {
  appEnv,
  curlSocketPost,
  freePort,
  hookBody,
  localFetch,
  makeUserDataDir,
  projectRoot,
  readToken,
  socketPathOf
} from '../helpers'

const PRODUCT_NAME = 'Pixel Office'
const PROJECT = 'pkg-tenx-project'

function findPackagedApp(): string {
  const dist = join(projectRoot, 'dist')
  const found = existsSync(dist)
    ? readdirSync(dist)
        .filter((name) => name.startsWith('mac'))
        .map((name) => join(dist, name, `${PRODUCT_NAME}.app`))
        .filter((path) => existsSync(path))
    : []
  if (found.length === 0) throw new Error('no packaged app in dist/ — run `npm run package`')
  return found[0]!
}

const executable = join(findPackagedApp(), 'Contents', 'MacOS', PRODUCT_NAME)

let child: ChildProcess | undefined
let browser: Browser | undefined
let userDataDir = ''
let workDir = ''

test.afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = undefined
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((done) => child!.once('exit', () => done()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child?.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  child = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  if (workDir) rmSync(workDir, { recursive: true, force: true })
  userDataDir = ''
  workDir = ''
})

type BoardRows = NonNullable<SceneSummary['board']>['rows']

const boardRows = (page: Page): Promise<BoardRows | null> =>
  page
    .getByTestId('office-canvas')
    .evaluate(
      (el) =>
        (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene.board?.rows ?? null
    )

test('packaged: a 10x project fed through the socket shows its board row (TX-SRE-7)', async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-tenx-pkg-')))
  const projectDir = join(workDir, PROJECT)
  mkdirSync(join(projectDir, '.10x'), { recursive: true })
  mkdirSync(join(projectDir, 'src'))
  writeFileSync(
    join(projectDir, '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001', paused: null })
  )

  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: appEnv(userDataDir, port),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout?.on('data', (c: Buffer) => (output += c.toString()))
  child.stderr?.on('data', (c: Buffer) => (output += c.toString()))
  await expect
    .poll(
      async () => {
        if (child!.exitCode !== null) throw new Error(`app exited: ${output}`)
        return (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status
      },
      { timeout: 20_000 }
    )
    .toBe(200)

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((context) => context.pages()).length, {
      timeout: 10_000
    })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((context) => context.pages())[0]!
  await page.waitForLoadState('domcontentloaded')
  await expect(page.getByTestId('office-canvas')).toHaveAttribute('data-loop', /.+/, {
    timeout: 15_000
  })
  expect(await boardRows(page)).toBeNull()

  // The hook transport: curl over the Unix socket. The cwd is a subfolder (ADR-009 walk-up).
  const token = readToken(userDataDir)
  const body = hookBody('SessionStart', { session_id: 'pkg-tenx', cwd: join(projectDir, 'src') })
  expect(await curlSocketPost(socketPathOf(userDataDir), token, body)).toBe(202)

  await expect
    .poll(() => boardRows(page), { timeout: 10_000 })
    .toEqual([
      {
        project: PROJECT,
        phaseLabel: 'P4 build',
        epic: 'tenx-board',
        story: 'US-001',
        status: 'ok'
      }
    ])

  // Only the basename reaches the renderer.
  const state = JSON.stringify(
    await page.evaluate(() =>
      (
        globalThis as unknown as { pixelOffice: { getState(): Promise<OfficeState> } }
      ).pixelOffice.getState()
    )
  )
  expect(state).toContain(PROJECT)
  expect(state).not.toContain(projectDir)
  expect(state).not.toContain(workDir)

  // No tenx line in the packaged main.log carries a path (runbook §1 step 3).
  const log = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  const tenxLines = log.split('\n').filter((line) => line.includes('"scope":"tenx"'))
  for (const line of tenxLines) expect(line).not.toContain('/')
  expect(log).not.toContain(workDir)
})
