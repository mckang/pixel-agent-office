// office-renderer US-004: characters walk. Real hook events go over the Unix socket (curl, like
// the hooks) and TCP into the built app (isolated userData); positions are sampled from the scene
// summary on every animation frame and the canvas is compared with the engine's own walk frames.
// - AC1: a new agent enters at the door and walks a grid path to its seat; a session that ends
//   walks out of the door and disappears.
// - AC2: Bash → the server rack, WebFetch → the bookshelf, back to the seat after PostToolUse.
// - AC3: rapid tool churn never teleports (except the 3 s churn snap, to the seat) or sticks.
// - AC4: several characters at the rack stand on distinct spots.
// Screenshot: .10x/evidence/office-renderer/US-004-walking.png (mid-walk + at rack and shelf).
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
import { CLUSTERS, DOOR_TILE, PLACES, TILE, isWalkable } from '../src/renderer/engine/layout'
import { PALETTES } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { WALK_SPEED_TILES } from '../src/renderer/engine/sim'
import {
  curlSocketPost,
  launchApp,
  listeningStatus,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const SPEED_PX_PER_MS = (WALK_SPEED_TILES * TILE) / 1000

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
  launched = await launchApp()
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

const pre = (s: string, tool: string, id: string, agentId?: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'echo hi', url: 'https://example.invalid/' },
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })
const post = (s: string, tool: string, id: string, agentId?: string): Record<string, unknown> =>
  ev('PostToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })

type Char = SceneSummary['characters'][number]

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

async function character(window: Page, key: string): Promise<Char | undefined> {
  return (await scene(window)).characters.find((c) => c.key === key)
}

interface Sample {
  t: number
  chars: { key: string; x: number; y: number; state: string }[]
}

/** Starts recording every character's position on every animation frame in the page. */
async function startSampling(window: Page): Promise<void> {
  await window.evaluate(() => {
    const w = window as unknown as { __samples: unknown[]; __sampling: boolean }
    w.__samples = []
    w.__sampling = true
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const tick = (): void => {
      const s = el.pixelOfficeScene
      w.__samples.push({
        t: performance.now(),
        chars: s.characters.map((c) => ({ key: c.key, x: c.x, y: c.y, state: c.state }))
      })
      if (w.__sampling) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

async function stopSampling(window: Page): Promise<Sample[]> {
  return window.evaluate(() => {
    const w = window as unknown as { __samples: Sample[]; __sampling: boolean }
    w.__sampling = false
    return w.__samples
  })
}

/** The track of one character: its positions over the samples it appears in. */
function trackOf(
  samples: Sample[],
  key: string
): { t: number; x: number; y: number; state: string }[] {
  return samples.flatMap((s) => {
    const c = s.chars.find((ch) => ch.key === key)
    return c ? [{ t: s.t, x: c.x, y: c.y, state: c.state }] : []
  })
}

/**
 * Moves faster than walking between two samples. The loop runs at most 5 steps per frame, so a
 * late frame never moves more than ~5 steps; the allowance covers rounding and timer jitter.
 */
function jumps(
  track: { t: number; x: number; y: number }[]
): { from: { x: number; y: number }; to: { x: number; y: number }; d: number }[] {
  const out = []
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1]
    const b = track[i]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    const allowed = SPEED_PX_PER_MS * Math.min(b.t - a.t, 100) + 3
    if (d > allowed) out.push({ from: a, to: b, d })
  }
  return out
}

/** World pixels (r,g,b) of the world canvas plus the scene, read in one go (same frame). */
async function frameAndScene(
  window: Page
): Promise<{ pixels: { w: number; data: number[] }; summary: SceneSummary }> {
  return window.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
      pixelOfficeScene: SceneSummary
    }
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
    return { pixels: { w, data }, summary: el.pixelOfficeScene }
  })
}

/** Which frame of `anim` the canvas shows for `c` (all opaque pixels match), or -1. */
function drawnFrame(pixels: { w: number; data: number[] }, c: Char, frames: number): number {
  const pose = c.pose as Pose
  const flip = c.pose === 'standSide' && c.facing === 'left'
  for (let frame = 0; frame < frames; frame++) {
    const img = renderCharacter(PALETTES[c.palette], pose, frame, c.anim as CharacterAnim, flip)
    let ok = true
    for (let y = 0; y < CHARACTER_HEIGHT && ok; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const wy = c.y + POSE_OFFSET[pose].y + y
        const wx = c.x + POSE_OFFSET[pose].x + x
        const o = (wy * pixels.w + wx) * 3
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

/**
 * Captures, on consecutive animation frames, the 16 × 24 world pixels under a character while it
 * walks in the lower part of the room (rows ≥ 12: no furniture drawn over it there).
 */
async function captureWalk(window: Page, key: string): Promise<{ c: Char; region: number[] }[]> {
  return window.evaluate(
    async ({ key, offsets, w, h, minY }) => {
      const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
        pixelOfficeScene: SceneSummary
      }
      const ctx = el.getContext('2d')!
      const out: { c: Char; region: number[] }[] = []
      for (let i = 0; i < 240 && out.length < 40; i++) {
        await new Promise((r) => requestAnimationFrame(r))
        const c = el.pixelOfficeScene.characters.find((ch) => ch.key === key)
        if (!c) continue
        if (out.length > 0 && (c.state !== 'entering' || c.y < minY)) break
        if (c.state !== 'entering' || c.y < minY) continue
        const s = Number(el.dataset['scale'])
        const ox = c.x + offsets[c.pose as Pose].x
        const oy = c.y + offsets[c.pose as Pose].y
        const data = ctx.getImageData(0, 0, el.width, el.height).data
        const region: number[] = []
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i4 = (((oy + y) * s + (s >> 1)) * el.width + ((ox + x) * s + (s >> 1))) * 4
            region.push(data[i4], data[i4 + 1], data[i4 + 2])
          }
        }
        out.push({ c, region })
      }
      return out
    },
    { key, offsets: POSE_OFFSET, w: CHARACTER_WIDTH, h: CHARACTER_HEIGHT, minY: 12 * TILE }
  )
}

/** Which walk frame (0-3) the captured region shows (every opaque pixel matches), or -1. */
function regionFrame(region: number[], c: Char): number {
  const pose = c.pose as Pose
  const flip = c.pose === 'standSide' && c.facing === 'left'
  for (let frame = 0; frame < 4; frame++) {
    const img = renderCharacter(PALETTES[c.palette], pose, frame, c.anim as CharacterAnim, flip)
    let ok = true
    for (let i = 0; i < CHARACTER_WIDTH * CHARACTER_HEIGHT && ok; i++) {
      if (img.data[i * 4 + 3] === 0) continue
      for (let k = 0; k < 3; k++) if (region[i * 3 + k] !== img.data[i * 4 + k]) ok = false
    }
    if (ok) return frame
  }
  return -1
}

const seatPx = (cluster: number, index: number): { x: number; y: number } => {
  const t = CLUSTERS[cluster].seats[index].tile
  return { x: t.x * TILE, y: t.y * TILE }
}

const placeAt = (c: { x: number; y: number }): string | undefined =>
  PLACES.find((p) => p.tile.x * TILE === c.x && p.tile.y * TILE === c.y)?.kind

test('AC1: a new agent walks in from the door along a grid path, drawn with walk frames, and sits down', async () => {
  const window = await start()
  await startSampling(window)
  await send(ev('SessionStart', 'walk-in'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  // Mid-walk: the canvas shows the engine's walk frame at the character's position (captured
  // on consecutive animation frames in the page while it walks up the lower aisle).
  const captured = await captureWalk(window, 'walk-in/main')
  expect(captured.length).toBeGreaterThan(10)
  const seenFrames = new Set<number>()
  for (const { c, region } of captured) {
    expect(c.anim).toBe('walk')
    const f = regionFrame(region, c)
    expect(f, `${c.pose} ${c.facing} @${c.x},${c.y}`).toBeGreaterThanOrEqual(0)
    seenFrames.add(f)
  }
  expect(seenFrames.size).toBeGreaterThanOrEqual(2)
  await waitSettled(window)
  const samples = await stopSampling(window)
  const track = trackOf(samples, 'walk-in/main')
  // Starts at the door, moves over many frames, ends in seat 0 of cluster 0.
  expect(track[0]).toMatchObject({
    x: DOOR_TILE.x * TILE,
    y: DOOR_TILE.y * TILE,
    state: 'entering'
  })
  const end = track.at(-1)!
  expect(end).toMatchObject({ ...seatPx(0, 0), state: 'seated' })
  expect(new Set(track.map((p) => `${p.x},${p.y}`)).size).toBeGreaterThan(100)
  expect(jumps(track)).toEqual([])
  // Grid path: every position lies on a walkable tile row or column (never through furniture).
  for (const p of track) {
    const xs = [Math.floor(p.x / TILE), Math.ceil(p.x / TILE)]
    const ys = [Math.floor(p.y / TILE), Math.ceil(p.y / TILE)]
    for (const x of xs) for (const y of ys) expect(isWalkable(x, y), `${p.x},${p.y}`).toBe(true)
    expect(p.x % TILE === 0 || p.y % TILE === 0).toBe(true)
  }
  const c = (await character(window, 'walk-in/main'))!
  expect([c.pose, c.anim]).toEqual(['sitDown', 'idle'])
  expect(errors).toEqual([])
})

test('AC2/AC4: Bash → server rack, WebFetch → bookshelf (distinct spots), back after PostToolUse; screenshot', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const S = 'places'
  await send(ev('SessionStart', S))
  for (const a of ['a1', 'a2', 'a3', 'a4', 'a5']) {
    await send(ev('SubagentStart', S, { agent_id: a, agent_type: 'helper' }))
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '6')
  await waitSettled(window)
  // Four shells and a web fetch.
  await send(pre(S, 'Bash', 'b0'))
  for (const a of ['a1', 'a2', 'a3']) await send(pre(S, 'Bash', `b-${a}`, a))
  await send(pre(S, 'WebFetch', 'w4', 'a4'))
  await send(pre(S, 'WebSearch', 'w5', 'a5'))
  await expect
    .poll(
      async () =>
        (await scene(window)).characters.filter((c) => c.state === 'walkingToPlace').length
    )
    .toBeGreaterThan(0)
  await waitSettled(window)
  let summary = await scene(window)
  const at = (key: string): Char => summary.characters.find((c) => c.key === key)!
  const rack = ['main', 'a1', 'a2', 'a3'].map((a) => at(`${S}/${a}`))
  for (const c of rack) {
    expect([c.state, c.pose, c.facing, c.anim, c.screenOn], c.key).toEqual([
      'atPlace',
      'standUp',
      'up',
      'work',
      false
    ])
    expect(placeAt(c), c.key).toBe('RACK')
  }
  // AC4: distinct standing spots.
  expect(new Set(rack.map((c) => `${c.x},${c.y}`)).size).toBe(4)
  for (const key of [`${S}/a4`, `${S}/a5`]) {
    expect([at(key).state, at(key).anim]).toEqual(['atPlace', 'read'])
    expect(placeAt(at(key))).toBe('BOOKSHELF')
  }
  expect(new Set([at(`${S}/a4`), at(`${S}/a5`)].map((c) => `${c.x},${c.y}`)).size).toBe(2)
  // The canvas shows the engine's standing frames there.
  await expect
    .poll(async () => {
      const { pixels, summary: s } = await frameAndScene(window)
      return s.characters.filter((c) => c.state === 'atPlace' && drawnFrame(pixels, c, 2) < 0)
        .length
    })
    .toBe(0)

  // Mid-walk too: a new session enters while the others work at the rack / shelf.
  await send(ev('SessionStart', 'places-late'))
  await expect
    .poll(async () => {
      const c = await character(window, 'places-late/main')
      return c?.state === 'entering' && c.y < 13 * TILE
    })
    .toBe(true)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await canvas(window).screenshot({ path: join(EVIDENCE_DIR, 'US-004-walking.png') })

  // PostToolUse: back to the seats (after a short linger).
  await send(post(S, 'Bash', 'b0'))
  await send(post(S, 'WebFetch', 'w4', 'a4'))
  await expect.poll(async () => (await character(window, `${S}/main`))?.state).toBe('returning')
  await waitSettled(window)
  summary = await scene(window)
  expect([at(`${S}/main`).state, at(`${S}/main`).x, at(`${S}/main`).y]).toEqual([
    'seated',
    ...Object.values(seatPx(0, 0))
  ])
  expect(at(`${S}/a4`).state).toBe('seated')
  expect(at(`${S}/a1`).state).toBe('atPlace') // still running Bash
  expect(errors).toEqual([])
})

test('AC1: a session that ends walks out of the door and disappears', async () => {
  const window = await start()
  await send(ev('SessionStart', 'bye'))
  await send(ev('SubagentStart', 'bye', { agent_id: 'h1', agent_type: 'helper' }))
  await expect(canvas(window)).toHaveAttribute('data-characters', '2')
  await waitSettled(window)
  await startSampling(window)
  await send(ev('SessionEnd', 'bye'))
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.state))
    .toEqual(['leaving', 'leaving'])
  // Nameplate gone at once; characters still visible while walking out.
  await expect.poll(async () => (await scene(window)).labels.length).toBe(0)
  await expect(canvas(window)).toHaveAttribute('data-characters', '2')
  await expect(canvas(window)).toHaveAttribute('data-characters', '0', { timeout: 20_000 })
  const samples = await stopSampling(window)
  for (const key of ['bye/main', 'bye/h1']) {
    const track = trackOf(samples, key)
    expect(track.length, key).toBeGreaterThan(30)
    expect(jumps(track), key).toEqual([])
    const last = track.at(-1)!
    expect(
      Math.abs(last.x - DOOR_TILE.x * TILE) + Math.abs(last.y - DOOR_TILE.y * TILE),
      key
    ).toBeLessThanOrEqual(8)
    expect(track.filter((p) => p.state === 'leaving').length).toBeGreaterThan(30)
  }
  expect((await scene(window)).characters).toEqual([])
  expect(errors).toEqual([])
})

test('AC3: rapid tool churn retargets smoothly — no teleport except the snap to the seat, never stuck', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const S = 'churn'
  await send(ev('SessionStart', S))
  await send(ev('SubagentStart', S, { agent_id: 'c1', agent_type: 'helper' }))
  await expect(canvas(window)).toHaveAttribute('data-characters', '2')
  await waitSettled(window)
  const homes = new Map((await scene(window)).characters.map((c) => [c.key, { x: c.x, y: c.y }]))
  await startSampling(window)
  // ~6 s of tools flipping faster than anyone can walk: rack, shelf, desk, nothing.
  const tools = ['Bash', 'WebFetch', 'Edit', 'WebSearch', 'Bash']
  for (let i = 0; i < 24; i++) {
    const tool = tools[i % tools.length]
    await send(pre(S, tool, `m${i}`))
    await send(pre(S, tools[(i + 2) % tools.length], `s${i}`, 'c1'))
    await new Promise((r) => setTimeout(r, 120))
    await send(post(S, tool, `m${i}`))
    await send(post(S, tools[(i + 2) % tools.length], `s${i}`, 'c1'))
    await new Promise((r) => setTimeout(r, 100))
  }
  // Settles: everyone back in their seat (the snap cooldown may keep them at the desk).
  await waitSettled(window, 30_000)
  // QA office-life integration: `waitSettled` also accepts `atPlace`, so it can return during the
  // 1.5 s linger at the shelf after the last WebSearch ends (failed once under load: churn/main
  // atPlace at bookshelf spot 0). Wait for the walk back as well.
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.state), { timeout: 30_000 })
    .toEqual(['seated', 'seated'])
  const samples = await stopSampling(window)
  const summary = await scene(window)
  for (const c of summary.characters) {
    expect([c.state, c.x, c.y], c.key).toEqual(['seated', homes.get(c.key)!.x, homes.get(c.key)!.y])
  }
  for (const key of homes.keys()) {
    const track = trackOf(samples, key)
    // It really walked and was retargeted (to a place and back) ...
    const states = new Set(track.map((p) => p.state))
    expect([...states].sort(), key).toEqual(expect.arrayContaining(['returning', 'walkingToPlace']))
    expect(new Set(track.map((p) => `${p.x},${p.y}`)).size, key).toBeGreaterThan(3)
    // ... and every jump faster than walking is the churn snap: it lands on the seat.
    for (const j of jumps(track))
      expect(j.to, `${key} jump of ${j.d.toFixed(1)} px`).toMatchObject(homes.get(key)!)
  }
  expect(errors).toEqual([])
})
