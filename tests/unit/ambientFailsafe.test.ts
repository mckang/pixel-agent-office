// office-life Phase 6 hardening (OL-SRE-1, OL-SRE-2): the typing effects and the day/night
// lighting get the routines' fail-safe (a throw turns the feature off for the run, everything
// else keeps working), and each fail-safe logs one dedicated line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { ambientDisabledMessage } from '../../src/renderer/engine/ambientFailure'
import { DAY_LIGHTING, lightingAt, type Lighting } from '../../src/renderer/engine/lighting'
import {
  createWorld,
  reconcile,
  step,
  timeUntilChange,
  worldParticles,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { createLightingClock, type LightingClockDeps } from '../../src/renderer/ui/lightingClock'

const DT = 1 / 60
const T0 = 1_764_806_400_000

function session(
  id: string,
  tool: string | undefined,
  status: SessionState['status']
): SessionState {
  const main: AgentState = {
    id: 'main',
    type: 'main',
    isMain: true,
    startedAt: T0,
    ...(tool && { activities: [{ tool, since: T0, toolUseId: `${id}-t` }] })
  }
  return { id, project: `proj-${id}`, status, agents: { main }, lastEventAt: T0 }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

function steps(world: World, seconds: number): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) step(world, DT)
}

function breakOn<T extends object>(target: T, key: keyof T & string): void {
  Object.defineProperty(target, key, {
    configurable: true,
    get() {
      throw new Error('boom')
    },
    set() {
      // ignored
    }
  })
}

function disabledLogs(spy: ReturnType<typeof vi.spyOn>, feature: string): unknown[][] {
  return spy.mock.calls.filter(
    (call: unknown[]) =>
      call[0] === ambientDisabledMessage(feature as 'routines' | 'effects' | 'lighting')
  )
}

let errors: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('effects fail-safe (OL-SRE-1)', () => {
  it('a throwing emitter: the step goes on for every character, sparks off, one log', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    const typist = world.characters.get('s/main')!
    expect(typist.particles.live.length).toBeGreaterThan(0)

    // A second character walks in from the door (after the typist in step order).
    reconcile(world, office(session('s', 'Edit', 'working'), session('t', 'Edit', 'working')))
    const walker: Character = world.characters.get('t/main')!
    steps(world, 0.5)
    const before = { x: walker.x, y: walker.y }
    breakOn(typist.particles, 'live')

    expect(() => step(world, DT)).toThrow('boom')
    expect(world.effectsOff).toBe(true)
    // The walker after the throwing typist still moved in that step.
    expect({ x: walker.x, y: walker.y }).not.toEqual(before)
    expect(worldParticles(world)).toEqual([])

    // Later steps never throw; the walker reaches its seat; no spark ever comes back.
    for (let i = 0; i < 60 * 30; i++) {
      expect(() => step(world, DT)).not.toThrow()
      expect(worldParticles(world)).toEqual([])
    }
    expect(walker.state).toBe('seated')
    for (const c of world.characters.values()) expect(c.particles.live).toEqual([])
    expect(() => timeUntilChange(world)).not.toThrow()

    const logs = disabledLogs(errors, 'effects')
    expect(logs).toEqual([['[pixel-office] ambient effects disabled after error', 'Error: boom']])
    expect(world.routinesOff).toBe(false)
  })

  // QA-R1: the loop asks timeUntilChange before it steps and the draw asks worldParticles, so a
  // corrupt emitter state must trip the fail-safe there too instead of throwing.
  it('a corrupt emitter seen by timeUntilChange: no throw, effects off, one rethrow, one log', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    world.characters.get('s/main')!.particles.live.push(undefined as never)

    let wait = NaN
    expect(() => (wait = timeUntilChange(world))).not.toThrow()
    expect(world.effectsOff).toBe(true)
    expect(wait).toBeGreaterThan(0)
    expect(Number.isFinite(wait)).toBe(true)
    expect(world.characters.get('s/main')!.particles.live).toEqual([])
    // The error is reported once from the next step, then the sim is quiet.
    expect(() => step(world, DT)).toThrow()
    expect(() => steps(world, 5)).not.toThrow()
    expect(worldParticles(world)).toEqual([])
    expect(disabledLogs(errors, 'effects')).toHaveLength(1)
  })

  it('a corrupt emitter seen by worldParticles: [] instead of a throw, effects off, one log', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    world.characters.get('s/main')!.particles.live.push(undefined as never)

    expect(worldParticles(world)).toEqual([])
    expect(world.effectsOff).toBe(true)
    expect(() => timeUntilChange(world)).not.toThrow()
    expect(() => step(world, DT)).toThrow()
    expect(() => steps(world, 5)).not.toThrow()
    expect(disabledLogs(errors, 'effects')).toHaveLength(1)
  })
})

describe('routines fail-safe log (OL-SRE-2)', () => {
  it('routines disabled: one dedicated line, however often the cause throws', () => {
    const world = createWorld()
    reconcile(world, office(session('a', undefined, 'idle'), session('b', undefined, 'idle')))
    for (const c of world.characters.values()) breakOn(c, 'session')
    expect(() => step(world, DT)).toThrow('boom')
    expect(world.routinesOff).toBe(true)
    steps(world, 5)
    expect(disabledLogs(errors, 'routines')).toEqual([
      ['[pixel-office] ambient routines disabled after error', 'Error: boom']
    ])
    expect(disabledLogs(errors, 'effects')).toEqual([])
  })
})

describe('lighting fail-safe (OL-SRE-1)', () => {
  function clock(over: Partial<LightingClockDeps> = {}): {
    lighting: ReturnType<typeof createLightingClock>
    applied: Lighting[]
    timers: { callback: () => void; ms: number }[]
    redraws: { count: number }
  } {
    const applied: Lighting[] = []
    const timers: { callback: () => void; ms: number }[] = []
    const redraws = { count: 0 }
    let current = DAY_LIGHTING
    const lighting = createLightingClock({
      dayNight: () => true,
      localMinutes: () => 23 * 60,
      apply: (light) => {
        applied.push(light)
        const changed = light.key !== current.key
        current = light
        return changed
      },
      visible: () => true,
      redraw: () => redraws.count++,
      setTimer: (callback, ms) => timers.push({ callback, ms }),
      clearTimer: () => {},
      ...over
    })
    return { lighting, applied, timers, redraws }
  }

  it('works as before without a throw (night at 23:00, timer ≤ 60 s)', () => {
    const { lighting, applied, timers } = clock()
    expect(lighting.sync()).toBe(true)
    expect(applied.at(-1)).toEqual(lightingAt(23 * 60))
    lighting.schedule()
    expect(timers).toHaveLength(1)
    expect(timers[0]!.ms).toBeLessThanOrEqual(60_000)
    expect(lighting.disabled()).toBe(false)
    expect(errors).not.toHaveBeenCalled()
  })

  it('a throwing lightingAt: day fallback, sync never throws, timer re-armed, one log', () => {
    const { lighting, applied, timers, redraws } = clock({
      lightingAt: () => {
        throw new Error('bad clock')
      }
    })
    expect(() => lighting.sync()).not.toThrow()
    expect(applied.at(-1)).toBe(DAY_LIGHTING)
    expect(lighting.disabled()).toBe(true)

    lighting.schedule()
    for (let i = 0; i < 5; i++) {
      expect(timers).toHaveLength(i + 1)
      expect(() => timers[i]!.callback()).not.toThrow()
      expect(applied.at(-1)).toBe(DAY_LIGHTING)
    }
    expect(timers).toHaveLength(6)
    expect(redraws.count).toBe(0)
    expect(disabledLogs(errors, 'lighting')).toEqual([
      ['[pixel-office] ambient lighting disabled after error', 'Error: bad clock']
    ])
  })

  it('a throw first seen in the timer callback: redraw in day light, chain goes on', () => {
    let broken = false
    const { lighting, applied, timers, redraws } = clock({
      lightingAt: (m) => {
        if (broken) throw new Error('late')
        return lightingAt(m)
      }
    })
    lighting.sync()
    expect(applied.at(-1)!.phase).toBe('night')
    lighting.schedule()
    broken = true
    timers[0]!.callback()
    expect(applied.at(-1)).toBe(DAY_LIGHTING)
    expect(redraws.count).toBe(1)
    expect(timers).toHaveLength(2)
    expect(disabledLogs(errors, 'lighting')).toHaveLength(1)
  })

  it('a throwing renderer apply: falls back to day, the timer is re-armed even if apply throws', () => {
    let calls = 0
    const { lighting, timers } = clock({
      apply: (light) => {
        calls++
        if (light !== DAY_LIGHTING) throw new Error('lit room failed')
        return true
      }
    })
    expect(lighting.sync()).toBe(true)
    expect(calls).toBe(2)
    lighting.schedule()
    timers[0]!.callback()
    expect(timers).toHaveLength(2)
    expect(disabledLogs(errors, 'lighting')).toHaveLength(1)
  })

  it('a throwing visible(): the finally still re-arms the timer', () => {
    const { lighting, timers } = clock({
      visible: () => {
        throw new Error('no document')
      }
    })
    lighting.schedule()
    expect(() => timers[0]!.callback()).toThrow('no document')
    expect(timers).toHaveLength(2)
  })
})
