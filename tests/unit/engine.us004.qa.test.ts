// office-renderer US-004 — independent QA tests (qa-engineer). The whole pipeline main → renderer
// (demo scenario / real-session fixtures → parse → schema → reducer → tick → toSnapshot →
// structuredClone like IPC, throttled like the store push → reconcile) played in REAL time on the
// fixed 60 Hz step, checking movement invariants on every single step for every character:
// - no teleport: per-step displacement ≤ walking speed × dt, except the churn snap (which must
//   land exactly on the character's seat, and only after ≥ 3 s of retargeting);
// - walkers only ever stand on walkable tiles (or between two adjacent ones);
// - newcomers after the first snapshot appear at the door; characters vanish only at the door;
// - characters at a place never share a standing position; seated characters never share a seat;
// - nobody walks forever (stuck) and everything settles once the events stop.
// Plus targeted edge cases: a session that ends and comes back while its characters walk out,
// a finished subagent leaving after the store's grace, the first snapshot after a renderer reload
// (no parade, incl. shell users), a raised hand while walking to the rack in a real approval run.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEMO_CYCLE_MS,
  DEMO_PRELUDE_MS,
  demoCycle,
  demoPrelude,
  toDemoEvent
} from '../../src/main/demo/scenario'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { DOOR_TILE, PLACES, TILE, isWalkable } from '../../src/renderer/engine/layout'
import {
  CHURN_SNAP_S,
  WALK_SPEED_TILES,
  createWorld,
  isSettled,
  reconcile,
  step,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import type { IngestEvent, OfficeState } from '../../src/shared/types'
import { settle, STEP_S } from './simSettle'

const SEQUENCES = join(import.meta.dirname, '..', 'fixtures', 'sequences')
const T0 = 1_764_806_400_000
const STEP_MS = 1000 / 60
const MAX_STEP_PX = WALK_SPEED_TILES * TILE * STEP_S + 1e-6
/** The store pushes at most 10 snapshots per second. */
const PUSH_MS = 100
const DOOR_PX = { x: DOOR_TILE.x * TILE, y: DOOR_TILE.y * TILE }

interface Timed {
  at: number
  event: IngestEvent
}

interface Run {
  world: World
  state: OfficeState
  snaps: { key: string; at: number; streak: number; d: number; retargets: number }[]
  violations: string[]
  maxWalkS: number
  /** Max characters at a place at once. */
  maxAtPlace: number
  placeVisits: Set<string>
  /** Characters seen with a raised hand while walking / at a place. */
  raisedWalking: Set<string>
  raisedAtPlace: Set<string>
  /** Goal changes (not to the door) seen while a character was walking and stayed walking. */
  turnBacks: number
}

/**
 * Plays timed events through the reducer into a world in real time: a snapshot at most every
 * 100 ms (like the store), a reducer tick every second, the sim on every 60 Hz step. Every step
 * checks the movement invariants.
 */
function play(
  events: Timed[],
  endMs: number,
  initialWorld?: World,
  initialState0?: OfficeState,
  startMs = 0
): Run {
  const world = initialWorld ?? createWorld()
  let state = initialState0 ?? initialState()
  const run: Run = {
    world,
    state,
    snaps: [],
    violations: [],
    maxWalkS: 0,
    maxAtPlace: 0,
    placeVisits: new Set(),
    raisedWalking: new Set(),
    raisedAtPlace: new Set(),
    turnBacks: 0
  }
  const sorted = [...events].sort((a, b) => a.at - b.at)
  let i = 0
  let dirty = false
  let lastPush = -Infinity
  let lastTick = startMs
  const walkingSince = new Map<string, number>()
  const churnSeen = new Map<string, number>()
  /** Goal changes since the churn streak started (incl. the one that started it). */
  const retargets = new Map<string, number>()
  const lastTarget = new Map<string, string>()
  let prev = new Map<string, { x: number; y: number }>()
  const violate = (msg: string): void => {
    if (run.violations.length < 50) run.violations.push(msg)
  }
  for (let t = startMs; t <= endMs; t += STEP_MS) {
    while (i < sorted.length && sorted[i].at <= t) {
      state = reduce(state, sorted[i].event, T0 + sorted[i].at)
      i++
      dirty = true
    }
    if (t - lastTick >= 1000) {
      state = tick(state, T0 + t)
      lastTick = t
      dirty = true
    }
    const before = new Map([...world.characters.values()].map((c) => [c.key, c]))
    if (dirty && t - lastPush >= PUSH_MS) {
      reconcile(world, structuredClone(toSnapshot(state)))
      lastPush = t
      dirty = false
      // Newcomers (after the world's first snapshot) start at the door.
      for (const c of world.characters.values()) {
        if (before.has(c.key) || !prev.size) continue
        if (c.state !== 'seated' && (c.px !== DOOR_PX.x || c.py !== DOOR_PX.y)) {
          violate(`${c.key} spawned at ${c.px},${c.py} not at the door (t=${t.toFixed(0)})`)
        }
      }
    }
    step(world, STEP_S)
    const now = new Map<string, { x: number; y: number }>()
    for (const c of world.characters.values()) {
      now.set(c.key, { x: c.px, y: c.py })
      const p = prev.get(c.key)
      if (p) {
        const d = Math.hypot(c.px - p.x, c.py - p.y)
        if (d > MAX_STEP_PX) {
          const onSeat = c.state === 'seated' && c.px === c.home.x && c.py === c.home.y
          const streak = world.time - (churnSeen.get(c.key) ?? world.time)
          run.snaps.push({ key: c.key, at: t, streak, d, retargets: retargets.get(c.key) ?? 0 })
          if (!onSeat)
            violate(`${c.key} jumped ${d.toFixed(1)} px to ${c.state} (t=${t.toFixed(0)})`)
        }
      }
      if (c.churnStart !== undefined && !churnSeen.has(c.key)) churnSeen.set(c.key, c.churnStart)
      if (c.churnStart === undefined) churnSeen.delete(c.key)
      const target = JSON.stringify(c.target)
      if (
        lastTarget.has(c.key) &&
        lastTarget.get(c.key) !== target &&
        c.target.kind !== 'door' &&
        (c.state === 'entering' || c.state === 'walkingToPlace' || c.state === 'returning')
      )
        run.turnBacks++
      if (c.churnStart === undefined) retargets.set(c.key, 0)
      else if (lastTarget.get(c.key) !== target) {
        retargets.set(c.key, (retargets.get(c.key) ?? 0) + 1)
      }
      lastTarget.set(c.key, target)
      if (
        c.state === 'entering' ||
        c.state === 'walkingToPlace' ||
        c.state === 'returning' ||
        c.state === 'leaving'
      ) {
        const tx = Math.round(c.px / TILE)
        const ty = Math.round(c.py / TILE)
        if (!isWalkable(tx, ty))
          violate(`${c.key} on unwalkable tile ${tx},${ty} (t=${t.toFixed(0)})`)
        if (!walkingSince.has(c.key)) walkingSince.set(c.key, t)
        run.maxWalkS = Math.max(run.maxWalkS, (t - walkingSince.get(c.key)!) / 1000)
        if (c.raisedHand) run.raisedWalking.add(c.key)
      } else {
        walkingSince.delete(c.key)
      }
      if (c.state === 'atPlace') {
        run.placeVisits.add(`${c.key}@${c.target.kind === 'place' ? c.target.place : '?'}`)
        if (c.raisedHand) run.raisedAtPlace.add(c.key)
      }
    }
    // Vanished characters left from the door.
    for (const [key, p] of prev) {
      if (world.characters.has(key)) continue
      const last = now.get(key) ?? p
      const c = before.get(key)
      const atDoor = c && c.px === DOOR_PX.x && c.py === DOOR_PX.y
      const nearDoor = Math.hypot(last.x - DOOR_PX.x, last.y - DOOR_PX.y) <= MAX_STEP_PX + 1e-6
      if (!atDoor && !nearDoor)
        violate(`${key} vanished at ${last.x},${last.y} (t=${t.toFixed(0)})`)
    }
    // Distinct standing positions at places; distinct seats.
    const atPlace = new Map<string, Character>()
    const seated = new Map<string, Character>()
    let placeCount = 0
    for (const c of world.characters.values()) {
      const pos = `${c.px},${c.py}`
      if (c.state === 'atPlace') {
        placeCount++
        if (atPlace.has(pos))
          violate(`${c.key} and ${atPlace.get(pos)!.key} share ${pos} at a place`)
        atPlace.set(pos, c)
      } else if (c.state === 'seated') {
        if (seated.has(pos)) violate(`${c.key} and ${seated.get(pos)!.key} share seat ${pos}`)
        seated.set(pos, c)
      }
    }
    run.maxAtPlace = Math.max(run.maxAtPlace, placeCount)
    prev = now
  }
  run.state = state
  return run
}

function demoEvents(cycles: number): Timed[] {
  const out: Timed[] = []
  const add = (at: number, payload: Record<string, unknown>): void => {
    const r = toDemoEvent(payload, T0 + at)
    if (!r.ok) throw new Error(r.error)
    out.push({ at, event: r.event })
  }
  for (const s of demoPrelude()) add(s.at, s.payload)
  for (let c = 0; c < cycles; c++) {
    for (const s of demoCycle(c)) add(DEMO_PRELUDE_MS + c * DEMO_CYCLE_MS + s.at, s.payload)
  }
  return out
}

type Step = { at: number; event: unknown } | { at: number; tick: true } | { checkpoint: string }

function fixtureEvents(name: string, shift = 0): Timed[] {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(parsed.error)
  const out: Timed[] = []
  for (const s of parsed.value['steps'] as Step[]) {
    if (!('event' in s)) continue
    const r = toIngestEvent(s.event, T0 + s.at + shift)
    if (!r.ok) throw new Error(r.error)
    out.push({ at: s.at + shift, event: r.event })
  }
  return out
}

const presentAgents = (state: OfficeState): number =>
  Object.values(state.sessions).reduce((n, s) => n + Object.keys(s.agents).length, 0)

describe('QA US-004: demo scenario in real time through main → renderer (4 cycles, ~80 s)', () => {
  // Start with an empty office (app started before the demo) so everyone walks in.
  const world = createWorld()
  reconcile(world, { sessions: {} })
  const cycles = 4
  const end = DEMO_PRELUDE_MS + cycles * DEMO_CYCLE_MS
  const run = play(demoEvents(cycles), end, world)

  it('no teleport, no walking through furniture, spawn / vanish only at the door, distinct spots and seats', () => {
    expect(run.violations).toEqual([])
  })

  it('every snap follows ≥ 3 s of retargeting churn (AC3)', () => {
    for (const s of run.snaps)
      expect(s.streak, `${s.key} at ${s.at}`).toBeGreaterThanOrEqual(CHURN_SNAP_S - 1e-9)
  })

  it('shell and web users visit the rack and the bookshelf; nobody walks forever', () => {
    const places = new Set([...run.placeVisits].map((v) => v.split('@')[1]))
    expect(places).toEqual(new Set(['RACK', 'BOOKSHELF']))
    expect(run.maxWalkS).toBeLessThan(20)
  })

  it('the approval in the demo (Bash) shows the raised hand while walking to / at the rack', () => {
    expect(run.raisedWalking.size + run.raisedAtPlace.size).toBeGreaterThan(0)
  })

  it('after the events stop everyone settles; the office matches the state', () => {
    settle(run.world, 60)
    expect(isSettled(run.world)).toBe(true)
    expect(run.world.characters.size).toBe(presentAgents(run.state))
  })

  // QA finding F1 (MAJOR, fixed in US-004/T2): the churn streak started at the first mid-walk goal
  // change and only reset on arrival, so a plain "tool started, tool ended" pair during a long
  // walk (2 goal changes ≥ 3 s apart) already snapped — cross-room teleports every ~12 s under
  // the demo load. Churn now needs ≥ 3 changes within 3 s, never more than 1 s apart.
  it('F1: every churn snap in the demo follows at least 3 goal changes (not just a start + end)', () => {
    // Re-verify: the SDE dropped the old `snaps.length > 0` precondition (zero snaps is now the
    // expected outcome). Keep the test non-vacuous: the demo must still retarget walkers
    // mid-walk, and it must do so without any snap.
    console.log(
      `[QA US-004] demo mid-walk goal changes: ${run.turnBacks}, snaps: ${run.snaps.length}`
    )
    expect(run.turnBacks, 'mid-walk goal changes in the demo').toBeGreaterThan(5)
    expect(run.snaps).toEqual([])
    for (const s of run.snaps) {
      expect(
        s.retargets + 1,
        `${s.key} snapped ${Math.round(s.d)} px at ${Math.round(s.at)} ms`
      ).toBeGreaterThanOrEqual(3)
    }
  })
})

describe('QA US-004: real-session fixtures in real time (with a live office before them)', () => {
  for (const name of [
    'real-approval-approved',
    'real-approval-denied',
    'real-approval-denied-then-prompt',
    'real-parallel-subagents',
    'main-only',
    'parallel-approval',
    'approval-wait',
    'abrupt-end'
  ]) {
    it(`${name}: invariants hold on every step and everything settles`, () => {
      const world = createWorld()
      reconcile(world, { sessions: {} })
      const events = fixtureEvents(name, 200)
      const last = Math.max(...events.map((e) => e.at))
      const run = play(events, last + 20_000, world)
      expect(run.violations).toEqual([])
      for (const s of run.snaps) expect(s.streak).toBeGreaterThanOrEqual(CHURN_SNAP_S - 1e-9)
      expect(run.maxWalkS).toBeLessThan(20)
      settle(run.world, 60)
      expect(run.world.characters.size).toBe(presentAgents(run.state))
      if (/Bash|approval/.test(name) && name !== 'abrupt-end') {
        if (readFileSync(join(SEQUENCES, `${name}.json`), 'utf8').includes('"Bash"')) {
          expect(
            [...run.placeVisits].some((v) => v.endsWith('@RACK')),
            'went to the rack'
          ).toBe(true)
        }
      }
    })
  }

  it('real-approval-approved: the agent stands at the rack with its hand up while the prompt is open', () => {
    const world = createWorld()
    reconcile(world, { sessions: {} })
    const events = fixtureEvents('real-approval-approved', 200)
    const run = play(events, Math.max(...events.map((e) => e.at)) + 10_000, world)
    expect(run.raisedAtPlace.size + run.raisedWalking.size).toBeGreaterThan(0)
  })
})

describe('QA US-004: edge cases', () => {
  const ev = (
    name: string,
    sessionId: string,
    extra: Record<string, unknown> = {}
  ): IngestEvent => {
    const r = toIngestEvent(
      { hook_event_name: name, session_id: sessionId, cwd: `/w/${sessionId}`, ...extra },
      T0
    )
    if (!r.ok) throw new Error(r.error)
    return r.event
  }
  const pre = (s: string, tool: string, id: string, agent?: string): IngestEvent =>
    ev('PreToolUse', s, {
      tool_name: tool,
      tool_use_id: id,
      ...(agent ? { agent_id: agent, agent_type: 'helper' } : {})
    })

  it('a session that ends and comes back (same id) while its characters walk out: no duplicates, no stuck, one cluster', () => {
    const events: Timed[] = []
    for (let s = 0; s < 9; s++) events.push({ at: 10 * s, event: ev('SessionStart', `s${s}`) })
    events.push({
      at: 100,
      event: ev('SubagentStart', 's0', { agent_id: 'x', agent_type: 'helper' })
    })
    // Everyone is seated (first snapshot) — then s0 ends (s8 waits), and comes back 1 s later.
    events.push({ at: 3000, event: ev('SessionEnd', 's0') })
    events.push({ at: 4000, event: ev('SessionStart', 's0') })
    events.push({
      at: 4100,
      event: ev('SubagentStart', 's0', { agent_id: 'x', agent_type: 'helper' })
    })
    const world = createWorld()
    const run = play(events, 30_000, world)
    expect(run.violations).toEqual([])
    settle(run.world)
    const clusters = run.world.seating.clusters.filter((c) => c !== undefined)
    expect(new Set(clusters).size).toBe(clusters.length)
    // s1..s8 seated (one main each); s0's characters walked out, s0 waits.
    expect([...run.world.characters.keys()].sort()).toEqual(
      ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map((s) => `${s}/main`)
    )
    // The longest-waiting session (s8) got the freed cluster; s0 waits now ("+1").
    expect(run.world.seating.clusters).toContain('s8')
    expect(run.world.overflow).toBe(1)
  })

  it('a finished subagent stays seated during the store grace (5 s), then walks out of the door', () => {
    const events: Timed[] = [
      { at: 0, event: ev('SessionStart', 'a') },
      { at: 100, event: ev('SubagentStart', 'a', { agent_id: 'sub', agent_type: 'helper' }) },
      { at: 3000, event: ev('SubagentStop', 'a', { agent_id: 'sub', agent_type: 'helper' }) }
    ]
    const world = createWorld()
    reconcile(world, { sessions: {} })
    const run = play(events, 6500, world)
    const c = run.world.characters.get('a/sub')
    expect(c?.state).toBe('seated') // 3.5 s after the stop: still within the grace
    const run2 = play([], 12_500, run.world, run.state, 6500)
    expect(run2.violations).toEqual([])
    // Removed by the store's tick after the grace → walked out (gone, or still on the way).
    const after = run2.world.characters.get('a/sub')
    expect(after === undefined || after.state === 'leaving').toBe(true)
    settle(run2.world)
    expect(run2.world.characters.has('a/sub')).toBe(false)
  })

  it('renderer reload: the first snapshot seats everyone at once (no parade), shell users then walk from their seat', () => {
    const events: Timed[] = [
      { at: 0, event: ev('SessionStart', 'a') },
      { at: 50, event: ev('SubagentStart', 'a', { agent_id: 'b', agent_type: 'helper' }) },
      { at: 100, event: pre('a', 'Bash', 't1') },
      { at: 150, event: pre('a', 'Read', 't2', 'b') }
    ]
    const live = play(events, 1000)
    // A new renderer world (reload / crash-reload) gets the current snapshot first.
    const fresh = createWorld()
    reconcile(fresh, structuredClone(toSnapshot(live.state)))
    const main = fresh.characters.get('a/main')!
    const sub = fresh.characters.get('a/b')!
    expect(sub.state).toBe('seated')
    expect([sub.px, sub.py]).toEqual([sub.home.x, sub.home.y])
    // Main runs Bash: it starts at its seat (not at the door) and walks to the rack.
    expect([main.px, main.py]).toEqual([main.home.x, main.home.y])
    expect(main.state).toBe('walkingToPlace')
    settle(fresh)
    expect(
      PLACES.some(
        (p) => p.kind === 'RACK' && p.tile.x * TILE === main.x && p.tile.y * TILE === main.y
      )
    ).toBe(true)
  })

  // QA finding F1 (MAJOR, fixed in US-004/T2): a newcomer walking door → rack (≈ 8 s) whose Bash
  // call ends 3.1 s after it started teleported to its seat instead of turning back.
  it('F1: one goal change and a second one 3.1 s later during a long walk turn the character back (no snap)', () => {
    const world = createWorld()
    reconcile(world, { sessions: {} })
    const S = { s: { id: 's', project: 'p', status: 'active', agents: {} } }
    const snap = (tool?: string): Pick<OfficeState, 'sessions'> =>
      ({
        sessions: {
          ...S,
          s: {
            ...S.s,
            agents: {
              main: {
                id: 'main',
                type: 'main',
                isMain: true,
                startedAt: 1,
                activities: tool ? [{ toolUseId: 't', tool, since: 2 }] : []
              }
            }
          }
        }
      }) as unknown as Pick<OfficeState, 'sessions'>
    reconcile(world, snap())
    const c = [...world.characters.values()][0]
    for (let k = 0; k < 30; k++) step(world, STEP_S) // 0.5 s into the walk-in
    reconcile(world, snap('Bash')) // retarget 1 → rack
    for (let k = 0; k < 60 * 3.1; k++) step(world, STEP_S)
    expect(c.state).toBe('walkingToPlace') // still on the way (door → rack is long)
    const before = { x: c.px, y: c.py }
    reconcile(world, snap()) // retarget 2, 3.1 s later: the Bash call ended
    step(world, STEP_S)
    expect(Math.hypot(c.px - before.x, c.py - before.y)).toBeLessThanOrEqual(MAX_STEP_PX)
    expect(c.state).toBe('returning')
  })
})
