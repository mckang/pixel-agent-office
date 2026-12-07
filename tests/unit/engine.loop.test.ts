// office-renderer US-001 AC4 / US-006 AC2-AC3 (QA US-002 m8): render loop throttling and
// sleeping until the next sprite frame change (fake clock / rAF / timers).
import { describe, expect, it } from 'vitest'
import {
  FrameTimes,
  MAX_STEPS_PER_FRAME,
  STEP_MS,
  UNFOCUSED_FRAME_MS,
  createLoop,
  stepsFor,
  type LoopHost,
  type LoopState
} from '../../src/renderer/engine/loop'

class FakeHost implements LoopHost {
  time = 0
  private nextId = 1
  frames = new Map<number, () => void>()
  timers = new Map<number, { callback: () => void; at: number }>()
  timerDelays: number[] = []
  /** Simulated cost of draw/step work, added to the clock by the callbacks. */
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
    this.timerDelays.push(ms)
    return id
  }
  clearTimer = (id: number): void => void this.timers.delete(id)

  /** Advances the clock by `ms` and runs one display refresh (all pending frames). */
  vsync(ms = 1000 / 60): void {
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

  get pending(): number {
    return this.frames.size + this.timers.size
  }
}

function setup(animating = false): {
  host: FakeHost
  loop: ReturnType<typeof createLoop>
  counts: { steps: number; draws: number }
  states: LoopState[]
  setAnimating: (value: boolean) => void
} {
  const host = new FakeHost()
  const counts = { steps: 0, draws: 0 }
  const states: LoopState[] = []
  let anim = animating
  const loop = createLoop(
    {
      step: (dt) => {
        expect(dt).toBeCloseTo(1 / 60)
        counts.steps++
      },
      msUntilChange: () => (anim ? 0 : Infinity),
      draw: () => {
        counts.draws++
        host.time += 1 // 1 ms of drawing
      }
    },
    host,
    (state) => states.push(state)
  )
  return { host, loop, counts, states, setAnimating: (value) => (anim = value) }
}

describe('stepsFor', () => {
  it('runs whole fixed steps and carries the remainder', () => {
    expect(stepsFor(0, STEP_MS * 2.5)).toEqual({ steps: 2, rest: expect.closeTo(STEP_MS / 2) })
    expect(stepsFor(STEP_MS / 2, STEP_MS / 2).steps).toBe(1)
    expect(stepsFor(0, STEP_MS / 3).steps).toBe(0)
    expect(stepsFor(0, -50)).toEqual({ steps: 0, rest: 0 })
  })

  it('caps at 5 steps per frame and drops the backlog', () => {
    const { steps, rest } = stepsFor(0, 1000)
    expect(steps).toBe(MAX_STEPS_PER_FRAME)
    expect(rest).toBeLessThan(STEP_MS)
  })
})

describe('createLoop', () => {
  it('draws once on start, then sleeps while nothing animates', () => {
    const { host, loop, counts, states } = setup()
    expect(loop.state()).toBe('stopped')
    loop.start()
    expect(loop.state()).toBe('running')
    host.vsync()
    expect(counts.draws).toBe(1)
    expect(loop.state()).toBe('idle')
    expect(host.pending).toBe(0)
    for (let i = 0; i < 10; i++) host.vsync()
    expect(counts.draws).toBe(1)
    expect(counts.steps).toBe(0)
    expect(states).toEqual(['running', 'idle'])
  })

  it('redraws exactly once per markDirty burst', () => {
    const { host, loop, counts } = setup()
    loop.start()
    host.vsync()
    loop.markDirty()
    loop.markDirty()
    expect(host.pending).toBe(1)
    host.vsync()
    host.vsync()
    expect(counts.draws).toBe(2)
    expect(loop.state()).toBe('idle')
  })

  it('steps at 60 Hz and draws every frame while animating', () => {
    const { host, loop, counts, setAnimating } = setup(true)
    loop.start()
    for (let i = 0; i < 60; i++) host.vsync(STEP_MS)
    expect(counts.draws).toBe(60)
    // Simulated time keeps pace with the clock (which includes the 1 ms draws).
    expect(Math.abs(counts.steps - host.time / STEP_MS)).toBeLessThanOrEqual(2)
    setAnimating(false)
    host.vsync()
    host.vsync()
    expect(loop.state()).toBe('idle')
  })

  it('runs at most 5 steps after a long stall', () => {
    const { host, loop, counts } = setup(true)
    loop.start()
    host.vsync()
    const before = counts.steps
    host.vsync(2000)
    expect(counts.steps - before).toBe(MAX_STEPS_PER_FRAME)
  })

  it('stops while hidden and resumes with a redraw when shown', () => {
    const { host, loop, counts, states } = setup(true)
    loop.start()
    host.vsync()
    loop.setVisible(false)
    expect(loop.state()).toBe('stopped')
    expect(host.pending).toBe(0)
    const draws = counts.draws
    const steps = counts.steps
    for (let i = 0; i < 30; i++) host.vsync()
    loop.markDirty() // a snapshot arriving while hidden schedules nothing
    host.vsync(5000)
    expect(host.pending).toBe(0)
    expect([counts.draws, counts.steps]).toEqual([draws, steps])
    loop.setVisible(true)
    expect(loop.state()).toBe('running')
    host.vsync()
    expect(counts.draws).toBe(draws + 1)
    // No catch-up for the hidden time.
    expect(counts.steps - steps).toBeLessThanOrEqual(1)
    expect(states).toEqual(['running', 'stopped', 'running'])
  })

  it('drops to 8 fps (125 ms) while unfocused and back to vsync when focused', () => {
    // office-life ADR-005 §1: ambient animation keeps running unfocused at ~8 fps.
    expect(UNFOCUSED_FRAME_MS).toBe(125)
    const { host, loop, counts } = setup(true)
    loop.start()
    loop.setFocused(false)
    // One second of 60 Hz refreshes.
    for (let i = 0; i < 60; i++) host.vsync()
    expect(counts.draws).toBeGreaterThanOrEqual(7)
    expect(counts.draws).toBeLessThanOrEqual(9)
    expect(host.timerDelays.every((ms) => ms === UNFOCUSED_FRAME_MS)).toBe(true)
    loop.setFocused(true)
    const draws = counts.draws
    for (let i = 0; i < 60; i++) host.vsync()
    expect(counts.draws - draws).toBeGreaterThanOrEqual(59)
  })

  it('sleeps while unfocused and idle too', () => {
    const { host, loop, counts } = setup()
    loop.setFocused(false)
    loop.start()
    for (let i = 0; i < 10; i++) host.vsync()
    expect(counts.draws).toBe(1)
    expect(loop.state()).toBe('idle')
    expect(host.pending).toBe(0)
  })

  it('office-life US-001 AC2: unfocused and nothing animating → no frames for 30 s', () => {
    const { host, loop, counts } = setup()
    loop.start()
    loop.setFocused(false)
    // The start-up frame (one unfocused frame later), then idle.
    for (let i = 0; i < 10; i++) host.vsync()
    expect(counts.draws).toBe(1)
    const draws = counts.draws
    const ticks = loop.counters().ticks
    for (let i = 0; i < 30 * 60; i++) host.vsync()
    expect(counts.draws).toBe(draws)
    expect(loop.counters().ticks).toBe(ticks)
    expect(loop.state()).toBe('idle')
    expect(host.pending).toBe(0)
    // A change is drawn once, within one unfocused frame, then the loop is idle again.
    const at = host.time
    loop.markDirty()
    expect(host.timerDelays.at(-1)).toBe(UNFOCUSED_FRAME_MS)
    while (counts.draws === draws) host.vsync()
    expect(host.time - at).toBeLessThanOrEqual(UNFOCUSED_FRAME_MS + 1000 / 60)
    for (let i = 0; i < 60; i++) host.vsync()
    expect(counts.draws).toBe(draws + 1)
    expect(loop.state()).toBe('idle')
  })

  it('stop() cancels everything; start() is idempotent', () => {
    const { host, loop, counts } = setup(true)
    loop.start()
    loop.start()
    expect(host.pending).toBe(1)
    loop.stop()
    expect(host.pending).toBe(0)
    host.vsync()
    expect(counts.draws).toBe(0)
    loop.markDirty()
    expect(host.pending).toBe(0)
  })

  it('records the work time of drawn frames', () => {
    const { host, loop } = setup(true)
    loop.start()
    for (let i = 0; i < 10; i++) host.vsync()
    const stats = loop.frameStats()
    expect(stats.count).toBe(10)
    expect(stats.p95).toBe(1)
  })
})

describe('createLoop: sleeping until the next sprite frame (QA US-002 m8)', () => {
  /** A sim whose only visible change is a sprite frame flipping every `periodMs` of sim time. */
  function framed(periodMs: number): {
    host: FakeHost
    loop: ReturnType<typeof createLoop>
    sim: { time: number; frame: number; draws: number }
    states: LoopState[]
  } {
    const host = new FakeHost()
    const sim = { time: 0, frame: 0, draws: 0 }
    const states: LoopState[] = []
    const loop = createLoop(
      {
        step: (dt) => {
          sim.time += dt * 1000
          const frame = Math.floor(sim.time / periodMs)
          if (frame === sim.frame) return false
          sim.frame = frame
          return true
        },
        msUntilChange: () => (Math.floor(sim.time / periodMs) + 1) * periodMs - sim.time,
        draw: () => {
          sim.draws++
        }
      },
      host,
      (state) => states.push(state)
    )
    return { host, loop, sim, states }
  }

  const seconds = (host: FakeHost, s: number): void => {
    for (let i = 0; i < s * 60; i++) host.vsync()
  }

  it('schedules no rAF between frame changes: sleeps on a timer, draws once per change', () => {
    const { host, loop, sim, states } = framed(500)
    loop.start()
    host.vsync()
    expect(loop.state()).toBe('sleeping')
    expect(host.frames.size).toBe(0)
    expect(host.timers.size).toBe(1)
    seconds(host, 3)
    // 1 initial draw + one per 500 ms frame change.
    expect(sim.draws).toBeGreaterThanOrEqual(6)
    expect(sim.draws).toBeLessThanOrEqual(7)
    // At most two loop callbacks per change (one may land a step short of the boundary).
    expect(loop.counters().ticks).toBeLessThanOrEqual(2 * sim.draws + 1)
    expect(loop.counters().draws).toBe(sim.draws)
    expect(states).toContain('sleeping')
    expect(states).not.toContain('idle')
  })

  it('keeps simulated time in step with the clock across sleeps (owed steps are not dropped)', () => {
    const { host, loop, sim } = framed(1000)
    loop.start()
    seconds(host, 5.5)
    // Simulated time only advances when the loop wakes: the last wake was at the 5 s change.
    expect(sim.frame).toBe(5)
    expect(sim.time).toBeGreaterThanOrEqual(5000)
    expect(sim.time).toBeLessThanOrEqual(5000 + 3 * STEP_MS)
  })

  it('a real stall is still capped at 5 steps (only deliberate sleeps are caught up)', () => {
    const { host, loop } = framed(1)
    loop.start()
    host.vsync()
    const before = host.time
    host.vsync(5000)
    const { ticks } = loop.counters()
    expect(ticks).toBe(2)
    expect(host.time - before).toBe(5000)
  })

  it('markDirty while asleep draws on the next refresh, not at the frame change', () => {
    const { host, loop, sim } = framed(10_000)
    loop.start()
    host.vsync()
    expect(loop.state()).toBe('sleeping')
    const draws = sim.draws
    loop.markDirty()
    expect(host.frames.size).toBe(1)
    expect(host.timers.size).toBe(0)
    host.vsync()
    expect(sim.draws).toBe(draws + 1)
    expect(loop.state()).toBe('sleeping')
  })

  it('unfocused: still sleeps until the change (no 8 fps ticking in between)', () => {
    const { host, loop, sim } = framed(1000)
    loop.setFocused(false)
    loop.start()
    seconds(host, 4)
    expect(sim.draws).toBeGreaterThanOrEqual(4)
    expect(sim.draws).toBeLessThanOrEqual(5)
    expect(loop.counters().ticks).toBeLessThanOrEqual(2 * sim.draws + 1)
  })

  it('unfocused: changes faster than 8 fps are still capped at 8 fps', () => {
    const { host, loop, sim } = framed(20)
    loop.setFocused(false)
    loop.start()
    seconds(host, 2)
    expect(sim.draws).toBeLessThanOrEqual(17)
    expect(sim.draws).toBeGreaterThanOrEqual(14)
    expect(host.timerDelays.every((ms) => ms >= UNFOCUSED_FRAME_MS)).toBe(true)
  })

  it('hidden while asleep: the timer is cancelled and nothing runs', () => {
    const { host, loop, sim } = framed(500)
    loop.start()
    host.vsync()
    loop.setVisible(false)
    expect(host.pending).toBe(0)
    const draws = sim.draws
    seconds(host, 2)
    expect(sim.draws).toBe(draws)
    expect(loop.state()).toBe('stopped')
  })

  it('exposes frame times (oldest first) and tick/draw counters', () => {
    const { host, loop } = setup(true)
    loop.start()
    for (let i = 0; i < 5; i++) host.vsync()
    expect(loop.frameTimes()).toEqual([1, 1, 1, 1, 1])
    expect(loop.counters()).toEqual({ ticks: 5, draws: 5 })
  })
})

describe('FrameTimes', () => {
  it('keeps the newest samples in a ring buffer', () => {
    const times = new FrameTimes(4)
    expect(times.stats()).toEqual({ count: 0, p50: 0, p95: 0, max: 0 })
    expect(times.values()).toEqual([])
    for (const ms of [100, 1, 2, 3, 4]) times.push(ms)
    expect(times.stats()).toEqual({ count: 4, p50: 2, p95: 4, max: 4 })
    expect(times.values()).toEqual([1, 2, 3, 4])
  })
})
