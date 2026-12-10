// QA office-life US-001 (independent of the sde's engine.damage.test.ts).
// - AC7 error case, literally: stale pixels left on the visible canvas by a damage bug (pixels
//   outside every damage rect) survive partial draws, and are healed by the safety net's full
//   redraw within 2 s (+ one 8 fps frame) of continuous motion.
// - The safety-net interval stays ≤ 2 s + one frame with jittery 8 fps frame times.
// - A full office (every cluster occupied, screens lit, tints, outlines) that does not change
//   redraws nothing: no duplicate item ids / perpetual damage that would cost CPU every frame.
import { beforeAll, describe, expect, it } from 'vitest'
import { CLUSTERS, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { SAFETY_NET_MS } from '../../src/renderer/engine/render/damage'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import type { Character } from '../../src/renderer/engine/sim'
import { fakeCanvasFactory, fakeTarget, firstDifference, installImageData } from './fakeCanvas'

beforeAll(installImageData)

const UNFOCUSED_FRAME = 125

function character(key: string, over: Partial<Character> = {}): Character {
  const pose = over.pose ?? 'standDown'
  const y = over.y ?? 150
  return {
    key,
    palette: 0,
    pose,
    anim: 'idle',
    frame: 0,
    flip: false,
    x: 40,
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

describe('QA US-001 AC7: the safety net heals stale pixels a damage bug left behind', () => {
  it('stale pixels outside every damage rect persist through partial draws and are gone ≤ 2 s + one frame later', () => {
    let clock = 0
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => clock })
    const reference = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const a = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const b = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const at = (i: number): Character[] => [character('walker', { x: 40 + i })]

    renderer.draw(a.target, at(0))
    // A "dirty-region bug": a block far from the walker is wrong on the visible canvas.
    const sx = 400
    const sy = 40
    for (let y = sy; y < sy + 10; y++) {
      for (let x = sx; x < sx + 10; x++) {
        const o = (y * WORLD_WIDTH + x) * 4
        a.ctx.data.set([255, 0, 255, 255], o)
      }
    }
    let healedAt: number | undefined
    let sawStaleAfterPartial = false
    for (let i = 1; i <= 40 && healedAt === undefined; i++) {
      clock += UNFOCUSED_FRAME
      renderer.draw(a.target, at(i))
      reference.fullRedraw()
      reference.draw(b.target, at(i))
      const same = firstDifference(a.ctx, b.ctx) < 0
      if (same) healedAt = clock
      else if (!renderer.drawStats().last!.full) sawStaleAfterPartial = true
    }
    // The partial draws really left the stale block in place (the test would prove nothing else).
    expect(sawStaleAfterPartial).toBe(true)
    expect(healedAt).toBeDefined()
    expect(healedAt!).toBeLessThanOrEqual(SAFETY_NET_MS + UNFOCUSED_FRAME)
  })

  it('with jittery 8 fps frames, full redraws are never more than 2 s + one frame apart', () => {
    let clock = 0
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => clock })
    const { target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const gaps = [118, 125, 131, 140, 122, 127]
    let lastFull = 0
    let maxInterval = 0
    renderer.draw(target, [character('w')])
    for (let i = 1; i <= 200; i++) {
      clock += gaps[i % gaps.length]!
      renderer.draw(target, [character('w', { x: 40 + (i % 300) })])
      if (renderer.drawStats().last!.full) {
        maxInterval = Math.max(maxInterval, clock - lastFull)
        lastFull = clock
      }
    }
    expect(renderer.drawStats().fullDraws).toBeGreaterThan(10)
    expect(maxInterval).toBeGreaterThanOrEqual(SAFETY_NET_MS)
    expect(maxInterval).toBeLessThanOrEqual(SAFETY_NET_MS + Math.max(...gaps))
  })
})

describe('QA US-001: an unchanged full office redraws nothing', () => {
  it('every cluster occupied, lit screens, tints and outlines: the second identical draw has 0 rects', () => {
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH * 2, WORLD_HEIGHT * 2)
    const chars = (): Character[] =>
      CLUSTERS.flatMap((c, i) =>
        [0, 1].map((seat) =>
          character(`c${i}-${seat}`, {
            cluster: c.index,
            seat: { kind: 'seat', index: seat },
            pose: 'sitDown',
            x: 20 + i * 60 + seat * 20,
            y: 60 + (i % 3) * 60,
            screenOn: true,
            attention: seat === 1 ? 'quiet' : null
          })
        )
      )
    const tinted = CLUSTERS.map((c) => c.index)
    const outlined = new Set(['c0-0'])
    renderer.draw(target, chars(), tinted, outlined)
    expect(renderer.drawStats().last!.full).toBe(true)
    ctx.drawCalls = []
    renderer.draw(target, chars(), tinted, outlined)
    expect(renderer.drawStats().last).toEqual({ full: false, rects: 0, redrawnRatio: 0 })
    expect(ctx.drawCalls).toEqual([])
  })
})
