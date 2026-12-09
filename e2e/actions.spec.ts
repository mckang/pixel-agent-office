// office-renderer US-003: each character acts out its current tool at its desk and raises its
// hand while its session waits for an approval that blocks it. Real hook events go over the Unix
// socket (curl, like the hooks) and TCP into the built app (isolated userData); the scene summary
// and the canvas pixels (compared with the engine's own frames) are checked.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  renderCharacter,
  type CharacterAnim,
  type Pose
} from '../src/renderer/engine/characters'
import { CLUSTERS, PLACES, TILE } from '../src/renderer/engine/layout'
import { PALETTES } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { PALETTE } from '../src/renderer/engine/sprites'
import {
  curlSocketPost,
  launchApp,
  NO_BREAKS,
  listeningStatus,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(): Promise<Page> {
  errors.length = 0
  // Ambient life off: typing sparks (office-life US-006) would sit on the typists' frames that
  // are compared pixel for pixel below; breaks (US-003) would move idle agents.
  launched = await launchApp({ prefs: NO_BREAKS })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  return window
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

let viaSocket = false

/** Posts one hook event, alternating between the Unix socket (curl) and TCP. */
async function send(body: Record<string, unknown>): Promise<void> {
  viaSocket = !viaSocket
  if (viaSocket) {
    const code = await curlSocketPost(
      socketPathOf(launched!.userDataDir),
      token,
      JSON.stringify(body)
    )
    expect(code).toBe(202)
  } else {
    expect((await postEvent(launched!.port, token, body)).status).toBe(202)
  }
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
    ...extra
  }
}

/** PreToolUse of `tool` by the main agent (no agentId) or a subagent. */
function tool(
  sessionId: string,
  name: string,
  id: string,
  agentId?: string
): Record<string, unknown> {
  return ev('PreToolUse', sessionId, {
    tool_name: name,
    tool_use_id: id,
    tool_input: { file_path: `/Users/dev/work/${id}.ts`, command: 'echo hi' },
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })
}

function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
      pixelOfficeScene: SceneSummary
    }
    return el.pixelOfficeScene
  })
}

type Char = SceneSummary['characters'][number]

async function character(window: Page, key: string): Promise<Char> {
  const found = (await scene(window)).characters.find((c) => c.key === key)
  expect(found, key).toBeDefined()
  return found!
}

/** World pixels (r,g,b) of the world canvas, sampled at pixel centres. */
async function worldPixels(window: Page): Promise<{ w: number; data: number[] }> {
  return window.evaluate(() => {
    const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const s = Number(el.dataset['scale'])
    const w = el.width / s
    const h = el.height / s
    const src = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data
    const data: number[] = new Array(w * h * 3)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = ((y * s + (s >> 1)) * el.width + (x * s + (s >> 1))) * 4
        const o = (y * w + x) * 3
        data[o] = src[i]
        data[o + 1] = src[i + 1]
        data[o + 2] = src[i + 2]
      }
    }
    return { w, data }
  })
}

/** Frame rows not covered by furniture drawn in front (monitor back / chair backrest). */
const VISIBLE_ROWS: Record<Pose, number> = {
  sitDown: 20,
  sitUp: 21,
  standDown: CHARACTER_HEIGHT,
  standUp: CHARACTER_HEIGHT,
  standSide: CHARACTER_HEIGHT
}

/**
 * Which frame of `anim` the canvas shows for `c` (every opaque, uncovered pixel of the frame must
 * match), or -1 when neither frame matches.
 */
function drawnFrame(pixels: { w: number; data: number[] }, c: Char, anim: CharacterAnim): number {
  const pose = c.pose as Pose
  for (const frame of [0, 1]) {
    const img = renderCharacter(PALETTES[c.palette], pose, frame, anim)
    let ok = true
    for (let y = 0; y < VISIBLE_ROWS[pose] && ok; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const o = ((c.y + POSE_OFFSET[pose].y + y) * pixels.w + c.x + POSE_OFFSET[pose].x + x) * 3
        if (
          pixels.data[o] !== img.data[s] ||
          pixels.data[o + 1] !== img.data[s + 1] ||
          pixels.data[o + 2] !== img.data[s + 2]
        ) {
          ok = false
          break
        }
      }
    }
    if (ok) return frame
  }
  return -1
}

const hex = (pixels: { w: number; data: number[] }, x: number, y: number): string => {
  const o = (y * pixels.w + x) * 3
  return `#${[0, 1, 2].map((i) => pixels.data[o + i].toString(16).padStart(2, '0')).join('')}`
}

/** A pixel of the seat's PC that is only screen-glow cyan while the PC is on. */
function screenProbe(c: Char): [number, number] {
  const seat = CLUSTERS[c.cluster].seats[Number(c.seat.split(':')[1])]
  const x = seat.tile.x * TILE
  // South seat: lit screen row 7, column 5 (below the north monitor's stand). North seat: the
  // glow column beside the monitor back.
  return seat.facing === 'up'
    ? [x + 5, seat.desk.y * TILE - 10 + 7]
    : [x + 1, seat.desk.y * TILE + 2]
}

/** Polls until every key has the wanted fields in the scene summary. */
async function expectChars(
  window: Page,
  want: Record<string, Partial<Pick<Char, 'action' | 'anim' | 'raisedHand' | 'screenOn'>>>
): Promise<void> {
  await expect
    .poll(async () => {
      const chars = new Map((await scene(window)).characters.map((c) => [c.key, c]))
      return Object.fromEntries(
        Object.entries(want).map(([key, fields]) => {
          const c = chars.get(key)
          return [
            key,
            c ? Object.fromEntries(Object.keys(fields).map((f) => [f, c[f as keyof Char]])) : null
          ]
        })
      )
    })
    .toEqual(want)
}

// US-004 (QA US-003 m12): shell tools are now acted out at the server rack (the character walks
// there; its PC goes off), the rest at the desk as before.
test('AC1/AC2/AC3/AC4: tools are acted out at the desk, approval raises the right hand; screenshot', async () => {
  test.setTimeout(60_000)
  const window = await start()
  // Session A: main types (Edit), a1 reads (Read), a2 runs a shell (Bash), a3 an MCP tool.
  await send(ev('SessionStart', 'act-a'))
  for (const a of ['a1', 'a2', 'a3']) {
    await send(ev('SubagentStart', 'act-a', { agent_id: a, agent_type: 'helper' }))
  }
  await send(tool('act-a', 'Edit', 'e1'))
  await send(tool('act-a', 'Read', 'r1', 'a1'))
  await send(tool('act-a', 'Bash', 'b1', 'a2'))
  await send(tool('act-a', 'mcp__github__create_issue', 'm1', 'a3'))
  // Session B: main greps, b1 writes, b2 runs Bash and asks for permission.
  await send(ev('SessionStart', 'act-b'))
  for (const a of ['b1', 'b2']) {
    await send(ev('SubagentStart', 'act-b', { agent_id: a, agent_type: 'helper' }))
  }
  await send(tool('act-b', 'Grep', 'g1'))
  await send(tool('act-b', 'Write', 'w1', 'b1'))
  await send(tool('act-b', 'Bash', 'b2', 'b2'))
  await send(
    ev('Notification', 'act-b', {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
      agent_id: 'b2'
    })
  )
  // Session C: nothing running (idle), then a permission prompt with no tool open → main.
  await send(ev('SessionStart', 'act-c'))
  await send(ev('UserPromptSubmit', 'act-c', { prompt: 'secret prompt' }))

  await expect(canvas(window)).toHaveAttribute('data-characters', '8')
  await expectChars(window, {
    'act-a/main': { action: 'type', anim: 'type', raisedHand: false, screenOn: true },
    'act-a/a1': { action: 'read', anim: 'read', raisedHand: false, screenOn: true },
    'act-a/a2': { action: 'rack', anim: 'work', raisedHand: false, screenOn: false },
    'act-a/a3': { action: 'work', anim: 'work', raisedHand: false, screenOn: true },
    'act-b/main': { action: 'read', anim: 'read', raisedHand: false },
    'act-b/b1': { action: 'type', anim: 'type', raisedHand: false },
    'act-b/b2': { action: 'rack', anim: 'raise', raisedHand: true },
    'act-c/main': { action: 'idle', anim: 'idle', raisedHand: false, screenOn: false }
  })

  await send(ev('Notification', 'act-c', { notification_type: 'permission_prompt' }))
  await expectChars(window, { 'act-c/main': { anim: 'raise', raisedHand: true } })
  await waitSettled(window)
  // The shell users stand at rack spots, facing the rack.
  for (const key of ['act-a/a2', 'act-b/b2']) {
    const c = await character(window, key)
    expect(c.state, key).toBe('atPlace')
    expect(c.pose, key).toBe('standUp')
    const at = PLACES.find((p) => p.tile.x * TILE === c.x && p.tile.y * TILE === c.y)
    expect(at?.kind, key).toBe('RACK')
  }

  // The canvas shows exactly the engine's frames for each character's animation.
  await expect
    .poll(async () => {
      const summary = await scene(window)
      const pixels = await worldPixels(window)
      return summary.characters
        .filter((c) => drawnFrame(pixels, c, c.anim as CharacterAnim) < 0)
        .map((c) => `${c.key}:${c.anim}`)
    })
    .toEqual([])
  // Both frames of the typing / raise animations are drawn over time.
  const seen = { type: new Set<number>(), raise: new Set<number>() }
  for (let i = 0; i < 40 && (seen.type.size < 2 || seen.raise.size < 2); i++) {
    const pixels = await worldPixels(window)
    seen.type.add(drawnFrame(pixels, await character(window, 'act-a/main'), 'type'))
    seen.raise.add(drawnFrame(pixels, await character(window, 'act-b/b2'), 'raise'))
    await window.waitForTimeout(60)
  }
  expect([...seen.type].filter((f) => f >= 0).sort()).toEqual([0, 1])
  expect([...seen.raise].filter((f) => f >= 0).sort()).toEqual([0, 1])

  // The raised hand is up above the head: skin of the session's palette there.
  const pixels = await worldPixels(window)
  for (const key of ['act-b/b2', 'act-c/main']) {
    const c = await character(window, key)
    const pose = c.pose as Pose
    const hand = hex(pixels, c.x + POSE_OFFSET[pose].x + 13, c.y + POSE_OFFSET[pose].y + 2)
    expect(hand, key).toBe(PALETTES[c.palette].skin)
  }
  // PCs: on for seats running a tool, off for the idle one.
  const glow = PALETTE['c']
  for (const key of ['act-a/main', 'act-a/a1', 'act-a/a3']) {
    const [x, y] = screenProbe(await character(window, key))
    expect(hex(pixels, x, y), key).toBe(glow)
  }
  // Away at the rack: that PC is off.
  const [ax, ay] = screenProbe(await character(window, 'act-a/a2'))
  expect(hex(pixels, ax, ay)).not.toBe(glow)
  const [ix, iy] = screenProbe(await character(window, 'act-c/main'))
  expect(hex(pixels, ix, iy)).not.toBe(glow)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await canvas(window).screenshot({ path: join(EVIDENCE_DIR, 'US-003-actions.png') })

  // Clearing: UserPromptSubmit (act-b) and Stop (act-c) end the waits; hands go down and the
  // characters return to their actions.
  await send(ev('UserPromptSubmit', 'act-b', { prompt: 'go on' }))
  await send(ev('Stop', 'act-c'))
  await expectChars(window, {
    'act-b/b2': { anim: 'work', raisedHand: false },
    'act-c/main': { anim: 'idle', raisedHand: false }
  })
  // A finished tool returns the agent to idle (PostToolUse).
  await send(ev('PostToolUse', 'act-a', { tool_name: 'Edit', tool_use_id: 'e1' }))
  await expectChars(window, { 'act-a/main': { action: 'idle', anim: 'idle', screenOn: false } })
  expect(errors).toEqual([])
})

test('AC3: a permission prompt without agent_id raises only the subagent with the open call, not the spawner', async () => {
  const window = await start()
  await send(ev('SessionStart', 'spawn'))
  // The lead spawns a subagent (open Task call); the subagent runs Bash and hits a prompt.
  await send(tool('spawn', 'Task', 't1'))
  await send(ev('SubagentStart', 'spawn', { agent_id: 's1', agent_type: 'helper' }))
  await send(tool('spawn', 'Bash', 'sb1', 's1'))
  await send(ev('Notification', 'spawn', { notification_type: 'permission_prompt' }))
  await expectChars(window, {
    'spawn/main': { action: 'work', anim: 'work', raisedHand: false },
    'spawn/s1': { action: 'rack', anim: 'raise', raisedHand: true }
  })
  // The prompt ends with the call (PostToolUse) → hand down.
  await send(ev('PostToolUse', 'spawn', { tool_name: 'Bash', tool_use_id: 'sb1', agent_id: 's1' }))
  await expectChars(window, {
    'spawn/s1': { action: 'idle', anim: 'idle', raisedHand: false },
    'spawn/main': { anim: 'work', raisedHand: false }
  })
  // Unknown tool on the lead: generic working, no crash (AC4).
  await send(tool('spawn', 'TotallyNewTool', 'n1'))
  await expectChars(window, { 'spawn/main': { action: 'work', anim: 'work' } })
  expect(errors).toEqual([])
})
