// office-life integration E2E (e2e-tester, 2026-12-09): the epic's main user journeys end to end
// across stories, in the built app (isolated userData, real hook events over TCP).
// - J1 busy office by day: typists (sparks, glow), a reader, resting agents on breaks, two of them
//   chatting with a pixel symbol bubble, and one session waiting for an approval whose `!` marker
//   stays drawn pixel-exact (nothing covers it), hand raised, never leaves its seat, and no chat
//   bubble overlaps its approval bubble or cue box.
// - J2 dusk and night: same scene, glow stronger at night, the approval marker untinted and
//   uncovered, the approval bubble pixel-identical to day; also the env start path (22:00).
// - J3 settings through the tray / app menu: Ambient life off (breaks, chat, sparks stop, all back
//   at their seats), Day/night off (day lighting at night), Reduce motion (no sparks, no breaks);
//   no Sound toggle anywhere.
// - J4 (@perf, real hide / minimise, app spawned with Chromium backgrounding): hide during a chat,
//   events arrive while hidden, show → the scene catches up within 1 s, no stale chat bubble.
// - Console errors and warnings collected throughout.
// Screenshots go to OL_EVIDENCE (default .10x/evidence/office-life/integration/latest).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { chatKeepOut, headObstacles } from '../src/renderer/engine/bubbles'
import { type Pose } from '../src/renderer/engine/characters'
import { markerPosition } from '../src/renderer/engine/cues'
import { CLUSTERS, TILE } from '../src/renderer/engine/layout'
import { GLOW_LIGHT, lightingAt } from '../src/renderer/engine/lighting'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { MARKER_FRAMES, PALETTE } from '../src/renderer/engine/sprites'
import type { TrayProbe } from '../src/main/trayView'
import {
  NO_BREAKS,
  launchApp,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'
import { inPage, onWindow, sleep, spawnInspected, WIN, type Inspected } from './inspected'

const EVIDENCE =
  process.env['OL_EVIDENCE'] ??
  join(projectRoot, '.10x', 'evidence', 'office-life', 'integration', 'latest')

const DAY = 12 * 60
const DUSK = 18 * 60
const NIGHT = 22 * 60
const SPEED = 10

const log = (line: string): void => console.log(line)
const check = (id: string, ok: boolean, detail: string): void =>
  log(`CHECK ${id} ${ok ? 'PASS' : 'FAIL'} ${detail}`)

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []
const warnings: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

type Char = SceneSummary['characters'][number]
type Box = { x: number; y: number; w: number; h: number }

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}
async function char(window: Page, key: string): Promise<Char> {
  const c = (await scene(window)).characters.find((x) => x.key === key)
  if (!c) throw new Error(`no character ${key}`)
  return c
}

async function send(
  body: Record<string, unknown>,
  port = launched!.port,
  tok = token
): Promise<void> {
  expect((await postEvent(port, tok, body)).status).toBe(202)
}
const ev = (
  name: string,
  s: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  hook_event_name: name,
  session_id: s,
  cwd: `/Users/dev/work/${s}`,
  ...extra
})
const pre = (s: string, tool: string, id: string, agent?: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'npm test', file_path: '/Users/dev/work/src/app.ts' },
    ...(agent && { agent_id: agent })
  })
const permission = (s: string): Record<string, unknown> =>
  ev('Notification', s, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Edit'
  })

async function setSpeed(window: Page, speed: number): Promise<void> {
  await canvas(window).evaluate((el, v) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(v)
  }, speed)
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
const fullDraws = (window: Page): Promise<number> =>
  canvas(window).evaluate(
    (el) =>
      (el as unknown as { pixelOfficeDrawStats: { fullDraws: number } }).pixelOfficeDrawStats
        .fullDraws
  )
async function lightAt(window: Page, minutes: number): Promise<void> {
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
  await sleep(300)
}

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
const hex = (p: number[]): string => `#${p.map((v) => v.toString(16).padStart(2, '0')).join('')}`

const markerOpaque = (f: 0 | 1): { dx: number; dy: number; colour: string }[] =>
  MARKER_FRAMES[f].rows.flatMap((row, dy) =>
    [...row].flatMap((key, dx) => (key === '.' ? [] : [{ dx, dy, colour: PALETTE[key]! }]))
  )
/** Marker frame drawn pixel-exact (untinted, uncovered) above `c`, or -1. */
async function markerFrameShown(window: Page, c: Char): Promise<number> {
  const fr = ([0, 1] as const).map((f) => {
    const at = markerPosition({ x: c.x, y: c.y, pose: c.pose as Pose }, f)
    return markerOpaque(f).map((p) => ({ x: at.x + p.dx, y: at.y + p.dy, colour: p.colour }))
  })
  const got = (await worldPixels(window, [...fr[0]!, ...fr[1]!])).map(hex)
  const n0 = fr[0]!.length
  for (const f of [0, 1]) {
    const want = fr[f]!
    const seen = f === 0 ? got.slice(0, n0) : got.slice(n0)
    if (want.every((p, i) => seen[i] === p.colour.toLowerCase())) return f
  }
  return -1
}

function glowProbe(c: Pick<Char, 'cluster' | 'seat'>): { x: number; y: number } {
  const seat = CLUSTERS[c.cluster]!.seats[Number(c.seat.split(':')[1])]!
  const sx = seat.tile.x * TILE
  return seat.facing === 'up'
    ? { x: sx + 1, y: seat.desk.y * TILE - 4 }
    : { x: seat.tile.x === seat.desk.x ? sx + 15 : sx - 1, y: seat.desk.y * TILE + 3 }
}
function glowShare(working: number[], idle: number[]): number {
  let best = 0
  for (let k = 1; k < 3; k++) {
    if (Math.abs(GLOW_LIGHT[k]! - idle[k]!) > Math.abs(GLOW_LIGHT[best]! - idle[best]!)) best = k
  }
  return (working[best]! - idle[best]!) / (GLOW_LIGHT[best]! - idle[best]!)
}

/** Device-px cue boxes (marker + raised hand) of characters with an approval cue. */
function cueBoxes(s: SceneSummary): Box[] {
  const v = s.view!
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  return headObstacles(s.characters.map((c) => ({ ...c, pose: c.pose as never, present: true })))
    .filter((h) => h.cue)
    .map((h) => {
      const x = Math.round(ox + h.x * v.scale)
      const y = Math.round(oy + h.y * v.scale)
      return {
        x,
        y,
        w: Math.round(ox + (h.x + h.w) * v.scale) - x,
        h: Math.round(oy + (h.y + h.h) * v.scale) - y
      }
    })
}
/**
 * Device-px floor highlights of the waiting clusters (US-004 T3: chat bubbles stay out of them),
 * from the clusters of the characters showing the waiting cue.
 */
function waitZones(s: SceneSummary): Box[] {
  const v = s.view!
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  const clusters = new Set(
    s.characters.filter((c) => c.attention === 'waiting').map((c) => c.cluster)
  )
  return chatKeepOut(clusters).map((r) => {
    const x = Math.round(ox + r.x * v.scale)
    const y = Math.round(oy + r.y * v.scale)
    return {
      x,
      y,
      w: Math.round(ox + (r.x + r.w) * v.scale) - x,
      h: Math.round(oy + (r.y + r.h) * v.scale) - y
    }
  })
}
const hit = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * In-page sampler (20 ms): approval character never leaves / loses its hand; chat overlaps with
 * real bubbles and with the waiting highlights set in `window.__olZones` (US-004 T3).
 */
const SAMPLER = `(() => {
  const c = document.querySelector('[data-testid="office-canvas"]')
  const g = (window.__ol = { askMoves: [], overlaps: [], zoneHits: [], chats: 0, routines: {}, maxParticles: 0, samples: 0 })
  g.timer = setInterval(() => {
    const s = c.pixelOfficeScene
    g.samples++
    g.maxParticles = Math.max(g.maxParticles, s.effects.particles)
    for (const ch of s.characters) if (ch.routine !== 'none') g.routines[ch.key + ':' + ch.routine] = 1
    const ask = s.characters.find((x) => x.key === 'ask/main')
    if (ask && (ask.state !== 'seated' || ask.routine !== 'none' || !ask.raisedHand) && g.askMoves.length < 20)
      g.askMoves.push(ask.state + ':' + ask.routine + ':' + ask.raisedHand)
    const chats = s.bubbles.filter((b) => b.kind === 'chat')
    if (chats.length) g.chats++
    for (const b of chats) for (const r of s.bubbles)
      if (r.kind !== 'chat' && b.x < r.x + r.w && r.x < b.x + b.w && b.y < r.y + r.h && r.y < b.y + b.h && g.overlaps.length < 20)
        g.overlaps.push(b.key + ' over ' + r.kind + ' ' + r.key)
    for (const b of chats) for (const z of window.__olZones || [])
      if (b.x < z.x + z.w && z.x < b.x + b.w && b.y < z.y + z.h && z.y < b.y + b.h && g.zoneHits.length < 20)
        g.zoneHits.push(b.key + ' in ' + JSON.stringify(z) + ' slot ' + b.slot)
  }, 20)
  return true
})()`
interface Sampled {
  askMoves: string[]
  overlaps: string[]
  zoneHits: string[]
  chats: number
  routines: Record<string, number>
  maxParticles: number
  samples: number
}
const readSampler = (window: Page): Promise<Sampled> =>
  window.evaluate(() => {
    const g = (window as unknown as { __ol: Sampled }).__ol
    return { ...g }
  })

async function shot(window: Page, name: string): Promise<void> {
  mkdirSync(EVIDENCE, { recursive: true })
  const path = join(EVIDENCE, name)
  await window.screenshot({ path })
  log(`SAVED=${path}`)
}

async function start(options: { env?: Record<string, string> } = {}): Promise<Page> {
  errors.length = 0
  warnings.length = 0
  launched = await launchApp({ prefs: NO_BREAKS, ...options })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (e) => errors.push(`uncaught: ${String(e)}`))
  window.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
    if (m.type() === 'warning') warnings.push(m.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await launched.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1000, 640)
  )
  await expect
    .poll(async () => (await scene(window)).ambient)
    .toMatchObject({ life: false, prefsKnown: true, reducedMotion: false })
  return window
}

const TYPISTS: [string, string | undefined][] = [
  ['ty-a', undefined],
  ['ty-a', 'ty-a-1'],
  ['ty-b', undefined]
]
const RESTING = ['talk-a', 'talk-b', 'rest-c']

/** The busy office: 3 typists, a reader, an approval, 3 resting; all seated, then life on. */
async function busyOffice(window: Page): Promise<void> {
  await send(ev('SessionStart', 'ask'))
  await send(pre('ask', 'Edit', 'edit-ask'))
  await send(permission('ask'))
  await send(ev('SessionStart', 'ty-a'))
  await send(ev('SubagentStart', 'ty-a', { agent_id: 'ty-a-1', agent_type: 'helper' }))
  await send(ev('SessionStart', 'ty-b'))
  await send(ev('SessionStart', 'rd'))
  await send(pre('rd', 'Read', 'read-1'))
  for (const id of RESTING) await send(ev('SessionStart', id))
  for (const [s, agent] of TYPISTS)
    await send(pre(s, 'Edit', `edit-${s}-${agent ?? 'main'}`, agent))
  await expect(canvas(window)).toHaveAttribute('data-characters', '8')
  await expect
    .poll(
      async () =>
        (await scene(window)).characters.filter((c) => c.state !== 'seated').map((c) => c.key),
      {
        timeout: 30_000
      }
    )
    .toEqual([])
  await window.evaluate(SAMPLER)
  await setSpeed(window, SPEED)
  await setPref(window, 'ambientLife', true)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(true)
}

/** Waits for a chat bubble on screen (routine timers back to ×1 once paired). */
async function waitChat(window: Page): Promise<SceneSummary> {
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.routine === 'chat').length, {
      timeout: 60_000,
      intervals: [100],
      message: 'no chat pair'
    })
    .toBeGreaterThanOrEqual(2)
  await setSpeed(window, 1)
  let found: SceneSummary | undefined
  await expect
    .poll(
      async () => {
        found = await scene(window)
        return found.bubbles.some((b) => b.kind === 'chat')
      },
      { timeout: 20_000, intervals: [50], message: 'no chat bubble' }
    )
    .toBe(true)
  return found!
}

test('J1+J2: busy office by day, dusk and night — breaks, chat, sparks, glow; approval cue unmissable', async () => {
  test.setTimeout(180_000)
  const window = await start()
  await busyOffice(window)
  // US-004 T3: the waiting cluster's highlight, checked by the sampler on every chat bubble.
  const zones = waitZones(await scene(window))
  expect(zones).toHaveLength(1)
  await window.evaluate((z) => {
    ;(window as unknown as { __olZones: Box[] }).__olZones = z
  }, zones)

  const s = await waitChat(window)
  const chatters = s.characters.filter((c) => c.routine === 'chat').map((c) => c.key)
  const chatBubble = s.bubbles.find((b) => b.kind === 'chat')!
  check(
    'J1.chat',
    chatters.length === 2 && 'text' in chatBubble === false,
    `chat between ${chatters.join(' & ')}, symbol bubble ${chatBubble.w}x${chatBubble.h} px, no text in summary`
  )
  // Sparks and glow at the same time.
  const typing = s.characters.filter((c) => c.anim === 'type').map((c) => c.key)
  check('J1.typing', typing.length === TYPISTS.length, `typing: ${typing.join(',')}`)
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  const fx = (await scene(window)).effects
  check(
    'J1.effects',
    fx.particles > 0 && fx.glows >= TYPISTS.length + 1,
    `particles=${fx.particles} glows=${fx.glows}`
  )
  // Approval cue: marker pixel-exact, hand raised, seated, approval bubble present.
  const ask = await char(window, 'ask/main')
  const askBubble = (await scene(window)).bubbles.find((b) => b.key === 'ask/main')
  const marker = await markerFrameShown(window, ask)
  check(
    'J1.approval',
    ask.raisedHand && ask.state === 'seated' && askBubble?.kind === 'approval' && marker >= 0,
    `ask raisedHand=${ask.raisedHand} state=${ask.state} anim=${ask.anim} bubble=${askBubble?.kind} markerFrame=${marker}`
  )
  await shot(window, 'j1-day-busy.png')
  // Over ~5 s of busy office: marker always pixel-exact, chat never over its cue box.
  let markerMisses = 0
  let cueHits = 0
  let zoneHits = 0
  let chatReads = 0
  let reads = 0
  const until = Date.now() + 5_000
  while (Date.now() < until) {
    const now = await scene(window)
    const a = now.characters.find((c) => c.key === 'ask/main')!
    if ((await markerFrameShown(window, a)) < 0) markerMisses++
    for (const b of now.bubbles.filter((x) => x.kind === 'chat'))
      for (const h of cueBoxes(now)) if (hit(b, h)) cueHits++
    for (const b of now.bubbles.filter((x) => x.kind === 'chat')) {
      chatReads++
      for (const z of waitZones(now)) if (hit(b, z)) zoneHits++
    }
    reads++
  }
  check(
    'J1.cue-uncovered',
    markerMisses === 0 && cueHits === 0,
    `${reads} reads: marker not pixel-exact ${markerMisses}x, chat bubble over a cue ${cueHits}x`
  )
  // Other breaks happened too (lounge / wander).
  await expect
    .poll(
      async () =>
        Object.keys((await readSampler(window)).routines).filter((k) => !k.endsWith(':chat'))
          .length,
      {
        timeout: 60_000
      }
    )
    .toBeGreaterThan(0)
  const sampled = await readSampler(window)
  check(
    'J1.breaks',
    Object.keys(sampled.routines).length > 0,
    `routines seen: ${Object.keys(sampled.routines).join(', ')}`
  )
  check(
    'J1.ask-stays',
    sampled.askMoves.length === 0,
    `approval char left/lost hand: ${JSON.stringify(sampled.askMoves)} over ${sampled.samples} samples`
  )
  check(
    'J1.chat-overlaps',
    sampled.overlaps.length === 0,
    `chat over real bubbles: ${JSON.stringify(sampled.overlaps)}`
  )
  check(
    'J1.chat-out-of-waiting-highlight',
    sampled.zoneHits.length === 0 && zoneHits === 0,
    `zone ${JSON.stringify(zones[0])}; ${sampled.chats} sampled chat frames, ${chatReads} chat reads; hits: ${JSON.stringify(sampled.zoneHits)} / ${zoneHits}`
  )
  expect(sampled.askMoves).toEqual([])
  expect(sampled.overlaps).toEqual([])
  expect(sampled.zoneHits).toEqual([])
  expect(zoneHits).toBe(0)
  expect(markerMisses).toBe(0)
  expect(cueHits).toBe(0)

  // ---- J2: glow day vs night; dusk and night screenshots; approval bubble identical ----
  const cur = await scene(window)
  const typists = cur.characters.filter((c) => c.anim === 'type')
  const empty = CLUSTERS.map((c) => c.index).find(
    (i) => !cur.characters.some((c) => c.cluster === i)
  )!
  const shares = async (): Promise<number[]> => {
    const probes = typists.map((c) => glowProbe(c))
    const refs = typists.map((c) => glowProbe({ cluster: empty, seat: c.seat }))
    const px = await worldPixels(window, [...probes, ...refs])
    return typists.map((_c, i) => glowShare(px[i]!, px[typists.length + i]!))
  }
  const overlayCrop = (b: Box): Promise<string> =>
    window.evaluate((box) => {
      const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
      const d = el.getContext('2d')!.getImageData(box.x, box.y, box.w, box.h).data
      let h = 0
      for (let i = 0; i < d.length; i++) h = (h * 31 + d[i]!) | 0
      return `${box.w}x${box.h}:${h}`
    }, b)
  const askB = cur.bubbles.find((b) => b.key === 'ask/main')!
  const dayBubble = await overlayCrop(askB)
  const dayShares = await shares()

  await lightAt(window, DUSK)
  const dusk = await scene(window)
  const askDusk = dusk.characters.find((c) => c.key === 'ask/main')!
  const markerDusk = await markerFrameShown(window, askDusk)
  check(
    'J2.dusk',
    dusk.lighting.phase === 'dusk' && markerDusk >= 0,
    `phase=${dusk.lighting.phase} level=${dusk.lighting.level} markerFrame=${markerDusk}`
  )
  await shot(window, 'j2-dusk.png')

  await lightAt(window, NIGHT)
  const night = await scene(window)
  const askNight = night.characters.find((c) => c.key === 'ask/main')!
  const markerNight = await markerFrameShown(window, askNight)
  const nightShares = await shares()
  const nightBubble = await overlayCrop(night.bubbles.find((b) => b.key === 'ask/main')!)
  check(
    'J2.night',
    night.lighting.phase === 'night' && night.lighting.level === 31 && markerNight >= 0,
    `phase=${night.lighting.phase} level=${night.lighting.level} markerFrame=${markerNight} raisedHand=${askNight.raisedHand}`
  )
  check(
    'J2.glow-stronger',
    nightShares.every((n, i) => n > dayShares[i]! + 0.15),
    `glow share day ${dayShares.map((x) => x.toFixed(2)).join('/')} night ${nightShares.map((x) => x.toFixed(2)).join('/')}`
  )
  check(
    'J2.bubble-untinted',
    nightBubble === dayBubble,
    `approval bubble overlay pixels day ${dayBubble} night ${nightBubble}`
  )
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  await shot(window, 'j2-night.png')
  // Night still busy: let another chat / break happen and keep the cue clear.
  let nightMisses = 0
  const until2 = Date.now() + 4_000
  while (Date.now() < until2) {
    const a = (await scene(window)).characters.find((c) => c.key === 'ask/main')!
    if ((await markerFrameShown(window, a)) < 0) nightMisses++
  }
  check(
    'J2.cue-uncovered-night',
    nightMisses === 0,
    `marker not pixel-exact ${nightMisses}x in 4 s at night`
  )
  await shot(window, 'j2-night-later.png')
  expect(markerDusk).toBeGreaterThanOrEqual(0)
  expect(markerNight).toBeGreaterThanOrEqual(0)
  expect(nightMisses).toBe(0)
  for (let i = 0; i < nightShares.length; i++)
    expect(nightShares[i]!).toBeGreaterThan(dayShares[i]! + 0.15)
  expect(nightBubble).toBe(dayBubble)
  log(`CONSOLE_ERRORS=${JSON.stringify(errors)}`)
  log(`CONSOLE_WARNINGS=${JSON.stringify(warnings)}`)
  expect(errors).toEqual([])
})

test('J2b: started at 22:00 (env path) the office is night and the approval cue is exact', async () => {
  test.setTimeout(90_000)
  const window = await start({ env: { PIXEL_OFFICE_LOCAL_TIME: String(NIGHT) } })
  const lit = (await scene(window)).lighting
  await send(ev('SessionStart', 'ask'))
  await send(pre('ask', 'Edit', 'edit-ask'))
  await send(permission('ask'))
  await send(ev('SessionStart', 'ty-b'))
  await send(pre('ty-b', 'Edit', 'edit-b'))
  await expect
    .poll(async () => (await scene(window)).characters.filter((c) => c.state === 'seated').length)
    .toBe(2)
  await sleep(500)
  const ask = await char(window, 'ask/main')
  const marker = await markerFrameShown(window, ask)
  check(
    'J2b.env-night',
    lit.phase === 'night' && lit.localTimeOverride === NIGHT && marker >= 0,
    `lighting=${JSON.stringify(lit)} markerFrame=${marker} raisedHand=${ask.raisedHand}`
  )
  await shot(window, 'j2b-env-night.png')
  log(`CONSOLE_ERRORS=${JSON.stringify(errors)}`)
  log(`CONSOLE_WARNINGS=${JSON.stringify(warnings)}`)
  expect(lit.phase).toBe('night')
  expect(marker).toBeGreaterThanOrEqual(0)
  expect(errors).toEqual([])
})

function tray(app: ElectronApplication): Promise<TrayProbe | undefined> {
  return app.evaluate(() =>
    (
      globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
    ).__pixelOfficeTest?.tray()
  )
}
function clickTray(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate(
    (_e, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )
}
function clickAppMenu(app: ElectronApplication, id: string): Promise<boolean> {
  return app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    if (!item) return false
    item.click()
    return true
  }, id)
}
function appMenuLabels(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(({ Menu }) => {
    const out: string[] = []
    const walk = (m: Electron.Menu | null | undefined): void => {
      for (const i of m?.items ?? []) {
        if (i.label) out.push(i.label)
        walk(i.submenu)
      }
    }
    walk(Menu.getApplicationMenu())
    return out
  })
}

test('J3: settings — Ambient life off brings everyone back, Day/night off is day at night, Reduce motion stops ambience; no Sound toggle', async () => {
  test.setTimeout(180_000)
  const window = await start()
  const app = launched!.app
  // Sound not visible anywhere.
  const trayLabels = (await tray(app))!.labels
  const menuLabels = await appMenuLabels(app)
  const soundVisible = [...trayLabels, ...menuLabels].some((l) => /sound/i.test(l))
  check('J3.no-sound', !soundVisible, `tray: ${trayLabels.filter((l) => l !== '---').join(' | ')}`)
  expect(soundVisible).toBe(false)

  await busyOffice(window)
  await waitChat(window)
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  await shot(window, 'j3-before-life-off.png')

  // Ambient life off through the tray.
  const lifeLabel = (await tray(app))!.labels.find((l) => l.startsWith('Ambient life'))!
  const t0 = Date.now()
  expect(await clickTray(app, lifeLabel)).toBe(true)
  await expect.poll(async () => (await scene(window)).ambient.life, { timeout: 1_000 }).toBe(false)
  await expect
    .poll(
      async () => {
        const s = await scene(window)
        return s.bubbles.filter((b) => b.kind === 'chat').length + s.effects.particles
      },
      { timeout: 2_000, intervals: [50] }
    )
    .toBe(0)
  const stopMs = Date.now() - t0
  await expect
    .poll(
      async () =>
        (await scene(window)).characters
          .filter((c) => c.state !== 'seated' || c.routine !== 'none')
          .map((c) => `${c.key}:${c.state}:${c.routine}`),
      {
        timeout: 30_000
      }
    )
    .toEqual([])
  const backMs = Date.now() - t0
  // Stays that way for 5 s at ×10 routine speed (no breaks would start), typists still typing, glow kept.
  await setSpeed(window, SPEED)
  await window.evaluate(SAMPLER)
  await sleep(5_000)
  const off = await readSampler(window)
  const offScene = await scene(window)
  check(
    'J3.life-off',
    Object.keys(off.routines).length === 0 &&
      off.chats === 0 &&
      off.maxParticles === 0 &&
      offScene.effects.glows >= TYPISTS.length + 1,
    `chat+sparks gone in ${stopMs} ms, all seated in ${backMs} ms; next 5 s: routines=${Object.keys(off.routines).length} chats=${off.chats} sparks=${off.maxParticles}; glows=${offScene.effects.glows}`
  )
  await shot(window, 'j3-life-off.png')
  expect(Object.keys(off.routines)).toEqual([])
  expect(off.maxParticles).toBe(0)

  // Day/night off (app menu) at night → day lighting.
  await clickTray(app, lifeLabel)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(true)
  await lightAt(window, NIGHT)
  await shot(window, 'j3-night-daynight-on.png')
  expect(await clickAppMenu(app, 'day-night')).toBe(true)
  await expect
    .poll(async () => (await scene(window)).ambient.dayNight, { timeout: 1_000 })
    .toBe(false)
  await expect.poll(async () => (await scene(window)).lighting.level, { timeout: 3_000 }).toBe(0)
  await sleep(300)
  const neutral = (await scene(window)).lighting
  check(
    'J3.daynight-off',
    neutral.level === 0,
    `at 22:00 with Day/night off: lighting=${JSON.stringify(neutral)}`
  )
  await shot(window, 'j3-daynight-off-at-night.png')
  expect(await clickAppMenu(app, 'day-night')).toBe(true)
  await expect.poll(async () => (await scene(window)).lighting.level).toBe(31)

  // Reduce motion on → ambience behaves as off.
  await lightAt(window, DAY)
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await scene(window)).ambient.life, { timeout: 1_000 }).toBe(false)
  await expect
    .poll(
      async () =>
        (await scene(window)).characters.filter((c) => c.state !== 'seated' || c.routine !== 'none')
          .length,
      {
        timeout: 30_000
      }
    )
    .toBe(0)
  await window.evaluate(() => {
    const g = (window as unknown as { __ol: { timer: number } }).__ol
    clearInterval(g.timer)
  })
  await window.evaluate(SAMPLER)
  await setSpeed(window, SPEED)
  await sleep(5_000)
  const rm = await readSampler(window)
  check(
    'J3.reduce-motion',
    Object.keys(rm.routines).length === 0 && rm.maxParticles === 0 && rm.chats === 0,
    `5 s with Reduce motion at ×10: routines=${Object.keys(rm.routines).length} chats=${rm.chats} sparks=${rm.maxParticles}; glows=${(await scene(window)).effects.glows}`
  )
  await shot(window, 'j3-reduce-motion.png')
  expect(Object.keys(rm.routines)).toEqual([])
  expect(rm.maxParticles).toBe(0)
  // Reduce motion off again → sparks return live.
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  check('J3.reduce-motion-off', true, 'sparks back after Reduce motion off')
  log(`CONSOLE_ERRORS=${JSON.stringify(errors)}`)
  log(`CONSOLE_WARNINGS=${JSON.stringify(warnings)}`)
  expect(errors).toEqual([])
})

// ---- J4: real hide / minimise (spawned app, Chromium backgrounding on) ----------------------

interface Lite {
  bubbles: { key: string; kind: string }[]
  chars: { key: string; state: string; routine: string; anim: string; raisedHand: boolean }[]
}
const LITE = `(() => { const s = document.querySelector('[data-testid="office-canvas"]').pixelOfficeScene;
  return { bubbles: s.bubbles.map((b) => ({ key: b.key, kind: b.kind })),
    chars: s.characters.map((c) => ({ key: c.key, state: c.state, routine: c.routine, anim: c.anim, raisedHand: c.raisedHand })) } })()`
const canvasCall = (code: string): string =>
  `(() => { const c = document.querySelector('[data-testid="office-canvas"]'); ${code}; return true })()`

async function capture(app: Inspected, name: string): Promise<void> {
  mkdirSync(EVIDENCE, { recursive: true })
  const path = join(EVIDENCE, name)
  const b64 = await app.evaluate<string>(
    `${WIN}.webContents.capturePage().then((i) => i.toPNG().toString('base64'))`
  )
  writeFileSync(path, Buffer.from(b64, 'base64'))
  log(`SAVED=${path}`)
}

test('J4 @perf: hide / minimise during activity, then show — the scene catches up, no stale bubbles', async () => {
  test.setTimeout(180_000)
  const app = await spawnInspected()
  try {
    const tok = readToken(app.userDataDir)
    const post = (b: Record<string, unknown>): Promise<void> => send(b, app.port, tok)
    await app.evaluate(`(() => { const w = ${WIN}; global.__olErr = [];
      w.webContents.on('console-message', (...a) => { const e = a[0]; const level = e && typeof e === 'object' && 'level' in e ? e.level : a[1];
        const msg = e && typeof e === 'object' && 'message' in e ? e.message : a[2];
        if (level === 'error' || level === 'warning' || level === 3 || level === 2) global.__olErr.push(String(level) + ': ' + msg) });
      w.setContentSize(1000, 640); w.show(); w.focus(); return true })()`)
    await expect
      .poll(
        () =>
          inPage<boolean>(
            app,
            `!!document.querySelector('[data-testid="office-canvas"]')?.pixelOfficeScene`
          ),
        { timeout: 20_000 }
      )
      .toBe(true)
    await inPage(app, `window.pixelOffice.setPref('ambientLife', false)`)
    for (const id of ['talk-a', 'talk-b', 'rest-c', 'ty-b']) await post(ev('SessionStart', id))
    await post(pre('ty-b', 'Edit', 'e-b'))
    const lite = (): Promise<Lite> => inPage<Lite>(app, LITE)
    await expect
      .poll(async () => (await lite())?.chars.filter((c) => c.state === 'seated').length ?? 0, {
        timeout: 30_000
      })
      .toBe(4)
    await inPage(app, canvasCall(`c.pixelOfficeSetRoutineSpeed(${SPEED})`))
    await inPage(app, `window.pixelOffice.setPref('ambientLife', true)`)
    await expect
      .poll(async () => (await lite()).chars.filter((c) => c.routine === 'chat').length, {
        timeout: 60_000,
        intervals: [100]
      })
      .toBe(2)
    await inPage(app, canvasCall(`c.pixelOfficeSetRoutineSpeed(1)`))
    await expect
      .poll(async () => (await lite()).bubbles.some((b) => b.kind === 'chat'), {
        timeout: 20_000,
        intervals: [50]
      })
      .toBe(true)
    const before = await lite()
    const pair = before.chars.filter((c) => c.routine === 'chat').map((c) => c.key)
    await capture(app, 'j4-before-hide.png')

    // Hide mid-chat; while hidden: one chatter gets a tool, the other an approval, a newcomer
    // arrives and rest-c's session ends.
    await app.evaluate(onWindow('w.hide()'))
    await sleep(500)
    const [p1, p2] = pair.map((k) => k.split('/')[0]!)
    await post(pre(p1!, 'Edit', 'e-1'))
    await post(pre(p2!, 'Edit', 'e-2'))
    await post(permission(p2!))
    await post(ev('SessionStart', 'late'))
    await post(ev('SessionEnd', 'rest-c'))
    await sleep(4_000)
    const shownAt = Date.now()
    await app.evaluate(onWindow('w.show(); w.focus()'))
    let caught: number | undefined
    let state: Lite | undefined
    await expect
      .poll(
        async () => {
          state = await lite()
          const ok =
            !state.bubbles.some((b) => b.kind === 'chat') &&
            state.bubbles.some((b) => b.key === `${p2}/main` && b.kind === 'approval') &&
            state.chars.find((c) => c.key === `${p1}/main`)?.routine === 'none' &&
            state.chars.find((c) => c.key === `${p2}/main`)?.raisedHand === true &&
            state.chars.some((c) => c.key === 'late/main') &&
            !state.chars.some((c) => c.key === 'rest-c/main' && c.state !== 'leaving')
          if (ok && caught === undefined) caught = Date.now() - shownAt
          return ok
        },
        { timeout: 5_000, intervals: [25] }
      )
      .toBe(true)
    // No chat bubble comes back afterwards (stale bubble check, 2 s).
    let stale = 0
    const until = Date.now() + 2_000
    while (Date.now() < until) {
      const s = await lite()
      if (s.bubbles.some((b) => b.kind === 'chat' && pair.includes(b.key))) stale++
      await sleep(50)
    }
    check(
      'J4.hide-show',
      caught !== undefined && caught <= 1_000 && stale === 0,
      `caught up ${caught} ms after show; chatters ${pair.join(' & ')} → ${JSON.stringify(state!.chars.filter((c) => pair.includes(c.key)))}; stale chat bubbles in 2 s: ${stale}`
    )
    await sleep(3_000)
    await capture(app, 'j4-after-show.png')
    expect(caught!).toBeLessThanOrEqual(1_000)
    expect(stale).toBe(0)

    // Minimise while late rests on a break; a prompt for it while minimised → back to work on restore.
    await post(ev('UserPromptSubmit', p2!, { prompt: 'x' }))
    await post(pre(p2!, 'Edit', 'e-3'))
    await inPage(app, canvasCall(`c.pixelOfficeSetRoutineSpeed(${SPEED})`))
    await expect
      .poll(
        async () => (await lite()).chars.find((c) => c.key === 'late/main')?.routine ?? 'none',
        { timeout: 60_000, intervals: [100] }
      )
      .not.toBe('none')
    await app.evaluate(onWindow('w.minimize()'))
    await sleep(500)
    await post(pre('late', 'Edit', 'e-late'))
    await sleep(3_000)
    const restoredAt = Date.now()
    await app.evaluate(onWindow('if (w.isMinimized()) w.restore(); w.show(); w.focus()'))
    let back: number | undefined
    await expect
      .poll(
        async () => {
          const c = (await lite()).chars.find((x) => x.key === 'late/main')
          const ok = c?.routine === 'none' && (c.state === 'returning' || c.state === 'seated')
          if (ok && back === undefined) back = Date.now() - restoredAt
          return ok
        },
        { timeout: 5_000, intervals: [25] }
      )
      .toBe(true)
    await expect
      .poll(async () => (await lite()).chars.find((x) => x.key === 'late/main')?.anim, {
        timeout: 15_000
      })
      .toBe('type')
    check(
      'J4.minimise-restore',
      back !== undefined && back <= 1_000,
      `late left its break ${back} ms after restore and is typing`
    )
    await capture(app, 'j4-after-restore.png')
    expect(back!).toBeLessThanOrEqual(1_000)
    const errs = await app.evaluate<string[]>('global.__olErr')
    log(`CONSOLE_ERRORS(J4)=${JSON.stringify(errs)}`)
    expect(errs.filter((e) => e.startsWith('error') || e.startsWith('3'))).toEqual([])
  } finally {
    await app.dispose()
  }
})
