// office-renderer US-002: reconcile snapshots into seated characters, idle animation, draw order,
// nameplates and the "+N" count.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CLUSTERS, TILE } from '../../src/renderer/engine/layout'
import { FOREGROUND_PROPS, drawOrder } from '../../src/renderer/engine/scene'
import { CHAIR_UP_BACK, PC_BACK, SOFA_BACK } from '../../src/renderer/engine/sprites'
import {
  IDLE_CYCLE_S,
  animFrame,
  charactersInDrawOrder,
  createWorld,
  isAnimating,
  reconcile,
  step,
  timeToNextFrame,
  timeUntilChange,
  type World
} from '../../src/renderer/engine/sim'
import type { CharacterAnim } from '../../src/renderer/engine/characters'
import { settle } from './simSettle'

function session(id: string, subagents = 0, start = 1000, project = `proj-${id}`): SessionState {
  const agents: Record<string, AgentState> = {
    main: { id: 'main', type: 'main', isMain: true, startedAt: start }
  }
  for (let i = 1; i <= subagents; i++) {
    agents[`sub-${i}`] = { id: `sub-${i}`, type: 'helper', isMain: false, startedAt: start + i }
  }
  return { id, project, status: 'working', agents, lastEventAt: start }
}

function office(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: 1 }
}

const keys = (world: World): string[] => [...world.characters.keys()].sort()

describe('reconcile', () => {
  it('spawns every agent of every seated session in its seat at once (AC1/AC2)', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 2, 1), session('b', 0, 2)))
    expect(keys(world)).toEqual(['a/main', 'a/sub-1', 'a/sub-2', 'b/main'])
    const main = world.characters.get('a/main')!
    expect(main).toMatchObject({ sessionId: 'a', agentId: 'main', isMain: true, cluster: 0 })
    expect(main.state).toBe('seated')
    expect(main.seat).toEqual({ kind: 'seat', index: 0 })
    const seat0 = CLUSTERS[0].seats[0]
    expect([main.x, main.y]).toEqual([seat0.tile.x * TILE, seat0.tile.y * TILE])
    expect(main.pose).toBe('sitDown')
    expect(world.characters.get('a/sub-2')!.pose).toBe('sitUp')
    expect(world.characters.get('b/main')!.cluster).toBe(1)
    expect(isAnimating(world)).toBe(true)
  })

  it('gives all characters of a session the same palette, distinct across sessions (AC3)', () => {
    const world = createWorld()
    const sessions = Array.from({ length: 8 }, (_, i) => session(`sess-${i}`, 1, i))
    reconcile(world, office(...sessions))
    const bySession = new Map<string, Set<number>>()
    for (const c of world.characters.values()) {
      bySession.set(c.sessionId, (bySession.get(c.sessionId) ?? new Set()).add(c.palette))
    }
    for (const set of bySession.values()) expect(set.size).toBe(1)
    const palettes = [...bySession.values()].map((set) => [...set][0])
    expect(new Set(palettes).size).toBe(8)
    // Stable across snapshots.
    const before = world.characters.get('sess-3/main')!.palette
    reconcile(world, office(...sessions.slice(2)))
    expect(world.characters.get('sess-3/main')!.palette).toBe(before)
  })

  it('removes characters that left the snapshot and frees their seats; others stay put (AC4)', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 3, 1), session('b', 1, 2)))
    const where = (key: string): unknown => {
      const c = world.characters.get(key)!
      return [c.x, c.y, c.cluster, c.seat, c.pose, c.state]
    }
    const kept = where('a/sub-3')
    const b = world.characters.get('b/main')
    const a = session('a', 3, 1)
    delete a.agents['sub-1']
    reconcile(world, office(a))
    // US-004: removed characters walk out of the door first, then disappear.
    expect(world.characters.get('a/sub-1')!.state).toBe('leaving')
    expect(world.characters.get('b/main')!.state).toBe('leaving')
    settle(world)
    expect(keys(world)).toEqual(['a/main', 'a/sub-2', 'a/sub-3'])
    expect(where('a/sub-3')).toEqual(kept)
    expect(world.seating.clusters[1]).toBeUndefined()
    expect(b).toBeDefined()
    // A new subagent takes the freed seat 1.
    a.agents['new'] = { id: 'new', type: 'x', isMain: false, startedAt: 5000 }
    reconcile(world, office(a))
    expect(world.characters.get('a/new')!.seat).toEqual({ kind: 'seat', index: 1 })
    // Everything gone.
    reconcile(world, office())
    settle(world)
    expect(world.characters.size).toBe(0)
    expect(world.nameplates).toEqual([])
    expect(isAnimating(world)).toBe(false)
  })

  it('does not recreate existing characters (identity kept across snapshots)', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 1)))
    const ref = world.characters.get('a/sub-1')
    reconcile(world, office(session('a', 1)))
    expect(world.characters.get('a/sub-1')).toBe(ref)
  })

  it('makes nameplates per seated session and counts the rest as "+N" (AC2)', () => {
    const world = createWorld()
    const sessions = Array.from({ length: 11 }, (_, i) => session(`s${i}`, 0, i))
    sessions[0].project = 'my‮proj​'
    sessions[1].project = ''
    reconcile(world, office(...sessions))
    expect(world.nameplates).toHaveLength(8)
    expect(world.overflow).toBe(3)
    expect(world.characters.size).toBe(8)
    expect(world.nameplates[0]).toMatchObject({
      cluster: 0,
      sessionId: 's0',
      text: 'myproj',
      x: CLUSTERS[0].nameplatePx.x,
      y: CLUSTERS[0].nameplatePx.y
    })
    expect(world.nameplates[1].text).toBe('session s1')
    // A cluster frees up: the longest-waiting session is seated, +N shrinks — once the ended
    // session's character has walked out (US-004: no reuse before it is gone).
    reconcile(world, office(...sessions.filter((s) => s.id !== 's5')))
    expect(world.overflow).toBe(3)
    expect(world.characters.get('s5/main')!.state).toBe('leaving')
    settle(world)
    expect(world.overflow).toBe(2)
    expect(world.nameplates.find((n) => n.cluster === 5)?.sessionId).toBe('s8')
    expect(world.characters.has('s8/main')).toBe(true)
  })

  it('bumps the version on every reconcile', () => {
    const world = createWorld()
    const v = world.version
    reconcile(world, office(session('a')))
    expect(world.version).toBeGreaterThan(v)
  })

  it('ignores a malformed snapshot without throwing', () => {
    const world = createWorld()
    expect(() =>
      reconcile(world, { sessions: undefined as unknown as OfficeState['sessions'] })
    ).not.toThrow()
    expect(world.characters.size).toBe(0)
  })
})

describe('step', () => {
  it('alternates idle frames over the cycle, desynchronised per character', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 3), session('b', 3)))
    const frames = new Map<string, Set<number>>()
    let changes = 0
    for (let i = 0; i < Math.ceil(IDLE_CYCLE_S * 60) + 1; i++) {
      if (step(world, 1 / 60)) changes++
      for (const c of world.characters.values()) {
        frames.set(c.key, (frames.get(c.key) ?? new Set()).add(c.frame))
      }
    }
    for (const set of frames.values()) expect([...set].sort()).toEqual([0, 1])
    // Not all in lockstep: frames changed on more steps than a single shared cycle would.
    expect(changes).toBeGreaterThan(2)
  })

  it('reports no change and keeps the version when nothing animates', () => {
    const world = createWorld()
    const v = world.version
    expect(step(world, 1 / 60)).toBe(false)
    expect(world.version).toBe(v)
  })
})

describe('draw order', () => {
  it('covers a character at a north chair with its monitor, and one at a south chair with the backrest', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 3)))
    const order = drawOrder(world.characters.values())
    const index = (pred: (d: (typeof order)[number]) => boolean): number => order.findIndex(pred)
    const seats = CLUSTERS[0].seats
    const north = index((d) => d.kind === 'character' && d.character.key === 'a/main')
    const monitor = index(
      (d) => d.kind === 'prop' && d.prop.sprite === PC_BACK && d.prop.x === seats[0].tile.x * TILE
    )
    expect(north).toBeLessThan(monitor)
    const south = index((d) => d.kind === 'character' && d.character.key === 'a/sub-2')
    const backrest = index(
      (d) =>
        d.kind === 'prop' &&
        d.prop.sprite === CHAIR_UP_BACK &&
        d.prop.x === seats[2].tile.x * TILE &&
        d.prop.y === seats[2].tile.y * TILE
    )
    expect(south).toBeLessThan(backrest)
    expect(order).toHaveLength(world.characters.size + FOREGROUND_PROPS.length)
  })

  it('sorts characters back to front', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 6)))
    const ys = charactersInDrawOrder(world).map((c) => c.sortY)
    expect(ys).toEqual([...ys].sort((a, b) => a - b))
  })

  it('has one foreground prop per seat, plus the sofa back (office-life US-002)', () => {
    expect(FOREGROUND_PROPS).toHaveLength(CLUSTERS.length * 4 + 1)
    expect(CHAIR_UP_BACK.rows.slice(0, 7).join('')).toMatch(/^\.+$/)
    expect(FOREGROUND_PROPS.at(-1)?.sprite).toBe(SOFA_BACK)
  })
})

describe('time until the next visible change (US-006, QA US-002 m8)', () => {
  const STEP = 1 / 60
  const anims: CharacterAnim[] = ['idle', 'type', 'read', 'work', 'raise']

  it('predicts the next frame change of every anim to within one step', () => {
    for (const anim of anims) {
      for (const phase of [0, 0.123, 0.77, 1.31]) {
        for (let time = 0; time < 3; time += 0.137) {
          const predicted = timeToNextFrame(anim, time, phase)
          expect(predicted).toBeGreaterThan(0)
          const frame = animFrame(anim, time, phase)
          let t = time
          while (animFrame(anim, t, phase) === frame) t += STEP / 10
          expect(Math.abs(t - time - predicted)).toBeLessThanOrEqual(STEP / 10 + 1e-9)
        }
      }
    }
  })

  it('is Infinity for an empty world and the nearest change of any character otherwise', () => {
    const world = createWorld()
    expect(timeUntilChange(world)).toBe(Infinity)
    reconcile(world, office(session('a', 3)))
    const expected = Math.min(
      ...[...world.characters.values()].map((c) => timeToNextFrame(c.anim, world.time, c.phase))
    )
    expect(timeUntilChange(world)).toBe(expected)
    // Stepping exactly up to it flips at least one frame.
    const version = world.version
    let steps = 0
    while (world.version === version && steps < 200) {
      step(world, STEP)
      steps++
    }
    expect(steps * STEP).toBeGreaterThanOrEqual(expected - 1e-9)
    expect(steps * STEP).toBeLessThanOrEqual(expected + STEP + 1e-9)
  })

  it('idle characters change at most twice per idle cycle each', () => {
    const world = createWorld()
    reconcile(world, office(session('a', 1)))
    let changes = 0
    for (let i = 0; i < 60 * 8; i++) if (step(world, STEP)) changes++
    // 2 characters × 2 flips per 1.6 s cycle over 8 s = 20 at most.
    expect(changes).toBeLessThanOrEqual(Math.ceil((8 / IDLE_CYCLE_S) * 2 * 2))
    expect(changes).toBeGreaterThan(0)
  })
})
