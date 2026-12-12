// tenx-board US-004: 10x role tags on subagents (built app, isolated userData, real hook events
// over TCP, scene probe `characters[].role` / `.tag`).
// - AC1: a subagent with `agent_type: sde` shows the SDE tag right of its head, following it while
//   it walks in from the door and once it sits.
// - AC2: another subagent type and the main agent show no tag.
// - AC3: a subagent seen first without a type gets its tag within one frame of the snapshot that
//   names the type.
// - AC4: every role's tag text, day and night, scales 1–3 (3 when the screen allows); approval
//   marker and bubble still shown for a tagged character; screenshots →
//   .10x/evidence/tenx-board/US-004-*.png (window and a close-up of the cluster).
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  hookEvent,
  launchApp,
  NO_BREAKS,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'tenx-board')
/** Frame y offset per pose (characters.ts POSE_OFFSET) and the tag's frame row (roles.ts). */
const POSE_Y: Record<string, number> = {
  sitDown: -5,
  sitUp: -14,
  standDown: -8,
  standUp: -8,
  standSide: -8
}
const TAG_ROW = 5
const FRAME_W = 16
const WORLD_W = 480

type Char = SceneSummary['characters'][number]

let launched: LaunchedApp | undefined
let window: Page
let token = ''
const errors: string[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')

function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function char(key: string): Promise<Char | undefined> {
  return (await scene(window)).characters.find((c) => c.key === key)
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

/** The tag box drawn for `c` follows its sprite box: right of the frame (left at the edge). */
function expectTagAt(c: Char, text: string): void {
  expect(c.tag, c.key).not.toBeNull()
  const tag = c.tag!
  expect(tag.text).toBe(text)
  const right = c.x + FRAME_W
  expect(tag.x).toBe(right + tag.w > WORLD_W ? c.x - tag.w : right)
  expect(tag.y).toBe(c.y + POSE_Y[c.pose]! + TAG_ROW)
  expect(tag.h).toBe(7)
}

async function setContentSize(w: number, h: number, scale: number): Promise<void> {
  await launched!.app.evaluate(
    ({ BrowserWindow }, [cw, ch]) => BrowserWindow.getAllWindows()[0]!.setContentSize(cw!, ch!),
    [w, h]
  )
  await expect.poll(async () => (await scene(window)).view?.scale).toBe(scale)
}

async function setLocalTime(minutes: number): Promise<void> {
  await canvas(window).evaluate((el, m) => {
    ;(el as unknown as { pixelOfficeSetLocalTime: (m: number) => void }).pixelOfficeSetLocalTime(m)
  }, minutes)
}

test.beforeAll(async () => {
  launched = await launchApp({ prefs: NO_BREAKS })
  window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  // A hidden window (locked screen, occluded) applies no snapshot by design: fail here, clearly,
  // instead of at the first character wait.
  await expect
    .poll(() => window.evaluate(() => document.visibilityState), {
      message: 'window must be visible (screen unlocked) for this spec'
    })
    .toBe('visible')
  token = readToken(launched.userDataDir)
})

test.afterAll(async () => {
  await launched?.dispose()
  expect(errors).toEqual([])
})

test('AC1 / AC2: an sde subagent shows the SDE tag while walking and seated; other types and main none', async () => {
  const at = { session_id: 'r1', cwd: '/tmp/roles-one' }
  await send(hookEvent('SessionStart', at))
  await expect.poll(async () => (await char('r1/main'))?.state).toBe('seated')
  await send(hookEvent('SubagentStart', { ...at, agent_id: 'impl', agent_type: 'sde' }))
  await send(hookEvent('SubagentStart', { ...at, agent_id: 'scout', agent_type: 'Explore' }))

  // AC1 while walking in from the door: every sample has the tag at its fixed offset.
  let walkingSamples = 0
  await expect
    .poll(
      async () => {
        const c = await char('r1/impl')
        if (!c) return 'absent'
        expect(c.role).toBe('sde')
        expectTagAt(c, 'SDE')
        if (c.state === 'entering') walkingSamples++
        return c.state
      },
      { timeout: 20_000, intervals: [50] }
    )
    .toBe('seated')
  expect(walkingSamples).toBeGreaterThan(2)
  const seated = (await char('r1/impl'))!
  expectTagAt(seated, 'SDE')

  // AC2: the main agent and the Explore subagent have no role and no tag.
  for (const key of ['r1/main', 'r1/scout']) {
    const c = await char(key)
    expect(c, key).toBeDefined()
    expect(c!.role).toBeNull()
    expect(c!.tag).toBeNull()
  }

  // AC4: an approval wait on the tagged agent still shows its marker and approval bubble; the
  // tag stays beside the head (markers are drawn after tags, bubbles on the overlay above).
  await send(
    hookEvent('PreToolUse', {
      ...at,
      agent_id: 'impl',
      tool_name: 'Edit',
      tool_use_id: 'impl-edit',
      tool_input: { file_path: '/tmp/roles-one/src/app.ts' }
    })
  )
  await send(
    hookEvent('Notification', {
      ...at,
      agent_id: 'impl',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Edit'
    })
  )
  await expect
    .poll(async () => (await char('r1/impl'))?.attention, { timeout: 10_000 })
    .toBe('waiting')
  const waiting = (await char('r1/impl'))!
  expectTagAt(waiting, 'SDE')
  const bubbles = (await scene(window)).bubbles.filter((b) => b.key === 'r1/impl')
  expect(bubbles.map((b) => b.kind)).toEqual(['approval'])
  await send(
    hookEvent('PostToolUse', {
      ...at,
      agent_id: 'impl',
      tool_name: 'Edit',
      tool_use_id: 'impl-edit'
    })
  )
  await expect.poll(async () => (await char('r1/impl'))?.attention ?? null).toBeNull()
})

test('AC3: a type that arrives after spawn shows the tag within one frame of the update', async () => {
  const at = { session_id: 'r2', cwd: '/tmp/roles-late' }
  await send(hookEvent('SessionStart', at))
  // First seen without a type: a tool call with only an agent id → type 'unknown'.
  await send(
    hookEvent('PreToolUse', {
      ...at,
      agent_id: 'late',
      tool_name: 'Read',
      tool_use_id: 'late-read',
      tool_input: { file_path: '/tmp/roles-late/a.ts' }
    })
  )
  await expect.poll(async () => (await char('r2/late'))?.state, { timeout: 20_000 }).toBe('seated')
  let c = (await char('r2/late'))!
  expect(c.role).toBeNull()
  expect(c.tag).toBeNull()

  // Watch in the page: from the first frame whose scene has the role, count frames until the
  // drawn tag shows up (0 = drawn in that same frame's draw).
  const watch = canvas(window).evaluate(
    (el) =>
      new Promise<{ framesAfterRole: number; waitedMs: number }>((resolve, reject) => {
        const probe = el as unknown as { pixelOfficeScene: SceneSummary }
        const started = performance.now()
        let roleFrame = -1
        let frame = 0
        const tick = (): void => {
          frame++
          const me = probe.pixelOfficeScene.characters.find((x) => x.key === 'r2/late')
          if (me?.role && roleFrame < 0) roleFrame = frame
          if (me?.tag && roleFrame >= 0) {
            resolve({ framesAfterRole: frame - roleFrame, waitedMs: performance.now() - started })
            return
          }
          if (performance.now() - started > 10_000) {
            reject(new Error('tag never appeared'))
            return
          }
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
  )
  // The reducer fills in a type that was 'unknown' from the next event that creates or touches
  // the agent with an `agent_type` (PreToolUse / SubagentStart; PostToolUse only ends a call).
  await send(
    hookEvent('PreToolUse', {
      ...at,
      agent_id: 'late',
      agent_type: 'qa-engineer',
      tool_name: 'Grep',
      tool_use_id: 'late-grep',
      tool_input: { pattern: 'role' }
    })
  )
  const seen = await watch
  console.log('[tenx-board US-004 AC3] late type:', JSON.stringify(seen))
  expect(seen.framesAfterRole).toBeLessThanOrEqual(1)
  c = (await char('r2/late'))!
  expect(c.role).toBe('qa-engineer')
  expectTagAt(c, 'QA')
})

test('AC4: every role tag, day and night, scales 1–3 (evidence)', async () => {
  test.setTimeout(120_000)
  const sessions: [string, string, string[]][] = [
    ['r3', '/tmp/roles-a', ['sde', 'dba', 'qa-engineer']],
    ['r4', '/tmp/roles-b', ['e2e-tester', 'security-engineer', 'plugin:sre']]
  ]
  for (const [session_id, cwd, types] of sessions) {
    await send(hookEvent('SessionStart', { session_id, cwd }))
    for (const [i, agent_type] of types.entries()) {
      await send(
        hookEvent('SubagentStart', { session_id, cwd, agent_id: `${session_id}-${i}`, agent_type })
      )
    }
  }
  const want: Record<string, string> = {
    'r3/r3-0': 'SDE',
    'r3/r3-1': 'DBA',
    'r3/r3-2': 'QA',
    'r4/r4-0': 'E2E',
    'r4/r4-1': 'SEC',
    'r4/r4-2': 'SRE'
  }
  await expect
    .poll(
      async () =>
        (await scene(window)).characters
          .filter((c) => c.key in want && c.state === 'seated')
          .map((c) => c.key)
          .sort(),
      { timeout: 25_000 }
    )
    .toEqual(Object.keys(want).sort())
  for (const [key, text] of Object.entries(want)) expectTagAt((await char(key))!, text)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const area = await launched!.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize)
  const sizes: [number, number, number][] = [
    [600, 400, 1],
    [1000, 640, 2]
  ]
  if (area.width >= 1500 && area.height >= 900) sizes.push([1500, 900, 3])
  for (const [w, h, scale] of sizes) {
    await setContentSize(w, h, scale)
    for (const [name, minutes] of [
      ['day', 12 * 60],
      ['night', 22 * 60]
    ] as const) {
      await setLocalTime(minutes)
      await expect.poll(async () => (await scene(window)).lighting.phase).toBe(name)
      const s = await scene(window)
      for (const [key, text] of Object.entries(want)) {
        const c = s.characters.find((x) => x.key === key)!
        expectTagAt(c, text)
      }
      await window.waitForTimeout(300)
      const file = `US-004-roles-${name}-scale${scale}${s.view!.dpr === 1 ? '' : `-dpr${s.view!.dpr}`}`
      await window.screenshot({ path: join(EVIDENCE_DIR, `${file}.png`) })
      // Close-up of the clusters with the tagged characters (world px → CSS px).
      const k = s.view!.scale / s.view!.dpr
      const box = await canvas(window).boundingBox()
      const tagged = s.characters.filter((c) => c.key in want)
      const x0 = Math.min(...tagged.map((c) => c.x)) - 8
      const y0 = Math.min(...tagged.map((c) => c.y)) - 24
      const x1 = Math.max(...tagged.map((c) => c.tag!.x + c.tag!.w)) + 8
      const y1 = Math.max(...tagged.map((c) => c.y)) + 24
      await window.screenshot({
        path: join(EVIDENCE_DIR, `${file}-closeup.png`),
        clip: {
          x: Math.floor((box?.x ?? 0) + Math.max(0, x0) * k),
          y: Math.floor((box?.y ?? 0) + Math.max(0, y0) * k),
          width: Math.ceil((x1 - Math.max(0, x0)) * k),
          height: Math.ceil((y1 - Math.max(0, y0)) * k)
        }
      })
    }
  }
  await setLocalTime(12 * 60)
})
