// office-renderer US-003 — independent QA E2E (qa-engineer). Built app, isolated userData, real
// hook events over the Unix socket (curl) and TCP:
// - the real-session fixtures (tests/fixtures/sequences/real-*) replayed into one app: who acts out
//   what and whose hand is up at every checkpoint;
// - an orphaned wait (prompt names an already finished subagent that then expires) → main raises;
// - a full office with mixed tools and raised hands: every world pixel equals an independent
//   reference (room + lit screens + action frames + monitors/backrests, lit north backs);
// - QA US-002 m6: below each north monitor's top edge only furniture is drawn (no legs/feet);
// - standing overflow spots act out type/read/raise, on the white-shirt palette;
// - empty / missing tool names stay idle; unknown tools work; the scene summary never carries
//   tool names, targets or prompts.
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  characterColours,
  darken,
  renderCharacter,
  type CharacterAnim,
  type Pose
} from '../src/renderer/engine/characters'
import { CLUSTERS, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../src/renderer/engine/layout'
import { PALETTES, paletteIndexFor } from '../src/renderer/engine/palette'
import { blit, paintFloorOnly, paintRoom, type PixelBuffer } from '../src/renderer/engine/room'
import { clusterTintRect, markerPosition, paintClusterTint } from '../src/renderer/engine/cues'
import { FOREGROUND_PROPS, type SceneSummary } from '../src/renderer/engine/scene'
import { MARKER_FRAMES, PC_BACK, PC_BACK_ON, PC_FRONT_ON } from '../src/renderer/engine/sprites'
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
import { applyGlow, glowTolerance } from './glowReference'

/** Shoe colour of every palette (characters.ts key 'b'). */
const SHOES = characterColours(PALETTES[0])['b']

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const SEQUENCES = join(projectRoot, 'tests', 'fixtures', 'sequences')

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(): Promise<Page> {
  errors.length = 0
  // Ambient life off (US-003 breaks, US-006 typing sparks): the pixel references below cover
  // the characters' action frames, not the ambient effects (office-life-effects.spec).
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
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  return window
}

let viaSocket = false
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

const ev = (
  name: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  ...extra
})

const tool = (
  sessionId: string,
  name: string,
  id: string,
  agentId?: string
): Record<string, unknown> =>
  ev('PreToolUse', sessionId, {
    tool_name: name,
    tool_use_id: id,
    tool_input: { file_path: `/Users/dev/secret-dir/${id}.ts`, command: 'echo TOPSECRET' },
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })

function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(
    () =>
      (
        document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
          pixelOfficeScene: SceneSummary
        }
      ).pixelOfficeScene
  )
}

type Char = SceneSummary['characters'][number]

/** `sessionId/agentId → anim[!]` for the given sessions ('!' = hand raised). */
async function views(window: Page, sessions: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const c of (await scene(window)).characters) {
    if (sessions.includes(c.sessionId)) out[c.key] = `${c.anim}${c.raisedHand ? '!' : ''}`
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
}

/** World pixels (r,g,b,a) of the world canvas, sampled at pixel centres. */
async function worldPixels(window: Page): Promise<number[]> {
  return window.evaluate(
    ({ w, h }) => {
      const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
      const s = Number(el.dataset['scale'])
      const data = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data
      const out: number[] = new Array(w * h * 4)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const src = ((y * s + (s >> 1)) * el.width + (x * s + (s >> 1))) * 4
          const dst = (y * w + x) * 4
          for (let k = 0; k < 4; k++) out[dst + k] = data[src + k]
        }
      }
      return out
    },
    { w: WORLD_WIDTH, h: WORLD_HEIGHT }
  )
}

function seatOf(c: Char): { kind: string; index: number } {
  const [kind, index] = c.seat.split(':')
  return { kind, index: Number(index) }
}

/**
 * glanceability US-001: the floor of a waiting session's cluster is tinted (under everything
 * that moves); each blocked character carries the approval marker (over everything).
 */
function applyTint(out: PixelBuffer, summary: SceneSummary): void {
  const floor = paintFloorOnly()
  const tinted = new Set(
    summary.characters.filter((c) => c.attention === 'waiting').map((c) => c.cluster)
  )
  for (const cluster of tinted) {
    const rect = clusterTintRect(cluster)!
    const layer = paintClusterTint(out, floor, rect)
    for (let y = 0; y < rect.h; y++) {
      for (let x = 0; x < rect.w; x++) {
        const o = (y * rect.w + x) * 4
        if (layer.data[o + 3] === 0) continue
        out.data.set(layer.data.subarray(o, o + 4), ((rect.y + y) * WORLD_WIDTH + rect.x + x) * 4)
      }
    }
  }
}

/**
 * Independent reference of the world with every character on `frame`: room, lit screens of
 * active south seats, characters (their action frames), then every monitor back / backrest on top
 * (lit backs for active north seats).
 */
function reference(summary: SceneSummary, frame: number, markerFrame = 0): PixelBuffer {
  const out = paintRoom()
  applyTint(out, summary)
  // office-life US-006: the glow of each PC that is on, under the screens and characters.
  applyGlow(out, summary)
  const litNorth = new Set<string>()
  for (const c of summary.characters) {
    const s = seatOf(c)
    if (!c.screenOn || s.kind !== 'seat') continue
    const seat = CLUSTERS[c.cluster].seats[s.index]
    if (seat.facing === 'up') blit(out, PC_FRONT_ON, seat.tile.x * TILE, seat.desk.y * TILE - 10)
    else litNorth.add(`${seat.tile.x * TILE},${seat.desk.y * TILE - 3}`)
  }
  for (const c of summary.characters) {
    const pose = c.pose as Pose
    const img = renderCharacter(PALETTES[c.palette], pose, frame, c.anim as CharacterAnim)
    const ox = c.x + POSE_OFFSET[pose].x
    const oy = c.y + POSE_OFFSET[pose].y
    for (let y = 0; y < CHARACTER_HEIGHT; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const wx = ox + x
        const wy = oy + y
        if (wx < 0 || wy < 0 || wx >= WORLD_WIDTH || wy >= WORLD_HEIGHT) continue
        out.data.set(img.data.subarray(s, s + 4), (wy * WORLD_WIDTH + wx) * 4)
      }
    }
  }
  for (const prop of FOREGROUND_PROPS) {
    const lit = prop.sprite === PC_BACK && litNorth.has(`${prop.x},${prop.y}`)
    blit(out, lit ? PC_BACK_ON : prop.sprite, prop.x, prop.y)
  }
  for (const c of summary.characters) {
    if (c.attention !== 'waiting') continue
    const at = markerPosition({ x: c.x, y: c.y, pose: c.pose as Pose }, markerFrame)
    blit(out, MARKER_FRAMES[markerFrame === 1 ? 1 : 0], at.x, at.y)
  }
  return out
}

/** Every reference the canvas may match: character frames 0 / 1 × marker pulse frames 0 / 1. */
function references(summary: SceneSummary): PixelBuffer[] {
  return [0, 1].flatMap((frame) => [0, 1].map((m) => reference(summary, frame, m)))
}

function mismatches(
  pixels: number[],
  refs: PixelBuffer[],
  region?: (x: number, y: number) => boolean
): string[] {
  const bad: string[] = []
  for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i++) {
    const x = i % WORLD_WIDTH
    const y = Math.floor(i / WORLD_WIDTH)
    if (region && !region(x, y)) continue
    const o = i * 4
    const ok = refs.some((r) => {
      const t = glowTolerance(r, i)
      return [0, 1, 2].every((k) => Math.abs(r.data[o + k] - pixels[o + k]) <= t)
    })
    if (!ok) bad.push(`${x},${y}`)
  }
  return bad
}

// ---------------------------------------------------------------------------------------------

type Step = { at: number; event: Record<string, unknown> } | { tick: true } | { checkpoint: string }

function steps(name: string): Step[] {
  return (JSON.parse(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8')) as { steps: Step[] })
    .steps
}

test('QA real sessions: fixtures replayed into the app act out tools and raise exactly the scoped hands', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const PAR = '3c9e1f52-7a4b-4d8e-b0c6-2f5a9d1e8b73'
  const APP = '7b5e2d90-1c4f-4a63-9e8d-6f0a3b7c2d15'
  const DEN = 'e2a7c4b1-9d3f-4e60-8b5a-1f7d0c6e9a42'
  const DTP = '5f8b0e3a-2c6d-4b71-a9e4-0d3c7f1b8e26'
  const A1 = `${PAR}/a4d2c7e9b1f30586`
  const A2 = `${PAR}/a91f6b03c5e8d274`
  const expected: Record<string, Record<string, Record<string, string>>> = {
    'real-parallel-subagents': {
      'agents-started': { [A1]: 'idle', [A2]: 'idle', [`${PAR}/main`]: 'work' },
      'subagent-reading': { [A1]: 'read', [A2]: 'idle', [`${PAR}/main`]: 'work' },
      'main-parallel': { [A1]: 'idle', [A2]: 'idle', [`${PAR}/main`]: 'read' },
      'math-agent-stopped': { [A1]: 'idle', [A2]: 'read', [`${PAR}/main`]: 'work' },
      'all-agents-returned': { [A1]: 'idle', [A2]: 'idle', [`${PAR}/main`]: 'idle' },
      ended: {}
    },
    'real-approval-approved': {
      'bash-started': { [`${APP}/main`]: 'work' },
      'waiting-approval': { [`${APP}/main`]: 'raise!' },
      approved: { [`${APP}/main`]: 'idle' },
      'internal-agent-stopped': { [`${APP}/main`]: 'idle' }
    },
    'real-approval-denied': {
      'waiting-approval': { [`${DEN}/main`]: 'raise!' },
      'denied-still-waiting': { [`${DEN}/main`]: 'raise!' },
      ended: {}
    },
    'real-approval-denied-then-prompt': {
      'waiting-approval': { [`${DTP}/main`]: 'raise!' },
      'denied-still-waiting': { [`${DTP}/main`]: 'raise!' },
      // glanceability US-002 (m11): the new prompt ends the denied Bash call.
      prompted: { [`${DTP}/main`]: 'idle' },
      stopped: { [`${DTP}/main`]: 'idle' }
    }
  }
  const sessionOf: Record<string, string> = {
    'real-parallel-subagents': PAR,
    'real-approval-approved': APP,
    'real-approval-denied': DEN,
    'real-approval-denied-then-prompt': DTP
  }
  for (const [name, checkpoints] of Object.entries(expected)) {
    for (const step of steps(name)) {
      if ('event' in step) await send(step.event)
      else if ('checkpoint' in step && checkpoints[step.checkpoint]) {
        await expect
          .poll(() => views(window, [sessionOf[name]]), { message: `${name} @ ${step.checkpoint}` })
          .toEqual(checkpoints[step.checkpoint])
      }
    }
  }
  // Nothing about the real prompts / paths leaks into the scene summary.
  const json = JSON.stringify(await scene(window))
  for (const secret of ['SECRET', 'Glob', 'Read', 'Bash', 'Agent', 'math.ts', '/Users/dev']) {
    expect(json).not.toContain(secret)
  }
  expect(errors).toEqual([])
})

test('QA orphaned wait: the prompt names a finished subagent; when it expires the main agent raises', async () => {
  test.setTimeout(60_000)
  const window = await start()
  const S = 'orphan-1'
  await send(ev('UserPromptSubmit', S))
  await send(tool(S, 'Task', 'task'))
  await send(ev('SubagentStart', S, { agent_id: 'B', agent_type: 'Explore' }))
  await send(ev('SubagentStart', S, { agent_id: 'F', agent_type: 'Plan' }))
  await send(ev('SubagentStop', S, { agent_id: 'F', agent_type: 'Plan' }))
  await send(ev('Notification', S, { notification_type: 'permission_prompt', agent_id: 'F' }))
  await expect
    .poll(() => views(window, [S]))
    .toEqual({ [`${S}/B`]: 'idle', [`${S}/F`]: 'raise!', [`${S}/main`]: 'work' })
  // F leaves after the store's done grace (5 s): the wait moves to the lead (spawner open).
  await expect
    .poll(() => views(window, [S]), { timeout: 15_000 })
    .toEqual({ [`${S}/B`]: 'idle', [`${S}/main`]: 'raise!' })
  await send(tool(S, 'Read', 'r1', 'B'))
  await expect
    .poll(() => views(window, [S]))
    .toEqual({ [`${S}/B`]: 'read', [`${S}/main`]: 'raise!' })
  await send(ev('Stop', S))
  await expect.poll(() => views(window, [S])).toEqual({ [`${S}/B`]: 'read', [`${S}/main`]: 'idle' })
  expect(errors).toEqual([])
})

test('QA layering + m6: a full office with mixed actions and raised hands equals an independent reference', async () => {
  test.setTimeout(90_000)
  const window = await start()
  // US-004: shell / web tools send characters to the rack / bookshelf (covered by
  // e2e/walking.spec.ts); this layering check is about the desks, so only desk tools here.
  const tools = ['Edit', 'Read', 'Glob', 'mcp__srv__do', undefined, 'Write']
  for (let s = 0; s < 8; s++) {
    const id = `mix-${s}`
    await send(ev('SessionStart', id))
    for (let a = 1; a <= 5; a++) {
      await send(ev('SubagentStart', id, { agent_id: `${id}-a${a}`, agent_type: 'helper' }))
    }
    for (let a = 0; a <= 5; a++) {
      const name = tools[(s + a) % tools.length]
      if (name) await send(tool(id, name, `${id}-t${a}`, a === 0 ? undefined : `${id}-a${a}`))
    }
    if (s % 3 === 0) {
      await send(
        ev('Notification', id, { notification_type: 'permission_prompt', agent_id: `${id}-a2` })
      )
    }
    if (s === 7) await send(ev('Notification', id, { notification_type: 'permission_prompt' }))
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '48')
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.raisedHand).length)
    .toBeGreaterThanOrEqual(3 + 4)
  await waitSettled(window) // US-004: everyone walks in from the door first
  const summary = await scene(window)
  const anims = new Set(summary.characters.map((c) => `${c.pose}:${c.anim}`))
  for (const pose of ['sitDown', 'sitUp']) {
    for (const anim of ['idle', 'type', 'read', 'work', 'raise']) {
      expect(anims, `${pose}:${anim} present`).toContain(`${pose}:${anim}`)
    }
  }
  const pixels = await worldPixels(window)
  const refs = references(summary)
  const bad = mismatches(pixels, refs)
  expect(bad.slice(0, 20), `${bad.length} mismatching world pixels`).toEqual([])

  // m6: from each north monitor's top edge down through the desk, only furniture: the canvas equals
  // the room (with the lit back where on) — no legs, feet or body pixels in front of the monitor.
  const room = paintRoom()
  applyTint(room, summary)
  applyGlow(room, summary)
  // The lit south screens are drawn over their glow (US-006), as in `reference`.
  for (const c of summary.characters) {
    const s = seatOf(c)
    if (!c.screenOn || s.kind !== 'seat') continue
    const seat = CLUSTERS[c.cluster].seats[s.index]
    if (seat.facing === 'up') blit(room, PC_FRONT_ON, seat.tile.x * TILE, seat.desk.y * TILE - 10)
  }
  for (const prop of FOREGROUND_PROPS) {
    if (prop.sprite !== PC_BACK) continue
    const c = summary.characters.find((ch) => {
      const s = seatOf(ch)
      if (s.kind !== 'seat') return false
      const seat = CLUSTERS[ch.cluster].seats[s.index]
      return (
        seat.facing === 'down' && seat.tile.x * TILE === prop.x && seat.desk.y * TILE - 3 === prop.y
      )
    })
    if (!c) continue
    blit(room, c.screenOn ? PC_BACK_ON : PC_BACK, prop.x, prop.y)
  }
  let northChecked = 0
  for (const c of summary.characters) {
    const s = seatOf(c)
    if (s.kind !== 'seat') continue
    const seat = CLUSTERS[c.cluster].seats[s.index]
    if (seat.facing !== 'down') continue
    northChecked++
    // The monitor back's first opaque row (the sprite has transparent rows on top).
    const top = seat.desk.y * TILE - 3 + PC_BACK.rows.findIndex((r) => r.includes('k'))
    const x0 = seat.tile.x * TILE
    const below = mismatches(
      pixels,
      [room],
      (x, y) => x >= x0 && x < x0 + 16 && y >= top && y < seat.desk.y * TILE - 3 + 14
    )
    expect(below.slice(0, 10), `${c.key} (${c.anim}) pixels over the monitor`).toEqual([])
    // No legs above the monitor: the session's pants colours appear on one row only (the waist,
    // right above the monitor's top edge), and no shoe pixels at all.
    const pants = new Set([PALETTES[c.palette].pants, darken(PALETTES[c.palette].pants)])
    const pantsRows = new Set<number>()
    for (let y = top - 24; y < top; y++) {
      for (let x = x0; x < x0 + 16; x++) {
        const o = (y * WORLD_WIDTH + x) * 4
        const hex = `#${[0, 1, 2].map((k) => pixels[o + k].toString(16).padStart(2, '0')).join('')}`
        if (pants.has(hex)) pantsRows.add(y)
        expect(hex, `${c.key} shoe pixel at ${x},${y}`).not.toBe(SHOES)
      }
    }
    expect([...pantsRows], `${c.key} (${c.anim}) pants rows`).toEqual([top - 1])
    // ...and the character is visible right above it (head and torso are drawn).
    const above = mismatches(
      pixels,
      [room],
      (x, y) => x >= x0 && x < x0 + 16 && y >= top - 18 && y < top
    )
    expect(above.length, `${c.key} drawn above the monitor`).toBeGreaterThan(40)
  }
  expect(northChecked).toBe(16)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await canvas(window).screenshot({ path: join(EVIDENCE_DIR, 'US-003-qa-full-office.png') })
  expect(errors).toEqual([])
})

test('QA overflow spots: standing subagents type / read / raise; white-shirt palette; summary has no tool names', async () => {
  test.setTimeout(60_000)
  const window = await start()
  // A session whose preferred palette is the white shirt (index 8); alone, it gets it.
  let S = ''
  for (let i = 0; !S; i++) if (paletteIndexFor(`white-${i}`) === 8) S = `white-${i}`
  await send(ev('SessionStart', S))
  for (let a = 1; a <= 5; a++) {
    await send(ev('SubagentStart', S, { agent_id: `w${a}`, agent_type: 'helper' }))
  }
  await send(tool(S, 'NotebookEdit', 'n0'))
  await send(tool(S, 'mcp__SECRETSRV__leak', 'm1', 'w1'))
  await send(tool(S, 'Glob', 'g2', 'w2'))
  await send(tool(S, 'MultiEdit', 'e4', 'w4'))
  await send(tool(S, 'LS', 'l5', 'w5'))
  // Empty and missing tool names: no activity, stay idle (w3).
  await send(ev('PreToolUse', S, { tool_name: '', tool_use_id: 'x1', agent_id: 'w3' }))
  await send(ev('PreToolUse', S, { tool_use_id: 'x2', agent_id: 'w3' }))
  await expect
    .poll(() => views(window, [S]))
    .toEqual({
      [`${S}/main`]: 'type',
      [`${S}/w1`]: 'work',
      [`${S}/w2`]: 'read',
      [`${S}/w3`]: 'idle',
      [`${S}/w4`]: 'type',
      [`${S}/w5`]: 'read'
    })
  let summary = await scene(window)
  expect(new Set(summary.characters.map((c) => c.palette))).toEqual(new Set([8]))
  const standing = summary.characters.filter((c) => c.pose === 'standDown').map((c) => c.agentId)
  expect(standing.sort()).toEqual(['w4', 'w5'])
  // Overflow spots have no PC: nothing to switch on.
  for (const c of summary.characters) {
    if (c.pose === 'standDown') expect(c.screenOn, c.key).toBe(false)
  }
  const check = async (): Promise<string[]> => {
    const sum = await scene(window)
    const px = await worldPixels(window)
    return mismatches(px, references(sum))
  }
  await expect.poll(async () => (await check()).slice(0, 10)).toEqual([])

  // Prompt for the standing w5 → only w5 raises (white sleeve + skin hand up).
  await send(tool(S, 'Bash', 'b5', 'w5'))
  await send(ev('Notification', S, { notification_type: 'permission_prompt', agent_id: 'w5' }))
  await expect.poll(async () => (await views(window, [S]))[`${S}/w5`]).toBe('raise!')
  summary = await scene(window)
  expect(summary.characters.filter((c) => c.raisedHand).map((c) => c.agentId)).toEqual(['w5'])
  await expect.poll(async () => (await check()).slice(0, 10)).toEqual([])
  const w5 = summary.characters.find((c) => c.agentId === 'w5')!
  const px = await worldPixels(window)
  const at = (x: number, y: number): string => {
    const o = (y * WORLD_WIDTH + x) * 4
    return `#${[0, 1, 2].map((k) => px[o + k].toString(16).padStart(2, '0')).join('')}`
  }
  expect(at(w5.x + 13, w5.y + POSE_OFFSET.standDown.y + 2)).toBe(PALETTES[8].skin)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const box = await canvas(window).boundingBox()
  const scale = box!.width / WORLD_WIDTH
  const cluster = CLUSTERS[summary.characters[0].cluster].rect
  await window.screenshot({
    path: join(EVIDENCE_DIR, 'US-003-qa-overflow-white.png'),
    clip: {
      x: box!.x + (cluster.x - 2) * TILE * scale,
      y: box!.y + (cluster.y - 1) * TILE * scale,
      width: (cluster.w + 4) * TILE * scale,
      height: (cluster.h + 2) * TILE * scale
    }
  })

  const json = JSON.stringify(await scene(window))
  for (const secret of [
    'SECRETSRV',
    'mcp__',
    'NotebookEdit',
    'Glob',
    'Bash',
    'secret-dir',
    'TOPSECRET',
    '.ts'
  ]) {
    expect(json).not.toContain(secret)
  }
  expect(errors).toEqual([])
})
