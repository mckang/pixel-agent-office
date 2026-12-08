// QA office-life US-003: idle-routine gaps not covered by the story's own tests.
// - A sofa sitter (sunk SOFA_SIT_DY, US-002 F1 fix) is still clickable on its visible head and
//   shoulders (hit box follows the drawn frame), and nothing above the frame hits it.
// - A wanderer lingering on a wander tile is not hidden by a foreground prop (monitor / chair /
//   sofa backs drawn over it).
// - An approval in ANOTHER session does not interrupt a break; `waiting: 'input'` is resting.
// - A large single step (stall / catch-up) mid-break never throws or turns routines off.
// - A seated character (normal, non-break) at its seat: speed 1 routine clock == sim clock after
//   many uneven steps (production timing unchanged).
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { LOUNGE_SPOTS, SOFA_SIT_DY, TILE } from '../../src/renderer/engine/layout'
import { characterBox, hitTest } from '../../src/renderer/engine/hit'
import { WANDER_TILES } from '../../src/renderer/engine/routines'
import { drawOrder } from '../../src/renderer/engine/scene'
import { TRANSPARENT } from '../../src/renderer/engine/sprites'
import {
  createWorld,
  reconcile,
  step,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { STEP_S } from './simSettle'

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

function runUntil(world: World, until: () => boolean, max = 600): void {
  let t = 0
  while (!until()) {
    if (t > max) throw new Error(`condition not met within ${max} s`)
    step(world, STEP_S)
    t += STEP_S
  }
}

const onSofa = (c: Character): boolean =>
  c.state === 'atPlace' &&
  c.target.kind === 'place' &&
  c.target.place === 'LOUNGE' &&
  LOUNGE_SPOTS[c.target.spot]?.use === 'sofa'

/** 12 resting sessions (one agent each), seated from the first snapshot. */
function crowd(): World {
  const world = createWorld()
  reconcile(
    world,
    office(...Array.from({ length: 12 }, (_, i) => session(`s${i}`, [agent('main')])))
  )
  return world
}

describe('QA US-003: sofa sitter hit box follows the sunk frame', () => {
  it('a click on the visible head selects the sitter; a click just above the frame does not', () => {
    const world = crowd()
    let sitter: Character | undefined
    runUntil(world, () => {
      sitter = [...world.characters.values()].find(onSofa)
      return sitter !== undefined
    })
    const c = sitter!
    const spot = LOUNGE_SPOTS[(c.target as { spot: number }).spot]!
    expect(c.pose).toBe('sitUp')
    expect(c.y).toBe(spot.tile.y * TILE + SOFA_SIT_DY)
    const box = characterBox(c)
    // Head (top rows of the frame), centre column.
    const cx = box.x + Math.floor(box.w / 2)
    expect(hitTest(world, cx, box.y + 3)).toBe(c.key)
    expect(hitTest(world, cx, box.y - 1)).not.toBe(c.key)
  })
})

describe('QA US-003: wanderers are not hidden behind foreground props', () => {
  it('no foreground prop is drawn over any pixel of a lingering wanderer', () => {
    const world = crowd()
    const checked = new Set<string>()
    const problems: string[] = []
    let t = 0
    while (t < 900 && checked.size < WANDER_TILES.length) {
      step(world, STEP_S)
      t += STEP_S
      const chars = [...world.characters.values()]
      for (const c of chars) {
        if (c.state !== 'atPlace' || c.target.kind !== 'tile') continue
        const tileKey = `${c.target.tile.x},${c.target.tile.y}:${c.pose}`
        if (checked.has(tileKey)) continue
        checked.add(tileKey)
        const order = drawOrder(chars)
        const at = order.findIndex((d) => d.kind === 'character' && d.character === c)
        const box = characterBox(c)
        const covered = new Set<string>()
        for (const d of order.slice(at + 1)) {
          if (d.kind !== 'prop') continue
          const p = d.prop
          for (let y = 0; y < p.sprite.h; y++) {
            for (let x = 0; x < p.sprite.w; x++) {
              if (p.sprite.rows[y]![x] === TRANSPARENT) continue
              const wx = p.x + x
              const wy = p.y + y
              if (wx >= box.x && wx < box.x + box.w && wy >= box.y && wy < box.y + box.h) {
                covered.add(`${wx},${wy}`)
              }
            }
          }
        }
        if (covered.size > 0) {
          problems.push(`${tileKey} covered ${covered.size}/${box.w * box.h} px`)
        }
      }
    }
    expect(checked.size).toBeGreaterThan(10)
    expect(problems).toEqual([])
  })
})

describe('QA US-003: eligibility edges', () => {
  it("an approval in another session does not end this session's break", () => {
    const world = createWorld()
    const a = session('a', [agent('main')])
    const b = session('b', [agent('main')], { status: 'working' })
    reconcile(world, office(a, b))
    const c = world.characters.get('a/main')!
    runUntil(world, () => c.routine.phase === 'lingering', 120)
    const goal = c.routine.goal
    reconcile(
      world,
      office(
        a,
        session('b', [agent('main', 'Edit')], {
          status: 'working',
          waiting: 'approval',
          waitingSince: 1,
          approval: { agentIds: ['main'], tools: [] }
        })
      )
    )
    step(world, STEP_S)
    expect(c.routine.phase).toBe('lingering')
    expect(c.routine.goal).toEqual(goal)
    expect(world.characters.get('b/main')!.raisedHand).toBe(true)
  })

  it("waiting: 'input' (idle, waiting for the user's next prompt) is resting", () => {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')], { waiting: 'input' })))
    const c = world.characters.get('a/main')!
    runUntil(world, () => c.routine.phase === 'walkingOut', 30)
  })

  it('a large single step mid-break (stall / catch-up) neither throws nor turns routines off', () => {
    const world = crowd()
    runUntil(world, () => [...world.characters.values()].some((c) => c.routine.phase !== 'seated'))
    for (const dt of [5, 30, 120, 0, 1e-6, 600]) expect(() => step(world, dt)).not.toThrow()
    expect(world.routinesOff).toBe(false)
    // Still consistent afterwards: keeps taking breaks and returning.
    let breaks = 0
    let returned = 0
    const before = new Map([...world.characters.values()].map((c) => [c.key, c.routine.phase]))
    for (let i = 0; i < 120 / STEP_S; i++) {
      step(world, STEP_S)
      for (const c of world.characters.values()) {
        const prev = before.get(c.key)
        if (prev !== c.routine.phase) {
          if (c.routine.phase === 'walkingOut') breaks++
          if (c.routine.phase === 'seated' && prev === 'returning') returned++
          before.set(c.key, c.routine.phase)
        }
      }
    }
    expect(breaks).toBeGreaterThan(0)
    expect(returned).toBeGreaterThan(0)
  })

  it('speed 1: the routine clock equals the sim clock after many uneven steps', () => {
    const world = crowd()
    const dts = [STEP_S, 0.125, 0.25, 1 / 30, 0.0071, 2, STEP_S * 3]
    for (let i = 0; i < 5000; i++) step(world, dts[i % dts.length]!)
    expect(world.routineSpeed).toBe(1)
    expect(world.routineTime).toBe(world.time)
  })
})

describe('QA US-003 AC2/AC3: approval for a real tool call on a break (PreToolUse + permission)', () => {
  const pending = (tool: string): SessionState =>
    session('a', [agent('main', tool)], {
      status: 'working',
      waiting: 'approval',
      waitingSince: 1,
      approval: { agentIds: ['main'], tools: [] }
    })

  function lingering(): { world: World; c: Character } {
    const world = createWorld()
    reconcile(world, office(session('a', [agent('main')])))
    const c = world.characters.get('a/main')!
    runUntil(world, () => c.routine.phase === 'lingering', 120)
    return { world, c }
  }

  it('a desk tool (Edit) awaiting approval: heads home with the hand up within 1 s', () => {
    const { world, c } = lingering()
    reconcile(world, office(pending('Edit')))
    let t = 0
    while (t < 1 && c.anim !== 'walkRaise') {
      step(world, STEP_S)
      t += STEP_S
    }
    expect(c.routine.phase).toBe('seated')
    expect(c.target.kind).toBe('home')
    expect(c.anim).toBe('walkRaise')
    runUntil(world, () => c.state === 'seated', 60)
    expect(c.anim).toBe('raise')
  })

  it('a rack tool (Bash) awaiting approval: the existing mapping applies (rack, hand up)', () => {
    const { world, c } = lingering()
    reconcile(world, office(pending('Bash')))
    let t = 0
    while (t < 1 && c.anim !== 'walkRaise') {
      step(world, STEP_S)
      t += STEP_S
    }
    expect(c.routine.phase).toBe('seated')
    expect(c.target).toMatchObject({ kind: 'place', place: 'RACK' })
    expect(c.anim).toBe('walkRaise')
    expect(c.raisedHand).toBe(true)
  })
})
