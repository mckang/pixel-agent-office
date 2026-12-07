// office-renderer US-001 AC1: integer scale, letterboxing.
import { describe, expect, it } from 'vitest'
import { fitViewport } from '../../src/renderer/engine/viewport'

describe('fitViewport', () => {
  it('picks the largest whole scale that fits both dimensions', () => {
    expect(fitViewport(1100, 690).scale).toBe(2) // 1100/480 = 2.29, 690/272 = 2.53
    expect(fitViewport(1440, 900).scale).toBe(3)
    expect(fitViewport(1920, 816).scale).toBe(3) // height-bound
    expect(fitViewport(960, 544).scale).toBe(2) // exact fit
  })

  it('scales in device pixels on HiDPI displays', () => {
    const view = fitViewport(1100, 690, 2)
    expect(view.scale).toBe(4)
    expect([view.deviceWidth, view.deviceHeight]).toEqual([1920, 1088])
    expect([view.cssWidth, view.cssHeight]).toEqual([960, 544])
  })

  it('never goes below 1, even in a tiny or empty area', () => {
    expect(fitViewport(100, 50).scale).toBe(1)
    expect(fitViewport(0, 0).scale).toBe(1)
    expect(fitViewport(-5, Number.NaN).scale).toBe(1)
    expect(fitViewport(800, 600, 0).scale).toBe(1)
  })

  it('centres the world (letterbox) on whole device pixels', () => {
    const view = fitViewport(1101, 700)
    expect(view.scale).toBe(2)
    expect(view.left).toBe(70) // (1101 - 960) / 2 = 70.5 → 70
    expect(view.top).toBe(78) // (700 - 544) / 2
    const hidpi = fitViewport(1001, 700, 2)
    expect((hidpi.left * 2) % 1).toBe(0)
    expect((hidpi.top * 2) % 1).toBe(0)
  })

  it('returns integer scales across many sizes', () => {
    for (let w = 300; w <= 3000; w += 97) {
      for (const dpr of [1, 1.25, 1.5, 2, 3]) {
        const view = fitViewport(w, w * 0.6, dpr)
        expect(Number.isInteger(view.scale)).toBe(true)
        expect(view.deviceWidth).toBe(480 * view.scale)
        if (view.scale > 1) {
          expect(view.cssWidth).toBeLessThanOrEqual(w + 1e-6)
          expect(view.cssHeight).toBeLessThanOrEqual(w * 0.6 + 1e-6)
        }
      }
    }
  })
})
