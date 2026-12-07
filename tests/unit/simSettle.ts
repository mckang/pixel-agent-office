// Test helper (office-renderer US-004): advance a world on the fixed 60 Hz step until nothing
// moves or waits on a timer any more — everyone has walked in, out, to a place or back.
import { isSettled, step, type World } from '../../src/renderer/engine/sim'

export const STEP_S = 1 / 60

/** Steps `world` until `isSettled` (at most `maxSeconds`); returns the seconds simulated. */
export function settle(world: World, maxSeconds = 60): number {
  let steps = 0
  const max = Math.ceil(maxSeconds / STEP_S)
  while (!isSettled(world) && steps < max) {
    step(world, STEP_S)
    steps++
  }
  if (!isSettled(world)) throw new Error(`world not settled after ${maxSeconds} s`)
  return steps * STEP_S
}
