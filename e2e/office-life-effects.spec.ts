// office-life US-006: typing particles and monitor glow in the built app (isolated userData, real
// hook events over TCP; the local time through the gated `pixelOfficeSetLocalTime` probe, E2E
// start time noon). Counts come from the gated scene summary (`effects`: sparks and glows of the
// last world draw, numbers only); the glow is also checked on the canvas pixels.
// - AC1/AC2: several typing agents (north and south seats) and a reading one → sparks drawn
//   (never more than 3 per typist), one glow per PC that is on, none on an idle PC; a pool pixel
//   next to a working monitor is pulled toward the screen-light colour, more at night than by
//   day → screenshots .10x/evidence/office-life/US-006-{day,night}.png.
// - AC1: after the tools end, the last spark is gone within 1 s of the typing ending (page
//   clock, 20 ms sampler), and the glows go out with the screens.
// - AC4: Ambient life off, or Reduce motion → no spark ever drawn while agents type; the glow
//   stays (state indicator). Life back on → sparks again.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { CLUSTERS, TILE } from '../src/renderer/engine/layout'
import { GLOW_LIGHT, lightingAt } from '../src/renderer/engine/lighting'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { UiPrefs } from '../src/shared/types'
import { launchApp, postEvent, projectRoot, readToken } from './helpers'
import type { LaunchedApp } from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-life')
const DAY = 12 * 60
const NIGHT = 22 * 60
/** Sparks per typist at most (engine pool). */
const POOL = 3

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  expect(errors).toEqual([])
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(options: { prefs?: Partial<UiPrefs> } = {}): Promise<Page> {
  errors.length = 0
  launched = await launchApp(options)
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  // The test machine's own Reduce motion setting must not decide the outcome.
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await launched.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1000, 640)
  )
  await expect.poll(async () => (await scene(window)).ambient.prefsKnown).toBe(true)
  return window
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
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

/** A tool call by `agent` (main when undefined) of session `s`. */
const pre = (s: string, tool: string, id: string, agent?: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { file_path: '/Users/dev/work/src/app.ts' },
    ...(agent && { agent_id: agent })
  })
const post = (s: string, tool: string, id: string, agent?: string): Record<string, unknown> =>
  ev('PostToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { file_path: '/Users/dev/work/src/app.ts' },
    tool_response: {},
    ...(agent && { agent_id: agent })
  })

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

const fullDraws = (window: Page): Promise<number> =>
  canvas(window).evaluate(
    (el) =>
      (el as unknown as { pixelOfficeDrawStats: { fullDraws: number } }).pixelOfficeDrawStats
        .fullDraws
  )

/**
 * Sets the probe time and waits until that lighting is on the canvas: the summary changes when
 * the renderer takes the new level, the pixels with the next (full) draw.
 */
async function setLocalTime(window: Page, minutes: number): Promise<void> {
  // Read the full-draw count in the same task as the probe call: the next draw after it is the
  // forced full redraw in the new lighting.
  const before = await canvas(window).evaluate((el, m) => {
    const c = el as unknown as {
      pixelOfficeSetLocalTime: (m: number) => void
      pixelOfficeDrawStats: { fullDraws: number }
    }
    c.pixelOfficeSetLocalTime(m)
    return c.pixelOfficeDrawStats.fullDraws
  }, minutes)
  const want = lightingAt(minutes)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toMatchObject({ phase: want.phase, level: want.level })
  await expect.poll(() => fullDraws(window)).toBeGreaterThan(before)
}

function setPref(window: Page, key: string, value: boolean): Promise<unknown> {
  return window.evaluate(
    ([k, v]) =>
      (
        window as unknown as {
          pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
        }
      ).pixelOffice.setPref(k, v),
    [key, value] as const
  )
}

/** Colours [r, g, b] of world pixels on the visible world canvas (one read). */
function worldPixels(
  window: Page,
  points: readonly { x: number; y: number }[]
): Promise<number[][]> {
  return canvas(window).evaluate((el, pts) => {
    const c = el as HTMLCanvasElement
    const s = Number(c.dataset['scale'])
    const ctx = c.getContext('2d')!
    return pts.map(({ x, y }) => {
      const d = ctx.getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
      return [d[0]!, d[1]!, d[2]!]
    })
  }, points)
}

type Char = SceneSummary['characters'][number]

/**
 * A table pixel inside the glow pool of `c`'s PC that nothing else covers: left of a south
 * seat's lit screen; beside a north seat's monitor back (on its side of the desk, no clutter).
 */
function glowProbe(c: Pick<Char, 'cluster' | 'seat'>): { x: number; y: number } {
  const seat = CLUSTERS[c.cluster]!.seats[Number(c.seat.split(':')[1])]!
  const sx = seat.tile.x * TILE
  return seat.facing === 'up'
    ? { x: sx + 1, y: seat.desk.y * TILE - 4 }
    : // Beside the monitor back on the desk's free side (the clutter is on the other half).
      { x: seat.tile.x === seat.desk.x ? sx + 15 : sx - 1, y: seat.desk.y * TILE + 3 }
}

/** The same probe at an idle PC of the same seat index in another cluster (same table pixels). */
const probeAt = (cluster: number, seat: string): { x: number; y: number } =>
  glowProbe({ cluster, seat })

/**
 * Fraction of the way from the idle-PC pixel to the glow colour the working-PC pixel is (the
 * glow's opacity × its pool weight there), on the channel with the largest span.
 */
function glowShare(working: number[], idle: number[]): number {
  let best = 0
  for (let k = 1; k < 3; k++) {
    if (Math.abs(GLOW_LIGHT[k]! - idle[k]!) > Math.abs(GLOW_LIGHT[best]! - idle[best]!)) best = k
  }
  return (working[best]! - idle[best]!) / (GLOW_LIGHT[best]! - idle[best]!)
}

// In-page 20 ms sampler of the scene summary: drawn sparks / glows and how many characters type.
const SAMPLER = `(() => {
  const c = document.querySelector('[data-testid="office-canvas"]')
  const g = (window.__fx = { samples: [] })
  g.timer = setInterval(() => {
    const s = c.pixelOfficeScene
    g.samples.push({ t: performance.now(), particles: s.effects.particles, glows: s.effects.glows,
      typing: s.characters.filter((x) => x.anim === 'type').length })
  }, 20)
  return true
})()`

interface Sample {
  t: number
  particles: number
  glows: number
  typing: number
}

async function startSampler(window: Page): Promise<void> {
  await window.evaluate(SAMPLER)
}

async function stopSampler(window: Page): Promise<Sample[]> {
  return window.evaluate(() => {
    const g = (window as unknown as { __fx: { timer: number; samples: Sample[] } }).__fx
    clearInterval(g.timer)
    return g.samples
  })
}

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Typing sessions: `ta` main + 3 subagents (north and south seats), `tb` main; `rd` reads. */
const TYPISTS: [string, string | undefined][] = [
  ['ta', undefined],
  ['ta', 'ta-1'],
  ['ta', 'ta-2'],
  ['ta', 'ta-3'],
  ['tb', undefined]
]

async function startTyping(round: number): Promise<void> {
  for (const [s, agent] of TYPISTS) {
    await send(pre(s, 'Edit', `edit-${round}-${s}-${agent ?? 'main'}`, agent))
  }
}

async function stopTyping(round: number): Promise<void> {
  for (const [s, agent] of TYPISTS) {
    await send(post(s, 'Edit', `edit-${round}-${s}-${agent ?? 'main'}`, agent))
  }
}

async function office(window: Page): Promise<void> {
  await send(ev('SessionStart', 'ta'))
  for (const id of ['ta-1', 'ta-2', 'ta-3']) {
    await send(ev('SubagentStart', 'ta', { agent_id: id, agent_type: 'helper' }))
  }
  await send(ev('SessionStart', 'tb'))
  await send(ev('SessionStart', 'rd'))
  await send(pre('rd', 'Read', 'read-1'))
  // An idle PC (no tool) for the glow comparison.
  await send(ev('SessionStart', 'idle'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '7')
  await expect
    .poll(async () =>
      (await scene(window)).characters.filter((c) => c.state !== 'seated').map((c) => c.key)
    )
    .toEqual([])
}

test('AC1/AC2: typing agents spark and working PCs glow, stronger at night — screenshots day and night', async () => {
  test.setTimeout(120_000)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const window = await start()
  await office(window)
  await startTyping(1)
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.anim === 'type').length)
    .toBe(TYPISTS.length)
  const s = await scene(window)
  const typists = s.characters.filter((c) => c.anim === 'type')
  // Both seat rows are covered (north: facing the viewer, south: back to the viewer).
  expect(new Set(typists.map((c) => c.pose))).toEqual(new Set(['sitDown', 'sitUp']))
  expect(s.characters.find((c) => c.key === 'rd/main')).toMatchObject({
    anim: 'read',
    screenOn: true
  })
  const idle = s.characters.find((c) => c.key === 'idle/main')!
  expect(idle.screenOn).toBe(false)

  // Sparks while typing: present, bounded by the pool; one glow per PC that is on (5 typists +
  // the reader), none for the idle PC.
  // QA (US-006 story QA): `effects` counts the last draw (250 ms grid) while `anim` is sim state,
  // so the first sparks reach the summary up to one draw plus the spawn phase after the typing
  // poll above; sample from the first drawn spark on (was a 1–3 sample margin on 90 %).
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  await startSampler(window)
  await wait(3_000)
  const typing = await stopSampler(window)
  expect(typing.length).toBeGreaterThan(50)
  expect(Math.max(...typing.map((x) => x.particles))).toBeGreaterThanOrEqual(TYPISTS.length)
  expect(Math.max(...typing.map((x) => x.particles))).toBeLessThanOrEqual(POOL * TYPISTS.length)
  expect(typing.filter((x) => x.particles > 0).length).toBeGreaterThan(typing.length * 0.9)
  expect(new Set(typing.map((x) => x.glows))).toEqual(new Set([TYPISTS.length + 1]))

  // Glow on the canvas: a pool pixel beside each working monitor vs the same table pixel at the
  // same seat of the idle session's cluster (every PC there is off).
  const idleNorth = probeAt(idle.cluster, 'seat:0')
  const shares = async (): Promise<number[]> => {
    const probes = typists.map((c) => glowProbe(c))
    // Reference: the same seat's probe in the idle cluster (its PCs are all off).
    const refs = typists.map((c) => probeAt(idle.cluster, c.seat))
    const px = await worldPixels(window, [...probes, ...refs])
    return typists.map((_c, i) => glowShare(px[i]!, px[typists.length + i]!))
  }
  const day = await shares()
  console.log('[US-006] typists:', JSON.stringify(typists.map((c) => [c.key, c.seat, c.pose])))
  for (const share of day) expect(share).toBeGreaterThan(0.1)
  // The idle PC has no glow: its probe equals a free seat's probe of an empty cluster.
  const empty = CLUSTERS.map((c) => c.index).find(
    (i) => !s.characters.some((c) => c.cluster === i)
  )!
  const [idlePx, emptyPx] = await worldPixels(window, [idleNorth, probeAt(empty, 'seat:0')])
  expect(idlePx).toEqual(emptyPx)
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-006-day.png') })

  await setLocalTime(window, NIGHT)
  const night = await shares()
  console.log('[US-006] glow share day / night:', JSON.stringify({ day, night }))
  // Stronger at night (opacity 0.85 vs 0.4 by day).
  for (let i = 0; i < night.length; i++) expect(night[i]!).toBeGreaterThan(day[i]! + 0.15)
  const [idleNight, emptyNight] = await worldPixels(window, [idleNorth, probeAt(empty, 'seat:0')])
  expect(idleNight).toEqual(emptyNight)
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-006-night.png') })
  await setLocalTime(window, DAY)

  // AC1: typing ends → the last spark is gone within 1 s of the typing ending; screens and
  // glows go out (the reader's PC stays on).
  await startSampler(window)
  await wait(300)
  await stopTyping(1)
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.anim === 'type').length)
    .toBe(0)
  await wait(1_500)
  const stop = await stopSampler(window)
  const ended = stop.find((x) => x.typing === 0)!
  expect(ended).toBeDefined()
  // Sparks were still there when typing ended or just before (the tail is measured).
  expect(stop.filter((x) => x.t < ended.t).some((x) => x.particles > 0)).toBe(true)
  const lastSpark = [...stop].reverse().find((x) => x.particles > 0)
  const tail = lastSpark ? lastSpark.t - ended.t : 0
  console.log('[US-006] last spark after typing ended (ms):', Math.round(tail))
  expect(tail).toBeLessThanOrEqual(1_000)
  expect(stop.at(-1)).toMatchObject({ particles: 0, glows: 1 })
})

test('AC4: Ambient life off or Reduce motion — no sparks while agents type, the glow stays', async () => {
  test.setTimeout(90_000)
  const window = await start()
  await office(window)
  await setPref(window, 'ambientLife', false)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(false)
  await startTyping(1)
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.anim === 'type').length)
    .toBe(TYPISTS.length)
  await startSampler(window)
  await wait(2_500)
  const off = await stopSampler(window)
  expect(off.length).toBeGreaterThan(50)
  expect(off.every((x) => x.typing === TYPISTS.length)).toBe(true)
  expect(Math.max(...off.map((x) => x.particles))).toBe(0)
  expect(new Set(off.map((x) => x.glows))).toEqual(new Set([TYPISTS.length + 1]))

  // Back on → sparks again.
  await setPref(window, 'ambientLife', true)
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)

  // Reduce motion (preference on): sparks cleared at once and never drawn; glow stays.
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(false)
  await expect.poll(async () => (await scene(window)).effects.particles).toBe(0)
  await startSampler(window)
  await wait(2_500)
  const reduced = await stopSampler(window)
  expect(reduced.every((x) => x.typing === TYPISTS.length)).toBe(true)
  expect(Math.max(...reduced.map((x) => x.particles))).toBe(0)
  expect(new Set(reduced.map((x) => x.glows))).toEqual(new Set([TYPISTS.length + 1]))

  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
})
