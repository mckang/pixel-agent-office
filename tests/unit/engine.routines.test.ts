// office-life US-003 T1: idle routines. The pure state machine (seeded RNG, eligibility, choice,
// reservation helpers, wander tiles) and the sim integration, time-driven on the fixed 60 Hz
// sim clock with deterministic seeds: breaks start after the rest delay and repeat (AC1), any
// event turns a character back at once (AC2), approvals never leave and raise the hand (AC3),
// quiet / stale never start (AC4), lounge spots are never shared (AC5), ambient life off keeps
// everyone seated and ends breaks (AC6), SessionEnd during a break leaves through the door (AC7).
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  CLUSTERS,
  DOOR_TILE,
  LOUNGE_SPOTS,
  PLACES,
  SOFA_SIT_DY,
  TILE,
  allSeats,
  isWalkable,
  type Tile
} from '../../src/renderer/engine/layout'
import { findPath } from '../../src/renderer/engine/path'
import { fontSize, layoutLabels, nameplateTick } from '../../src/renderer/engine/render/overlay'
import {
  COOLDOWN_MAX_S,
  COOLDOWN_MIN_S,
  LINGER_MAX_S,
  LINGER_MIN_S,
  REST_DELAY_S,
  REST_JITTER_S,
  WANDER_TILES,
  chooseGoal,
  cooldownTime,
  createRoutine,
  isResting,
  lingerTime,
  nextRandom,
  restDelay,
  routineKind,
  spotsOf,
  updateRoutine,
  type Availability,
  type RestingInput
} from '../../src/renderer/engine/routines'
import {
  MAX_ROUTINE_SPEED,
  createWorld,
  reconcile,
  setAmbient,
  setRoutineSpeed,
  setQuietSessions,
  setSessionAttention,
  step,
  timeUntilChange,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { STEP_S } from './simSettle'

// --- helpers ---------------------------------------------------------------------------------

function agent(id: string, tool?: string): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'helper',
    isMain: id === 'main',
    startedAt: id === 'main' ? 1 : 2,
    ...(tool ? { activities: [{ tool, since: 1, toolUseId: `${id}-${tool}` }] } : {})
  }
}

function session(
  id: string,
  agents: AgentState[],
  extra: Partial<SessionState> = {}
): SessionState {
  return {
    id,
    project: id,
    status: 'idle',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: 1
})

const approval = (agentIds: string[]): Partial<SessionState> => ({
  status: 'working',
  waiting: 'approval',
  waitingSince: 1,
  approval: { agentIds, tools: [] }
})

/** Steps `seconds` of sim time; `each` runs after every step (may stop early by returning true). */
function run(world: World, seconds: number, each?: () => boolean | void): number {
  const steps = Math.round(seconds / STEP_S)
  for (let i = 0; i < steps; i++) {
    step(world, STEP_S)
    if (each?.()) return (i + 1) * STEP_S
  }
  return steps * STEP_S
}

/** Steps until `until` holds (at most `max` s); returns the seconds simulated. */
function runUntil(world: World, until: () => boolean, max = 120): number {
  let t = 0
  while (!until()) {
    if (t > max) throw new Error(`condition not met within ${max} s`)
    step(world, STEP_S)
    t += STEP_S
  }
  return t
}

const onBreak = (c: Character): boolean =>
  c.routine.phase === 'walkingOut' || c.routine.phase === 'lingering'

/** One idle main agent, seated (first snapshot). */
function oneResting(id = 'a'): { world: World; c: Character; snap: OfficeState } {
  const world = createWorld()
  const snap = office(session(id, [agent('main')]))
  reconcile(world, snap)
  return { world, c: world.characters.get(`${id}/main`)!, snap }
}

/** Phase changes of `c` over `seconds`, with the sim time they happened. */
function trace(world: World, c: Character, seconds: number): { phase: string; at: number }[] {
  const out: { phase: string; at: number }[] = []
  let last = c.routine.phase
  run(world, seconds, () => {
    if (c.routine.phase !== last) {
      last = c.routine.phase
      out.push({ phase: last, at: world.time })
    }
  })
  return out
}

// --- pure module -------------------------------------------------------------------------------

describe('routines: seeded randomness and timings', () => {
  it('the generator is deterministic per key, in [0, 1), and differs between keys', () => {
    const a = createRoutine('s/main')
    const b = createRoutine('s/main')
    const c = createRoutine('s/sub')
    const xs = Array.from({ length: 50 }, () => nextRandom(a))
    expect(Array.from({ length: 50 }, () => nextRandom(b))).toEqual(xs)
    expect(Array.from({ length: 50 }, () => nextRandom(c))).not.toEqual(xs)
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThan(1)
    }
  })

  it('rest delay 20 s ± 5 s, linger 4–10 s, cooldown 15–40 s', () => {
    const r = createRoutine('k')
    for (let i = 0; i < 500; i++) {
      const d = restDelay(r)
      expect(d).toBeGreaterThanOrEqual(REST_DELAY_S - REST_JITTER_S)
      expect(d).toBeLessThanOrEqual(REST_DELAY_S + REST_JITTER_S)
      const l = lingerTime(r)
      expect(l).toBeGreaterThanOrEqual(LINGER_MIN_S)
      expect(l).toBeLessThanOrEqual(LINGER_MAX_S)
      const c = cooldownTime(r)
      expect(c).toBeGreaterThanOrEqual(COOLDOWN_MIN_S)
      expect(c).toBeLessThanOrEqual(COOLDOWN_MAX_S)
    }
    expect([REST_DELAY_S, REST_JITTER_S, LINGER_MIN_S, LINGER_MAX_S]).toEqual([20, 5, 4, 10])
    expect([COOLDOWN_MIN_S, COOLDOWN_MAX_S]).toEqual([15, 40])
  })
})

describe('routines: eligibility (isResting)', () => {
  const base: RestingInput = {
    present: true,
    session: { status: 'idle' },
    noTool: true,
    raisedHand: false,
    quiet: false,
    life: true
  }
  it('resting = idle session, no tool, no approval, not quiet / stale, life on, present', () => {
    expect(isResting(base)).toBe(true)
    expect(isResting({ ...base, session: { status: 'idle', waiting: 'input' } })).toBe(true)
    expect(isResting({ ...base, session: { status: 'working' } })).toBe(false)
    expect(isResting({ ...base, session: { status: 'stale' } })).toBe(false)
    expect(isResting({ ...base, session: { status: 'idle', waiting: 'approval' } })).toBe(false)
    expect(isResting({ ...base, session: undefined })).toBe(false)
    expect(isResting({ ...base, noTool: false })).toBe(false)
    expect(isResting({ ...base, raisedHand: true })).toBe(false)
    expect(isResting({ ...base, quiet: true })).toBe(false)
    expect(isResting({ ...base, life: false })).toBe(false)
    expect(isResting({ ...base, present: false })).toBe(false)
  })
})

describe('routines: choice and state machine', () => {
  const all: Availability = {
    freeSpots: (use) => spotsOf(use),
    freeTiles: () => WANDER_TILES
  }
  it('spotsOf follows LOUNGE_SPOTS order (coffee 0,1; cooler 2; sofa 3,4)', () => {
    expect(spotsOf('coffee')).toEqual([0, 1])
    expect(spotsOf('cooler')).toEqual([2])
    expect(spotsOf('sofa')).toEqual([3, 4])
  })

  it('every kind gets picked; lounge goals are free spots of that use', () => {
    const r = createRoutine('pick')
    const kinds = new Set<string>()
    for (let i = 0; i < 400; i++) {
      const goal = chooseGoal(r, all)!
      kinds.add(goal.kind)
      // No chat partners offered here: a chat roll falls back to wandering.
      if (goal.kind === 'chat') throw new Error('chat without partners')
      if (goal.kind !== 'wander') expect(LOUNGE_SPOTS[goal.spot].use).toBe(goal.kind)
      else expect(WANDER_TILES).toContainEqual(goal.tile)
    }
    expect([...kinds].sort()).toEqual(['coffee', 'cooler', 'sofa', 'wander'])
  })

  it('a full lounge falls back to wandering; nothing free → stay seated', () => {
    const r = createRoutine('full')
    const full: Availability = { freeSpots: () => [], freeTiles: () => WANDER_TILES }
    for (let i = 0; i < 100; i++) expect(chooseGoal(r, full)!.kind).toBe('wander')
    expect(chooseGoal(r, { freeSpots: () => [], freeTiles: () => [] })).toBeUndefined()
  })

  it('seated → walkingOut → lingering → returning → seated (cooldown); not resting cancels', () => {
    const r = createRoutine('sm')
    const view = { resting: true, seated: true, arrived: false }
    expect(updateRoutine(r, 0, view, all)).toBe(false)
    const due = r.due!
    expect(due).toBeGreaterThanOrEqual(15)
    expect(updateRoutine(r, due - 0.01, view, all)).toBe(false)
    expect(updateRoutine(r, due, view, all)).toBe(true)
    expect(r.phase).toBe('walkingOut')
    expect(r.goal).toBeDefined()
    expect(updateRoutine(r, due + 1, { ...view, seated: false }, all)).toBe(false)
    expect(updateRoutine(r, due + 2, { ...view, seated: false, arrived: true }, all)).toBe(true)
    expect(r.phase).toBe('lingering')
    const end = r.due!
    expect(end - (due + 2)).toBeGreaterThanOrEqual(4)
    expect(updateRoutine(r, end, { ...view, seated: false }, all)).toBe(true)
    expect(r.phase).toBe('returning')
    expect(updateRoutine(r, end + 3, view, all)).toBe(true)
    expect(r.phase).toBe('seated')
    expect(r.goal).toBeUndefined()
    expect(r.due! - (end + 3)).toBeGreaterThanOrEqual(15)
    // Not resting: the timer is cleared; a break in progress is cancelled.
    expect(updateRoutine(r, end + 4, { ...view, resting: false }, all)).toBe(false)
    expect(r.due).toBeUndefined()
    r.phase = 'lingering'
    r.goal = { kind: 'coffee', spot: 0 }
    expect(updateRoutine(r, end + 5, { ...view, resting: false }, all)).toBe(true)
    expect(r).toMatchObject({ phase: 'seated', goal: undefined, due: undefined })
  })

  it('the rest timer only runs while sitting at the seat', () => {
    const r = createRoutine('walk')
    updateRoutine(r, 0, { resting: true, seated: false, arrived: false }, all)
    expect(r.due).toBeUndefined()
    updateRoutine(r, 10, { resting: true, seated: true, arrived: false }, all)
    expect(r.due!).toBeGreaterThanOrEqual(25)
  })
})

describe('routines: wander tiles', () => {
  const k = (t: Tile): string => `${t.x},${t.y}`
  it('are walkable aisle tiles reachable from the door, off seats / places / spots / the door', () => {
    expect(WANDER_TILES.length).toBeGreaterThanOrEqual(20)
    const reserved = new Set([
      k(DOOR_TILE),
      ...allSeats().map((s) => k(s.tile)),
      ...CLUSTERS.flatMap((c) => c.overflow.map(k)),
      ...PLACES.map((p) => k(p.tile))
    ])
    for (const t of WANDER_TILES) {
      expect(isWalkable(t.x, t.y), k(t)).toBe(true)
      expect(reserved.has(k(t)), k(t)).toBe(false)
      expect(findPath(DOOR_TILE, t), k(t)).not.toBeNull()
      expect(findPath(t, DOOR_TILE), k(t)).not.toBeNull()
    }
    expect(new Set(WANDER_TILES.map(k)).size).toBe(WANDER_TILES.length)
  })

  it('no nameplate, tick or "+N" label covers a character standing on one (all scales / dpr)', () => {
    const plates = CLUSTERS.map((c) => ({
      cluster: c.index,
      sessionId: `s${c.index}`,
      text: 'W'.repeat(64),
      x: c.nameplatePx.x,
      y: c.nameplatePx.y,
      wait: '12m stale?'
    }))
    for (const [scale, dpr] of [
      [1, 1],
      [1, 1.5],
      [1, 2],
      [2, 1],
      [2, 2],
      [3, 2],
      [4, 2],
      [6, 2]
    ]) {
      const view = { scale, left: 0, top: 0, dpr, width: 480 * scale, height: 272 * scale }
      const w = fontSize(view) * 0.62
      const labels = layoutLabels(plates, 999, view, (t) => Array.from(t).length * w)
      expect(labels).toHaveLength(9)
      for (const label of labels) {
        const parts = label.kind === 'nameplate' ? [label, nameplateTick(label)] : [label]
        for (const b of parts) {
          for (const t of WANDER_TILES) {
            const x = t.x * TILE
            const y = t.y * TILE - 8
            const hit =
              b.x / scale < x + 16 &&
              x < (b.x + b.w) / scale &&
              b.y / scale < y + 24 &&
              y < (b.y + b.h) / scale
            expect(hit, `${label.kind} over ${k(t)} at scale ${scale} dpr ${dpr}`).toBe(false)
          }
        }
      }
    }
  })
})

// --- sim integration ---------------------------------------------------------------------------

describe('AC1: resting characters take breaks and come back', () => {
  it('first break after 20 ± 5 s, linger 4–10 s, back to the seat, next after a 15–40 s cooldown', () => {
    for (const id of ['a', 'b', 'c', 'd']) {
      const { world, c } = oneResting(id)
      const home = { x: c.x, y: c.y }
      const events = trace(world, c, 300)
      const starts = events.filter((e) => e.phase === 'walkingOut')
      expect(starts.length, id).toBeGreaterThanOrEqual(3)
      expect(starts[0].at).toBeGreaterThanOrEqual(15)
      expect(starts[0].at).toBeLessThanOrEqual(25 + STEP_S)
      for (let i = 0; i < events.length; i++) {
        const e = events[i]
        const next = events[i + 1]
        if (!next) break
        if (e.phase === 'lingering') {
          expect(next.phase).toBe('returning')
          expect(next.at - e.at).toBeGreaterThanOrEqual(LINGER_MIN_S - STEP_S)
          expect(next.at - e.at).toBeLessThanOrEqual(LINGER_MAX_S + STEP_S)
        }
        if (e.phase === 'seated') {
          expect(next.phase).toBe('walkingOut')
          expect(next.at - e.at).toBeGreaterThanOrEqual(COOLDOWN_MIN_S - STEP_S)
          expect(next.at - e.at).toBeLessThanOrEqual(COOLDOWN_MAX_S + STEP_S)
        }
      }
      // Ends seated at its own seat between breaks.
      runUntil(world, () => c.routine.phase === 'seated' && c.state === 'seated')
      expect({ x: c.x, y: c.y }).toEqual(home)
      expect(c.pose).toBe(c.home.pose)
    }
  })

  it('walks to the goal with the sim (walkingToPlace → atPlace), sofa sitters sit sunk in', () => {
    const { world, c } = oneResting()
    runUntil(world, () => c.routine.phase === 'walkingOut')
    // The routine's goal is the character's walk target; it is walking, not teleported.
    expect(c.state).toBe('walkingToPlace')
    expect(['place', 'tile']).toContain(c.target.kind)
    // Force a sofa break to check the seated pose there.
    const { world: w2, c: s } = oneResting('sofa')
    s.routine.phase = 'walkingOut'
    s.routine.goal = { kind: 'sofa', spot: 3 }
    runUntil(w2, () => s.routine.phase === 'lingering')
    const spot = LOUNGE_SPOTS[3]
    expect(s.state).toBe('atPlace')
    expect(s.pose).toBe('sitUp')
    expect(s.flip).toBe(false)
    expect({ x: s.x, y: s.y }).toEqual({
      x: spot.tile.x * TILE,
      y: spot.tile.y * TILE + SOFA_SIT_DY
    })
    // Seated sort key, still before the sofa back prop (tile + 15).
    expect(s.sortY).toBe(s.y + 8)
    expect(s.sortY).toBeLessThan(spot.tile.y * TILE + 15)
    expect(s.anim).toBe('idle')
    // Gets up and walks back: standing pose again, at the tile.
    runUntil(w2, () => s.routine.phase === 'returning')
    step(w2, STEP_S)
    expect(s.pose).not.toBe('sitUp')
    expect(s.y).toBeLessThanOrEqual(spot.tile.y * TILE)
  })

  it('is deterministic: two worlds fed the same snapshots take the same breaks', () => {
    const snap = office(session('x', [agent('main'), agent('s1'), agent('s2')]))
    const runOne = (): string[] => {
      const world = createWorld()
      reconcile(world, snap)
      const log: string[] = []
      run(world, 200, () => {
        for (const c of world.characters.values()) {
          log.push(`${c.key}:${c.routine.phase}:${c.x},${c.y}`)
        }
      })
      return log
    }
    expect(runOne()).toEqual(runOne())
  })

  it('timeUntilChange never sleeps past a pending rest end or linger end', () => {
    const { world, c } = oneResting()
    step(world, STEP_S)
    expect(c.routine.due).toBeDefined()
    expect(timeUntilChange(world)).toBeLessThanOrEqual(c.routine.due! - world.time + 1e-9)
    runUntil(world, () => c.routine.phase === 'lingering')
    expect(timeUntilChange(world)).toBeLessThanOrEqual(c.routine.due! - world.time + 1e-9)
  })

  it('subagents rest and take breaks like the main agent; working sessions never do', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('idle', [agent('main'), agent('sub')]),
        session('busy', [agent('main'), agent('sub')], { status: 'working' })
      )
    )
    const left = new Set<string>()
    run(world, 120, () => {
      for (const c of world.characters.values()) if (onBreak(c)) left.add(c.key)
    })
    expect([...left].sort()).toEqual(['idle/main', 'idle/sub'])
  })

  it('an idle agent with a tool still running does not take a break', () => {
    const world = createWorld()
    reconcile(world, office(session('t', [agent('main'), agent('sub', 'Read')])))
    const left = new Set<string>()
    run(world, 90, () => {
      for (const c of world.characters.values()) if (onBreak(c)) left.add(c.key)
    })
    expect([...left]).toEqual(['t/main'])
  })
})

describe('AC2: any new event sends a character on a break back at once', () => {
  for (const phase of ['walkingOut', 'lingering'] as const) {
    it(`a tool during ${phase}: heading to its new target within 1 s, no churn counted`, () => {
      const { world, c } = oneResting()
      runUntil(world, () => c.routine.phase === phase)
      if (phase === 'walkingOut') step(world, 0.2)
      // PreToolUse Edit → desk.
      reconcile(world, office(session('a', [agent('main', 'Edit')], { status: 'working' })))
      expect(c.routine.phase).toBe('seated')
      expect(c.target.kind).toBe('home')
      expect(c.churnTimes).toEqual([])
      step(world, STEP_S)
      expect(c.state === 'returning' || c.state === 'seated').toBe(true)
      runUntil(world, () => c.state === 'seated', 20)
      expect(c.anim).toBe('type')
      expect(c.screenOn).toBe(true)
    })
  }

  it('a shell tool on a break goes to the rack (action / place mapping applies)', () => {
    const { world, c } = oneResting()
    runUntil(world, () => c.routine.phase === 'lingering')
    reconcile(world, office(session('a', [agent('main', 'Bash')], { status: 'working' })))
    expect(c.target).toMatchObject({ kind: 'place', place: 'RACK' })
    expect(c.state).toBe('walkingToPlace')
    runUntil(world, () => c.state === 'atPlace', 20)
    expect(c.anim).toBe('work')
  })

  it('a prompt submit (working, no tool) brings it back; it starts moving within 1 s', () => {
    const { world, c } = oneResting()
    runUntil(world, () => c.routine.phase === 'lingering')
    const at = { x: c.px, y: c.py }
    reconcile(world, office(session('a', [agent('main')], { status: 'working' })))
    run(world, 1)
    expect(c.target.kind).toBe('home')
    expect(Math.hypot(c.px - at.x, c.py - at.y)).toBeGreaterThan(0)
  })

  it('repeated break cancels and restarts never trigger the churn snap', () => {
    const { world, c } = oneResting()
    const working = office(session('a', [agent('main')], { status: 'working' }))
    const idle = office(session('a', [agent('main')]))
    for (let i = 0; i < 4; i++) {
      runUntil(world, () => c.routine.phase === 'walkingOut' && c.path.length > 2, 200)
      reconcile(world, working)
      expect(c.churnTimes).toEqual([])
      run(world, 0.3)
      reconcile(world, idle)
    }
    expect(c.deskUntil).toBe(0)
  })
})

describe('AC3: approvals never leave the seat; an approval on a break returns with the hand up', () => {
  it('a pending approval (even with session idle) never starts a break; hand stays up', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('p', [agent('main')], { ...approval(['main']), status: 'working' }),
        session('q', [agent('main')], { ...approval(['main']), status: 'idle' })
      )
    )
    setSessionAttention(
      world,
      new Set(),
      new Map([
        ['p', '0:01'],
        ['q', '0:01']
      ])
    )
    run(world, 120, () => {
      for (const c of world.characters.values()) {
        expect(c.state, c.key).toBe('seated')
        expect(c.routine.phase).toBe('seated')
        expect(c.anim).toBe('raise')
        expect(c.attention).toBe('waiting')
      }
    })
  })

  it('a subagent of a session waiting for approval does not leave either', () => {
    const world = createWorld()
    // Session idle on purpose: only the pending approval keeps the unblocked subagent seated.
    reconcile(
      world,
      office(session('p', [agent('main'), agent('sub')], { ...approval(['main']), status: 'idle' }))
    )
    run(world, 90, () => {
      for (const c of world.characters.values()) expect(c.state, c.key).toBe('seated')
    })
  })

  for (const phase of ['walkingOut', 'lingering'] as const) {
    it(`approval during ${phase}: heads to the seat with the hand up within 1 s`, () => {
      const { world, c } = oneResting()
      runUntil(world, () => c.routine.phase === phase)
      if (phase === 'walkingOut') step(world, 0.2)
      reconcile(world, office(session('a', [agent('main')], approval(['main']))))
      setSessionAttention(world, new Set(), new Map([['a', '0:00']]))
      run(world, 1)
      expect(c.routine.phase).toBe('seated')
      expect(c.target.kind).toBe('home')
      expect(c.raisedHand).toBe(true)
      expect(c.state === 'returning' || c.state === 'seated').toBe(true)
      if (c.state === 'returning') expect(c.anim).toBe('walkRaise')
      expect(c.attention).toBe('waiting')
      runUntil(world, () => c.state === 'seated', 20)
      expect(c.anim).toBe('raise')
      expect(c.pose).toBe(c.home.pose)
      // And it stays there while the approval is pending.
      run(world, 60, () => {
        expect(c.state).toBe('seated')
      })
    })
  }
})

describe('AC4: quiet and stale sessions never start breaks (look unchanged)', () => {
  it('quiet: stays seated, dimmed', () => {
    const { world, c } = oneResting()
    setQuietSessions(world, new Set(['a']))
    run(world, 120, () => {
      expect(c.state).toBe('seated')
      expect(c.routine.phase).toBe('seated')
      expect(c.attention).toBe('quiet')
    })
  })

  it('stale: stays seated', () => {
    const world = createWorld()
    reconcile(world, office(session('s', [agent('main'), agent('sub')], { status: 'stale' })))
    run(world, 120, () => {
      for (const c of world.characters.values()) expect(c.state, c.key).toBe('seated')
    })
  })

  it('turning quiet on a break ends it (walks back)', () => {
    const { world, c } = oneResting()
    runUntil(world, () => c.routine.phase === 'lingering')
    setQuietSessions(world, new Set(['a']))
    step(world, STEP_S)
    expect(c.routine.phase).toBe('seated')
    expect(c.target.kind).toBe('home')
    runUntil(world, () => c.state === 'seated', 20)
    run(world, 60, () => {
      expect(c.state).toBe('seated')
    })
  })
})

describe('AC5: more resting characters than lounge spots never share a spot', () => {
  it('12 resting characters over 10 minutes: no two hold, head to or stand at one spot', () => {
    const world = createWorld()
    const ids = ['main', 's1', 's2', 's3']
    reconcile(
      world,
      office(
        session(
          'a',
          ids.map((id) => agent(id))
        ),
        session(
          'b',
          ids.map((id) => agent(id))
        ),
        session(
          'c',
          ids.map((id) => agent(id))
        )
      )
    )
    expect(world.characters.size).toBe(12)
    let maxLounge = 0
    let wanderers = 0
    let sofaSitters = 0
    run(world, 600, () => {
      const held = new Map<number, string>()
      const heading = new Map<number, string>()
      const tiles = new Map<string, string>()
      let lounge = 0
      for (const c of world.characters.values()) {
        const goal = c.routine.goal
        if (onBreak(c) && goal && goal.kind !== 'wander' && goal.kind !== 'chat') {
          expect(held.get(goal.spot), `${c.key} and another hold ${goal.spot}`).toBeUndefined()
          held.set(goal.spot, c.key)
          lounge++
        }
        // Wander and chat tiles (US-004) are reserved alike.
        if (onBreak(c) && (goal?.kind === 'wander' || goal?.kind === 'chat')) {
          const k = `${goal.tile.x},${goal.tile.y}`
          expect(tiles.get(k), `${c.key} shares wander tile ${k}`).toBeUndefined()
          tiles.set(k, c.key)
          if (c.routine.phase === 'lingering') wanderers++
        }
        if (c.target.kind === 'place' && c.target.place === 'LOUNGE') {
          expect(heading.get(c.target.spot)).toBeUndefined()
          heading.set(c.target.spot, c.key)
        }
        if (c.pose === 'sitUp' && c.state === 'atPlace') sofaSitters++
      }
      // Standing still at a spot: never two at the same position.
      const still = [...world.characters.values()].filter(
        (c) => c.state === 'atPlace' && c.target.kind === 'place'
      )
      const positions = new Set(still.map((c) => `${c.x},${c.y}`))
      expect(positions.size).toBe(still.length)
      maxLounge = Math.max(maxLounge, lounge)
    })
    expect(maxLounge).toBe(LOUNGE_SPOTS.length)
    expect(wanderers).toBeGreaterThan(0)
    expect(sofaSitters).toBeGreaterThan(0)
  })
})

describe('AC6: ambient life off (preference or Reduce motion) keeps everyone seated', () => {
  it('life off: no break starts', () => {
    const { world, c } = oneResting()
    setAmbient(world, { life: false, dayNight: true, sound: false })
    run(world, 120, () => {
      expect(c.state).toBe('seated')
      expect(c.routine.phase).toBe('seated')
    })
  })

  for (const phase of ['walkingOut', 'lingering'] as const) {
    it(`life off during ${phase}: walks back at the next step and stays`, () => {
      const { world, c } = oneResting()
      runUntil(world, () => c.routine.phase === phase)
      setAmbient(world, { life: false, dayNight: true, sound: false })
      step(world, STEP_S)
      expect(c.routine.phase).toBe('seated')
      expect(c.target.kind).toBe('home')
      runUntil(world, () => c.state === 'seated', 20)
      run(world, 90, () => {
        expect(c.state).toBe('seated')
      })
      // Life back on: breaks resume after a fresh rest delay.
      setAmbient(world, { life: true, dayNight: true, sound: false })
      const t = runUntil(world, () => c.routine.phase === 'walkingOut', 30)
      expect(t).toBeGreaterThanOrEqual(15 - STEP_S)
    })
  }
})

describe('AC7: SessionEnd during a break leaves through the door', () => {
  for (const phase of ['walkingOut', 'lingering', 'returning'] as const) {
    it(`removed during ${phase}: walks to the door, disappears, its spot is free again`, () => {
      const world = createWorld()
      reconcile(world, office(session('a', [agent('main')]), session('b', [agent('main')])))
      const c = world.characters.get('a/main')!
      runUntil(world, () => c.routine.phase === phase, 200)
      reconcile(world, office(session('b', [agent('main')])))
      expect(c.present).toBe(false)
      expect(c.routine.phase).toBe('seated')
      expect(c.target.kind).toBe('door')
      expect(c.state).toBe('leaving')
      runUntil(world, () => !world.characters.has('a/main'), 30)
    })
  }

  it('a departed character releases its lounge spot (another can take it)', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')]), session('b', [agent('main')])))
    const a = world.characters.get('a/main')!
    const b = world.characters.get('b/main')!
    // a heads for the only cooler spot; b may not take it while a holds it.
    a.routine.phase = 'walkingOut'
    a.routine.goal = { kind: 'cooler', spot: 2 }
    step(world, STEP_S)
    b.routine.due = world.time
    run(world, 5, () => {
      const g = b.routine.goal
      if (g && g.kind !== 'wander' && g.kind !== 'chat') expect(g.spot).not.toBe(2)
    })
    reconcile(world, office(session('b', [agent('main')])))
    runUntil(world, () => !world.characters.has('a/main'), 30)
    // Now spot 2 is free for b's next pick.
    runUntil(world, () => b.routine.phase === 'seated' && b.state === 'seated', 60)
    b.routine.due = world.time
    b.routine.seed = 0
    const seen = new Set<number>()
    for (let i = 0; i < 40; i++) {
      runUntil(world, () => b.routine.phase === 'walkingOut', 60)
      const g = b.routine.goal!
      if (g.kind !== 'wander' && g.kind !== 'chat') seen.add(g.spot)
      if (seen.has(2)) break
      reconcile(world, office(session('b', [agent('main')], { status: 'working' })))
      step(world, STEP_S)
      reconcile(world, office(session('b', [agent('main')])))
      runUntil(world, () => b.state === 'seated', 60)
    }
    expect(seen.has(2)).toBe(true)
  })
})

describe('routine failure: routines stay off for the rest of the run', () => {
  it('a throw is reported once from step, every break ends, no new ones start', () => {
    const { world, c } = oneResting()
    runUntil(world, () => c.routine.phase === 'lingering')
    // Make the next routine update throw (reading the session's status).
    Object.defineProperty(c, 'session', {
      configurable: true,
      get() {
        throw new Error('boom')
      },
      set() {
        // reconcile would write it; ignored
      }
    })
    expect(() => step(world, STEP_S)).toThrow('boom')
    expect(world.routinesOff).toBe(true)
    expect(c.routine.phase).toBe('seated')
    expect(() => run(world, 120)).not.toThrow()
    expect(c.state).toBe('seated')
    expect(c.routine.phase).toBe('seated')
  })
})

describe('T2: scene summary routine kind and the E2E routine speed probe', () => {
  it('routineKind: none while seated, the goal kind on the way out, lingering and back', () => {
    const { world, c } = oneResting()
    expect(routineKind(c.routine)).toBe('none')
    const kinds = new Set<string>()
    run(world, 200, () => {
      const kind = routineKind(c.routine)
      if (c.routine.phase === 'seated') expect(kind).toBe('none')
      else expect(kind).toBe(c.routine.goal!.kind)
      kinds.add(kind)
    })
    expect(kinds.has('none')).toBe(true)
    expect([...kinds].some((k) => ['coffee', 'cooler', 'sofa', 'wander'].includes(k))).toBe(true)
  })

  it('speed 1 by default: the routine clock is the sim clock', () => {
    const { world } = oneResting()
    expect(world.routineSpeed).toBe(1)
    run(world, 30)
    expect(world.routineTime).toBe(world.time)
  })

  it('speed k: rest, linger and cooldown take 1/k of the time; walking speed is unchanged', () => {
    const normal = oneResting('k')
    const fast = oneResting('k')
    expect(setRoutineSpeed(fast.world, 10)).toBe(true)
    expect(setRoutineSpeed(fast.world, 10)).toBe(false)
    const a = trace(normal.world, normal.c, 300)
    const b = trace(fast.world, fast.c, 300)
    const firstOut = (e: { phase: string; at: number }[]): number =>
      e.find((x) => x.phase === 'walkingOut')!.at
    expect(firstOut(b)).toBeCloseTo(firstOut(a) / 10, 1)
    // Same seed → same first goal; the walk out takes the same sim time at both speeds.
    const walk = (e: { phase: string; at: number }[]): number =>
      e.find((x) => x.phase === 'lingering')!.at - firstOut(e)
    expect(walk(b)).toBeCloseTo(walk(a), 5)
    // Linger is 10× shorter (4–10 s → 0.4–1 s).
    const linger = (e: { phase: string; at: number }[]): number => {
      const i = e.findIndex((x) => x.phase === 'lingering')
      return e[i + 1].at - e[i].at
    }
    expect(linger(b)).toBeGreaterThanOrEqual(LINGER_MIN_S / 10 - STEP_S)
    expect(linger(b)).toBeLessThanOrEqual(LINGER_MAX_S / 10 + STEP_S)
    // Many more breaks in the same time.
    const breaks = (e: { phase: string }[]): number =>
      e.filter((x) => x.phase === 'walkingOut').length
    expect(breaks(b)).toBeGreaterThan(breaks(a) * 3)
  })

  it('timeUntilChange accounts for the speed (never sleeps past a rest end)', () => {
    const { world, c } = oneResting()
    setRoutineSpeed(world, 8)
    step(world, STEP_S)
    const due = c.routine.due!
    expect(timeUntilChange(world)).toBeLessThanOrEqual((due - world.routineTime) / 8 + 1e-9)
    // Sleeping exactly that long then reaches the rest end.
    const wait = (due - world.routineTime) / 8
    step(world, wait + 1e-6)
    expect(world.routineTime).toBeGreaterThanOrEqual(due)
  })

  it('ignores non-finite values and clamps to [1, MAX_ROUTINE_SPEED]', () => {
    const world = createWorld()
    expect(setRoutineSpeed(world, Number.NaN)).toBe(false)
    expect(setRoutineSpeed(world, Number.POSITIVE_INFINITY)).toBe(false)
    expect(setRoutineSpeed(world, 0.1)).toBe(false)
    expect(world.routineSpeed).toBe(1)
    expect(setRoutineSpeed(world, 1e9)).toBe(true)
    expect(world.routineSpeed).toBe(MAX_ROUTINE_SPEED)
    expect(setRoutineSpeed(world, 1)).toBe(true)
    expect(world.routineSpeed).toBe(1)
  })
})
