// office-renderer US-004 — QA re-verification of the F1 fix (qa-engineer). Probes the new churn
// rule (streak of mid-walk goal changes ≤ CHURN_GAP_S apart; snap only once the streak lasted
// CHURN_SNAP_S with ≥ CHURN_MIN_CHANGES changes in the last CHURN_SNAP_S) from the outside:
// - long walks with goal changes spaced 1–3 s apart never teleport, from the door and from a seat;
// - bursts of changes separated by > 1 s pauses never snap;
// - real storms (changes < 1 s apart) snap exactly onto the seat ≥ 3 s into the streak, the desk
//   cooldown holds, a continuing storm snaps again no sooner than cooldown + 3 s, and it settles.
import { describe, expect, it } from 'vitest'
import { TILE } from '../../src/renderer/engine/layout'
import {
  CHURN_COOLDOWN_S,
  CHURN_SNAP_S,
  WALK_SPEED_TILES,
  createWorld,
  isSettled,
  isWalking,
  reconcile,
  step,
  type World
} from '../../src/renderer/engine/sim'
import type { AgentState, OfficeState } from '../../src/shared/types'
import { STEP_S, settle } from './simSettle'

const MAX_STEP_PX = WALK_SPEED_TILES * TILE * STEP_S + 1e-6
const KEY = 's/main'

function office(tool?: string): Pick<OfficeState, 'sessions'> {
  const main: AgentState = {
    id: 'main',
    type: 'main',
    isMain: true,
    startedAt: 1,
    ...(tool ? { activities: [{ toolUseId: `t-${tool}`, tool, since: 1 }] } : {})
  }
  return {
    sessions: {
      s: { id: 's', project: 'p', status: 'working', agents: { main }, lastEventAt: 1 }
    }
  } as Pick<OfficeState, 'sessions'>
}

/** Fresh world; the character appears at the door (`fromDoor`) or is already seated. */
function world0(fromDoor: boolean): World {
  const world = createWorld()
  if (fromDoor) reconcile(world, { sessions: {} })
  reconcile(world, office())
  if (!fromDoor) settle(world)
  return world
}

interface Trace {
  snaps: { at: number; onSeat: boolean }[]
  /** Goal changes applied while the character was walking (sim times). */
  midWalkChanges: number[]
  /** Steps the character spent walking. */
  walkingSteps: number
  /** Longest churn streak seen (s): sim time minus `churnStart`. */
  maxStreak: number
}

/**
 * Applies `tools[r % n]` every `spacing` s for `seconds`, stepping at 60 Hz, and records every
 * faster-than-walking jump.
 */
function drive(
  world: World,
  tools: (string | undefined)[],
  spacing: number,
  seconds: number
): Trace {
  const trace: Trace = { snaps: [], midWalkChanges: [], walkingSteps: 0, maxStreak: 0 }
  const every = Math.max(1, Math.round(spacing / STEP_S))
  const total = Math.round(seconds / STEP_S)
  let r = 0
  for (let k = 0; k < total; k++) {
    const c = world.characters.get(KEY)!
    let before = { x: c.px, y: c.py }
    if (k % every === 0) {
      const walking = isWalking(c.state)
      const target = JSON.stringify(c.target)
      reconcile(world, office(tools[r++ % tools.length]))
      const moved = Math.hypot(c.px - before.x, c.py - before.y)
      if (walking && (JSON.stringify(c.target) !== target || moved > MAX_STEP_PX))
        trace.midWalkChanges.push(world.time)
      if (moved > MAX_STEP_PX)
        trace.snaps.push({ at: world.time, onSeat: c.px === c.home.x && c.py === c.home.y })
      before = { x: c.px, y: c.py }
    }
    step(world, STEP_S)
    if (isWalking(c.state)) trace.walkingSteps++
    if (c.churnStart !== undefined)
      trace.maxStreak = Math.max(trace.maxStreak, world.time - c.churnStart)
    const moved = Math.hypot(c.px - before.x, c.py - before.y)
    if (moved > MAX_STEP_PX)
      trace.snaps.push({ at: world.time, onSeat: c.px === c.home.x && c.py === c.home.y })
  }
  return trace
}

const CYCLE = ['Bash', undefined, 'WebFetch', undefined, 'WebSearch', 'Bash']

describe('QA re-verify F1: goal changes 1–3 s apart never teleport', () => {
  for (const fromDoor of [true, false]) {
    for (const spacing of [1.05, 1.2, 1.5, 2, 2.5, 3]) {
      it(`${fromDoor ? 'door walk-in' : 'from the seat'}, a change every ${spacing} s for 30 s: no snap, settles`, () => {
        const world = world0(fromDoor)
        const trace = drive(world, CYCLE, spacing, 30)
        expect(
          trace.midWalkChanges.length,
          'the probe really retargets mid-walk'
        ).toBeGreaterThanOrEqual(2)
        expect(trace.snaps).toEqual([])
        reconcile(world, office())
        settle(world)
        const c = world.characters.get(KEY)!
        expect([c.state, c.px, c.py]).toEqual(['seated', c.home.x, c.home.y])
      })
    }
  }

  it('bursts of 2–3 quick changes separated by 1.2 s pauses never snap (each streak resets)', () => {
    const world = world0(true)
    const c = world.characters.get(KEY)!
    const snaps: number[] = []
    const run = (s: number): void => {
      for (let k = 0; k < Math.round(s / STEP_S); k++) {
        const b = { x: c.px, y: c.py }
        step(world, STEP_S)
        if (Math.hypot(c.px - b.x, c.py - b.y) > MAX_STEP_PX) snaps.push(world.time)
      }
    }
    let r = 0
    for (let burst = 0; burst < 10; burst++) {
      for (let n = 0; n < 2 + (burst % 2); n++) {
        const b = { x: c.px, y: c.py }
        reconcile(world, office(CYCLE[r++ % CYCLE.length]))
        if (Math.hypot(c.px - b.x, c.py - b.y) > MAX_STEP_PX) snaps.push(world.time)
        run(0.2)
      }
      run(1.2)
    }
    expect(snaps).toEqual([])
    reconcile(world, office())
    settle(world)
    expect(isSettled(world)).toBe(true)
  })
})

describe('QA re-verify F1: real storms still snap onto the seat and settle', () => {
  // A storm can also end its streak by arriving (e.g. it passes through its own seat on the way
  // to the bookshelf): then nothing needs to snap. The invariant: a streak never outlives
  // CHURN_SNAP_S + one spacing, every snap lands on the seat, the desk cooldown holds.
  const snapped: number[] = []
  for (const spacing of [0.2, 0.4, 0.5, 0.8, 0.95]) {
    it(`a change every ${spacing} s for 30 s: streak bounded, snaps only onto the seat ≥ 3 s in, cooldown holds, settles`, () => {
      const world = world0(true)
      const trace = drive(world, ['Bash', 'WebFetch', undefined, 'WebSearch'], spacing, 30)
      expect(trace.midWalkChanges.length).toBeGreaterThan(10)
      expect(trace.maxStreak).toBeLessThan(CHURN_SNAP_S + spacing + 0.05)
      for (const s of trace.snaps) expect(s.onSeat).toBe(true)
      if (trace.snaps.length) {
        const first = trace.midWalkChanges[0]
        expect(trace.snaps[0].at - first).toBeGreaterThanOrEqual(CHURN_SNAP_S - 1e-9)
      }
      for (let i = 1; i < trace.snaps.length; i++) {
        expect(trace.snaps[i].at - trace.snaps[i - 1].at).toBeGreaterThanOrEqual(
          CHURN_COOLDOWN_S + CHURN_SNAP_S - 0.05
        )
      }
      snapped.push(trace.snaps.length)
      reconcile(world, office())
      settle(world)
      const c = world.characters.get(KEY)!
      expect([c.state, c.px, c.py]).toEqual(['seated', c.home.x, c.home.y])
    })
  }
  it('at least one storm spacing actually snapped (the guard is still alive)', () => {
    console.log(`[QA US-004 re-verify] storm snaps per spacing: ${snapped.join(', ')}`)
    expect(snapped.reduce((a, b) => a + b, 0)).toBeGreaterThan(0)
  })
})
