// Minimum window size (office-renderer US-001 QA m1). Electron-free so it is unit-testable.

/**
 * Smallest content area: the 480 × 272 world at scale 1 plus the status bar (about 28 px) and a
 * small margin, so the room is never clipped.
 */
export const MIN_CONTENT_SIZE = { width: 496, height: 320 } as const

/**
 * BrowserWindow minimum size (outer frame) for `MIN_CONTENT_SIZE`, given the window's current
 * outer and content sizes (the frame/title bar takes the difference).
 */
export function minimumWindowSize(
  windowSize: readonly [number, number],
  contentSize: readonly [number, number]
): [number, number] {
  const frame = (outer: number, inner: number): number =>
    Number.isFinite(outer) && Number.isFinite(inner) ? Math.max(0, outer - inner) : 0
  return [
    MIN_CONTENT_SIZE.width + frame(windowSize[0], contentSize[0]),
    MIN_CONTENT_SIZE.height + frame(windowSize[1], contentSize[1])
  ]
}
