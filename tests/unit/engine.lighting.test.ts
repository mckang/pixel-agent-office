// office-life US-005 (T1): day/night lighting — phases, interpolation and 32-level quantisation
// (pure `lighting.ts`), the next-change computation the wall-clock timer uses (AC5: at most once a
// minute), the world renderer's lit frame (room, characters and props tinted; the waiting cluster
// tint, the selection outline and the `!` markers identical day vs night — AC2), day/night off ≡
// day, and the mandatory partial-vs-full pixel equivalence with lighting at several levels incl.
// level changes in the middle of a sequence. Also the test-only local time gate (AC3).
import { beforeAll, describe, expect, it } from 'vitest'
import { ALL_ANIMS, ALL_POSES, type Pose } from '../../src/renderer/engine/characters'
import { clusterTintRect, markerPosition, paintClusterTint } from '../../src/renderer/engine/cues'
import { CLUSTERS, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import {
  DAY_LIGHTING,
  DAWN_START,
  DAY_START,
  DUSK_START,
  LAMP_POOLS,
  LIGHTING_RECHECK_MS,
  LIGHT_LEVELS,
  NIGHT_START,
  NIGHT_TINT,
  WINDOW_POOLS,
  addPool,
  lightingAt,
  lightingWakeMs,
  litRoom,
  localMinutesOf,
  minuteOfDay,
  msUntilLightingChange,
  multiplied,
  type Lighting
} from '../../src/renderer/engine/lighting'
import { SELECTION } from '../../src/renderer/engine/palette'
import { createBuffer, hexToRgb, paintFloorOnly, paintRoom } from '../../src/renderer/engine/room'
import { MARKER_FRAMES } from '../../src/renderer/engine/sprites'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import type { Character } from '../../src/renderer/engine/sim'
import {
  LOCAL_TIME_ENV,
  SCENE_PROBE_ENV,
  DEMO_ENV,
  instrumentArg,
  instrumentationFor,
  localTimeOf
} from '../../src/main/demo/gate'
import {
  fakeCanvasFactory,
  fakeTarget,
  firstDifference,
  installImageData,
  type FakeContext
} from './fakeCanvas'

beforeAll(installImageData)

const hm = (h: number, m = 0): number => h * 60 + m
const MAX = LIGHT_LEVELS - 1

// --- lightingAt ------------------------------------------------------------------------------

describe('lightingAt: phases and boundaries (AC1)', () => {
  it('fixed boundaries: dawn 05–07, day 07–17, dusk 17–19, night 19–05', () => {
    const phase = (m: number): string => lightingAt(m).phase
    expect(phase(hm(4, 59))).toBe('night')
    expect(phase(DAWN_START)).toBe('dawn')
    expect(phase(hm(6, 59))).toBe('dawn')
    expect(phase(DAY_START)).toBe('day')
    expect(phase(hm(12))).toBe('day')
    expect(phase(hm(16, 59))).toBe('day')
    expect(phase(DUSK_START)).toBe('dusk')
    expect(phase(hm(18, 59))).toBe('dusk')
    expect(phase(NIGHT_START)).toBe('night')
    expect(phase(hm(23, 59))).toBe('night')
    expect(phase(0)).toBe('night')
  })

  it('day is the identity: level 0, white tint, no lamps, no window light', () => {
    for (const m of [DAY_START, hm(12), hm(16, 59)]) {
      expect(lightingAt(m)).toEqual(DAY_LIGHTING)
    }
    expect(DAY_LIGHTING).toMatchObject({
      phase: 'day',
      level: 0,
      tint: [255, 255, 255],
      strength: 0,
      lamps: false,
      window: 0,
      key: 'day'
    })
  })

  it('night is full darkness with the night tint and the lamps on', () => {
    for (const m of [NIGHT_START, hm(23), 0, hm(4, 59)]) {
      expect(lightingAt(m)).toMatchObject({
        phase: 'night',
        level: MAX,
        tint: NIGHT_TINT,
        strength: 1,
        lamps: true,
        window: 0,
        key: 'night'
      })
    }
  })

  it('dawn and dusk ramp linearly and meet night and day at their boundaries', () => {
    expect(lightingAt(DAWN_START).level).toBe(MAX)
    expect(lightingAt(DAWN_START).key).toBe('night')
    expect(lightingAt(hm(6)).level).toBe(Math.round(MAX / 2))
    expect(lightingAt(hm(6, 59)).level).toBe(0)
    expect(lightingAt(DUSK_START).level).toBe(0)
    expect(lightingAt(DUSK_START).key).toBe('day')
    expect(lightingAt(hm(18)).level).toBe(Math.round(MAX / 2))
    expect(lightingAt(hm(18, 59)).level).toBe(MAX)
    // Monotonic: dawn gets lighter, dusk darker.
    for (let m = DAWN_START + 1; m < DAY_START; m++) {
      expect(lightingAt(m).level).toBeLessThanOrEqual(lightingAt(m - 1).level)
    }
    for (let m = DUSK_START + 1; m < NIGHT_START; m++) {
      expect(lightingAt(m).level).toBeGreaterThanOrEqual(lightingAt(m - 1).level)
    }
    // Lamps fade with the darkness; the window light peaks mid-ramp and is 0 at both ends.
    expect(lightingAt(hm(18)).lamps).toBe(true)
    expect(lightingAt(hm(18)).window).toBeGreaterThan(0.9)
    expect(lightingAt(hm(6)).window).toBeGreaterThan(0.9)
  })

  it('no visible jump: from one minute to the next, at most one level and a small tint step', () => {
    let steps = 0
    for (let m = 0; m < 24 * 60; m++) {
      const a = lightingAt(m)
      const b = lightingAt(m + 1)
      expect(Math.abs(a.level - b.level)).toBeLessThanOrEqual(1)
      for (let k = 0; k < 3; k++) expect(Math.abs(a.tint[k] - b.tint[k])).toBeLessThanOrEqual(12)
      expect(Math.abs(a.window - b.window)).toBeLessThanOrEqual(0.2)
      if (a.key !== b.key) steps++
    }
    // 31 level steps through dawn and 31 through dusk; nothing else changes over the day.
    expect(steps).toBe(2 * MAX)
  })
})

describe('lightingAt: quantisation (AC5)', () => {
  it('32 integer levels; seconds within a minute never change the lighting', () => {
    const levels = new Set<number>()
    for (let m = 0; m < 24 * 60; m++) {
      const light = lightingAt(m)
      expect(Number.isInteger(light.level)).toBe(true)
      expect(light.level).toBeGreaterThanOrEqual(0)
      expect(light.level).toBeLessThanOrEqual(MAX)
      expect(light.strength).toBeCloseTo(light.level / MAX)
      levels.add(light.level)
      for (const s of [0.01, 0.5, 0.999]) expect(lightingAt(m + s)).toBe(light)
    }
    expect(levels.size).toBe(LIGHT_LEVELS)
  })

  it('a level lasts at least a minute (≥ 3 min inside a ramp)', () => {
    let last = 0
    let lastKey = lightingAt(0).key
    for (let m = 1; m < 24 * 60; m++) {
      const key = lightingAt(m).key
      if (key === lastKey) continue
      if (last > 0) expect(m - last).toBeGreaterThanOrEqual(3)
      last = m
      lastKey = key
    }
  })

  it('local minutes wrap and bad input reads as noon', () => {
    expect(minuteOfDay(-1)).toBe(24 * 60 - 1)
    expect(minuteOfDay(24 * 60)).toBe(0)
    expect(minuteOfDay(24 * 60 * 3 + 61.7)).toBe(61)
    expect(minuteOfDay(Number.NaN)).toBe(hm(12))
    expect(minuteOfDay(Infinity)).toBe(hm(12))
    expect(lightingAt(hm(23) - 24 * 60)).toBe(lightingAt(hm(23)))
  })

  it('localMinutesOf reads the local wall clock (fractional)', () => {
    const date = new Date(2026, 11, 8, 18, 30, 30, 0)
    expect(localMinutesOf(date)).toBeCloseTo(hm(18, 30) + 0.5)
  })
})

// --- Next change (wall-clock timer) ------------------------------------------------------------

describe('msUntilLightingChange / lightingWakeMs (AC4, AC5)', () => {
  const rng = mulberry32(5)

  it('points at the first whole minute whose lighting differs, never before it', () => {
    const times = [0, hm(4, 59), DAWN_START, hm(6, 1) + 0.3, hm(12), hm(16, 59) + 0.99, hm(18, 2)]
    for (let i = 0; i < 200; i++) times.push(rng() * 24 * 60)
    for (const t of times) {
      const ms = msUntilLightingChange(t)
      expect(ms).toBeGreaterThan(0)
      const at = t + ms / 60_000
      // The change lands on a whole minute (within float rounding of the ms ceiling).
      expect(Math.abs(at - Math.round(at))).toBeLessThan(1 / 60_000 + 1e-9)
      expect(lightingAt(Math.round(at)).key).not.toBe(lightingAt(t).key)
      for (let m = Math.floor(t) + 1; m < Math.round(at); m++) {
        expect(lightingAt(m).key).toBe(lightingAt(t).key)
      }
    }
  })

  it('from noon the next change is the first dusk level; from 23:00 the first dawn level', () => {
    const fromNoon = msUntilLightingChange(hm(12)) / 60_000
    expect(lightingAt(hm(12) + fromNoon).phase).toBe('dusk')
    expect(lightingAt(hm(12) + fromNoon).level).toBe(1)
    const fromNight = msUntilLightingChange(hm(23)) / 60_000
    expect(lightingAt(hm(23) + fromNight).phase).toBe('dawn')
    expect(lightingAt(hm(23) + fromNight).level).toBe(MAX - 1)
  })

  it('the wall-clock check waits for the next change but never more than a minute', () => {
    expect(lightingWakeMs(hm(12))).toBeLessThanOrEqual(LIGHTING_RECHECK_MS)
    expect(lightingWakeMs(hm(12))).toBe(LIGHTING_RECHECK_MS)
    for (let i = 0; i < 100; i++) {
      const t = rng() * 24 * 60
      const wake = lightingWakeMs(t)
      expect(wake).toBeGreaterThan(0)
      expect(wake).toBeLessThanOrEqual(LIGHTING_RECHECK_MS)
      // It never wakes before the change it is waiting for.
      if (wake < LIGHTING_RECHECK_MS) expect(wake).toBeGreaterThanOrEqual(msUntilLightingChange(t))
    }
    // Simulated night with nothing else animating: at most one redraw a minute. Every wake
    // that sees a new key is one redraw; between two redraws at least a minute passes.
    let t = hm(16, 30)
    let key = lightingAt(t).key
    let lastRedraw = -Infinity
    let redraws = 0
    while (t < hm(19, 30)) {
      t += lightingWakeMs(t) / 60_000
      const next = lightingAt(t).key
      if (next === key) continue
      expect(t - lastRedraw).toBeGreaterThanOrEqual(1)
      lastRedraw = t
      key = next
      redraws++
    }
    expect(redraws).toBe(MAX)
  })
})

// --- Pixels ------------------------------------------------------------------------------------

describe('lit room (pure)', () => {
  it('multiplies colours by the tint, keeps alpha', () => {
    const src = createBuffer(2, 1)
    src.data.set([200, 100, 50, 255, 10, 20, 30, 0])
    const out = multiplied(src, [128, 255, 0])
    expect(Array.from(out.data)).toEqual([100, 100, 0, 255, 5, 20, 0, 0])
  })

  it('light pools add light, clamped, only inside the frame', () => {
    const buf = createBuffer(4, 1)
    buf.data.set([250, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255])
    addPool(
      buf,
      { x: -1, y: 0, w: 3, h: 1, weights: new Float32Array([1, 1, 0.5]) },
      [20, 10, 0],
      1
    )
    expect(Array.from(buf.data.subarray(0, 12))).toEqual([
      255, 10, 0, 255, 10, 5, 0, 255, 0, 0, 0, 255
    ])
  })

  it('day → the room itself; night → darker everywhere except where lamps add light', () => {
    const room = paintRoom()
    expect(litRoom(room, DAY_LIGHTING)).toBe(room)
    const night = litRoom(room, lightingAt(hm(23)))
    const plain = multiplied(room, NIGHT_TINT)
    let brighter = 0
    for (let i = 0; i < room.data.length; i += 4) {
      expect(night.data[i + 3]).toBe(room.data[i + 3])
      if (night.data[i] > plain.data[i]) brighter++
    }
    expect(brighter).toBeGreaterThan(1000)
    // Each lamp pool lies inside the frame, one per cluster; window light inside too.
    expect(LAMP_POOLS).toHaveLength(CLUSTERS.length)
    for (const pool of [...LAMP_POOLS, ...WINDOW_POOLS]) {
      expect(pool.x).toBeGreaterThanOrEqual(0)
      expect(pool.y).toBeGreaterThanOrEqual(0)
      expect(pool.x + pool.w).toBeLessThanOrEqual(WORLD_WIDTH)
      expect(pool.y + pool.h).toBeLessThanOrEqual(WORLD_HEIGHT)
    }
  })
})

// --- Renderer ----------------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const int = (rng: () => number, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1))
const pick = <T>(rng: () => number, list: readonly T[]): T => list[Math.floor(rng() * list.length)]

const sortYFor = (pose: Pose, y: number): number =>
  pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15

/** A character with only the fields the renderer reads. */
function character(key: string, over: Partial<Character> = {}): Character {
  const pose: Pose = over.pose ?? 'sitDown'
  const y = over.y ?? 100
  return {
    key,
    palette: 0,
    pose,
    anim: 'idle',
    frame: 0,
    flip: false,
    x: 100,
    y,
    sortY: sortYFor(pose, y),
    attention: null,
    marker: -1,
    screenOn: false,
    cluster: 0,
    seat: { kind: 'seat', index: 0 },
    ...over
  } as Character
}

/** Draws once, full, at `light` (undefined: never set), and returns the target context. */
function render(
  light: Lighting | undefined,
  chars: Character[],
  tinted: number[] = [],
  outlined: ReadonlySet<string> = new Set()
): FakeContext {
  const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  if (light) renderer.setLighting(light)
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  renderer.draw(target, chars, tinted, outlined)
  return ctx
}

const rgbaAt = (ctx: FakeContext, x: number, y: number): number[] => {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(ctx.data.subarray(i, i + 4))
}

/** A scene with every cue: a waiting character with its marker, its cluster tinted, outlines. */
function cueScene(): { chars: Character[]; tinted: number[]; outlined: Set<string> } {
  const seat = CLUSTERS[1].seats[2]
  const waiting = character('w', {
    x: seat.tile.x * 16,
    y: seat.tile.y * 16 - 8,
    pose: 'sitUp',
    anim: 'raise',
    attention: 'waiting',
    marker: 0,
    cluster: 1,
    seat: { kind: 'seat', index: 2 }
  })
  const other = character('o', { x: 300, y: 150, pose: 'standDown', palette: 3 })
  const walker = character('q', {
    x: 40,
    y: 230,
    pose: 'standDown',
    palette: 5,
    attention: 'quiet'
  })
  return { chars: [waiting, other, walker], tinted: [1, 6], outlined: new Set(['o', 'w']) }
}

describe('WorldRenderer lighting (AC1, AC2)', () => {
  const night = lightingAt(hm(23))
  const { chars, tinted, outlined } = cueScene()

  it('day/night off (day lighting) draws exactly what the renderer drew before US-005', () => {
    const before = render(undefined, chars, tinted, outlined)
    expect(firstDifference(render(DAY_LIGHTING, chars, tinted, outlined), before)).toBe(-1)
    expect(firstDifference(render(lightingAt(hm(12)), chars, tinted, outlined), before)).toBe(-1)
    // A dusk lighting set and then day again (the toggle) is day again too.
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    renderer.setLighting(lightingAt(hm(18)))
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.setLighting(DAY_LIGHTING)).toBe(true)
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.drawStats().last!.full).toBe(true)
    expect(firstDifference(ctx, before)).toBe(-1)
  })

  it('night tints the room, the characters and the props', () => {
    // No outline or cluster tint here: those are cues and keep their colours.
    const day = render(DAY_LIGHTING, chars)
    const dark = render(night, chars)
    const lum = (p: number[]): number => p[0] + p[1] + p[2]
    // Bare floor far from lamps and cues (bottom-left aisle) and the back wall.
    expect(lum(rgbaAt(dark, 120, 238))).toBeLessThan(lum(rgbaAt(day, 120, 238)) * 0.7)
    expect(lum(rgbaAt(dark, 40, 12))).toBeLessThan(lum(rgbaAt(day, 40, 12)) * 0.7)
    // A character's body (not on a cue) is darker too.
    const c = chars[1]
    const empty = render(DAY_LIGHTING, [])
    let darker = 0
    let body = 0
    for (let y = c.y; y < c.y + 24; y++) {
      for (let x = c.x; x < c.x + 16; x++) {
        const a = rgbaAt(day, x, y)
        const b = rgbaAt(dark, x, y)
        if (lum(a) === lum(rgbaAt(empty, x, y))) continue
        body++
        if (lum(b) < lum(a)) darker++
      }
    }
    expect(body).toBeGreaterThan(30)
    expect(darker).toBeGreaterThan(body * 0.8)
  })

  it('cue pixels are identical day vs night: markers, waiting cluster tint, selection outline (AC2)', () => {
    for (const light of [night, lightingAt(hm(18)), lightingAt(hm(5, 40))]) {
      const day = render(DAY_LIGHTING, chars, tinted, outlined)
      const dark = render(light, chars, tinted, outlined)
      // Markers: every opaque marker pixel.
      const w = chars[0]
      const at = markerPosition(w, w.marker)
      const marker = MARKER_FRAMES[0]
      let markerPx = 0
      for (let y = 0; y < marker.h; y++) {
        for (let x = 0; x < marker.w; x++) {
          if (marker.rows[y][x] === '.') continue
          markerPx++
          expect(rgbaAt(dark, at.x + x, at.y + y)).toEqual(rgbaAt(day, at.x + x, at.y + y))
        }
      }
      expect(markerPx).toBeGreaterThan(20)
      // Cluster tint: wherever the day frame shows the tint layer, the night frame does too.
      const room = paintRoom()
      const floor = paintFloorOnly()
      let tintPx = 0
      for (const cluster of tinted) {
        const rect = clusterTintRect(cluster)!
        const layer = paintClusterTint(room, floor, rect)
        for (let y = 0; y < rect.h; y++) {
          for (let x = 0; x < rect.w; x++) {
            const o = (y * rect.w + x) * 4
            if (layer.data[o + 3] === 0) continue
            const want = [...Array.from(layer.data.subarray(o, o + 3)), 255]
            const wx = rect.x + x
            const wy = rect.y + y
            if (wx < 0 || wy < 0 || wx >= WORLD_WIDTH || wy >= WORLD_HEIGHT) continue
            if (rgbaAt(day, wx, wy).join() !== want.join()) continue
            tintPx++
            expect(rgbaAt(dark, wx, wy)).toEqual(want)
          }
        }
      }
      expect(tintPx).toBeGreaterThan(500)
      // Selection outline: every white outline pixel visible by day stays white.
      const white = [...hexToRgb(SELECTION), 255].join()
      let ringPx = 0
      for (const c of chars.filter((ch) => outlined.has(ch.key))) {
        for (let y = c.y - 2; y < c.y + 26; y++) {
          for (let x = c.x - 2; x < c.x + 18; x++) {
            if (rgbaAt(day, x, y).join() !== white) continue
            ringPx++
            expect(rgbaAt(dark, x, y).join()).toBe(white)
          }
        }
      }
      expect(ringPx).toBeGreaterThan(30)
    }
  })

  it('an empty office (nothing but the room) is redrawn in the new lighting', () => {
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    renderer.draw(target, [])
    renderer.setLighting(night)
    renderer.draw(target, [])
    expect(renderer.drawStats().last!.full).toBe(true)
    expect(firstDifference(ctx, render(night, []))).toBe(-1)
    expect(firstDifference(ctx, render(DAY_LIGHTING, []))).toBeGreaterThanOrEqual(0)
  })

  it('setLighting: same key → no change; a new level → full redraw on the next draw', () => {
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    expect(renderer.setLighting(DAY_LIGHTING)).toBe(false)
    expect(renderer.lighting()).toBe(DAY_LIGHTING)
    renderer.draw(target, chars, tinted, outlined)
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.drawStats().last).toMatchObject({ full: false, rects: 0 })
    expect(renderer.setLighting(lightingAt(hm(17, 30)))).toBe(true)
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.drawStats().last!.full).toBe(true)
    // Same level (dusk 18:59 and night 19:00 are both full night): nothing to redraw.
    expect(renderer.setLighting(lightingAt(hm(18, 59)))).toBe(true)
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.setLighting(lightingAt(hm(19)))).toBe(false)
    expect(renderer.lighting().phase).toBe('night')
    renderer.draw(target, chars, tinted, outlined)
    expect(renderer.drawStats().last).toMatchObject({ full: false, rects: 0 })
  })
})

// --- Pixel equivalence with lighting (mandatory) -------------------------------------------------

function randomCharacter(rng: () => number, key: string): Character {
  const cluster = int(rng, 0, CLUSTERS.length - 1)
  const pose = pick(rng, ALL_POSES)
  const attention = pick(rng, ['waiting', 'quiet', null, null] as const)
  return character(key, {
    palette: int(rng, 0, 11),
    pose,
    anim: pick(rng, ALL_ANIMS),
    frame: int(rng, 0, 3),
    flip: rng() < 0.3,
    x: int(rng, -6, WORLD_WIDTH - 10),
    y: int(rng, -4, WORLD_HEIGHT - 4),
    attention,
    marker: attention === 'waiting' ? int(rng, 0, 1) : -1,
    screenOn: rng() < 0.4,
    cluster,
    seat: { kind: 'seat', index: int(rng, 0, CLUSTERS[cluster].seats.length - 1) }
  })
}

function mutate(rng: () => number, chars: Map<string, Character>, next: { id: number }): void {
  if (rng() < 0.08 || chars.size === 0) {
    const key = `k${next.id++}`
    chars.set(key, randomCharacter(rng, key))
  }
  if (rng() < 0.05 && chars.size > 1) chars.delete(pick(rng, [...chars.keys()]))
  for (const [key, c] of chars) {
    const r = rng()
    if (r < 0.4) continue
    let { x, y } = c
    const changes: Partial<Character> = {}
    if (r < 0.65) {
      x = Math.max(-6, Math.min(WORLD_WIDTH - 10, x + int(rng, -2, 2)))
      y = Math.max(-4, Math.min(WORLD_HEIGHT - 4, y + int(rng, -2, 2)))
    } else if (r < 0.8) {
      changes.anim = pick(rng, ALL_ANIMS)
      changes.frame = int(rng, 0, 3)
    } else if (r < 0.9) {
      changes.attention = pick(rng, ['waiting', 'quiet', null] as const)
      changes.marker = changes.attention === 'waiting' ? int(rng, -1, 1) : -1
    } else {
      changes.screenOn = !c.screenOn
    }
    chars.set(key, { ...c, ...changes, x, y, sortY: sortYFor(c.pose, y) })
  }
}

describe('partial redraw equals a full redraw under lighting (pixel equivalence)', () => {
  // Lighting schedule per draw index: several levels, changes mid-sequence, back to day.
  const schedule: [number, Lighting][] = [
    [0, lightingAt(hm(23))],
    [12, lightingAt(hm(17, 40))],
    [20, lightingAt(hm(17, 44))],
    [28, lightingAt(hm(5, 30))],
    [36, DAY_LIGHTING],
    [44, lightingAt(hm(6, 50))]
  ]
  for (const [seed, scale] of [
    [11, 1],
    [12, 2],
    [13, 1]
  ] as const) {
    it(`randomized scenes with level changes (seed ${seed}, scale ${scale})`, () => {
      const rng = mulberry32(seed)
      const chars = new Map<string, Character>()
      const next = { id: 0 }
      for (let i = 0; i < 6; i++) {
        const key = `k${next.id++}`
        chars.set(key, randomCharacter(rng, key))
      }
      const partial = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
      const full = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
      const a = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
      const b = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
      let tinted: number[] = [2]
      let outlined = new Set<string>(['k0'])
      let partialDraws = 0
      const draws = 52
      for (let i = 0; i < draws; i++) {
        if (i > 0) mutate(rng, chars, next)
        if (rng() < 0.15) tinted = CLUSTERS.map((c) => c.index).filter(() => rng() < 0.3)
        if (rng() < 0.15) outlined = new Set([...chars.keys()].filter(() => rng() < 0.25))
        const change = schedule.find(([at]) => at === i)
        let changed = false
        if (change) {
          changed = partial.setLighting(change[1])
          full.setLighting(change[1])
        }
        const list = [...chars.values()]
        partial.draw(a.target, list, tinted, outlined)
        full.fullRedraw()
        full.draw(b.target, list, tinted, outlined)
        const last = partial.drawStats().last!
        if (changed) expect(last.full).toBe(true)
        if (!last.full) partialDraws++
        const at = firstDifference(a.ctx, b.ctx)
        if (at >= 0) {
          const width = WORLD_WIDTH * scale
          const x = Math.floor((at % width) / scale)
          const y = Math.floor(Math.floor(at / width) / scale)
          expect.fail(`draw ${i}: partial differs from full at world px (${x}, ${y})`)
        }
      }
      expect(partialDraws).toBeGreaterThan(draws / 3)
    })
  }
})

// --- Test-only local time (AC3) ------------------------------------------------------------------

describe('local time override gate (E2E / demo only)', () => {
  it('parses whole minutes 0–1439 only', () => {
    expect(localTimeOf('720')).toBe(720)
    expect(localTimeOf(' 0 ')).toBe(0)
    expect(localTimeOf('1439')).toBe(1439)
    for (const bad of [undefined, '', '1440', '-1', '12.5', '7e2', 'noon', '99999']) {
      expect(localTimeOf(bad)).toBeUndefined()
    }
  })

  it('only with the scene probe; passed to the preload as `time=<minutes>`', () => {
    expect(instrumentationFor({ [LOCAL_TIME_ENV]: '1320' }, false)).toEqual({
      demo: false,
      perf: false,
      scene: false
    })
    const scene = instrumentationFor({ [SCENE_PROBE_ENV]: '1', [LOCAL_TIME_ENV]: '1320' }, false)
    expect(scene).toEqual({ demo: false, perf: false, scene: true, localTime: 1320 })
    expect(instrumentArg(scene)).toBe('scene,time=1320')
    const demo = instrumentationFor({ [DEMO_ENV]: '1', [LOCAL_TIME_ENV]: '300' }, false)
    expect(instrumentArg(demo)).toBe('perf,scene,time=300')
    // Packaged without isolated userData: everything off, the time too.
    expect(instrumentationFor({ [SCENE_PROBE_ENV]: '1', [LOCAL_TIME_ENV]: '1320' }, true)).toEqual({
      demo: false,
      perf: false,
      scene: false
    })
    expect(instrumentArg({ demo: false, perf: false, scene: false, localTime: 5 })).toBeUndefined()
  })
})
