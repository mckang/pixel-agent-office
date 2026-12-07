// office-renderer US-004/T2 (QA F1): the churn snap fires only on real churn — at least
// CHURN_MIN_CHANGES mid-walk goal changes within CHURN_SNAP_S, never more than CHURN_GAP_S apart.
// An ordinary tool start / end during a long walk turns the character around, never teleports.
import { describe, expect, it } from 'vitest'
import {
  DEMO_CYCLE_MS,
  DEMO_PRELUDE_MS,
  demoCycle,
  demoPrelude,
  toDemoEvent
} from '../../src/main/demo/scenario'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { TILE } from '../../src/renderer/engine/layout'
import {
  CHURN_GAP_S,
  CHURN_MIN_CHANGES,
  CHURN_SNAP_S,
  WALK_SPEED_TILES,
  createWorld,
  isSettled,
  isWalking,
  reconcile,
  step,
  type World
} from '../../src/renderer/engine/sim'
import type { AgentState, IngestEvent, OfficeState } from '../../src/shared/types'
import { STEP_S, settle } from './simSettle'

const MAX_STEP_PX = WALK_SPEED_TILES * TILE * STEP_S + 1e-6
const T0 = 1_764_806_400_000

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

/** A world whose only character has just appeared at the door (a long walk ahead of it). */
function walkingIn(): World {
  const world = createWorld()
  reconcile(world, { sessions: {} })
  reconcile(world, office())
  return world
}

interface Watch {
  /** Sim times of observed goal changes made while the character was walking, per key. */
  changes: Map<string, number[]>
  /** Jumps faster than walking: time, key, the changes within the 3 s before (incl. the snap). */
  snaps: { key: string; at: number; recent: number; onSeat: boolean }[]
}

/** Observes every character's target and position around one world mutation. */
function observe(world: World, watch: Watch, mutate: () => void): void {
  const before = new Map(
    [...world.characters.values()].map((c) => [
      c.key,
      { x: c.px, y: c.py, target: JSON.stringify(c.target), walking: isWalking(c.state) }
    ])
  )
  mutate()
  for (const c of world.characters.values()) {
    const b = before.get(c.key)
    if (!b) continue
    const list = watch.changes.get(c.key) ?? []
    watch.changes.set(c.key, list)
    const jumped = Math.hypot(c.px - b.x, c.py - b.y) > MAX_STEP_PX
    // The snapping goal change itself may not show as a target change (already headed home).
    if (b.walking && (JSON.stringify(c.target) !== b.target || jumped)) list.push(world.time)
    if (jumped) {
      const recent = list.filter((t) => t >= world.time - CHURN_SNAP_S - 1e-9).length
      const onSeat = c.state === 'seated' && c.px === c.home.x && c.py === c.home.y
      watch.snaps.push({ key: c.key, at: world.time, recent, onSeat })
    }
  }
}

function demoEvents(cycles: number): { at: number; event: IngestEvent }[] {
  const out: { at: number; event: IngestEvent }[] = []
  const add = (at: number, payload: Record<string, unknown>): void => {
    const r = toDemoEvent(payload, T0 + at)
    if (!r.ok) throw new Error(r.error)
    out.push({ at, event: r.event })
  }
  for (const s of demoPrelude()) add(s.at, s.payload)
  for (let c = 0; c < cycles; c++) {
    for (const s of demoCycle(c)) add(DEMO_PRELUDE_MS + c * DEMO_CYCLE_MS + s.at, s.payload)
  }
  return out.sort((a, b) => a.at - b.at)
}

describe('churn snap needs real churn (US-004 AC3, QA F1)', () => {
  it('the demo over 15 cycles (5 min) teleports nobody except after real churn', () => {
    const world = createWorld()
    reconcile(world, { sessions: {} })
    const watch: Watch = { changes: new Map(), snaps: [] }
    const events = demoEvents(15)
    const end = DEMO_PRELUDE_MS + 15 * DEMO_CYCLE_MS
    let state = initialState()
    let i = 0
    let dirty = false
    let lastPush = -Infinity
    let lastTick = 0
    let walkedToPlace = 0
    for (let k = 0; k * (1000 / 60) <= end; k++) {
      const t = k * (1000 / 60)
      while (i < events.length && events[i].at <= t) {
        state = reduce(state, events[i].event, T0 + events[i].at)
        i++
        dirty = true
      }
      if (t - lastTick >= 1000) {
        state = tick(state, T0 + t)
        lastTick = t
        dirty = true
      }
      if (dirty && t - lastPush >= 100) {
        const snapshot = structuredClone(toSnapshot(state))
        observe(world, watch, () => reconcile(world, snapshot))
        lastPush = t
        dirty = false
      }
      observe(world, watch, () => step(world, STEP_S))
      for (const c of world.characters.values()) if (c.state === 'walkingToPlace') walkedToPlace++
    }
    expect(walkedToPlace).toBeGreaterThan(0)
    for (const s of watch.snaps) {
      expect(s.onSeat, `${s.key} at ${s.at.toFixed(2)} s`).toBe(true)
      expect(s.recent, `${s.key} at ${s.at.toFixed(2)} s`).toBeGreaterThanOrEqual(CHURN_MIN_CHANGES)
    }
    settle(world, 60)
    expect(isSettled(world)).toBe(true)
  })

  it('goal changes more than 1 s apart never snap, however long it goes on; then it settles', () => {
    const world = walkingIn()
    const watch: Watch = { changes: new Map(), snaps: [] }
    const tools = ['Bash', undefined, 'WebFetch', 'Bash', undefined, 'WebSearch']
    for (let r = 0; r < 12; r++) {
      observe(world, watch, () => reconcile(world, office(tools[r % tools.length])))
      for (let k = 0; k < Math.round((CHURN_GAP_S + 0.2) / STEP_S); k++) {
        observe(world, watch, () => step(world, STEP_S))
      }
    }
    expect(watch.changes.get('s/main')!.length).toBeGreaterThanOrEqual(8)
    expect(watch.snaps).toEqual([])
    reconcile(world, office())
    settle(world)
    const c = world.characters.get('s/main')!
    expect([c.state, c.px, c.py]).toEqual(['seated', c.home.x, c.home.y])
  })

  it('a streak resets after a 1 s pause: start, end, pause, start again does not snap', () => {
    const world = walkingIn()
    const c = world.characters.get('s/main')!
    const run = (s: number): void => {
      for (let k = 0; k < Math.round(s / STEP_S); k++) step(world, STEP_S)
    }
    run(0.5)
    reconcile(world, office('Bash')) // change 1
    expect(c.churnStart).toBeDefined()
    run(0.5)
    reconcile(world, office('WebFetch')) // change 2
    run(CHURN_GAP_S + 0.1)
    expect(c.churnStart).toBeUndefined()
    expect(c.state).toBe('walkingToPlace')
    reconcile(world, office('Bash')) // new streak (change 1)
    run(0.9)
    reconcile(world, office()) // change 2
    run(0.9)
    reconcile(world, office('Bash')) // change 3, 1.8 s into the streak: no snap yet
    run(CHURN_GAP_S + 0.1)
    expect(c.state).toBe('walkingToPlace')
    const before = { x: c.px, y: c.py }
    reconcile(world, office()) // 3.9 s after the streak started, but after a pause: turn back
    step(world, STEP_S)
    expect(Math.hypot(c.px - before.x, c.py - before.y)).toBeLessThanOrEqual(MAX_STEP_PX)
    expect(c.state).toBe('returning')
  })

  it('a real churn storm (a goal change every 0.4 s) still snaps to the seat after 3 s and settles', () => {
    const world = walkingIn()
    const watch: Watch = { changes: new Map(), snaps: [] }
    const tools = ['Bash', 'WebFetch', undefined, 'WebSearch']
    for (let r = 0; r < 20 && watch.snaps.length === 0; r++) {
      observe(world, watch, () => reconcile(world, office(tools[r % tools.length])))
      for (let k = 0; k < 24 && watch.snaps.length === 0; k++) {
        observe(world, watch, () => step(world, STEP_S))
      }
    }
    expect(watch.snaps).toHaveLength(1)
    const [snap] = watch.snaps
    expect(snap.onSeat).toBe(true)
    expect(snap.recent).toBeGreaterThanOrEqual(CHURN_MIN_CHANGES)
    const first = watch.changes.get('s/main')![0]
    expect(snap.at - first).toBeGreaterThanOrEqual(CHURN_SNAP_S - 1e-9)
    expect(snap.at - first).toBeLessThan(CHURN_SNAP_S + 0.5)
    settle(world)
    expect(isSettled(world)).toBe(true)
  })
})
