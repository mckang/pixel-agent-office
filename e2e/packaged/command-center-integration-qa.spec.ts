// QA (command-center, EPIC integration) on the packaged app: the E2E-only overrides
// (PIXEL_OFFICE_TEST_CLAUDE, _FOLDER_DIALOG, _APPROVAL_TIMEOUT_MS, _RUN_IDLE_MS) must be inert in
// a packaged build even with userData isolated and the scene probe on (gate.ts: `isPackaged` →
// undefined). Proof: none of the "test override enabled" warnings is logged, and a run started
// through the preload API uses normal CLI discovery, not the override executable.
//
// The real `claude` must never run here: HOME points at a temp dir whose ~/.local/bin/claude is a
// stub (a known install location, ADR-010 decision 2), and SHELL is empty so the login-shell
// lookup is skipped. /opt/homebrew/bin/claude and /usr/local/bin/claude must not exist (checked).
import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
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
import type { PixelOfficeApi } from '../../src/shared/types'
import {
  appEnv,
  freePort,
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
let browser: Browser | undefined
let workDir = ''
let userDataDir = ''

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
  rmSync(userDataDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

/** A `claude` stand-in that only writes `marker` when run with -p and prints a tiny stream. */
function stubClaude(path: string, marker: string): void {
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  if [ "$a" = "--version" ]; then echo "2.1.339 (Claude Code)"; exit 0; fi',
      'done',
      `echo ran > '${marker}'`,
      `echo '{"type":"system","subtype":"init","session_id":"aaaaaaaa-1111-4222-8333-444444444444"}'`,
      `echo '{"type":"result","subtype":"success","is_error":false,"result":"stub-ok","session_id":"aaaaaaaa-1111-4222-8333-444444444444"}'`,
      'exit 0',
      ''
    ].join('\n')
  )
  chmodSync(path, 0o755)
}

test('packaged: E2E-only command-center overrides are inert; normal CLI discovery is used', async () => {
  expect(existsSync('/opt/homebrew/bin/claude')).toBe(false)
  expect(existsSync('/usr/local/bin/claude')).toBe(false)

  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-cc-pkg-')))
  const home = join(workDir, 'home')
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  const project = join(workDir, 'cc-pkg-project')
  mkdirSync(project)
  const overrideMarker = join(workDir, 'override-ran')
  const discoveredMarker = join(workDir, 'discovered-ran')
  const override = join(workDir, 'override-claude')
  stubClaude(override, overrideMarker)
  stubClaude(join(home, '.local', 'bin', 'claude'), discoveredMarker)
  const dialogStub = join(workDir, 'dialog-stub.txt')
  writeFileSync(dialogStub, `${project}\n`)

  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: {
      ...appEnv(userDataDir, port),
      HOME: home,
      SHELL: '',
      PIXEL_OFFICE_TEST_CLAUDE: override,
      PIXEL_OFFICE_TEST_FOLDER_DIALOG: dialogStub,
      PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '500',
      PIXEL_OFFICE_TEST_RUN_IDLE_MS: '500'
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

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  await expect
    .poll(() => browser!.contexts().flatMap((c) => c.pages()).length, { timeout: 10_000 })
    .toBeGreaterThan(0)
  const page: Page = browser.contexts().flatMap((c) => c.pages())[0]!

  // A session in the project folder lists it in the picker (recent session folders).
  const token = readToken(userDataDir)
  expect(
    (
      await postEvent(port, token, {
        hook_event_name: 'SessionStart',
        session_id: 'pkg-cc-session-1',
        cwd: project
      })
    ).status
  ).toBe(202)

  const result = await page.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    let projects = await pixel.listProjects()
    for (let i = 0; i < 50 && !projects.some((p) => p.name.endsWith('cc-pkg-project')); i++) {
      await new Promise((r) => setTimeout(r, 100))
      projects = await pixel.listProjects()
    }
    const key = projects.find((p) => p.name.endsWith('cc-pkg-project'))?.key
    if (!key) return { error: 'not listed', projects }
    const trust = await pixel.trustProject({ projectKey: key })
    const start = await pixel.startRun({ projectKey: key, task: 'packaged inert check' })
    return { trust, start }
  })
  expect(result).not.toHaveProperty('error')
  expect((result as { start: { ok: boolean } }).start.ok).toBe(true)

  // The run ends via the discovered stub, never the override.
  await expect.poll(() => existsSync(discoveredMarker), { timeout: 15_000 }).toBe(true)
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
          return ((await pixel.getState()).runs ?? []).map((r) => r.status)
        }),
      { timeout: 10_000 }
    )
    .toEqual(['done'])
  expect(existsSync(overrideMarker)).toBe(false)

  const log = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  for (const line of [
    'claude CLI test override enabled',
    'folder dialog test override enabled',
    'run idle limit test override enabled',
    'approval timeout test override enabled'
  ]) {
    expect(log).not.toContain(line)
  }
  expect(log).toContain('claude CLI found')
  expect(log).not.toContain(project)
  expect(log).not.toContain('packaged inert check')
})
