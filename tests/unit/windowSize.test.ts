// office-renderer US-001 QA m1: minimum window size keeps the room unclipped at scale 1.
import { describe, expect, it } from 'vitest'
import { MIN_CONTENT_SIZE, minimumWindowSize } from '../../src/main/windowSize'

describe('minimumWindowSize', () => {
  it('fits the 480 × 272 world plus a status bar', () => {
    expect(MIN_CONTENT_SIZE.width).toBeGreaterThanOrEqual(480)
    expect(MIN_CONTENT_SIZE.height).toBeGreaterThanOrEqual(272 + 28)
  })

  it('adds the frame (title bar) to the content minimum', () => {
    expect(minimumWindowSize([1100, 748], [1100, 720])).toEqual([
      MIN_CONTENT_SIZE.width,
      MIN_CONTENT_SIZE.height + 28
    ])
  })

  it('ignores nonsense sizes', () => {
    expect(minimumWindowSize([Number.NaN, 10], [5, 20])).toEqual([
      MIN_CONTENT_SIZE.width,
      MIN_CONTENT_SIZE.height
    ])
  })
})
