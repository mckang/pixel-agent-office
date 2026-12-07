// office-renderer US-004: walking. Entering through the door, leaving, walking to the rack /
// bookshelf and back, retargeting mid-walk without teleporting, the 3 s churn snap, distinct
// standing spots, the first-snapshot rule (no entrance parade), held seats, timeUntilChange while
// moving, determinism (AC1–AC5) — all on the fixed 60 Hz step.
import { describe, expect, it } from 'vitest'
import type { AgentActivity, AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  ALL_ANIMS,
  ALL_POSES,
  ANIM_FRAMES,
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  WALK_POSES,
  characterRows,
  renderCharacter,
  templateProblems
} from '../../src/renderer/engine/characters'
import {
  CLUSTERS,
  DOOR_TILE,
  PLACES,
  TILE,
  isWalkable,
  type Tile
} from '../../src/renderer/engine/layout'
import { createLoop, type LoopHost, type LoopState } from '../../src/renderer/engine/loop'
import { PALETTES } from '../../src/renderer/engine/palette'
import { seatPosition } from '../../src/renderer/engine/seating'
import { drawOrder } from '../../src/renderer/engine/scene'
import {
  CHURN_COOLDOWN_S,
  CHURN_SNAP_S,
  PLACE_LINGER_S,
  WALK_SPEED_TILES,
  createWorld,
  isMoving,
  isSettled,
  placeSpot,
  reconcile,
  step,
  timeUntilChange,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { STEP_S, settle } from './simSettle'

const MAX_STEP_PX = WALK_SPEED_TILES * TILE * STEP_S + 1e-9

const activity = (tool: string, toolUseId: string): AgentActivity => ({
  tool,
  since: 1,
  toolUseId
})

function agent(id: string, tool?: string, startedAt = id === 'main' ? 1 : 2): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'helper',
    isMain: id === 'main',
    startedAt,
    ...(tool ? { activities: [activity(tool, `${id}-${tool}`)] } : {})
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
    status: 'working',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: 1
})

/** A world that has already seen its first (empty) snapshot, like the app after start-up. */
function liveWorld(): World {
  const world = createWorld()
  reconcile(world, office())
  return world
}

/** Steps `seconds`, recording every character's exact position after each step. */
function run(world: World, seconds: number, track?: Map<string, { x: number; y: number }[]>): void {
  const steps = Math.round(seconds / STEP_S)
  for (let i = 0; i < steps; i++) {
    step(world, STEP_S)
    if (!track) continue
    for (const c of world.characters.values()) {
      const list = track.get(c.key) ?? []
      list.push({ x: c.px, y: c.py })
      track.set(c.key, list)
    }
  }
}

/** Largest move between two consecutive steps (px). */
function maxJump(points: { x: number; y: number }[]): number {
  let max = 0
  for (let i = 1; i < points.length; i++) {
    max = Math.max(max, Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y))
  }
  return max
}

/** The tile(s) under a position between tile centres: all must be walkable. */
function tilesUnder(p: { x: number; y: number }): Tile[] {
  const xs = [Math.floor(p.x / TILE), Math.ceil(p.x / TILE)]
  const ys = [Math.floor(p.y / TILE), Math.ceil(p.y / TILE)]
  return xs.flatMap((x) => ys.map((y) => ({ x, y })))
}

const seatPx = (cluster: number, index: number): [number, number] => {
  const t = CLUSTERS[cluster].seats[index].tile
  return [t.x * TILE, t.y * TILE]
}

describe('first snapshot: no entrance parade', () => {
  it('characters present in the first snapshot are seated at once; later newcomers walk in', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    for (const c of world.characters.values()) expect(c.state).toBe('seated')
    expect(isMoving(world)).toBe(false)
    expect([world.characters.get('a/main')!.x, world.characters.get('a/main')!.y]).toEqual(
      seatPx(0, 0)
    )
    reconcile(world, office(session('a', [agent('main'), agent('s1'), agent('s2', undefined, 3)])))
    const newcomer = world.characters.get('a/s2')!
    expect(newcomer.state).toBe('entering')
    expect([newcomer.x, newcomer.y]).toEqual([DOOR_TILE.x * TILE, DOOR_TILE.y * TILE])
    expect(isMoving(world)).toBe(true)
  })

  it('an empty first snapshot counts: everything after it walks in', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main')])))
    expect(world.characters.get('a/main')!.state).toBe('entering')
  })
})

describe('entering and leaving (AC1)', () => {
  it('a new agent enters at the door and walks a grid path that avoids furniture to its seat', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main')]), session('b', [agent('main')])))
    const track = new Map<string, { x: number; y: number }[]>()
    const seconds = settle(world)
    expect(seconds).toBeGreaterThan(1)
    run(world, 0.1, track)
    const c = world.characters.get('b/main')!
    expect(c.state).toBe('seated')
    expect([c.x, c.y]).toEqual(seatPx(1, 0))
    expect(c.pose).toBe('sitDown')

    // Replay with tracking to check the path.
    const again = liveWorld()
    reconcile(again, office(session('a', [agent('main')]), session('b', [agent('main')])))
    const points = new Map<string, { x: number; y: number }[]>()
    run(again, seconds + 0.5, points)
    for (const [key, list] of points) {
      expect(list[0].y, key).toBeLessThanOrEqual(DOOR_TILE.y * TILE)
      expect(maxJump(list), `${key} max step`).toBeLessThanOrEqual(MAX_STEP_PX)
      for (const p of list) {
        for (const t of tilesUnder(p))
          expect(isWalkable(t.x, t.y), `${key} @${t.x},${t.y}`).toBe(true)
      }
      // Grid movement: never diagonal between tiles.
      for (const p of list) expect(p.x % TILE === 0 || p.y % TILE === 0, key).toBe(true)
    }
  })

  it('walking poses and frames follow the direction; feet sort the draw order', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const c = world.characters.get('a/main')!
    const seen = new Set<string>()
    for (let i = 0; i < 600 && c.state === 'entering'; i++) {
      step(world, STEP_S)
      if (c.state !== 'entering') break
      seen.add(`${c.facing}:${c.pose}:${c.flip}:${c.anim}`)
      expect(c.sortY).toBe(c.y + 15)
    }
    expect(seen).toContain('up:standUp:false:walk')
    // Door (1,16) → cluster 0 seat 0 (2,3): up the left aisle, then right.
    expect(seen).toContain('right:standSide:false:walk')
    const frames = new Set<number>()
    reconcile(world, office(session('a', [agent('main')]), session('b', [agent('main')])))
    const b = world.characters.get('b/main')!
    for (let i = 0; i < 120; i++) {
      step(world, STEP_S)
      frames.add(b.frame)
    }
    expect([...frames].sort()).toEqual([0, 1, 2, 3])
  })

  it('a removed agent walks to the door and disappears; its seat is not reused until it is gone', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    reconcile(world, office(session('a', [agent('main')])))
    const leaver = world.characters.get('a/s1')!
    expect(leaver.state).toBe('leaving')
    expect(leaver.present).toBe(false)
    expect(leaver.screenOn).toBe(false)
    // A newcomer arriving meanwhile does not get the held seat 1.
    reconcile(world, office(session('a', [agent('main'), agent('s2', undefined, 3)])))
    expect(world.characters.get('a/s2')!.seat).toEqual({ kind: 'seat', index: 2 })
    const track = new Map<string, { x: number; y: number }[]>()
    for (let i = 0; i < 60 * 30 && world.characters.has('a/s1'); i++) run(world, STEP_S, track)
    expect(world.characters.has('a/s1')).toBe(false)
    const out = track.get('a/s1')!
    // Last seen one step before the door tile (removed on arrival).
    const last = out.at(-1)!
    expect(
      Math.hypot(last.x - DOOR_TILE.x * TILE, last.y - DOOR_TILE.y * TILE)
    ).toBeLessThanOrEqual(MAX_STEP_PX)
    expect(maxJump(out)).toBeLessThanOrEqual(MAX_STEP_PX)
    // Gone: the next newcomer gets seat 1.
    reconcile(
      world,
      office(session('a', [agent('main'), agent('s2', undefined, 3), agent('s3', undefined, 4)]))
    )
    expect(world.characters.get('a/s3')!.seat).toEqual({ kind: 'seat', index: 1 })
  })

  it("an ended session's cluster goes to a waiting session only after its characters are gone (no new snapshot needed)", () => {
    const world = createWorld()
    const sessions = Array.from({ length: 9 }, (_, i) =>
      session(`s${i}`, [agent('main', undefined, i)])
    )
    reconcile(world, office(...sessions))
    expect(world.overflow).toBe(1)
    reconcile(world, office(...sessions.filter((s) => s.id !== 's2')))
    expect(world.overflow).toBe(1)
    expect(world.seating.clusters[2]).toBeUndefined()
    expect(world.nameplates.some((n) => n.cluster === 2)).toBe(false)
    const labels = world.labelsVersion
    settle(world)
    expect(world.characters.has('s2/main')).toBe(false)
    expect(world.overflow).toBe(0)
    expect(world.seating.clusters[2]).toBe('s8')
    expect(world.labelsVersion).toBeGreaterThan(labels)
    expect(world.characters.get('s8/main')!.state).toBe('seated')
    expect([world.characters.get('s8/main')!.x, world.characters.get('s8/main')!.y]).toEqual(
      seatPx(2, 0)
    )
  })

  it('an agent that comes back while walking out turns around and goes back to a seat', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    reconcile(world, office(session('a', [agent('main')])))
    run(world, 0.5)
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    const c = world.characters.get('a/s1')!
    expect(['returning', 'entering']).toContain(c.state)
    expect(c.present).toBe(true)
    settle(world)
    expect(c.state).toBe('seated')
    expect(world.characters.get('a/s1')).toBe(c)
  })
})

describe('places: rack and bookshelf (AC2)', () => {
  it('Bash → walks to a rack spot and works there facing it; when it ends, lingers then walks back', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    const c = world.characters.get('a/main')!
    expect(c.state).toBe('walkingToPlace')
    expect(c.screenOn).toBe(false)
    expect(timeUntilChange(world)).toBe(0)
    settle(world)
    expect(c.state).toBe('atPlace')
    const rack = placeSpot('RACK', 0)
    expect([c.x, c.y]).toEqual([rack.x, rack.y])
    expect(PLACES.some((p) => p.kind === 'RACK' && p.tile.x * TILE === c.x)).toBe(true)
    expect([c.pose, c.facing, c.anim]).toEqual(['standUp', 'up', 'work'])
    // Settled at the place: the loop may sleep until the next frame.
    expect(timeUntilChange(world)).toBeGreaterThan(0)

    // PostToolUse: stays for the linger time, then walks back.
    reconcile(world, office(session('a', [agent('main')])))
    expect(c.state).toBe('atPlace')
    expect(c.anim).toBe('idle')
    expect(timeUntilChange(world)).toBeLessThanOrEqual(PLACE_LINGER_S + 1e-9)
    run(world, PLACE_LINGER_S - 0.1)
    expect(c.state).toBe('atPlace')
    run(world, 0.2)
    expect(c.state).toBe('returning')
    settle(world)
    expect([c.state, c.x, c.y, c.pose]).toEqual(['seated', ...seatPx(0, 0), 'sitDown'])
  })

  it('WebFetch / WebSearch → the bookshelf, reading there', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    reconcile(world, office(session('a', [agent('main', 'WebFetch'), agent('s1', 'WebSearch')])))
    settle(world)
    for (const key of ['a/main', 'a/s1']) {
      const c = world.characters.get(key)!
      expect(c.state).toBe('atPlace')
      expect(c.anim).toBe('read')
      expect(PLACES.some((p) => p.kind === 'BOOKSHELF' && p.tile.x * TILE === c.x)).toBe(true)
    }
  })

  it('a new agent that starts with Bash walks from the door straight to the rack', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    const c = world.characters.get('a/main')!
    expect(c.state).toBe('walkingToPlace')
    settle(world)
    expect(c.state).toBe('atPlace')
  })

  it('raised hand while walking (walkRaise) and at the place (raise)', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const waiting = session('a', [agent('main', 'Bash')], {
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [] }
    })
    reconcile(world, office(waiting))
    const c = world.characters.get('a/main')!
    run(world, 0.2)
    expect(c.anim).toBe('walkRaise')
    settle(world)
    expect([c.state, c.anim]).toEqual(['atPlace', 'raise'])
  })
})

describe('distinct standing spots (AC4)', () => {
  it('several characters at one place take distinct spots; beyond 4 they share with an offset', () => {
    const world = createWorld()
    const subs = Array.from({ length: 6 }, (_, i) => agent(`s${i}`, undefined, 2 + i))
    reconcile(world, office(session('a', [agent('main'), ...subs])))
    reconcile(
      world,
      office(
        session('a', [agent('main', 'Bash'), ...subs.map((s) => agent(s.id, 'Bash', s.startedAt))])
      )
    )
    settle(world)
    const atRack = [...world.characters.values()].filter((c) => c.state === 'atPlace')
    expect(atRack).toHaveLength(7)
    const spots = atRack.map((c) => (c.target.kind === 'place' ? c.target.spot : -1))
    expect(new Set(spots).size).toBe(7)
    expect(new Set(atRack.map((c) => `${c.x},${c.y}`)).size).toBe(7)
    const tiles = new Set(atRack.map((c) => `${c.tile.x},${c.tile.y}`))
    expect(tiles.size).toBe(4)
    // Sharers are offset by a few px only (still at their spot), never fully on top.
    for (const c of atRack) {
      expect(Math.abs(c.x - c.tile.x * TILE)).toBeLessThanOrEqual(4)
      expect(Math.abs(c.y - c.tile.y * TILE)).toBeLessThanOrEqual(2)
    }
  })

  it('a freed spot is reused by the next character', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    reconcile(world, office(session('a', [agent('main', 'Bash'), agent('s1', 'Bash')])))
    settle(world)
    const spotOf = (key: string): number => {
      const t = world.characters.get(key)!.target
      return t.kind === 'place' ? t.spot : -1
    }
    expect([spotOf('a/main'), spotOf('a/s1')].sort()).toEqual([0, 1])
    const first = spotOf('a/main') === 0 ? 'a/main' : 'a/s1'
    const other = first === 'a/main' ? 'a/s1' : 'a/main'
    const agents = [
      agent('main', first === 'a/main' ? undefined : 'Bash'),
      agent('s1', first === 'a/s1' ? undefined : 'Bash')
    ]
    reconcile(world, office(session('a', agents)))
    settle(world)
    expect(spotOf(other)).toBe(1)
    reconcile(world, office(session('a', [agent('main', 'Bash'), agent('s1', 'Bash')])))
    settle(world)
    expect(spotOf(first)).toBe(0)
  })
})

describe('retargeting and churn (AC3)', () => {
  it('a goal change mid-walk turns the character around without a teleport', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    const track = new Map<string, { x: number; y: number }[]>()
    run(world, 0.53, track) // between two tiles
    const c = world.characters.get('a/main')!
    expect(c.px % TILE !== 0 || c.py % TILE !== 0).toBe(true)
    reconcile(world, office(session('a', [agent('main')])))
    expect(c.state).toBe('returning')
    expect(c.churnStart).toBeDefined()
    run(world, 5, track)
    expect(c.state).toBe('seated')
    expect([c.x, c.y]).toEqual(seatPx(0, 0))
    expect(maxJump(track.get('a/main')!)).toBeLessThanOrEqual(MAX_STEP_PX)
    expect(c.churnStart).toBeUndefined()
  })

  it('switching between the rack and the shelf mid-walk reroutes smoothly', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const track = new Map<string, { x: number; y: number }[]>()
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    run(world, 1, track)
    reconcile(world, office(session('a', [agent('main', 'WebFetch')])))
    run(world, 1, track)
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    settle(world)
    const c = world.characters.get('a/main')!
    expect(c.state).toBe('atPlace')
    expect(c.anim).toBe('work')
    expect(maxJump(track.get('a/main')!)).toBeLessThanOrEqual(MAX_STEP_PX)
  })

  it('3 s of retargeting churn snaps the character to its seat; it then works at the desk for a while', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const c = world.characters.get('a/main')!
    let snappedAt = -1
    let prev = { x: c.px, y: c.py }
    for (let i = 0; i < 20 && snappedAt < 0; i++) {
      reconcile(world, office(session('a', [agent('main', i % 2 === 0 ? 'Bash' : undefined)])))
      for (let s = 0; s < 24; s++) {
        step(world, STEP_S)
        const jump = Math.hypot(c.px - prev.x, c.py - prev.y)
        if (jump > MAX_STEP_PX) {
          snappedAt = world.time
          break
        }
        prev = { x: c.px, y: c.py }
      }
      if (c.state === 'seated' && c.deskUntil > world.time) snappedAt = world.time
    }
    expect(snappedAt).toBeGreaterThanOrEqual(CHURN_SNAP_S)
    expect(snappedAt).toBeLessThan(CHURN_SNAP_S + 1)
    expect([c.state, c.x, c.y]).toEqual(['seated', ...seatPx(0, 0)])
    // Still running Bash during the cooldown: acted out at the desk, no walking.
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    expect([c.state, c.anim, c.screenOn]).toEqual(['seated', 'work', true])
    expect(timeUntilChange(world)).toBeLessThanOrEqual(CHURN_COOLDOWN_S)
    run(world, CHURN_COOLDOWN_S - 0.5)
    expect(c.state).toBe('seated')
    run(world, 1)
    expect(c.state).toBe('walkingToPlace')
    settle(world)
    expect(c.state).toBe('atPlace')
  })

  it('never gets stuck: a random storm of tool changes always ends with everyone settled', () => {
    let seed = 99
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return seed % n
    }
    const tools = [undefined, 'Bash', 'WebFetch', 'Edit', 'Read', 'WebSearch', 'BashOutput']
    const world = createWorld()
    const ids = ['main', 's1', 's2', 's3', 's4', 's5']
    reconcile(
      world,
      office(
        session(
          'a',
          ids.map((id, i) => agent(id, undefined, i + 1))
        )
      )
    )
    const track = new Map<string, { x: number; y: number }[]>()
    for (let i = 0; i < 200; i++) {
      const present = ids.filter((id) => id === 'main' || rnd(6) > 0)
      reconcile(
        world,
        office(
          session(
            'a',
            present.map((id) => agent(id, tools[rnd(tools.length)], ids.indexOf(id) + 1))
          )
        )
      )
      run(world, (1 + rnd(30)) * STEP_S, track)
    }
    reconcile(
      world,
      office(
        session(
          'a',
          ids.map((id, i) => agent(id, undefined, i + 1))
        )
      )
    )
    const t = settle(world, 30)
    expect(t).toBeLessThan(20)
    for (const c of world.characters.values()) {
      expect(c.state).toBe('seated')
      expect([c.x, c.y]).toEqual([c.home.x, c.home.y])
    }
    expect(world.characters.size).toBe(ids.length)
  })
})

describe('loop contract and determinism (AC5)', () => {
  it('timeUntilChange is 0 while anyone moves and positive once everyone is settled', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main'), agent('s1')])))
    expect(timeUntilChange(world)).toBeGreaterThan(0)
    reconcile(world, office(session('a', [agent('main'), agent('s1', 'WebSearch')])))
    let steps = 0
    while (isMoving(world)) {
      expect(timeUntilChange(world)).toBe(0)
      expect(isSettled(world)).toBe(false)
      step(world, STEP_S)
      steps++
    }
    expect(steps).toBeGreaterThan(30)
    expect(timeUntilChange(world)).toBeGreaterThan(0)
    expect(timeUntilChange(world)).toBeLessThan(Infinity)
  })

  it('movement reports a change on every step that moves a whole pixel', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main')])))
    let moved = 0
    let changes = 0
    for (let i = 0; i < 60; i++) {
      const c = world.characters.get('a/main')!
      const before = [c.x, c.y]
      if (step(world, STEP_S)) changes++
      if (before[0] !== c.x || before[1] !== c.y) moved++
    }
    expect(moved).toBeGreaterThan(40)
    expect(changes).toBeGreaterThanOrEqual(moved)
  })

  it('the same snapshots and steps give exactly the same positions', () => {
    const script = (): string[] => {
      const world = liveWorld()
      const out: string[] = []
      const tools = ['Bash', undefined, 'WebFetch', 'Edit', undefined, 'Bash']
      reconcile(
        world,
        office(session('a', [agent('main')]), session('b', [agent('main'), agent('x')]))
      )
      for (let i = 0; i < tools.length; i++) {
        run(world, 0.7)
        reconcile(
          world,
          office(
            session('a', [agent('main', tools[i])]),
            session('b', [agent('main', tools[5 - i])])
          )
        )
        for (const c of world.characters.values()) out.push(`${c.key}:${c.px},${c.py},${c.state}`)
      }
      settle(world)
      for (const c of world.characters.values()) out.push(`${c.key}:${c.px},${c.py},${c.state}`)
      return out
    }
    expect(script()).toEqual(script())
  })
})

describe('render loop with a walking character (US-006 sleeping loop)', () => {
  /** Fake clock / rAF / timers: `vsync` advances 1/60 s and runs due timers and frames. */
  function fakeHost(): LoopHost & { vsync(): void; time: number } {
    let id = 1
    const frames = new Map<number, () => void>()
    const timers = new Map<number, { cb: () => void; at: number }>()
    const host = {
      time: 0,
      now: () => host.time,
      requestFrame: (cb: () => void) => (frames.set(id, cb), id++),
      cancelFrame: (n: number) => void frames.delete(n),
      setTimer: (cb: () => void, ms: number) => (timers.set(id, { cb, at: host.time + ms }), id++),
      clearTimer: (n: number) => void timers.delete(n),
      vsync: () => {
        host.time += 1000 / 60
        for (const [n, t] of [...timers]) {
          if (t.at <= host.time) {
            timers.delete(n)
            t.cb()
          }
        }
        const due = [...frames.values()]
        frames.clear()
        for (const cb of due) cb()
      }
    }
    return host
  }

  it('runs every step while someone walks (no sleeping through movement), then sleeps again', () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const host = fakeHost()
    const states: LoopState[] = []
    let draws = 0
    const loop = createLoop(
      {
        step: (dt) => step(world, dt),
        msUntilChange: () => timeUntilChange(world) * 1000,
        draw: () => void draws++
      },
      host,
      (state) => states.push(state)
    )
    loop.start()
    loop.setVisible(true)
    loop.setFocused(true)
    for (let i = 0; i < 30; i++) host.vsync()
    expect(loop.state()).toBe('sleeping')
    // A Bash call arrives: walk to the rack.
    reconcile(world, office(session('a', [agent('main', 'Bash')])))
    loop.markDirty()
    const c = world.characters.get('a/main')!
    const ys: number[] = []
    for (let i = 0; i < 60; i++) {
      host.vsync()
      ys.push(c.x + c.y * 1000)
      expect(loop.state(), `vsync ${i}`).toBe('running')
    }
    // Position changed on (nearly) every refresh: ≥ 1 px per step at 5 tiles/s.
    expect(new Set(ys).size).toBeGreaterThan(50)
    for (let i = 0; i < 60 * 15 && c.state !== 'atPlace'; i++) host.vsync()
    expect(c.state).toBe('atPlace')
    for (let i = 0; i < 5; i++) host.vsync()
    expect(loop.state()).toBe('sleeping')
    expect(states).toContain('running')
    loop.stop()
  })
})

describe('render loop: a snapshot arriving during a long sleep (catchUp)', () => {
  function host(): LoopHost & { time: number; vsync(): void; advance(ms: number): void } {
    let id = 1
    const frames = new Map<number, () => void>()
    const timers = new Map<number, { cb: () => void; at: number }>()
    const runTimers = (): void => {
      for (const [n, t] of [...timers]) {
        if (t.at <= h.time) {
          timers.delete(n)
          t.cb()
        }
      }
    }
    const h = {
      time: 0,
      now: () => h.time,
      requestFrame: (cb: () => void) => (frames.set(id, cb), id++),
      cancelFrame: (n: number) => void frames.delete(n),
      setTimer: (cb: () => void, ms: number) => (timers.set(id, { cb, at: h.time + ms }), id++),
      clearTimer: (n: number) => void timers.delete(n),
      /** Time passes without a display refresh (the page is asleep on its timer). */
      advance: (ms: number) => void (h.time += ms),
      vsync: () => {
        h.time += 1000 / 60
        runTimers()
        const due = [...frames.values()]
        frames.clear()
        for (const cb of due) cb()
      }
    }
    return h
  }

  for (const withCatchUp of [true, false]) {
    it(`${withCatchUp ? 'with' : 'without'} catchUp before reconcile: the walker ${withCatchUp ? 'starts from its seat' : 'jumps ahead by the slept time'}`, () => {
      const world = createWorld()
      // Idle frames only change every ~1.25 s: a long sleep.
      reconcile(world, office(session('a', [agent('main')])))
      const h = host()
      const loop = createLoop(
        {
          step: (dt) => step(world, dt),
          msUntilChange: () => timeUntilChange(world) * 1000,
          draw: () => undefined
        },
        h
      )
      loop.start()
      // Run until the loop has just gone to sleep for a long while (right after a frame change).
      for (let i = 0; i < 300 && timeUntilChange(world) < 0.6; i++) h.vsync()
      const c = world.characters.get('a/main')!
      const home = [c.px, c.py]
      // Sleep until the next idle frame change, then a Bash call arrives 0.2 s before it.
      const wait = timeUntilChange(world) * 1000
      expect(wait).toBeGreaterThan(400)
      h.advance(wait - 200)
      if (withCatchUp) loop.catchUp()
      reconcile(world, office(session('a', [agent('main', 'Bash')])))
      loop.markDirty()
      h.vsync()
      const moved = Math.hypot(c.px - home[0], c.py - home[1])
      if (withCatchUp) expect(moved).toBeLessThanOrEqual(2 * MAX_STEP_PX)
      else expect(moved).toBeGreaterThan(5 * MAX_STEP_PX)
      loop.stop()
    })
  }

  it('catchUp does nothing while stopped or with nothing timed', () => {
    const world = createWorld()
    const h = host()
    let steps = 0
    const loop = createLoop(
      {
        step: (dt) => (steps++, step(world, dt)),
        msUntilChange: () => timeUntilChange(world) * 1000,
        draw: () => undefined
      },
      h
    )
    loop.catchUp()
    loop.start()
    h.vsync()
    h.advance(1000)
    loop.catchUp() // empty world: Infinity
    expect(steps).toBe(0)
    loop.stop()
  })
})

describe('walk and standing frames', () => {
  it('every pose / animation / frame (incl. walking) is a valid 16 × 24 map', () => {
    expect(templateProblems()).toEqual([])
    expect(ALL_POSES).toEqual(expect.arrayContaining([...WALK_POSES]))
    expect(ANIM_FRAMES.walk).toBe(4)
    expect(ANIM_FRAMES.walkRaise).toBe(4)
    for (const pose of ALL_POSES) {
      for (const anim of ALL_ANIMS) {
        const img = renderCharacter(PALETTES[0], pose, 0, anim, true)
        expect([img.width, img.height]).toEqual([CHARACTER_WIDTH, CHARACTER_HEIGHT])
      }
    }
  })

  for (const pose of WALK_POSES) {
    it(`${pose}: the walk cycle moves the legs (steps differ from standing); walkRaise lifts the hand`, () => {
      const frames = [0, 1, 2, 3].map((f) => characterRows(pose, f, 'walk').join('\n'))
      expect(frames[0]).not.toBe(frames[1])
      expect(frames[2]).not.toBe(frames[1])
      expect(frames[0]).not.toBe(frames[2])
      expect(characterRows(pose, 4, 'walk').join('\n')).toBe(frames[0])
      const headTop = characterRows(pose, 0, 'idle').findIndex((r) => r.includes('k'))
      for (const f of [0, 1, 2, 3]) {
        const raised = characterRows(pose, f, 'walkRaise')
        expect(raised.slice(0, headTop).join(''), `${pose}/${f}`).toMatch(/s/)
      }
      // Feet / shoes are drawn while walking.
      for (const f of frames) expect(f).toMatch(/b/)
    })
  }

  it('standing at a place: back to the viewer, hands up at the rack, a book at the shelf', () => {
    const idle = characterRows('standUp', 0, 'idle').join('')
    expect(idle).not.toMatch(/e/) // back view: no eyes
    for (const f of [0, 1]) {
      expect(characterRows('standUp', f, 'read').join('')).toMatch(/w/)
      expect(characterRows('standUp', f, 'work').join('\n')).not.toBe(
        characterRows('standUp', 0, 'idle').join('\n')
      )
    }
    expect(characterRows('standUp', 0, 'work').join('\n')).not.toBe(
      characterRows('standUp', 1, 'work').join('\n')
    )
  })

  it('facing left mirrors the side view', () => {
    const right = characterRows('standSide', 0, 'walk')
    const left = characterRows('standSide', 0, 'walk', true)
    expect(left).toEqual(right.map((r) => [...r].reverse().join('')))
    expect(characterRows('standSide', 0, 'idle').join('')).toMatch(/e/) // profile: one eye
  })

  it('walkers are drawn by their feet among the furniture props', () => {
    const world = liveWorld()
    reconcile(world, office(session('a', [agent('main')])))
    run(world, 1)
    const c: Character = world.characters.get('a/main')!
    expect(c.state).toBe('entering')
    const order = drawOrder([c])
    const sortYs = order.map((d) => (d.kind === 'character' ? d.character.sortY : d.prop.sortY))
    expect(sortYs).toEqual([...sortYs].sort((a, b) => a - b))
  })
})

describe('home positions with offsets', () => {
  it('overflow sharers walk to their offset spot exactly', () => {
    const world = liveWorld()
    const subs = Array.from({ length: 6 }, (_, i) => agent(`s${i}`, undefined, 2 + i))
    reconcile(world, office(session('a', [agent('main'), ...subs])))
    settle(world)
    for (const c of world.characters.values()) {
      const home = seatPosition(c.cluster, c.seat)
      expect([c.x, c.y, c.state]).toEqual([home.x, home.y, 'seated'])
    }
  })
})
