// office-life Phase 6 re-verify (QA, OL-SRE-1): a throw in the typing-effects LOGIC (the emitter
// update itself, emitter state intact) driven through the real render loop: effects turn off,
// every character keeps moving, one dedicated line + the loop's one shared line, draws go on.
// (A fault in the emitter STATE is QA-R1, see office-life.sre-hardening.qa.test.ts.)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'

const fault = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/renderer/engine/particles', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/engine/particles')>()
  return {
    ...real,
    updateEmitter: (...args: Parameters<typeof real.updateEmitter>) => {
      if (fault.on) throw new TypeError('emitter logic')
      return real.updateEmitter(...args)
    }
  }
})

import { ambientDisabledMessage } from '../../src/renderer/engine/ambientFailure'
import { FRAME_FAILED_MESSAGE, createLoop, type LoopHost } from '../../src/renderer/engine/loop'
import {
  createWorld,
  reconcile,
  step,
  timeUntilChange,
  worldParticles
} from '../../src/renderer/engine/sim'

const T0 = 1_764_806_400_000
function session(id: string, tool: string): SessionState {
  const main: AgentState = {
    id: 'main',
    type: 'main',
    isMain: true,
    startedAt: T0,
    activities: [{ tool, since: T0, toolUseId: `${id}-t` }]
  }
  return { id, project: `proj-${id}`, status: 'working', agents: { main }, lastEventAt: T0 }
}
const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

class FakeHost implements LoopHost {
  time = 0
  private nextId = 1
  frames = new Map<number, () => void>()
  timers = new Map<number, { callback: () => void; at: number }>()
  now = (): number => this.time
  requestFrame = (callback: () => void): number => {
    const id = this.nextId++
    this.frames.set(id, callback)
    return id
  }
  cancelFrame = (id: number): void => void this.frames.delete(id)
  setTimer = (callback: () => void, ms: number): number => {
    const id = this.nextId++
    this.timers.set(id, { callback, at: this.time + ms })
    return id
  }
  clearTimer = (id: number): void => void this.timers.delete(id)
  vsync(ms = 17): void {
    this.time += ms
    for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.time) {
        this.timers.delete(id)
        timer.callback()
      }
    }
    const pending = [...this.frames]
    this.frames.clear()
    for (const [, callback] of pending) callback()
  }
}

let errors: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  fault.on = false
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('QA: effects logic fault through the real loop (OL-SRE-1)', () => {
  it('effects off, the walker still reaches its seat, draws go on, one line each', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit')))
    for (let i = 0; i < 120; i++) step(world, 1 / 60)
    expect(worldParticles(world).length).toBeGreaterThan(0)
    reconcile(world, office(session('s', 'Edit'), session('t', 'Edit')))
    const walker = world.characters.get('t/main')!
    const host = new FakeHost()
    let draws = 0
    const loop = createLoop(
      {
        step: (dt) => step(world, dt),
        msUntilChange: () => timeUntilChange(world) * 1000,
        draw: () => {
          worldParticles(world)
          draws++
        }
      },
      host
    )
    loop.start()
    host.vsync()
    fault.on = true
    const before = draws
    for (let i = 0; i < 60 * 20; i++) host.vsync()
    expect(world.effectsOff).toBe(true)
    expect(walker.state).toBe('seated')
    expect(draws).toBeGreaterThan(before + 10)
    expect(worldParticles(world)).toEqual([])
    const calls = errors.mock.calls as unknown[][]
    expect(calls.filter((c) => c[0] === ambientDisabledMessage('effects'))).toEqual([
      [ambientDisabledMessage('effects'), 'TypeError: emitter logic']
    ])
    expect(calls.filter((c) => c[0] === FRAME_FAILED_MESSAGE)).toEqual([
      [FRAME_FAILED_MESSAGE, 'TypeError: emitter logic']
    ])
    loop.stop()
  })
})
