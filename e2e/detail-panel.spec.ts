// glanceability US-005: click a character → selection outline + detail panel. Real hook events go
// into the built app (isolated userData) over TCP. Checked: a click at DPR 1 and 2 opens the
// right agent (hit test through the integer scale and letterbox) and outlines it on the canvas;
// empty floor / Escape clear; the panel updates live (tool, recent tools, approval age → stale?,
// quiet 23m); an agent that leaves shows `ended` and the panel closes after 5 s; Tab / Shift+Tab
// / Enter / Escape on the off-canvas character list; the panel never blocks the drawer toggle;
// the loop keeps sleeping while the panel is open. Screenshots: .10x/evidence/glanceability/
// US-005-*.png.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  type Pose
} from '../src/renderer/engine/characters'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../src/renderer/engine/layout'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  listeningStatus,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  NO_BREAKS,
  writePrefs
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')

let app: ElectronApplication | undefined
let userDataDir = ''
let port = 0
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await app?.close()
  app = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = ''
  expect(errors).toEqual([])
})

async function start(dpr?: number): Promise<Page> {
  errors.length = 0
  userDataDir = makeUserDataDir()
  // Idle characters stay seated (no US-003 breaks): this spec asserts seats and stillness.
  writePrefs(userDataDir, NO_BREAKS)
  port = await freePort()
  app = await electron.launch({
    args: [...(dpr ? [`--force-device-scale-factor=${dpr}`] : []), projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
  token = readToken(userDataDir)
  await resize(1000, 640)
  if (dpr) expect(await window.evaluate(() => devicePixelRatio)).toBe(dpr)
  return window
}

async function resize(w: number, h: number): Promise<void> {
  await app!.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.w, size.h),
    { w, h }
  )
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(port, token, body)).status).toBe(202)
}

function ev(
  name: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    hook_event_name: name,
    session_id: sessionId,
    cwd: `/Users/dev/work/${sessionId}`,
    permission_mode: 'default',
    ...extra
  }
}

/** Two sessions: alpha (main + an Explore subagent) and beta (main only). */
async function populate(window: Page): Promise<void> {
  await send(ev('SessionStart', 'alpha'))
  await send(ev('SubagentStart', 'alpha', { agent_id: 'agent-x', agent_type: 'Explore' }))
  await send(ev('SessionStart', 'beta'))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(3)
  await waitSettled(window)
}

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.getByTestId('office-canvas').evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

type Box = { x: number; y: number; w: number; h: number }
const boxOf = (c: { x: number; y: number; pose: string }): Box => {
  const offset = POSE_OFFSET[c.pose as Pose]
  return { x: c.x + offset.x, y: c.y + offset.y, w: CHARACTER_WIDTH, h: CHARACTER_HEIGHT }
}
const inside = (b: Box, x: number, y: number): boolean =>
  x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h

/** Clicks world pixel (wx, wy) (its centre) through the current scale, DPR and letterbox. */
async function clickWorld(window: Page, wx: number, wy: number): Promise<void> {
  const s = await scene(window)
  const view = s.view!
  const area = (await window.getByTestId('office-view').boundingBox())!
  const cssPerWorld = view.scale / view.dpr
  await window.mouse.click(
    area.x + view.left + (wx + 0.5) * cssPerWorld,
    area.y + view.top + (wy + 0.5) * cssPerWorld
  )
}

async function clickCharacter(window: Page, key: string): Promise<void> {
  const c = (await scene(window)).characters.find((ch) => ch.key === key)!
  const b = boxOf(c)
  // The head: near the top of the sprite box.
  await clickWorld(window, b.x + 8, b.y + 7)
}

/** Pure-white (selection outline) pixels around a character on the world canvas. */
function outlinePixels(window: Page, key: string): Promise<number> {
  return window.getByTestId('office-canvas').evaluate((el, k) => {
    const canvas = el as HTMLCanvasElement & { pixelOfficeScene: SceneSummary }
    const c = canvas.pixelOfficeScene.characters.find((ch) => ch.key === k)
    if (!c) return -1
    const offsets: Record<string, number> = { sitDown: -5, sitUp: -14 }
    const top = c.y + (offsets[c.pose] ?? -8)
    const s = Number(canvas.dataset['scale'])
    const ctx = canvas.getContext('2d')!
    let n = 0
    for (let y = top - 1; y <= top + 24; y++) {
      for (let x = c.x - 1; x <= c.x + 16; x++) {
        if (x < 0 || y < 0) continue
        const d = ctx.getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
        if (d[0] === 255 && d[1] === 255 && d[2] === 255) n++
      }
    }
    return n
  }, key)
}

const panel = (window: Page): Locator => window.getByTestId('detail-panel')
const field = (window: Page, name: string): Locator =>
  panel(window).locator(`[data-field="${name}"]`)

async function expectPanel(window: Page, sessionId: string, agentId: string): Promise<void> {
  await expect(panel(window)).toBeVisible()
  await expect(panel(window)).toHaveAttribute('data-session-id', sessionId)
  await expect(panel(window)).toHaveAttribute('data-agent-id', agentId)
}

async function emptyFloor(window: Page): Promise<{ x: number; y: number }> {
  const boxes = (await scene(window)).characters.map(boxOf)
  for (let y = WORLD_HEIGHT - 4; y > 0; y -= 8) {
    for (let x = 4; x < WORLD_WIDTH; x += 8) {
      if (!boxes.some((b) => inside(b, x, y))) return { x, y }
    }
  }
  throw new Error('no empty floor')
}

// ---------------------------------------------------------------------------------------------

for (const dpr of [1, 2]) {
  test(`AC1/AC3: at DPR ${dpr} a click opens the clicked agent, outlines it; empty floor clears`, async () => {
    const window = await start(dpr)
    await populate(window)
    expect(await outlinePixels(window, 'alpha/main')).toBe(0)

    const expected: [string, string, string, string][] = [
      ['alpha/main', 'alpha', 'main', 'main agent'],
      ['alpha/agent-x', 'alpha', 'agent-x', 'subagent · Explore'],
      ['beta/main', 'beta', 'main', 'main agent']
    ]
    for (const [key, sessionId, agentId, type] of expected) {
      await clickCharacter(window, key)
      await expectPanel(window, sessionId, agentId)
      await expect(field(window, 'project')).toHaveText(sessionId)
      await expect(field(window, 'agent')).toHaveText(type)
      await expect.poll(() => outlinePixels(window, key)).toBeGreaterThan(10)
      for (const [other] of expected) {
        if (other !== key) expect(await outlinePixels(window, other)).toBe(0)
      }
    }
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await window.screenshot({ path: join(EVIDENCE_DIR, `US-005-panel-dpr${dpr}.png`) })

    const floor = await emptyFloor(window)
    await clickWorld(window, floor.x, floor.y)
    await expect(panel(window)).toHaveCount(0)
    await expect.poll(() => outlinePixels(window, 'beta/main')).toBe(0)

    // Escape clears too.
    await clickCharacter(window, 'alpha/main')
    await expectPanel(window, 'alpha', 'main')
    await window.keyboard.press('Escape')
    await expect(panel(window)).toHaveCount(0)
  })
}

test('AC1/AC2: live updates — tool, recent tools, approval age → stale?, cleared, quiet 23m', async () => {
  const window = await start()
  await populate(window)
  await clickCharacter(window, 'alpha/main')
  await expectPanel(window, 'alpha', 'main')
  await expect(field(window, 'approval')).toHaveText('none')
  await expect(field(window, 'quiet')).toHaveText('active')
  await expect(field(window, 'running')).toHaveText(/^\d+:\d\d$/)

  await send(
    ev('PreToolUse', 'alpha', {
      tool_name: 'Read',
      tool_use_id: 'r1',
      tool_input: { file_path: '/Users/dev/work/alpha/src/a.ts' }
    })
  )
  await expect(field(window, 'current')).toContainText('Read · a.ts')
  await send(
    ev('PostToolUse', 'alpha', {
      tool_name: 'Read',
      tool_use_id: 'r1',
      tool_input: { file_path: '/Users/dev/work/alpha/src/a.ts' }
    })
  )
  await send(
    ev('PreToolUse', 'alpha', {
      tool_name: 'Grep',
      tool_use_id: 'g1',
      tool_input: { pattern: 'x', path: '/Users/dev/work/alpha/src' }
    })
  )
  await expect(field(window, 'current')).toContainText('Grep')
  const recent = panel(window).locator('[data-field="recent"] li')
  await expect(recent).toHaveCount(2)
  await expect(recent.nth(0)).toContainText('Grep')
  await expect(recent.nth(1)).toContainText('Read · a.ts')
  await expect(recent.nth(1)).toContainText(/\d+s ago/)

  await send(
    ev('Notification', 'alpha', {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Grep'
    })
  )
  await expect(field(window, 'approval')).toHaveText(/^needs approval · 0:0\d$/)
  // The exact age ticks while the panel is open.
  const first = await field(window, 'approval').textContent()
  await expect.poll(() => field(window, 'approval').textContent()).not.toBe(first)
  await setClockOffset(window, 11 * 60_000)
  await expect(field(window, 'approval')).toHaveText(/^needs approval · 11:0\d · stale\?$/)
  await setClockOffset(window, 0)
  await send(ev('Stop', 'alpha'))
  await expect(field(window, 'approval')).toHaveText('none')
  await expect(field(window, 'current')).toHaveText('—')

  await setClockOffset(window, 23 * 60_000 + 10_000)
  await expect(field(window, 'quiet')).toHaveText('quiet 23m')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-005-panel-quiet.png') })
  await setClockOffset(window, 0)
  await expect(field(window, 'quiet')).toHaveText('active')
})

test('AC2: an agent that leaves shows `ended`, then the panel closes by itself', async () => {
  const window = await start()
  await populate(window)
  await clickCharacter(window, 'beta/main')
  await expectPanel(window, 'beta', 'main')
  await send(ev('SessionEnd', 'beta'))
  await expect(panel(window)).toHaveAttribute('data-status', 'ended')
  await expect(field(window, 'status')).toHaveText('ended')
  await expect(field(window, 'project')).toHaveText('beta')
  await expect(panel(window)).toHaveCount(0, { timeout: 10_000 })

  // Escape closes an ended panel at once.
  await clickCharacter(window, 'alpha/agent-x')
  await expectPanel(window, 'alpha', 'agent-x')
  await send(ev('SessionEnd', 'alpha'))
  await expect(panel(window)).toHaveAttribute('data-status', 'ended')
  await window.keyboard.press('Escape')
  await expect(panel(window)).toHaveCount(0)
})

test('AC5: Tab / Shift+Tab cycle the characters (outlined), Enter opens, Escape closes', async () => {
  const window = await start()
  await populate(window)
  const list = window.getByRole('list', { name: 'Office characters' })
  await expect(list.getByRole('button')).toHaveCount(3)
  await expect(list.getByRole('button', { name: 'main agent, alpha' })).toHaveCount(1)
  await expect(list.getByRole('button', { name: 'Explore subagent, alpha' })).toHaveCount(1)
  await expect(list.getByRole('button', { name: 'main agent, beta' })).toHaveCount(1)
  const keys = await list
    .getByRole('button')
    .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset['characterKey']!))

  // Start from the page itself (a click on empty floor leaves nothing focused).
  const floor = await emptyFloor(window)
  await clickWorld(window, floor.x, floor.y)
  const focusedKey = (): Promise<string | undefined> =>
    window.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset['characterKey'])

  await window.keyboard.press('Tab')
  expect(await focusedKey()).toBe(keys[0])
  await expect.poll(() => outlinePixels(window, keys[0]!)).toBeGreaterThan(10)
  await expect(panel(window)).toHaveCount(0)
  await window.keyboard.press('Tab')
  expect(await focusedKey()).toBe(keys[1])
  await expect.poll(() => outlinePixels(window, keys[1]!)).toBeGreaterThan(10)
  await expect.poll(() => outlinePixels(window, keys[0]!)).toBe(0)
  await window.keyboard.press('Shift+Tab')
  expect(await focusedKey()).toBe(keys[0])

  await window.keyboard.press('Enter')
  const [sessionId, agentId] = keys[0]!.split('/')
  await expectPanel(window, sessionId!, agentId!)
  await window.keyboard.press('Escape')
  await expect(panel(window)).toHaveCount(0)
  // Focus stays on the list.
  expect(await focusedKey()).toBe(keys[0])
})

test('AC3: the panel never blocks the drawer toggle; Escape closes the drawer first', async () => {
  const window = await start()
  await populate(window)
  const toggle = window.getByRole('button', { name: 'Toggle panels' })
  for (const [w, h] of [
    [496, 320],
    [1000, 640]
  ]) {
    // QA EPIC (glanceability integration) flake fix: `view.width > 0` was already true from the
    // previous size, so under load the click could use the pre-resize view. Wait for the view
    // the overlay reports to match the new size.
    const before = JSON.stringify((await scene(window)).view)
    await resize(w, h)
    await expect
      .poll(async () => {
        const v = (await scene(window)).view
        return !!v && v.width > 0 && JSON.stringify(v) !== before
      })
      .toBe(true)
    await waitSettled(window)
    await clickCharacter(window, 'alpha/main')
    await expectPanel(window, 'alpha', 'main')
    const p = (await panel(window).boundingBox())!
    const t = (await toggle.boundingBox())!
    const overlap =
      p.x < t.x + t.width && t.x < p.x + p.width && p.y < t.y + t.height && t.y < p.y + p.height
    expect(overlap, `${w}x${h}`).toBe(false)
    const onTop = await window.evaluate(
      ([x, y]) =>
        (document.elementFromPoint(x!, y!) as HTMLElement | null)?.getAttribute('aria-label'),
      [t.x + t.width / 2, t.y + t.height / 2]
    )
    expect(onTop).toBe('Toggle panels')
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await window.screenshot({ path: join(EVIDENCE_DIR, `US-005-panel-toggle-${w}x${h}.png`) })

    await toggle.click()
    await expect(window.getByRole('complementary', { name: 'Panels' })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByRole('complementary', { name: 'Panels' })).toBeHidden()
    await expect(panel(window)).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(panel(window)).toHaveCount(0)
  }
})

test('AC2 timing: an ended panel closes 5 s after the agent left @perf', async () => {
  const window = await start()
  await populate(window)
  await clickCharacter(window, 'beta/main')
  await expectPanel(window, 'beta', 'main')
  await send(ev('SessionEnd', 'beta'))
  await expect(panel(window)).toHaveAttribute('data-status', 'ended')
  const t0 = Date.now()
  await expect(panel(window)).toHaveCount(0, { timeout: 10_000 })
  const elapsed = Date.now() - t0
  expect(elapsed).toBeGreaterThanOrEqual(4_500)
  expect(elapsed).toBeLessThanOrEqual(6_500)
})

test('idle budget: with the panel open the office loop still sleeps between changes @perf', async () => {
  const window = await start()
  await populate(window)
  await clickCharacter(window, 'alpha/main')
  await expectPanel(window, 'alpha', 'main')
  const canvas = window.getByTestId('office-canvas')
  await expect(canvas).toHaveAttribute('data-loop', 'sleeping')
  // Sample the loop state for 3 s: the panel's 1 s tick must not keep it running.
  let sleeping = 0
  const samples = 30
  for (let i = 0; i < samples; i++) {
    if ((await canvas.getAttribute('data-loop')) === 'sleeping') sleeping++
    await window.waitForTimeout(100)
  }
  expect(sleeping / samples).toBeGreaterThan(0.8)
})
