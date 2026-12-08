// office-life US-005: day/night lighting in the built app (isolated userData, real hook events
// over TCP). The local time comes from the gated `PIXEL_OFFICE_LOCAL_TIME` env (E2E default noon,
// see helpers) or the gated `pixelOfficeSetLocalTime` probe (same gate as the scene summary).
// - AC1/AC3: dawn / day / dusk / night (env path once, probe for the rest) with an approval
//   pending, a selected character, a working one and resting ones on breaks → full-window
//   screenshots in .10x/evidence/office-life/US-005-<phase>.png; summary phase / level as
//   `lightingAt` says. No visible jump at the phase boundaries (whole frame identical across
//   each boundary minute, one ramp step changes every pixel by a few levels at most).
// - AC2: by night the `!` marker, the waiting cluster's floor tint and the selection outline keep
//   their exact day pixels on the world canvas, and the overlay (nameplates, bubbles) is
//   pixel-identical day vs night — while the room and the characters are tinted.
// - AC4/AC5: with the loop idle, the lighting follows the wall clock: a level change lands at
//   its minute (wall-clock timer, not a loop tick), a clock jump (page `Date` shifted, no probe
//   call) is applied within 60 s, one full redraw each and no loop ticks in between.
// - Day/night off → day even at night; toggling it redraws the whole frame.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  type Pose
} from '../src/renderer/engine/characters'
import { clusterTintRect, markerPosition } from '../src/renderer/engine/cues'
import { lightingAt } from '../src/renderer/engine/lighting'
import { paintFloorOnly, paintRoom } from '../src/renderer/engine/room'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { MARKER_FRAMES, PALETTE } from '../src/renderer/engine/sprites'
import type { UiPrefs } from '../src/shared/types'
import { launchApp, NO_BREAKS, postEvent, projectRoot, readToken, waitSettled } from './helpers'
import type { LaunchedApp } from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-life')

const DAWN = 6 * 60
const DAY = 12 * 60
const DUSK = 18 * 60
const NIGHT = 22 * 60

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  expect(errors).toEqual([])
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(
  options: { env?: Record<string, string>; prefs?: Partial<UiPrefs> } = {}
): Promise<Page> {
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
const permission = (s: string): Record<string, unknown> =>
  ev('Notification', s, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
const pre = (s: string, tool: string, id: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'npm test', file_path: '/Users/dev/work/src/app.ts' }
  })

type Char = SceneSummary['characters'][number]
type Lit = SceneSummary['lighting']

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function char(window: Page, key: string): Promise<Char> {
  const c = (await scene(window)).characters.find((ch) => ch.key === key)
  if (!c) throw new Error(`no character ${key}`)
  return c
}

async function setLocalTime(window: Page, minutes: number | null): Promise<void> {
  await canvas(window).evaluate((el, m) => {
    ;(
      el as unknown as { pixelOfficeSetLocalTime: (m: number | null) => void }
    ).pixelOfficeSetLocalTime(m)
  }, minutes)
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await canvas(window).evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

async function setRoutineSpeed(window: Page, speed: number): Promise<void> {
  await canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(value)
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

interface DrawStats {
  draws: number
  fullDraws: number
}

function drawStats(window: Page): Promise<DrawStats> {
  return canvas(window).evaluate((el) => {
    const s = (el as unknown as { pixelOfficeDrawStats: DrawStats }).pixelOfficeDrawStats
    return { draws: s.draws, fullDraws: s.fullDraws }
  })
}

/**
 * Resolves after two animation frames (a pending draw has happened). Uses the page's own
 * requestAnimationFrame when a tick counter wrapped it, so these frames are not counted as ticks.
 */
async function frames(window: Page): Promise<void> {
  await window.evaluate(
    () =>
      new Promise<void>((done) => {
        const g = window as unknown as { __rawRaf?: typeof requestAnimationFrame }
        const raf = g.__rawRaf ?? requestAnimationFrame
        raf(() => raf(() => done()))
      })
  )
}

/** The lighting `key` of a summary (`day`, `night`, else phase:level; see engine/lighting). */
const drawnKey = (l: Lit): string =>
  l.level === 0 ? 'day' : l.level === 31 ? 'night' : `${l.phase}:${l.level}`

/**
 * Sets the probe time and waits until that lighting is drawn: a change of the drawn level is a
 * full redraw (the loop may be sleeping on a sprite timer, so frames alone are not enough).
 */
async function lightAt(window: Page, minutes: number): Promise<Lit> {
  const was = (await scene(window)).lighting
  const before = await drawStats(window)
  await setLocalTime(window, minutes)
  const want = lightingAt(minutes)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({ phase: want.phase, level: want.level, localTimeOverride: minutes })
  if (drawnKey(was) !== want.key) {
    await expect
      .poll(async () => (await drawStats(window)).fullDraws)
      .toBeGreaterThan(before.fullDraws)
  }
  await frames(window)
  return (await scene(window)).lighting
}

/** Colours (#rrggbb) of world pixels on the visible world canvas, read in one go (one frame). */
function worldPixels(window: Page, points: readonly { x: number; y: number }[]): Promise<string[]> {
  return canvas(window).evaluate((el, pts) => {
    const c = el as HTMLCanvasElement
    const s = Number(c.dataset['scale'])
    const ctx = c.getContext('2d')!
    return pts.map(({ x, y }) => {
      const d = ctx.getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
      return `#${[d[0]!, d[1]!, d[2]!].map((v) => v.toString(16).padStart(2, '0')).join('')}`
    })
  }, points)
}

// --- Snapshots kept in the page (canvases are large; only the differences come back) ---------

type CanvasName = 'world' | 'overlay'

/** Stores the current pixels of the world or overlay canvas in the page under `name`. */
async function snapshot(window: Page, which: CanvasName, name: string): Promise<void> {
  await window.evaluate(
    ([w, n]) => {
      const el = document.querySelector<HTMLCanvasElement>(
        `[data-testid="${w === 'world' ? 'office-canvas' : 'office-overlay'}"]`
      )!
      const g = window as unknown as { __snaps?: Record<string, ImageData> }
      g.__snaps ??= {}
      g.__snaps[n] = el.getContext('2d')!.getImageData(0, 0, el.width, el.height)
    },
    [which, name] as const
  )
}

interface Diff {
  total: number
  differing: number
  /** Largest per-channel difference. */
  maxDelta: number
  /** Bounding box (device px) of the differing pixels, or null. */
  box: { x: number; y: number; w: number; h: number } | null
}

/** Pixel differences between two stored snapshots (same canvas size required). */
function diff(window: Page, a: string, b: string): Promise<Diff> {
  return window.evaluate(
    ([na, nb]) => {
      const g = window as unknown as { __snaps: Record<string, ImageData> }
      const x = g.__snaps[na]!
      const y = g.__snaps[nb]!
      if (x.width !== y.width || x.height !== y.height) {
        return { total: -1, differing: -1, maxDelta: -1, box: null }
      }
      let differing = 0
      let maxDelta = 0
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -1
      let y1 = -1
      for (let i = 0; i < x.data.length; i += 4) {
        let d = 0
        for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(x.data[i + k]! - y.data[i + k]!))
        if (d > 0) {
          differing++
          maxDelta = Math.max(maxDelta, d)
          const p = i / 4
          const px = p % x.width
          const py = Math.floor(p / x.width)
          x0 = Math.min(x0, px)
          y0 = Math.min(y0, py)
          x1 = Math.max(x1, px)
          y1 = Math.max(y1, py)
        }
      }
      return {
        total: x.width * x.height,
        differing,
        maxDelta,
        box: differing > 0 ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null
      }
    },
    [a, b] as const
  )
}

// --- Cue probes --------------------------------------------------------------------------------

type Box = { x: number; y: number; w: number; h: number }
const boxOf = (c: { x: number; y: number; pose: string }): Box => {
  const offset = POSE_OFFSET[c.pose as Pose]
  return { x: c.x + offset.x, y: c.y + offset.y, w: CHARACTER_WIDTH, h: CHARACTER_HEIGHT }
}

/** Clicks a character's head through the current scale, DPR and letterbox. */
async function clickCharacter(window: Page, key: string): Promise<void> {
  const s = await scene(window)
  const c = s.characters.find((ch) => ch.key === key)!
  const b = boxOf(c)
  const view = s.view!
  const area = (await window.getByTestId('office-view').boundingBox())!
  const cssPerWorld = view.scale / view.dpr
  await window.mouse.click(
    area.x + view.left + (b.x + 8 + 0.5) * cssPerWorld,
    area.y + view.top + (b.y + 7 + 0.5) * cssPerWorld
  )
}

/** Opaque pixels of marker frame `f` with their palette colours, relative to its top-left. */
const markerOpaque = (f: 0 | 1): { dx: number; dy: number; colour: string }[] =>
  MARKER_FRAMES[f].rows.flatMap((row, dy) =>
    [...row].flatMap((key, dx) => (key === '.' ? [] : [{ dx, dy, colour: PALETTE[key]! }]))
  )

/**
 * Which marker frame of `c` the canvas shows with every opaque pixel in its exact palette colour
 * (both frames read in one go), or -1 when neither is drawn untinted.
 */
async function markerFrameShown(window: Page, c: Char): Promise<number> {
  const frames01 = ([0, 1] as const).map((f) => {
    const at = markerPosition({ x: c.x, y: c.y, pose: c.pose as Pose }, f)
    return markerOpaque(f).map((p) => ({ x: at.x + p.dx, y: at.y + p.dy, colour: p.colour }))
  })
  const all = [...frames01[0]!, ...frames01[1]!]
  const got = await worldPixels(window, all)
  const n0 = frames01[0]!.length
  for (const f of [0, 1]) {
    const want = frames01[f]!
    const seen = f === 0 ? got.slice(0, n0) : got.slice(n0)
    if (want.every((p, i) => seen[i] === p.colour.toLowerCase())) return f
  }
  return -1
}

/** Bare-floor pixels on the bottom edge of a cluster's tint rect (no room furniture there). */
function tintEdge(cluster: number): { x: number; y: number }[] {
  const rect = clusterTintRect(cluster)!
  const room = paintRoom()
  const floor = paintFloorOnly()
  const y = rect.y + rect.h - 1
  const out: { x: number; y: number }[] = []
  for (let x = rect.x + 1; x < rect.x + rect.w - 1; x++) {
    const i = (y * room.width + x) * 4
    if ([0, 1, 2].every((k) => room.data[i + k] === floor.data[i + k])) out.push({ x, y })
  }
  return out
}

/** World positions of pure-white (selection outline) pixels around a character. */
function outlinePixels(window: Page, key: string): Promise<string[]> {
  return canvas(window).evaluate((el, k) => {
    const cv = el as HTMLCanvasElement & { pixelOfficeScene: SceneSummary }
    const c = cv.pixelOfficeScene.characters.find((ch) => ch.key === k)
    if (!c) return []
    const offsets: Record<string, number> = { sitDown: -5, sitUp: -14 }
    const top = c.y + (offsets[c.pose] ?? -8)
    const s = Number(cv.dataset['scale'])
    const ctx = cv.getContext('2d')!
    const out: string[] = []
    for (let y = top - 1; y <= top + 24; y++) {
      for (let x = c.x - 1; x <= c.x + 16; x++) {
        if (x < 0 || y < 0) continue
        const d = ctx.getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
        if (d[0] === 255 && d[1] === 255 && d[2] === 255) out.push(`${x},${y}`)
      }
    }
    return out
  }, key)
}

/** Pixels of a character's sprite box (world px), for "the character is tinted" checks. */
async function bodyPixels(window: Page, c: Char): Promise<string[]> {
  const b = boxOf(c)
  const pts: { x: number; y: number }[] = []
  for (let y = b.y + 6; y < b.y + b.h - 2; y++) {
    for (let x = b.x + 3; x < b.x + b.w - 3; x++) pts.push({ x, y })
  }
  return worldPixels(window, pts)
}

// ---------------------------------------------------------------------------------------------

test('AC1/AC3: each phase drawn with every cue on screen — screenshots per phase (env path + probe)', async () => {
  test.setTimeout(120_000)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  // Env path: the app starts at 22:00 local (night) without any probe call.
  const window = await start({ env: { PIXEL_OFFICE_LOCAL_TIME: String(NIGHT) } })
  expect((await scene(window)).lighting).toEqual({
    phase: 'night',
    level: 31,
    localTimeOverride: NIGHT
  })
  // Approval pending (marker, raised hand, approval bubble, cluster tint).
  await send(ev('SessionStart', 'ask'))
  await send(pre('ask', 'Edit', 'edit-0'))
  await send(permission('ask'))
  // Working (tool bubble, typing at a lit screen).
  await send(ev('SessionStart', 'work'))
  await send(pre('work', 'Edit', 'edit-1'))
  // Resting (breaks), one of them selected.
  for (const id of ['sel', 'rest-a', 'rest-b', 'rest-c']) {
    await send(ev('SessionStart', id))
    await send(ev('Stop', id))
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '6')
  // Select `sel` while it sits at its desk (before its first break, 15–25 s at normal speed).
  await expect.poll(async () => (await char(window, 'sel/main')).state).toBe('seated')
  await clickCharacter(window, 'sel/main')
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'sel')
  // Breaks within seconds from now on (routine timers ×10; walking keeps its speed).
  await setRoutineSpeed(window, 10)

  const phases: [string, number][] = [
    ['night', NIGHT],
    ['dawn', DAWN],
    ['day', DAY],
    ['dusk', DUSK]
  ]
  const levels: Record<string, Lit> = {}
  for (const [phase, minutes] of phases) {
    // The night shot is the env start time (no probe call); the others go through the probe.
    if (phase !== 'night') await lightAt(window, minutes)
    const want = lightingAt(minutes)
    const lit = (await scene(window)).lighting
    expect(lit).toEqual({ phase: want.phase, level: want.level, localTimeOverride: minutes })
    levels[phase] = lit
    // Someone on a break, the waiting one at its desk with its hand up.
    await expect
      .poll(async () => (await scene(window)).characters.some((c) => c.routine !== 'none'), {
        timeout: 20_000
      })
      .toBe(true)
    const s = await scene(window)
    expect(s.characters.find((c) => c.key === 'ask/main')).toMatchObject({
      raisedHand: true,
      state: 'seated',
      attention: 'waiting'
    })
    expect(s.bubbles.map((b) => `${b.key}:${b.kind}`)).toEqual(
      expect.arrayContaining(['ask/main:approval', 'work/main:tool'])
    )
    expect(await outlinePixels(window, 'sel/main')).not.toHaveLength(0)
    await window.screenshot({ path: join(EVIDENCE_DIR, `US-005-${phase}.png`) })
  }
  expect(levels).toEqual({
    night: { phase: 'night', level: 31, localTimeOverride: NIGHT },
    dawn: { phase: 'dawn', level: 16, localTimeOverride: DAWN },
    day: { phase: 'day', level: 0, localTimeOverride: DAY },
    dusk: { phase: 'dusk', level: 16, localTimeOverride: DUSK }
  })
  // The probe reaches night too (same drawn lighting as the env start).
  expect(await lightAt(window, NIGHT)).toEqual(levels['night'])
})

test('AC2: by night the marker, the waiting cluster tint, the selection outline and the overlay keep their day pixels', async () => {
  test.setTimeout(90_000)
  const window = await start({ prefs: NO_BREAKS })
  await send(ev('SessionStart', 'ask'))
  await send(pre('ask', 'Edit', 'edit-0'))
  await send(permission('ask'))
  await send(ev('SessionStart', 'work'))
  await send(pre('work', 'Read', 'read-1'))
  await send(ev('SessionStart', 'sel'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '3')
  await waitSettled(window)
  // Wait age in minutes (`3m`): the nameplate text changes once a minute, not every second.
  await setClockOffset(window, 3 * 60_000)
  await clickCharacter(window, 'sel/main')
  await expect(window.getByTestId('detail-panel')).toHaveAttribute('data-session-id', 'sel')
  await expect
    .poll(async () => (await scene(window)).bubbles.map((b) => `${b.key}:${b.kind}`).sort())
    .toEqual(['ask/main:approval', 'work/main:tool'])
  const ask = await char(window, 'ask/main')
  const sel = await char(window, 'sel/main')
  const edge = tintEdge(ask.cluster)

  interface Cues {
    markerFrames: number[]
    tint: string[]
    /** Distinct outline shapes seen (the selected agent breathes: two idle frames, 1.6 s). */
    outlines: string[]
    body: string[]
  }
  const cuesNow = async (): Promise<Cues> => {
    const markerFrames: number[] = []
    const outlines = new Set<string>()
    // 2 s at 100 ms: both idle frames (the second lasts 0.35 s) and both marker frames.
    for (let i = 0; i < 20; i++) {
      if (i % 3 === 0) markerFrames.push(await markerFrameShown(window, ask))
      outlines.add((await outlinePixels(window, 'sel/main')).join(' '))
      await window.waitForTimeout(100)
    }
    return {
      markerFrames,
      tint: await worldPixels(window, edge),
      outlines: [...outlines].sort(),
      body: await bodyPixels(window, sel)
    }
  }

  await lightAt(window, DAY)
  const day = await cuesNow()
  await snapshot(window, 'world', 'world-day')
  await snapshot(window, 'overlay', 'day')
  await lightAt(window, NIGHT)
  await snapshot(window, 'world', 'world-night')
  await snapshot(window, 'overlay', 'night')
  const night = await cuesNow()
  await lightAt(window, DAY)
  await snapshot(window, 'overlay', 'day2')

  // The room and the characters are tinted (the check is not vacuous) …
  const world = await diff(window, 'world-day', 'world-night')
  expect(world.differing).toBeGreaterThan(world.total * 0.8)
  const bodyChanged = day.body.filter((p, i) => p !== night.body[i]).length
  expect(bodyChanged).toBeGreaterThan(day.body.length / 2)
  // … the cues are not. Marker: every sample shows a frame in its exact palette colours.
  expect(day.markerFrames).not.toContain(-1)
  expect(night.markerFrames).not.toContain(-1)
  // Waiting cluster floor tint: the bare-floor edge pixels in the tint colour by day keep it.
  const tintColour = day.tint
    .slice()
    .sort(
      (a, b) => day.tint.filter((x) => x === b).length - day.tint.filter((x) => x === a).length
    )[0]
  const tinted = day.tint.flatMap((colour, i) => (colour === tintColour ? [i] : []))
  expect(tinted.length).toBeGreaterThan(10)
  expect(tinted.map((i) => night.tint[i])).toEqual(tinted.map(() => tintColour))
  // Selection outline: the same white pixels at the same places (per idle frame).
  for (const shape of day.outlines) expect(shape.split(' ').length).toBeGreaterThan(10)
  expect(night.outlines).toEqual(day.outlines)
  // Overlay (nameplates, bubbles): pixel-identical (a wait-age minute tick between the day and
  // night snapshots is allowed for by a second day snapshot taken after the night one).
  const overlay = await diff(window, 'day', 'night')
  const overlayAfter = await diff(window, 'night', 'day2')
  expect(overlay.total).toBeGreaterThan(0)
  expect(Math.min(overlay.differing, overlayAfter.differing)).toBe(0)
})

test('AC4/AC5: idle office — the lighting follows the wall clock at its minute and after a clock jump, one full redraw each, no ticks in between', async () => {
  test.setTimeout(120_000)
  // Empty office: nothing animates (a seated agent's idle frames would keep the loop sleeping).
  const window = await start({ prefs: NO_BREAKS })
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle', { timeout: 10_000 })

  // A dusk minute where the drawn level changes; the page clock is set 10 s before it.
  let change = DUSK + 1
  while (lightingAt(change).key === lightingAt(change - 1).key) change++
  const before = lightingAt(change - 1)
  const after = lightingAt(change)
  // The page `Date` (no-argument constructor only, what the lighting reads) is shifted to a
  // chosen local time; `Date.now` (attention clock, timers) is untouched. The shift is changed
  // later without calling the probe: that is the clock jump.
  await window.evaluate(() => {
    const g = window as unknown as {
      Date: DateConstructor
      __realDate?: DateConstructor
      __dateShift: number
    }
    if (g.__realDate) return
    const Real = g.Date
    g.__realDate = Real
    g.__dateShift = 0
    class Shifted extends Real {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(Real.now() + g.__dateShift)
        else super(...(args as [number]))
      }
    }
    g.Date = Shifted as DateConstructor
  })
  /** Shifts the page clock so it reads `minutes` (+ `seconds`) local time now. */
  const clockTo = (minutes: number, seconds: number): Promise<void> =>
    window.evaluate(
      ([m, s]) => {
        const g = window as unknown as { __realDate: DateConstructor; __dateShift: number }
        const d = new g.__realDate()
        const now =
          d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60_000
        const want = m + s / 60
        g.__dateShift = ((((want - now) % 1440) + 1440) % 1440) * 60_000
      },
      [minutes, seconds] as const
    )
  // Count loop ticks (rAF callbacks) and world draws with their page times.
  await window.evaluate(() => {
    const g = window as unknown as {
      __ticks?: { at: number; drew: boolean }[]
      requestAnimationFrame: typeof requestAnimationFrame
    }
    if (g.__ticks) return
    const ticks: { at: number; drew: boolean }[] = (g.__ticks = [])
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeDrawStats: { draws: number }
    }
    const raf = g.requestAnimationFrame.bind(g)
    ;(g as unknown as { __rawRaf: typeof requestAnimationFrame }).__rawRaf = raf
    g.requestAnimationFrame = (cb: FrameRequestCallback): number =>
      raf((t: number) => {
        const n = el.pixelOfficeDrawStats.draws
        const at = performance.now()
        cb(t)
        ticks.push({ at, drew: el.pixelOfficeDrawStats.draws > n })
      })
  })
  const ticksSince = (t: number): Promise<{ at: number; drew: boolean }[]> =>
    window.evaluate(
      (from) =>
        (window as unknown as { __ticks: { at: number; drew: boolean }[] }).__ticks.filter(
          (x) => x.at >= from
        ),
      t
    )
  const pageNow = (): Promise<number> => window.evaluate(() => performance.now())
  const lighting = async (): Promise<Lit> => (await scene(window)).lighting

  // Back to the (shifted) wall clock: 10 s before the level change.
  await clockTo(change - 1, 50)
  await setLocalTime(window, null)
  await expect
    .poll(lighting)
    .toEqual({ phase: before.phase, level: before.level, localTimeOverride: null })
  await frames(window)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')

  // The level changes at its minute through the wall-clock timer (the loop is idle).
  const s0 = await drawStats(window)
  const t0 = await pageNow()
  await expect
    .poll(async () => (await lighting()).level, { timeout: 15_000, intervals: [100] })
    .toBe(after.level)
  await frames(window)
  const ticks1 = await ticksSince(t0)
  const s1 = await drawStats(window)
  const changedAt = ticks1.find((x) => x.drew)?.at ?? NaN
  expect(changedAt - t0).toBeGreaterThan(8_000)
  expect(changedAt - t0).toBeLessThan(12_500)
  expect({ draws: s1.draws - s0.draws, full: s1.fullDraws - s0.fullDraws }).toEqual({
    draws: 1,
    full: 1
  })
  expect(ticks1.filter((x) => !x.drew)).toHaveLength(0)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')

  // Clock jump to 22:00 (sleep / wake, time zone): no probe call, the timer picks it up ≤ 60 s.
  await clockTo(NIGHT, 0)
  const tJ = await pageNow()
  await expect
    .poll(lighting, { timeout: 65_000, intervals: [250] })
    .toEqual({ phase: 'night', level: 31, localTimeOverride: null })
  await frames(window)
  const ticks2 = await ticksSince(tJ)
  const s2 = await drawStats(window)
  const jumpedAt = ticks2.find((x) => x.drew)?.at ?? NaN
  expect(jumpedAt - tJ).toBeLessThanOrEqual(60_500)
  // AC5: between the two lighting checks nothing ticked or drew; one full redraw for the jump.
  expect({ draws: s2.draws - s1.draws, full: s2.fullDraws - s1.fullDraws }).toEqual({
    draws: 1,
    full: 1
  })
  expect(ticks2.filter((x) => !x.drew)).toHaveLength(0)
  // The two lighting redraws were ≥ ~1 min apart (the timer re-armed for 60 s at the change).
  expect(jumpedAt - changedAt).toBeGreaterThan(55_000)
  console.log(
    '[US-005 AC4/AC5]',
    JSON.stringify({
      change: `${Math.floor(change / 60)}:${String(change % 60).padStart(2, '0')}`,
      levelChangeAfterMs: Math.round(changedAt - t0),
      jumpAppliedAfterMs: Math.round(jumpedAt - tJ),
      ticks: ticks1.length + ticks2.length
    })
  )
})

test('AC1 + day/night off: off → day even at night, a toggle redraws the whole frame; no visible jump at the phase boundaries', async () => {
  test.setTimeout(90_000)
  const window = await start({
    env: { PIXEL_OFFICE_LOCAL_TIME: String(NIGHT) },
    prefs: { ...NO_BREAKS, dayNight: false }
  })
  // Empty office: nothing animates, so whole frames compare exactly.
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle', { timeout: 10_000 })
  expect((await scene(window)).ambient.dayNight).toBe(false)
  expect((await scene(window)).lighting).toEqual({
    phase: 'day',
    level: 0,
    localTimeOverride: NIGHT
  })
  await snapshot(window, 'world', 'off')

  // On → night, one full redraw.
  let s0 = await drawStats(window)
  await setPref(window, 'dayNight', true)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({ phase: 'night', level: 31, localTimeOverride: NIGHT })
  await frames(window)
  let s1 = await drawStats(window)
  expect(s1.fullDraws - s0.fullDraws).toBeGreaterThanOrEqual(1)
  expect(s1.draws - s0.draws).toBe(s1.fullDraws - s0.fullDraws)
  await snapshot(window, 'world', 'on')
  const dark = await diff(window, 'off', 'on')
  expect(dark.differing).toBeGreaterThan(dark.total * 0.8)

  // Off again → exactly the day frame, one full redraw.
  s0 = s1
  await setPref(window, 'dayNight', false)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({ phase: 'day', level: 0, localTimeOverride: NIGHT })
  await frames(window)
  s1 = await drawStats(window)
  expect(s1.fullDraws - s0.fullDraws).toBeGreaterThanOrEqual(1)
  expect(s1.draws - s0.draws).toBe(s1.fullDraws - s0.fullDraws)
  await snapshot(window, 'world', 'off2')
  expect((await diff(window, 'off', 'off2')).differing).toBe(0)
  // The probe does not override the preference: still day at night.
  await setLocalTime(window, 23 * 60)
  await frames(window)
  expect((await scene(window)).lighting).toMatchObject({ phase: 'day', level: 0 })

  // AC1 smoothness (day/night on): the frame is identical across each phase boundary minute,
  // and one ramp step changes any pixel by only a few levels.
  await setPref(window, 'dayNight', true)
  await expect.poll(async () => (await scene(window)).ambient.dayNight).toBe(true)
  const boundaries = [5 * 60, 7 * 60, 17 * 60, 19 * 60]
  const jumps: Record<string, number> = {}
  for (const m of boundaries) {
    await lightAt(window, m - 1)
    await snapshot(window, 'world', 'a')
    await lightAt(window, m)
    await snapshot(window, 'world', 'b')
    jumps[`${m / 60}:00`] = (await diff(window, 'a', 'b')).differing
  }
  expect(jumps).toEqual({ '5:00': 0, '7:00': 0, '17:00': 0, '19:00': 0 })
  // Largest single step inside the dusk ramp.
  let steps = 0
  let worst = 0
  for (let m = 17 * 60 + 1; m < 19 * 60; m++) {
    if (lightingAt(m).key === lightingAt(m - 1).key) continue
    await lightAt(window, m - 1)
    await snapshot(window, 'world', 'a')
    await lightAt(window, m)
    await snapshot(window, 'world', 'b')
    worst = Math.max(worst, (await diff(window, 'a', 'b')).maxDelta)
    steps++
    if (steps >= 6) break
  }
  console.log('[US-005 AC1 ramp]', JSON.stringify({ steps, worstChannelDelta: worst }))
  expect(worst).toBeGreaterThan(0)
  expect(worst).toBeLessThanOrEqual(24)
})
