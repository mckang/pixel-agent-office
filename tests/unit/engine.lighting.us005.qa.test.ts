// QA (office-life US-005, story QA): invariants beyond the T1 unit tests.
// - `key` soundness: two minutes with the same key give the same tint / lamps / window (the
//   renderer skips the redraw on an equal key, so a key collision would leave stale pixels).
// - The tinted-image caches hold the current level only (memory bounded), and day empties them.
// - The quiet cue (translucent character, glanceability US-002) stays visible at night: the
//   quiet vs normal difference survives the tint on the character's body.
// - Back-to-back level changes between two draws, and a change back to the drawn key before a
//   draw, still give a frame equal to a fresh full render (no stale pixels).
import { beforeAll, describe, expect, it } from 'vitest'
import { type Pose } from '../../src/renderer/engine/characters'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import {
  DAY_LIGHTING,
  MINUTES_PER_DAY,
  lightingAt,
  type Lighting
} from '../../src/renderer/engine/lighting'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import type { Character } from '../../src/renderer/engine/sim'
import {
  fakeCanvasFactory,
  fakeTarget,
  firstDifference,
  installImageData,
  type FakeContext
} from './fakeCanvas'

beforeAll(installImageData)

const hm = (h: number, m = 0): number => h * 60 + m

function character(key: string, over: Partial<Character> = {}): Character {
  const pose: Pose = over.pose ?? 'standDown'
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
    sortY: pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15,
    attention: null,
    marker: -1,
    screenOn: false,
    cluster: 0,
    seat: { kind: 'seat', index: 0 },
    ...over
  } as Character
}

function render(light: Lighting, chars: Character[]): FakeContext {
  const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  renderer.setLighting(light)
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  renderer.draw(target, chars)
  return ctx
}

const px = (ctx: FakeContext, x: number, y: number): number[] => {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(ctx.data.subarray(i, i + 3))
}

interface Caches {
  litCharacterCache: Map<string, unknown>
  litSpriteCache: Map<unknown, unknown>
  characterCache: Map<string, unknown>
}

describe('QA lighting key soundness', () => {
  it('equal keys mean equal tint, lamps, strength and window light (over the whole day)', () => {
    const byKey = new Map<string, Lighting>()
    for (let m = 0; m < MINUTES_PER_DAY; m++) {
      const l = lightingAt(m)
      const seen = byKey.get(l.key)
      if (!seen) {
        byKey.set(l.key, l)
        continue
      }
      expect({ m, tint: l.tint, lamps: l.lamps, window: l.window, strength: l.strength }).toEqual({
        m,
        tint: seen.tint,
        lamps: seen.lamps,
        window: seen.window,
        strength: seen.strength
      })
    }
    expect(byKey.get('day')!.tint).toEqual(DAY_LIGHTING.tint)
  })
})

describe('QA tinted image caches', () => {
  it('hold only the current level; day empties them', () => {
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const caches = renderer as unknown as Caches
    const { target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const chars = [
      character('a', { x: 60, y: 200 }),
      character('b', { x: 200, y: 200, palette: 3, frame: 1 }),
      character('c', { x: 300, y: 120, pose: 'sitDown', palette: 5, screenOn: true })
    ]
    let maxChars = 0
    let maxSprites = 0
    // Walk every level of a dusk ramp and the night.
    for (let m = hm(17); m <= hm(19, 30); m++) {
      if (!renderer.setLighting(lightingAt(m))) continue
      renderer.draw(target, chars)
      maxChars = Math.max(maxChars, caches.litCharacterCache.size)
      maxSprites = Math.max(maxSprites, caches.litSpriteCache.size)
    }
    // One image per distinct frame drawn in this level, never the sum over all levels.
    expect(maxChars).toBeGreaterThan(0)
    expect(maxChars).toBeLessThanOrEqual(chars.length)
    expect(maxSprites).toBeLessThan(200)
    const spritesAtOneLevel = caches.litSpriteCache.size
    expect(maxSprites).toBe(spritesAtOneLevel)
    renderer.setLighting(DAY_LIGHTING)
    renderer.draw(target, chars)
    expect(caches.litCharacterCache.size).toBe(0)
    expect(caches.litSpriteCache.size).toBe(0)
  })
})

describe('QA quiet cue at night', () => {
  it('a quiet (translucent) character still stands apart from a normal one at night', () => {
    const at = { x: 120, y: 200 }
    const empty = { day: render(DAY_LIGHTING, []), night: render(lightingAt(hm(23)), []) }
    const lum = (p: number[]): number => p[0] + p[1] + p[2]
    const diff = (
      light: Lighting,
      bg: FakeContext
    ): { body: number; differs: number; sum: number } => {
      const normal = render(light, [character('n', at)])
      const quiet = render(light, [character('n', { ...at, attention: 'quiet' })])
      let body = 0
      let differs = 0
      let sum = 0
      for (let y = at.y; y < at.y + 24; y++) {
        for (let x = at.x; x < at.x + 16; x++) {
          if (px(normal, x, y).join() === px(bg, x, y).join()) continue
          body++
          const d = Math.abs(lum(px(normal, x, y)) - lum(px(quiet, x, y)))
          if (d > 0) differs++
          sum += d
        }
      }
      return { body, differs, sum }
    }
    const day = diff(DAY_LIGHTING, empty.day)
    const night = diff(lightingAt(hm(23)), empty.night)
    expect(day.body).toBeGreaterThan(40)
    expect(night.differs).toBeGreaterThan(night.body * 0.7)
    // The multiply tint scales the contrast by roughly its darkest channel factor (≥ 0.36).
    expect(night.sum / night.body).toBeGreaterThan((day.sum / day.body) * 0.3)
  })
})

describe('QA no stale pixels around level changes', () => {
  it('two changes between draws, and a change back to the drawn key, equal a fresh render', () => {
    const chars = [character('a', { x: 60, y: 200 }), character('b', { x: 210, y: 90 })]
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    renderer.setLighting(lightingAt(hm(23)))
    renderer.draw(target, chars)
    // Night → dusk → dawn level before the next draw; a character moved meanwhile.
    renderer.setLighting(lightingAt(hm(17, 50)))
    renderer.setLighting(lightingAt(hm(5, 40)))
    const moved = [{ ...chars[0], x: 64 }, chars[1]]
    renderer.draw(target, moved)
    expect(renderer.drawStats().last!.full).toBe(true)
    expect(firstDifference(ctx, render(lightingAt(hm(5, 40)), moved))).toBe(-1)
    // Away and back to the drawn key before a draw: still correct.
    renderer.setLighting(lightingAt(hm(12)))
    renderer.setLighting(lightingAt(hm(5, 40)))
    renderer.draw(target, chars)
    expect(firstDifference(ctx, render(lightingAt(hm(5, 40)), chars))).toBe(-1)
    // Partial draws after the change keep matching.
    for (let i = 0; i < 6; i++) {
      const step = [{ ...chars[0], x: 60 + i * 2, frame: i % 2 }, chars[1]]
      renderer.draw(target, step)
      expect(firstDifference(ctx, render(lightingAt(hm(5, 40)), step))).toBe(-1)
    }
    expect(renderer.drawStats().last!.full).toBe(false)
  })
})
