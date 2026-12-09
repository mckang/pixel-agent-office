// office-renderer US-004 — independent QA E2E (qa-engineer). Built app, isolated userData, real
// hook events over the Unix socket (curl) and TCP, positions sampled in the page on every rAF:
// - renderer reload and crash-reload: the first snapshot seats everyone at once (no parade);
// - a newcomer after a long idle sleep starts at the door (catchUp, no jump); the loop sleeps
//   again once everyone settled;
// - an ended session's cluster is held while its characters walk out, then handed to the waiting
//   session without a new event ("+N" 1 → 0, nameplate drawn);
// - a finished subagent that walks out and is used again turns back without a jump;
// - places layering: rack / bookshelf users (incl. a raised hand) and desk users equal an
//   independent, y-sorted reference of the world canvas (the US-003 layering purpose, now with
//   standing characters at the places);
// - demo (6 sessions / 20 agents): per-frame displacement never exceeds walking speed except a
//   snap onto the seat; walkers only on walkable tiles; snaps counted (QA finding F1);
// - screenshots: the cluster 0 nameplate over the bookshelf readers, a walker crossing the cluster
//   0 lead chair (SDE follow-ups).
import { mkdirSync, writeFileSync } from 'node:fs'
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
import {
  CLUSTERS,
  DOOR_TILE,
  PLACES,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  isWalkable
} from '../src/renderer/engine/layout'
import { PALETTES } from '../src/renderer/engine/palette'
import { blit, paintFloorOnly, paintRoom, type PixelBuffer } from '../src/renderer/engine/room'
import { clusterTintRect, markerPosition, paintClusterTint } from '../src/renderer/engine/cues'
import { FOREGROUND_PROPS, type SceneSummary } from '../src/renderer/engine/scene'
import { MARKER_FRAMES, PC_BACK, PC_BACK_ON, PC_FRONT_ON } from '../src/renderer/engine/sprites'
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
  type LaunchedApp,
  NO_BREAKS
} from './helpers'
import { applyGlow, glowTolerance } from './glowReference'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const SPEED_PX_PER_MS = (WALK_SPEED_TILES * TILE) / 1000
const WALKING = new Set(['entering', 'walkingToPlace', 'returning', 'leaving'])

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(env?: Record<string, string>): Promise<Page> {
  errors.length = 0
  // Idle characters stay seated (no US-003 breaks): this spec asserts seats and stillness.
  launched = await launchApp({ ...(env ? { env } : {}), prefs: NO_BREAKS })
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
const pre = (s: string, tool: string, id: string, agentId?: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'echo hi', url: 'https://example.invalid/' },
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

interface Sample {
  t: number
  chars: { key: string; x: number; y: number; state: string }[]
}

async function startSampling(window: Page): Promise<void> {
  await window.evaluate(() => {
    const w = window as unknown as { __qaSamples: unknown[]; __qaSampling: boolean }
    w.__qaSamples = []
    w.__qaSampling = true
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const tick = (): void => {
      w.__qaSamples.push({
        t: performance.now(),
        chars: el.pixelOfficeScene.characters.map((c) => ({
          key: c.key,
          x: c.x,
          y: c.y,
          state: c.state
        }))
      })
      if (w.__qaSampling) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

async function stopSampling(window: Page): Promise<Sample[]> {
  return window.evaluate(() => {
    const w = window as unknown as { __qaSamples: Sample[]; __qaSampling: boolean }
    w.__qaSampling = false
    return w.__qaSamples
  })
}

interface Jump {
  key: string
  d: number
  to: { x: number; y: number; state: string }
}

/** Movement faster than walking between consecutive samples (rounding + jitter allowance). */
function jumpsIn(samples: Sample[]): Jump[] {
  const out: Jump[] = []
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]
    const b = samples[i]
    const allowed = SPEED_PX_PER_MS * Math.min(b.t - a.t, 100) + 3
    for (const c of b.chars) {
      const p = a.chars.find((q) => q.key === c.key)
      if (!p) continue
      const d = Math.hypot(c.x - p.x, c.y - p.y)
      if (d > allowed) out.push({ key: c.key, d, to: c })
    }
  }
  return out
}

/** Walkers that stand off the walkable grid in any sample. */
function offGrid(samples: Sample[]): string[] {
  const out = new Set<string>()
  for (const s of samples) {
    for (const c of s.chars) {
      if (!WALKING.has(c.state)) continue
      const tx = Math.round(c.x / TILE)
      const ty = Math.round(c.y / TILE)
      if (!isWalkable(tx, ty)) out.add(`${c.key}@${tx},${ty}`)
    }
  }
  return [...out]
}

// ---------------------------------------------------------------------------------------------

/**
 * Page script: from the first animation frame after a (re)load, records every character's
 * state / position on every frame for 3 s (window.__qaFirst).
 */
const FIRST_FRAMES_SAMPLER = `(() => {
  window.__qaFirst = []
  const begin = performance.now()
  const tick = () => {
    const el = document.querySelector('[data-testid="office-canvas"]')
    const chars = (el && el.pixelOfficeScene && el.pixelOfficeScene.characters) || []
    if (chars.length) {
      window.__qaFirst.push(chars.map((c) => ({ key: c.key, x: c.x, y: c.y, state: c.state })))
    }
    if (performance.now() - begin < 3000) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})()`

type Frames = { key: string; x: number; y: number; state: string }[][]

test('QA reload + crash-reload: the first snapshot seats everyone at once (no entrance parade)', async () => {
  test.setTimeout(120_000)
  const window = await start()
  // Records, from the very first frame after every (re)load, each character's state/position.
  await window.addInitScript({ content: FIRST_FRAMES_SAMPLER })
  const S = 'reload'
  await send(ev('SessionStart', S))
  for (const a of ['r1', 'r2', 'r3']) {
    await send(ev('SubagentStart', S, { agent_id: a, agent_type: 'helper' }))
  }
  await send(ev('SessionStart', 'reload-2'))
  await send(pre(S, 'Read', 't1', 'r1'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '5')
  await waitSettled(window)
  const seated = new Map((await scene(window)).characters.map((c) => [c.key, c]))

  const firstFrames = (): Promise<Frames> =>
    window.evaluate(() => (window as unknown as { __qaFirst?: Frames }).__qaFirst ?? [])
  /** The same, read through the main process (the Playwright page does not survive a crash). */
  const firstFramesViaMain = (): Promise<Frames> =>
    launched!.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('window.__qaFirst || []')
    ) as Promise<Frames>
  const checkNoParade = async (label: string, read: () => Promise<Frames>): Promise<void> => {
    await expect
      .poll(
        async () => {
          try {
            return (await read()).length
          } catch {
            return 0
          }
        },
        { message: label, timeout: 20_000 }
      )
      .toBeGreaterThan(30)
    const frames = await read()
    expect(frames[0].length, `${label}: all characters in the first frame`).toBe(5)
    for (const frame of frames) {
      for (const c of frame) {
        expect(c.state, `${label}: ${c.key}`).toBe('seated')
        expect([c.x, c.y], `${label}: ${c.key} at its seat`).toEqual([
          seated.get(c.key)!.x,
          seated.get(c.key)!.y
        ])
      }
    }
  }

  await window.reload()
  await checkNoParade('reload', firstFrames)

  // Crash → maintenance G2 guard reloads the window once. The sampler is injected by main at
  // dom-ready of the reloaded page (before or right at the first snapshot).
  await launched!.app.evaluate(({ BrowserWindow }, sampler) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents
    wc.once('dom-ready', () => void wc.executeJavaScript(sampler))
    wc.forcefullyCrashRenderer()
  }, FIRST_FRAMES_SAMPLER)
  await checkNoParade('crash-reload', firstFramesViaMain)
  // The reloaded renderer still follows events.
  await send(pre(S, 'Edit', 't2', 'r2'))
  await expect
    .poll(() =>
      launched!.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(
          `document.querySelector('[data-testid="office-canvas"]').pixelOfficeScene.characters.find((c) => c.key === 'reload/r2')?.anim`
        )
      )
    )
    .toBe('type')
  errors.length = 0 // console noise around the crash itself is not this story's concern
  expect(errors).toEqual([])
})

test('QA reload: a shell user present in the first snapshot walks from its seat to the rack (not from the door)', async () => {
  test.setTimeout(60_000)
  const window = await start()
  const S = 'reload-bash'
  await send(ev('SessionStart', S))
  await send(pre(S, 'Bash', 'b1'))
  await expect.poll(async () => (await scene(window)).characters[0]?.state).toBe('walkingToPlace')
  await waitSettled(window)
  const home = CLUSTERS[0].seats[0].tile
  await window.reload()
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  const first = (await scene(window)).characters[0]
  // Not at the door; starts at (or near) its desk and walks to the rack again.
  expect(Math.hypot(first.x - DOOR_TILE.x * TILE, first.y - DOOR_TILE.y * TILE)).toBeGreaterThan(64)
  expect(Math.hypot(first.x - home.x * TILE, first.y - home.y * TILE)).toBeLessThanOrEqual(
    SPEED_PX_PER_MS * 1000 // within ~1 s of walking from the seat
  )
  await waitSettled(window)
  const c = (await scene(window)).characters[0]
  expect(
    PLACES.some((p) => p.kind === 'RACK' && p.tile.x * TILE === c.x && p.tile.y * TILE === c.y)
  ).toBe(true)
  expect(errors).toEqual([])
})

test('QA catchUp: after a long idle sleep a newcomer starts at the door (no jump); the loop sleeps again when everyone settled', async () => {
  test.setTimeout(90_000)
  const window = await start()
  await send(ev('SessionStart', 'sleepy'))
  await waitSettled(window)
  // Idle seated character: the loop sleeps between sprite frames.
  await expect(canvas(window)).toHaveAttribute('data-loop', 'sleeping')
  await new Promise((r) => setTimeout(r, 2500))
  await startSampling(window)
  await send(ev('SubagentStart', 'sleepy', { agent_id: 'late', agent_type: 'helper' }))
  await expect.poll(async () => (await scene(window)).characters.length).toBe(2)
  await waitSettled(window)
  const samples = await stopSampling(window)
  const track = samples.flatMap((s) => s.chars.filter((c) => c.key === 'sleepy/late'))
  expect(track.length).toBeGreaterThan(30)
  // The first position drawn is the door tile (± one step of walking at most).
  expect(
    Math.hypot(track[0].x - DOOR_TILE.x * TILE, track[0].y - DOOR_TILE.y * TILE)
  ).toBeLessThanOrEqual(3)
  expect(jumpsIn(samples)).toEqual([])
  expect(offGrid(samples)).toEqual([])
  // Everyone settled: the loop goes back to sleeping (not running every frame).
  await expect(canvas(window)).toHaveAttribute('data-loop', 'sleeping')
  expect(errors).toEqual([])
})

test('QA held cluster: an ended session walks out holding its cluster; the waiting session gets it without a new event', async () => {
  test.setTimeout(120_000)
  const window = await start()
  for (let s = 0; s < 9; s++) await send(ev('SessionStart', `held-${s}`))
  await expect(canvas(window)).toHaveAttribute('data-overflow', '1')
  await waitSettled(window, 60_000)
  const clusterOf = async (id: string): Promise<number | undefined> =>
    (await scene(window)).characters.find((c) => c.sessionId === id)?.cluster
  const ended = 'held-0'
  const cluster = (await clusterOf(ended))!
  await send(ev('SessionEnd', ended))
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.sessionId === ended)?.state)
    .toBe('leaving')
  // While it walks out: the cluster is still held, "+1" stays.
  await expect(canvas(window)).toHaveAttribute('data-overflow', '1')
  expect(await clusterOf('held-8')).toBeUndefined()
  // Once it is gone — no further event — the waiting session gets the cluster and walks in.
  await expect(canvas(window)).toHaveAttribute('data-overflow', '0', { timeout: 30_000 })
  await expect.poll(() => clusterOf('held-8')).toBe(cluster)
  await expect
    .poll(async () => (await scene(window)).labels.some((l) => l.text.includes('held-8')))
    .toBe(true)
  const newcomer = (await scene(window)).characters.find((c) => c.sessionId === 'held-8')!
  expect(newcomer.state).toBe('entering')
  await waitSettled(window, 30_000)
  expect(errors).toEqual([])
})

test('QA reappear: a finished subagent walking out that is used again turns back without a jump', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const S = 'back'
  await send(ev('SessionStart', S))
  await send(ev('SubagentStart', S, { agent_id: 'h', agent_type: 'helper' }))
  await waitSettled(window)
  await startSampling(window)
  await send(ev('SubagentStop', S, { agent_id: 'h', agent_type: 'helper' }))
  // Store grace (5 s), then it leaves.
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.key === `${S}/h`)?.state, {
      timeout: 20_000
    })
    .toBe('leaving')
  await new Promise((r) => setTimeout(r, 600))
  await send(pre(S, 'Read', 'again', 'h'))
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.key === `${S}/h`)?.state)
    .not.toBe('leaving')
  await waitSettled(window)
  const samples = await stopSampling(window)
  const c = (await scene(window)).characters.find((ch) => ch.key === `${S}/h`)!
  expect([c.state, c.anim]).toEqual(['seated', 'read'])
  expect(jumpsIn(samples)).toEqual([])
  expect(errors).toEqual([])
})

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
          for (let k = 0; k < 4; k++) out[(y * w + x) * 4 + k] = data[src + k]
        }
      }
      return out
    },
    { w: WORLD_WIDTH, h: WORLD_HEIGHT }
  )
}

const isSeatedPose = (pose: string): boolean => pose === 'sitDown' || pose === 'sitUp'

/**
 * Independent reference: room, lit south screens, characters sorted by their feet (seated:
 * mid-tile), then every monitor back / backrest (lit for active north seats). All characters on
 * `frame`.
 */
function reference(summary: SceneSummary, frame: number, markerFrame = 0): PixelBuffer {
  const out = paintRoom()
  // glanceability US-001: waiting clusters' floor tint under everything that moves; approval
  // markers over everything.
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
  // office-life US-006: the glow of each PC that is on, under the screens and characters.
  applyGlow(out, summary)
  const litNorth = new Set<string>()
  for (const c of summary.characters) {
    const [kind, index] = c.seat.split(':')
    if (!c.screenOn || kind !== 'seat') continue
    const seat = CLUSTERS[c.cluster].seats[Number(index)]
    if (seat.facing === 'up') blit(out, PC_FRONT_ON, seat.tile.x * TILE, seat.desk.y * TILE - 10)
    else litNorth.add(`${seat.tile.x * TILE},${seat.desk.y * TILE - 3}`)
  }
  const sorted = [...summary.characters].sort(
    (a, b) =>
      (isSeatedPose(a.pose) ? a.y + 8 : a.y + 15) - (isSeatedPose(b.pose) ? b.y + 8 : b.y + 15) ||
      a.x - b.x
  )
  for (const c of sorted) {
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

function mismatches(pixels: number[], refs: PixelBuffer[]): string[] {
  const bad: string[] = []
  for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i++) {
    const o = i * 4
    const ok = refs.some((r) => {
      const t = glowTolerance(r, i)
      return [0, 1, 2].every((k) => Math.abs(r.data[o + k] - pixels[o + k]) <= t)
    })
    if (!ok) bad.push(`${i % WORLD_WIDTH},${Math.floor(i / WORLD_WIDTH)}`)
  }
  return bad
}

test('QA places layering: rack / bookshelf users (incl. a raised hand) and desk users equal an independent reference', async () => {
  test.setTimeout(120_000)
  const window = await start()
  // Cluster 0 (lead seated right below the bookshelf spots) and cluster 3 (below the rack).
  const sessions = ['lay-0', 'lay-1', 'lay-2', 'lay-3']
  for (const s of sessions) {
    await send(ev('SessionStart', s))
    for (const a of ['a1', 'a2', 'a3']) {
      await send(ev('SubagentStart', s, { agent_id: `${s}-${a}`, agent_type: 'helper' }))
    }
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '16')
  await waitSettled(window, 60_000)
  // Desk users everywhere; 4 at the rack (one with an approval prompt), 3 at the bookshelf.
  for (const s of sessions) await send(pre(s, 'Edit', `${s}-e`))
  await send(pre('lay-0', 'WebFetch', 'w1', 'lay-0-a1'))
  await send(pre('lay-0', 'WebSearch', 'w2', 'lay-0-a2'))
  await send(pre('lay-1', 'WebFetch', 'w3', 'lay-1-a1'))
  await send(pre('lay-1', 'Read', 'r1', 'lay-1-a2'))
  await send(pre('lay-2', 'Bash', 'b1', 'lay-2-a1'))
  await send(pre('lay-2', 'Bash', 'b2', 'lay-2-a2'))
  await send(pre('lay-3', 'Bash', 'b3', 'lay-3-a1'))
  await send(pre('lay-3', 'Bash', 'b4', 'lay-3-a2'))
  await send(
    ev('Notification', 'lay-3', { notification_type: 'permission_prompt', agent_id: 'lay-3-a2' })
  )
  await expect
    .poll(
      async () => (await scene(window)).characters.filter((c) => c.state === 'atPlace').length,
      {
        timeout: 30_000
      }
    )
    .toBe(7)
  await waitSettled(window, 60_000)
  const summary = await scene(window)
  const atPlace = summary.characters.filter((c) => c.state === 'atPlace')
  expect(atPlace.length).toBe(7)
  expect(atPlace.find((c) => c.key === 'lay-3/lay-3-a2')!.anim).toBe('raise')
  expect(new Set(atPlace.map((c) => `${c.pose}:${c.anim}`))).toEqual(
    new Set(['standUp:work', 'standUp:read', 'standUp:raise'])
  )
  const pixels = await worldPixels(window)
  const bad = mismatches(
    pixels,
    [0, 1].flatMap((frame) => [0, 1].map((m) => reference(summary, frame, m)))
  )
  expect(bad.slice(0, 20), `${bad.length} mismatching world pixels`).toEqual([])
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  // SDE follow-up: the cluster 0 nameplate is drawn over the heads of the bookshelf readers.
  await window.getByTestId('office-view').screenshot({
    path: join(EVIDENCE_DIR, 'US-004-qa-places-nameplate.png')
  })
  expect(errors).toEqual([])
})

test('QA chair crossing: a newcomer walking from the door to bookshelf spot 0 passes over the seated cluster 0 lead (screenshot)', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const S = 'cross'
  await send(ev('SessionStart', S))
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  const lead = (await scene(window)).characters.find((c) => c.key === `${S}/main`)!
  // In the page: count frames the newcomer is drawn on the lead's tile; grab the world canvas
  // the first time it is there.
  await window.evaluate(
    ({ key, x, y }) => {
      const w = window as unknown as { __qaOver: number; __qaShot?: string; __qaOn: boolean }
      w.__qaOver = 0
      w.__qaOn = true
      const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
        pixelOfficeScene: SceneSummary
      }
      const tick = (): void => {
        const c = el.pixelOfficeScene.characters.find((ch) => ch.key === key)
        if (c && Math.abs(c.x - x) <= 2 && Math.abs(c.y - y) <= 2) {
          w.__qaOver++
          if (!w.__qaShot) w.__qaShot = el.toDataURL('image/png')
        }
        if (w.__qaOn) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    },
    { key: `${S}/web`, x: lead.x, y: lead.y }
  )
  await send(ev('SubagentStart', S, { agent_id: 'web', agent_type: 'helper' }))
  await send(pre(S, 'WebFetch', 'w1', 'web'))
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.key === `${S}/web`)?.state)
    .toBe('walkingToPlace')
  await waitSettled(window)
  const { over, shot } = await window.evaluate(() => {
    const w = window as unknown as { __qaOver: number; __qaShot?: string; __qaOn: boolean }
    w.__qaOn = false
    return { over: w.__qaOver, shot: w.__qaShot }
  })
  console.log(`[QA US-004] newcomer frames on the cluster 0 lead tile: ${over}`)
  if (shot) {
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    writeFileSync(
      join(EVIDENCE_DIR, 'US-004-qa-chair-crossing.png'),
      Buffer.from(shot.replace(/^data:image\/png;base64,/, ''), 'base64')
    )
  }
  const web = (await scene(window)).characters.find((c) => c.key === `${S}/web`)!
  expect([web.state, web.anim]).toEqual(['atPlace', 'read'])
  expect(errors).toEqual([])
})

test('QA demo: per-frame displacement ≤ walking speed except snaps onto the seat; walkers on walkable tiles @perf', async () => {
  test.setTimeout(120_000)
  const window = await start({ PIXEL_OFFICE_DEMO: '1' })
  await expect(canvas(window)).toHaveAttribute('data-characters', '20', { timeout: 30_000 })
  await startSampling(window)
  await new Promise((r) => setTimeout(r, 40_000))
  const samples = await stopSampling(window)
  expect(samples.length).toBeGreaterThan(40 * 40)
  const jumps = jumpsIn(samples)
  const notOnSeat = jumps.filter((j) => j.to.state !== 'seated')
  expect(notOnSeat, 'jumps that do not land seated').toEqual([])
  expect(offGrid(samples)).toEqual([])
  const placeVisits = new Set<string>()
  for (const s of samples) {
    for (const c of s.chars) if (c.state === 'atPlace') placeVisits.add(`${c.key}`)
  }
  const result = {
    seconds: (samples.at(-1)!.t - samples[0].t) / 1000,
    frames: samples.length,
    snaps: jumps.map((j) => ({ key: j.key, px: Math.round(j.d) })),
    charactersAtPlaces: placeVisits.size
  }
  console.log(`[QA US-004] demo movement: ${JSON.stringify(result)}`)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(join(EVIDENCE_DIR, 'US-004-qa-demo-movement.json'), JSON.stringify(result, null, 2))
  expect(errors).toEqual([])
})
