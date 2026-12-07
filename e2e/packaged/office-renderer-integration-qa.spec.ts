// QA (office-renderer, EPIC integration) against the packaged app (dist/, isolated userData,
// spawned directly and driven over CDP): the office loads from app://, the
// GrantFileProtocolExtraPrivileges fuse is off, and real hook events (curl over the Unix socket,
// as the installed hook does) reach the office canvas — a session appears within 1 s, walks in
// and sits, a Bash call walks it to the rack, an approval raises its hand with an approval bubble,
// clearing it brings it back, SessionEnd walks it out.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import { DOOR_TILE, PLACES, TILE } from '../../src/renderer/engine/layout'
import type { SceneSummary } from '../../src/renderer/engine/scene'
import {
  appEnv,
  curlSocketPost,
  freePort,
  localFetch,
  makeUserDataDir,
  projectRoot,
  readToken,
  socketPathOf
} from '../helpers'

const PRODUCT_NAME = 'Pixel Office'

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
let userDataDir: string | undefined
let browser: Browser | undefined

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
  userDataDir = undefined
})

async function openPackaged(): Promise<Page> {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  const cdpPort = await freePort()
  child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: appEnv(userDataDir, port), // scene probe on, isolated userData (gate allows it)
    stdio: 'ignore'
  })
  await expect
    .poll(
      async () => (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status,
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
  return page
}

const scene = (page: Page): Promise<SceneSummary | undefined> =>
  page.evaluate(
    () =>
      (
        document.querySelector('[data-testid="office-canvas"]') as unknown as {
          pixelOfficeScene?: SceneSummary
        } | null
      )?.pixelOfficeScene
  )

test('QA EPIC packaged: app:// + fuse off; socket hook events reach the office — appear ≤ 1 s, seat, rack, raised hand, walk out', async () => {
  test.setTimeout(120_000)
  const wire = await getCurrentFuseWire(executable)
  expect(wire[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe('0'.charCodeAt(0))

  const page = await openPackaged()
  expect(page.url()).toBe('app://pixel-office/index.html')
  await expect(page.getByTestId('office-canvas')).toBeVisible()
  await expect.poll(async () => (await scene(page)) !== undefined).toBe(true)
  const token = readToken(userDataDir!)
  const sock = socketPathOf(userDataDir!)
  const S = 'pkg-int-session'
  const base = { session_id: S, cwd: '/Users/dev/pkg-proj' }
  const post = async (body: Record<string, unknown>): Promise<void> => {
    expect(await curlSocketPost(sock, token, JSON.stringify({ ...base, ...body }))).toBe(202)
  }
  const main = async (): Promise<SceneSummary['characters'][number] | undefined> =>
    (await scene(page))?.characters.find((c) => c.key === `${S}/main`)

  // Appear latency: POST → in the scene (page wall clock vs this process; same machine clock).
  await page.evaluate((key) => {
    const w = window as unknown as { __qaAt?: number }
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const poll = (): void => {
      if (el.pixelOfficeScene.characters.some((c) => c.key === key)) {
        requestAnimationFrame(() => (w.__qaAt = Date.now()))
        return
      }
      requestAnimationFrame(poll)
    }
    requestAnimationFrame(poll)
  }, `${S}/main`)
  const postedAt = Date.now()
  await post({ hook_event_name: 'SessionStart' })
  let drawnAt: number | undefined
  await expect
    .poll(
      async () =>
        (drawnAt = await page.evaluate(() => (window as unknown as { __qaAt?: number }).__qaAt)),
      { timeout: 10_000 }
    )
    .toBeDefined()
  const latency = drawnAt! - postedAt
  console.log('[integration-qa packaged] appear latency ms:', latency)
  expect(latency).toBeLessThanOrEqual(1000)
  const first = (await main())!
  expect(
    Math.hypot(first.x - DOOR_TILE.x * TILE, first.y - DOOR_TILE.y * TILE)
  ).toBeLessThanOrEqual(2 * TILE)
  await expect.poll(async () => (await main())?.state, { timeout: 20_000 }).toBe('seated')

  // Bash → rack; approval → raised hand + approval bubble; cleared → back at the seat.
  await post({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'pk1',
    tool_input: { command: 'npm test' }
  })
  await expect.poll(async () => (await main())?.state, { timeout: 20_000 }).toBe('atPlace')
  const at = (await main())!
  expect(
    PLACES.some((p) => p.kind === 'RACK' && p.tile.x * TILE === at.x && p.tile.y * TILE === at.y)
  ).toBe(true)
  await post({
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'x'
  })
  await expect.poll(async () => (await main())?.raisedHand).toBe(true)
  await expect
    .poll(async () => (await scene(page))?.bubbles.map((b) => `${b.key}:${b.kind}`))
    .toEqual([`${S}/main:approval`])
  await post({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'pk1' })
  await expect.poll(async () => (await main())?.raisedHand).toBe(false)
  await expect.poll(async () => (await main())?.state, { timeout: 20_000 }).toBe('seated')

  // SessionEnd → walks out, then the office is empty.
  await post({ hook_event_name: 'SessionEnd' })
  await expect.poll(async () => (await main())?.state).toBe('leaving')
  await expect.poll(async () => (await scene(page))?.characters.length, { timeout: 20_000 }).toBe(0)

  const log = readFileSync(join(userDataDir!, 'logs', 'main.log'), 'utf8')
  expect(log).not.toContain('"level":"error"')
})
