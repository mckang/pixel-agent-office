// maintenance US-002 AC2: the render loop survives a throwing step/draw/msUntilChange, logs the
// first failure once (console.error → main.log) and keeps scheduling (fake clock / rAF / timers).
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  FRAME_FAILED_MESSAGE,
  createLoop,
  describeFrameError,
  FRAME_ERROR_UNREADABLE,
  type LoopHost
} from '../../src/renderer/engine/loop'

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

  get pending(): number {
    return this.frames.size + this.timers.size
  }
}

let consoleError: MockInstance<typeof console.error>

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleError.mockRestore()
})

interface Faults {
  draw: number
  step: number
  until: number
}

function setup(animating: boolean): {
  host: FakeHost
  loop: ReturnType<typeof createLoop>
  drawn: number[]
  faults: Faults
  steps: () => number
} {
  const host = new FakeHost()
  const drawn: number[] = []
  const faults: Faults = { draw: 0, step: 0, until: 0 }
  let steps = 0
  const loop = createLoop(
    {
      step: () => {
        if (faults.step > 0) {
          faults.step--
          throw new TypeError('step broke')
        }
        steps++
      },
      msUntilChange: () => {
        if (faults.until > 0) {
          faults.until--
          throw new RangeError('until broke')
        }
        return animating ? 0 : Infinity
      },
      draw: () => {
        if (faults.draw > 0) {
          faults.draw--
          throw new Error('draw broke\n    at draw (app://pixel-office/assets/index.js:1:1)')
        }
        drawn.push(host.time)
      }
    },
    host
  )
  return { host, loop, drawn, faults, steps: () => steps }
}

describe('describeFrameError', () => {
  it('gives name and the first message line, capped, never a stack', () => {
    const error = new TypeError('x is undefined\nsecond line')
    expect(describeFrameError(error)).toBe('TypeError: x is undefined')
    expect(describeFrameError(new Error('a'.repeat(500)))).toHaveLength(120)
    expect(describeFrameError({ huge: 'payload' })).toBe('thrown object')
    expect(describeFrameError('text')).toBe('thrown string')
  })

  it('never throws on values that cannot be described (QA-F3)', () => {
    const getterThrows = new Error('x')
    Object.defineProperty(getterThrows, 'message', {
      get() {
        throw new Error('getter')
      }
    })
    const symbolMessage = new Error('x')
    Object.defineProperty(symbolMessage, 'message', { value: Symbol('s') })
    const symbolName = new Error('x')
    Object.defineProperty(symbolName, 'name', { value: Symbol('n') })
    const { proxy, revoke } = Proxy.revocable(new Error('x'), {})
    revoke()
    for (const value of [getterThrows, symbolMessage, symbolName, proxy]) {
      expect(describeFrameError(value)).toBe(FRAME_ERROR_UNREADABLE)
    }
  })
})

describe('render loop failure survival', () => {
  it('keeps drawing while animating after a draw throws once, and logs once', () => {
    const { host, loop, drawn, faults } = setup(true)
    faults.draw = 1
    loop.start()
    host.vsync() // throwing draw
    expect(drawn).toHaveLength(0)
    expect(loop.state()).toBe('running')
    host.vsync()
    host.vsync()
    expect(drawn).toHaveLength(2)
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledWith(FRAME_FAILED_MESSAGE, 'Error: draw broke')
  })

  it('draws the next change after a throwing draw while idle (no spin, markDirty works)', () => {
    const { host, loop, drawn, faults } = setup(false)
    loop.start()
    host.vsync()
    expect(drawn).toHaveLength(1)
    expect(loop.state()).toBe('idle')

    faults.draw = 1
    loop.markDirty() // e.g. a snapshot arrives
    host.vsync() // throws
    expect(drawn).toHaveLength(1)
    // A failed draw does not re-arm itself every frame.
    expect(host.pending).toBe(0)
    expect(loop.state()).toBe('idle')

    loop.markDirty() // the next snapshot
    host.vsync()
    expect(drawn).toHaveLength(2)
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('logs only the first of repeated failures and keeps scheduling', () => {
    const { host, loop, drawn, faults } = setup(true)
    faults.draw = 5
    loop.start()
    for (let i = 0; i < 5; i++) host.vsync()
    expect(drawn).toHaveLength(0)
    expect(host.pending).toBe(1)
    host.vsync()
    expect(drawn).toHaveLength(1)
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('survives a throwing step: the frame still draws and later steps run', () => {
    const { host, loop, drawn, faults, steps } = setup(true)
    loop.start()
    host.vsync()
    const before = steps()
    faults.step = 1
    host.vsync()
    expect(drawn).toHaveLength(2)
    host.vsync()
    expect(steps()).toBeGreaterThan(before)
    expect(drawn).toHaveLength(3)
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledWith(FRAME_FAILED_MESSAGE, 'TypeError: step broke')
  })

  it('survives a throwing msUntilChange: sleeps until the next markDirty', () => {
    const { host, loop, drawn, faults } = setup(true)
    loop.start()
    host.vsync()
    faults.until = 2 // both calls of the next tick
    host.vsync()
    expect(loop.state()).toBe('idle')
    loop.markDirty()
    host.vsync()
    expect(drawn.length).toBeGreaterThanOrEqual(2)
    expect(loop.state()).toBe('running')
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('catchUp survives a throwing step', () => {
    const { host, loop, faults } = setup(true)
    loop.start()
    host.vsync()
    host.time += 100
    faults.step = 1
    expect(() => loop.catchUp()).not.toThrow()
    host.vsync()
    expect(loop.state()).toBe('running')
  })
})
