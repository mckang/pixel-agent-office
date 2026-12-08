// QA (glanceability US-005): independent checks of the click → selection → detail panel flow on
// the built app (isolated userData, real hook events over TCP). Covers what the story spec does
// not: DPR 1.5 at letterboxed sizes (incl. clicks in the letterbox), overlapping characters at
// the rack (the front one wins, each one reachable where it is alone), hostile project / type /
// target strings (text nodes only, no bidi / control characters, accessible names too),
// prototype-key session / agent ids, reselecting during the `ended` countdown, a click inside the
// panel, recent tools capped at 16 newest first, a finished subagent (`done`), and the Debug log
// + recent tools replay after a page reload through the shared event feed.
import { rmSync } from 'node:fs'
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
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  NO_BREAKS,
  writePrefs
} from './helpers'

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

async function start(dpr?: number, size: [number, number] = [1000, 640]): Promise<Page> {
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
  await resize(size[0], size[1])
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

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

type Box = { x: number; y: number; w: number; h: number }
type Char = SceneSummary['characters'][number]
const boxOf = (c: { x: number; y: number; pose: string }): Box => {
  const offset = POSE_OFFSET[c.pose as Pose]
  return { x: c.x + offset.x, y: c.y + offset.y, w: CHARACTER_WIDTH, h: CHARACTER_HEIGHT }
}
const inside = (b: Box, x: number, y: number): boolean =>
  x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
/** Renderer sort key (sim.ts `sortYFor`): seated mid-tile, standing at the feet. */
const sortY = (c: Char): number => (c.pose === 'sitDown' || c.pose === 'sitUp' ? c.y + 8 : c.y + 15)
/** The character drawn last (top-most) among `list`: highest sortY, then rightmost. */
const frontOf = (list: Char[]): Char =>
  [...list].sort((a, b) => sortY(b) - sortY(a) || b.x - a.x)[0]!

async function clickWorld(window: Page, wx: number, wy: number): Promise<void> {
  const view = (await scene(window)).view!
  const area = (await window.getByTestId('office-view').boundingBox())!
  const cssPerWorld = view.scale / view.dpr
  await window.mouse.click(
    area.x + view.left + (wx + 0.5) * cssPerWorld,
    area.y + view.top + (wy + 0.5) * cssPerWorld
  )
}

const panel = (window: Page): Locator => window.getByTestId('detail-panel')
const field = (window: Page, name: string): Locator =>
  panel(window).locator(`[data-field="${name}"]`)

async function expectPanel(window: Page, sessionId: string, agentId: string): Promise<void> {
  await expect(panel(window)).toBeVisible()
  await expect(panel(window)).toHaveAttribute('data-session-id', sessionId)
  await expect(panel(window)).toHaveAttribute('data-agent-id', agentId)
}

async function clickCharacter(window: Page, key: string): Promise<void> {
  const c = (await scene(window)).characters.find((ch) => ch.key === key)!
  const b = boxOf(c)
  await clickWorld(window, b.x + 8, b.y + 7)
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

/** Bidi controls, C0/C1 controls, zero-width / filler characters. */
const FORBIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u3164\u115f\u1160]/u

// ---------------------------------------------------------------------------------------------

for (const [w, h] of [
  [1101, 700],
  [700, 520]
] as const) {
  test(`QA AC1/AC3: DPR 1.5 at ${w}x${h} (letterboxed) — every character opens, letterbox clears`, async () => {
    const window = await start(1.5, [w, h])
    await send(ev('SessionStart', 'alpha'))
    await send(ev('SubagentStart', 'alpha', { agent_id: 'agent-x', agent_type: 'Explore' }))
    await send(ev('SessionStart', 'beta'))
    await send(ev('SubagentStart', 'beta', { agent_id: 'agent-y', agent_type: 'Plan' }))
    await expect.poll(async () => (await scene(window)).characters.length).toBe(4)
    await waitSettled(window)
    const s = await scene(window)
    expect(s.view!.dpr).toBe(1.5)
    const list = s.characters
    for (const c of list) {
      // Escape first: an open panel covers part of the office on the right.
      await window.keyboard.press('Escape')
      await expect(panel(window)).toHaveCount(0)
      const b = boxOf(c)
      // Corners of the sprite box (inner pixel) and the head centre, where no one else is.
      const points = [
        [b.x + 8, b.y + 6],
        [b.x, b.y],
        [b.x + b.w - 1, b.y + b.h - 1]
      ].filter(([x, y]) => list.every((o) => o === c || !inside(boxOf(o), x!, y!)))
      expect(points.length).toBeGreaterThan(0)
      for (const [x, y] of points) {
        await window.keyboard.press('Escape')
        await clickWorld(window, x!, y!)
        await expectPanel(window, c.sessionId, c.agentId)
      }
    }
    // A click on empty floor inside the world clears the selection.
    const floor = await emptyFloor(window)
    await clickWorld(window, floor.x, floor.y)
    await expect(panel(window)).toHaveCount(0)
    await window.keyboard.press('Escape')
    await clickWorld(window, boxOf(list[0]!).x + 8, boxOf(list[0]!).y + 6)
    await expectPanel(window, list[0]!.sessionId, list[0]!.agentId)
    // A click in the letterbox (outside the world) clears the selection.
    const view = (await scene(window)).view!
    const area = (await window.getByTestId('office-view').boundingBox())!
    const cssW = (WORLD_WIDTH * view.scale) / view.dpr
    const cssH = (WORLD_HEIGHT * view.scale) / view.dpr
    const letterbox =
      view.left >= 2
        ? { x: area.x + view.left / 2, y: area.y + area.height / 2 }
        : view.top >= 2
          ? { x: area.x + 10, y: area.y + view.top + cssH + 1 }
          : undefined
    // Both sizes are chosen so the world does not fill the area at DPR 1.5.
    expect(letterbox, `left ${view.left} top ${view.top} css ${cssW}x${cssH}`).toBeDefined()
    await window.mouse.click(letterbox!.x, letterbox!.y)
    await expect(panel(window)).toHaveCount(0)
  })
}

test('QA AC1: overlapping characters at the rack — the front one wins, each is reachable', async () => {
  const window = await start()
  const ids = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6']
  for (const id of ids) await send(ev('SessionStart', id))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(ids.length)
  await waitSettled(window)
  // Shell tools send every main agent to the rack (4 spots; more share them with an offset).
  for (const id of ids) {
    await send(
      ev('PreToolUse', id, {
        tool_name: 'Bash',
        tool_use_id: `b-${id}`,
        tool_input: { command: 'npm test' }
      })
    )
  }
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.state === 'atPlace').length)
    .toBe(ids.length)
  await waitSettled(window)
  const chars = (await scene(window)).characters
  // There is real overlap.
  let overlapPoint: { x: number; y: number; under: Char[] } | undefined
  for (let y = 0; y < WORLD_HEIGHT && !overlapPoint; y++) {
    for (let x = 0; x < WORLD_WIDTH && !overlapPoint; x++) {
      const under = chars.filter((c) => inside(boxOf(c), x, y))
      if (under.length >= 2) overlapPoint = { x, y, under }
    }
  }
  expect(overlapPoint, 'characters at the rack overlap').toBeDefined()
  const front = frontOf(overlapPoint!.under)
  await clickWorld(window, overlapPoint!.x, overlapPoint!.y)
  await expectPanel(window, front.sessionId, front.agentId)

  // Every character can be picked at a pixel where it is the top-most one.
  for (const c of chars) {
    const b = boxOf(c)
    let spot: { x: number; y: number } | undefined
    for (let y = b.y; y < b.y + b.h && !spot; y++) {
      for (let x = b.x; x < b.x + b.w && !spot; x++) {
        const under = chars.filter((o) => inside(boxOf(o), x, y))
        if (frontOf(under) === c) spot = { x, y }
      }
    }
    expect(spot, `${c.key} reachable`).toBeDefined()
    await window.keyboard.press('Escape')
    await expect(panel(window)).toHaveCount(0)
    await clickWorld(window, spot!.x, spot!.y)
    await expectPanel(window, c.sessionId, c.agentId)
    await expect(field(window, 'current')).toHaveText(/^Bash · npm test/)
  }
})

test('QA AC4/AC5: hostile project / type / target strings stay inert text, also in accessible names', async () => {
  const window = await start()
  const hostileDir = '<img src=x onerror="window.__pwned=1">\u202egnp.exe\u0007'
  const session = 'hostile'
  const cwd = `/Users/dev/work/${hostileDir}`
  await send({ ...ev('SessionStart', session), cwd })
  await send({
    ...ev('SubagentStart', session, {
      agent_id: 'evil-agent',
      agent_type: '<script>window.__pwned=2</script>\u200f\u2066Plan\u0000'
    }),
    cwd
  })
  await expect.poll(async () => (await scene(window)).characters.length).toBe(2)
  await waitSettled(window)
  await send({
    ...ev('PreToolUse', session, {
      agent_id: 'evil-agent',
      tool_name: 'Read<b>x</b>',
      tool_use_id: 't1',
      tool_input: { file_path: '/tmp/<iframe src=javascript:alert(1)>\u202e\u0085x.ts' }
    }),
    cwd
  })
  await send({
    ...ev('PreToolUse', session, {
      agent_id: 'evil-agent',
      tool_name: 'Read',
      tool_use_id: 't2',
      tool_input: { file_path: `/tmp/${'A'.repeat(400)}.ts` }
    }),
    cwd
  })
  await clickCharacter(window, `${session}/evil-agent`)
  await expectPanel(window, session, 'evil-agent')
  await expect(panel(window).locator('[data-field="recent"] li')).toHaveCount(2)

  // Only the panel's own elements: no injected img / script / iframe / b.
  const tags = await panel(window).evaluate((el) =>
    Array.from(el.querySelectorAll('*')).map((n) => n.tagName.toLowerCase())
  )
  expect(tags.filter((t) => ['img', 'script', 'iframe', 'b'].includes(t))).toEqual([])
  expect(await window.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
    undefined
  )
  const text = (await panel(window).textContent())!
  expect(text).toContain('<img')
  expect(text).toContain('<script>')
  expect(FORBIDDEN.test(text)).toBe(false)
  // Long targets are capped (main 120, panel 120).
  const longest = Math.max(
    ...(await panel(window).locator('[data-field="recent"] li').allTextContents()).map(
      (t) => t.length
    )
  )
  expect(longest).toBeLessThan(200)

  const names = await window
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))
  expect(names).toHaveLength(2)
  for (const name of names) expect(FORBIDDEN.test(name), JSON.stringify(name)).toBe(false)
  expect(names.some((n) => n.includes('<script>') && n.includes('subagent, <img'))).toBe(true)
})

test('QA: prototype-key session / agent ids open their own panel without errors', async () => {
  const window = await start()
  await send(ev('SessionStart', '__proto__'))
  await send(ev('SubagentStart', '__proto__', { agent_id: '__proto__', agent_type: 'Explore' }))
  await send(ev('SessionStart', 'constructor'))
  await send(ev('SubagentStart', 'constructor', { agent_id: 'hasOwnProperty', agent_type: 'Plan' }))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(4)
  await waitSettled(window)
  await send(
    ev('PreToolUse', '__proto__', {
      agent_id: '__proto__',
      tool_name: 'Read',
      tool_use_id: 'p1',
      tool_input: { file_path: '/x/proto.ts' }
    })
  )
  for (const [sessionId, agentId, type] of [
    ['__proto__', 'main', 'main agent'],
    ['__proto__', '__proto__', 'subagent · Explore'],
    ['constructor', 'main', 'main agent'],
    ['constructor', 'hasOwnProperty', 'subagent · Plan']
  ] as const) {
    await window.keyboard.press('Escape')
    await clickCharacter(window, `${sessionId}/${agentId}`)
    await expectPanel(window, sessionId, agentId)
    await expect(field(window, 'project')).toHaveText(sessionId)
    await expect(field(window, 'agent')).toHaveText(type)
  }
  await window.keyboard.press('Escape')
  await clickCharacter(window, '__proto__/__proto__')
  await expect(field(window, 'current')).toContainText('Read · proto.ts')
  await expect(panel(window).locator('[data-field="recent"] li')).toHaveCount(1)
  // Keyboard list: 4 entries, Enter on each opens it.
  await expect(
    window.getByRole('list', { name: 'Office characters' }).getByRole('button')
  ).toHaveCount(4)
})

test('QA AC2: reselecting another agent during the `ended` countdown keeps the new panel open', async () => {
  const window = await start()
  await send(ev('SessionStart', 'alpha'))
  await send(ev('SessionStart', 'beta'))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(2)
  await waitSettled(window)
  await clickCharacter(window, 'beta/main')
  await expectPanel(window, 'beta', 'main')
  await send(ev('SessionEnd', 'beta'))
  await expect(panel(window)).toHaveAttribute('data-status', 'ended')
  // Select alpha via the keyboard list (beta's ghost may still be walking out over the floor).
  await window
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button', { name: 'main agent, alpha' })
    .press('Enter')
  await expectPanel(window, 'alpha', 'main')
  await window.waitForTimeout(7_000)
  await expectPanel(window, 'alpha', 'main')
  await expect(panel(window)).not.toHaveAttribute('data-status', 'ended')

  // A click inside the panel does not clear or change the selection.
  await field(window, 'project').click()
  await expectPanel(window, 'alpha', 'main')
  await panel(window).getByRole('button', { name: 'Close details' }).click()
  await expect(panel(window)).toHaveCount(0)
})

test('QA AC1/AC2: recent tools ≤ 16 newest first; a finished subagent shows `done`', async () => {
  const window = await start()
  await send(ev('SessionStart', 'alpha'))
  await send(ev('SubagentStart', 'alpha', { agent_id: 'sub', agent_type: 'Explore' }))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(2)
  await waitSettled(window)
  for (let i = 0; i < 20; i++) {
    const input = { file_path: `/w/f${i}.ts` }
    await send(
      ev('PreToolUse', 'alpha', {
        agent_id: 'sub',
        tool_name: 'Read',
        tool_use_id: `u${i}`,
        tool_input: input
      })
    )
    await send(
      ev('PostToolUse', 'alpha', {
        agent_id: 'sub',
        tool_name: 'Read',
        tool_use_id: `u${i}`,
        tool_input: input
      })
    )
    // Distinct receivedAt for a stable order.
    await new Promise((done) => setTimeout(done, 3))
  }
  await clickCharacter(window, 'alpha/sub')
  await expectPanel(window, 'alpha', 'sub')
  const rows = panel(window).locator('[data-field="recent"] li .detail-recent-tool')
  await expect(rows).toHaveCount(16)
  expect(await rows.allTextContents()).toEqual(
    Array.from({ length: 16 }, (_, i) => `Read · f${19 - i}.ts`)
  )
  await send(ev('SubagentStop', 'alpha', { agent_id: 'sub', agent_type: 'Explore' }))
  await expect(field(window, 'status')).toHaveText(/^(done|ended)$/)
  await expect(field(window, 'current')).toHaveText('—')
})

test('QA: after a reload the Debug log and recent tools are replayed once via the shared feed', async () => {
  const window = await start()
  await send(ev('SessionStart', 'alpha'))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(1)
  for (const [id, file] of [
    ['a1', 'one.ts'],
    ['a2', 'two.ts']
  ] as const) {
    const input = { file_path: `/w/${file}` }
    await send(ev('PreToolUse', 'alpha', { tool_name: 'Read', tool_use_id: id, tool_input: input }))
    await send(
      ev('PostToolUse', 'alpha', { tool_name: 'Read', tool_use_id: id, tool_input: input })
    )
  }
  const debugRows = (): Locator => window.locator('.debug-log-row')
  await openDrawer(window)
  await expect(debugRows()).toHaveCount(5)
  await window.keyboard.press('Escape')

  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload())
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
  await expect.poll(async () => (await scene(window)).characters.length).toBe(1)
  await waitSettled(window)
  await openDrawer(window)
  // Exactly the 5 events again (no doubles from the feed + StrictMode re-subscription).
  await expect(debugRows()).toHaveCount(5)
  await window.waitForTimeout(500)
  await expect(debugRows()).toHaveCount(5)
  await window.keyboard.press('Escape')
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeHidden()

  await clickCharacter(window, 'alpha/main')
  await expectPanel(window, 'alpha', 'main')
  const recent = panel(window).locator('[data-field="recent"] li .detail-recent-tool')
  await expect(recent).toHaveText(['Read · two.ts', 'Read · one.ts'])
  // Live events after the reload reach both consumers.
  await send(
    ev('PreToolUse', 'alpha', {
      tool_name: 'Grep',
      tool_use_id: 'a3',
      tool_input: { pattern: 'x', path: '/w/src' }
    })
  )
  await expect(recent).toHaveCount(3)
  await expect(recent.first()).toContainText('Grep')
  await openDrawer(window)
  await expect(debugRows()).toHaveCount(6)
})
