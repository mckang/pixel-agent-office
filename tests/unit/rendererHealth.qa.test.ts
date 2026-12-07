// QA (maintenance US-002): adversarial inputs for the renderer console-error forwarder and the
// render loop's failure survival. Written independently of the SDE tests.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { Logger, LogMeta } from '../../src/main/logger'
import {
  createConsoleErrorForwarder,
  loadFailure,
  loadFailureUrl,
  RENDERER_MESSAGE_MAX,
  sanitizeRendererMessage
} from '../../src/main/rendererHealth'
import { createLoop, FRAME_FAILED_MESSAGE, type LoopHost } from '../../src/renderer/engine/loop'

interface Line {
  level: string
  message: string
  meta?: LogMeta
}

function captureLogger(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = []
  const at =
    (level: string) =>
    (message: string, meta?: LogMeta): void =>
      void lines.push({ level, message, meta })
  return {
    lines,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
  }
}

const HEX64 = '0123456789abcdef'.repeat(4)
/** Longest run of hex digits (a partial token leak shows up here). */
const longestHexRun = (text: string): number =>
  Math.max(0, ...(text.match(/[0-9a-f]+/gi) ?? []).map((run) => run.length))

describe('QA sanitizeRendererMessage — adversarial', () => {
  it('never exceeds the cap or contains a line break, for many hostile shapes', () => {
    const inputs = [
      'x'.repeat(10_000_000),
      '\n'.repeat(5000) + 'x',
      '\u202e'.repeat(3000) + 'tail',
      'a\u0085b',
      'a\rb',
      'a\vb\fc',
      'e\u0301'.repeat(400),
      '\u{1F600}'.repeat(5000),
      '\ud800'.repeat(500) + 'lone surrogates',
      `${HEX64}\n${HEX64}`
    ]
    for (const input of inputs) {
      const out = sanitizeRendererMessage(input)
      expect(out.length).toBeLessThanOrEqual(RENDERER_MESSAGE_MAX)
      expect(out).not.toMatch(/[\r\n\u2028\u2029\u0085]/u)
      expect(out).not.toContain('\v')
      expect(out).not.toContain('\f')
      expect(out).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/u)
      expect(out).not.toMatch(/[\ud800-\udfff]/u)
    }
  })

  it('keeps only what is before the first line break of any kind', () => {
    expect(sanitizeRendererMessage('\nsecret second line')).toBe('')
    expect(sanitizeRendererMessage('ok\u0085secret')).toBe('ok')
    expect(sanitizeRendererMessage('ok\u2029secret')).toBe('ok')
  })

  it('a 10 MB message is handled quickly (bounded scan)', () => {
    const begin = performance.now()
    sanitizeRendererMessage('y'.repeat(10_000_000))
    expect(performance.now() - begin).toBeLessThan(200)
  })

  it('masks upper-case and mixed-case tokens', () => {
    expect(sanitizeRendererMessage(`t=${HEX64.toUpperCase()}`)).toBe('t=[redacted]')
  })

  it('non-strings (objects, numbers, toString traps) become empty', () => {
    const trap = {
      toString() {
        throw new Error('trap')
      }
    }
    expect(sanitizeRendererMessage(trap)).toBe('')
    expect(sanitizeRendererMessage(123)).toBe('')
    expect(sanitizeRendererMessage(undefined)).toBe('')
    expect(sanitizeRendererMessage(Symbol('s'))).toBe('')
  })

  // Padding that sanitizing removes or collapses (whitespace, zero-width) moves a token that
  // straddles the 1000-char scan window into the first 200 output chars, cut short.
  it('QA-F1: a token straddling the 1000-char scan window is not leaked partially', () => {
    const padded = 'x' + ' '.repeat(950) + HEX64
    expect(longestHexRun(sanitizeRendererMessage(padded))).toBeLessThan(16)
    const zeroWidth = 'x' + '\u200b'.repeat(950) + HEX64
    expect(longestHexRun(sanitizeRendererMessage(zeroWidth))).toBeLessThan(16)
  })
})

describe('QA console error forwarder — adversarial', () => {
  it('forwards only the string level "error" (not warning, numeric 3, Error, ERROR)', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    for (const level of ['warning', 'info', 'debug', 3, 'Error', 'ERROR', undefined, null]) {
      forwarder.onConsoleMessage(level, 'nope')
    }
    expect(lines).toEqual([])
    forwarder.onConsoleMessage('error', { message: 'an object' })
    expect(lines).toEqual([
      { level: 'warn', message: 'renderer console error', meta: { message: '' } }
    ])
  })

  it('a 10 000-message burst writes exactly 20 lines; flush is idempotent and exact', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    for (let i = 0; i < 10_000; i++) forwarder.onConsoleMessage('error', `burst ${i}`)
    expect(lines).toHaveLength(20)
    expect(lines.every((l) => l.level === 'warn')).toBe(true)
    forwarder.flush()
    forwarder.flush()
    forwarder.onConsoleMessage('error', 'after flush')
    forwarder.flush()
    expect(lines).toHaveLength(21)
    expect(lines[20]).toEqual({
      level: 'warn',
      message: 'renderer console errors suppressed',
      meta: { count: 9_980 }
    })
    // Nothing forwarded after the limit, even after a flush.
    expect(lines.filter((l) => l.message === 'renderer console error')).toHaveLength(20)
  })

  it('exactly 20 errors: no suppressed line at quit', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    for (let i = 0; i < 20; i++) forwarder.onConsoleMessage('error', `m${i}`)
    forwarder.flush()
    expect(lines).toHaveLength(20)
    expect(forwarder.suppressed()).toBe(0)
  })

  it('forwarded meta only carries the sanitized message (no stack, no 64-hex)', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    forwarder.onConsoleMessage(
      'error',
      `Uncaught Error: ${HEX64}\n    at x (app://pixel-office/a.js:1:1)`
    )
    expect(lines[0]!.meta).toEqual({ message: 'Uncaught Error: [redacted]' })
  })
})

describe('QA loadFailure — adversarial urls', () => {
  it('only app://pixel-office paths are logged, without query, hash or credentials', () => {
    expect(loadFailureUrl('app://pixel-office/index.html?token=abc#frag')).toBe(
      'app://pixel-office/index.html'
    )
    expect(loadFailureUrl('app://evil/index.html')).toBe('(not app://)')
    expect(loadFailureUrl('http://127.0.0.1:5173/?t=x')).toBe('(not app://)')
    expect(loadFailureUrl('file:///Users/someone/secret')).toBe('(not app://)')
    expect(loadFailureUrl('not a url')).toBe('(not app://)')
    expect(loadFailureUrl('')).toBe('(not app://)')
    expect(loadFailureUrl(`app://pixel-office/${'a'.repeat(5000)}`).length).toBeLessThanOrEqual(
      'app://pixel-office'.length + 200
    )
    expect(loadFailure(-3, 'app://pixel-office/', true)).toBeUndefined()
    expect(loadFailure(-6, 'app://pixel-office/', false)).toBeUndefined()
    expect(loadFailure(-2, 'app://pixel-office/', true)).toEqual({
      code: -2,
      url: 'app://pixel-office/'
    })
  })
})

// ---- render loop -------------------------------------------------------------------------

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

/** A walker that needs `distance` steps; faults are predicates on the call count. */
function walker(distance: number): {
  host: FakeHost
  loop: ReturnType<typeof createLoop>
  faults: Record<'draw' | 'step' | 'until', (n: number) => boolean>
  position: () => number
  drawn: () => number
  drawCalls: () => number
} {
  const host = new FakeHost()
  let position = 0
  let drawCalls = 0
  let drawn = 0
  let stepCalls = 0
  let untilCalls = 0
  const never = (n: number): boolean => n < 0
  const faults: Record<'draw' | 'step' | 'until', (n: number) => boolean> = {
    draw: never,
    step: never,
    until: never
  }
  const loop = createLoop(
    {
      step: () => {
        if (faults.step(++stepCalls)) throw new TypeError('step broke')
        if (position < distance) position++
        return true
      },
      msUntilChange: () => {
        if (faults.until(++untilCalls)) throw new RangeError('until broke')
        return position < distance ? 0 : Infinity
      },
      draw: () => {
        if (faults.draw(++drawCalls)) throw new Error('draw broke')
        drawn++
      }
    },
    host
  )
  return {
    host,
    loop,
    faults,
    position: () => position,
    drawn: () => drawn,
    drawCalls: () => drawCalls
  }
}

let consoleError: MockInstance<typeof console.error>
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => consoleError.mockRestore())

describe('QA render loop survival — walks finish, no spin', () => {
  it('a draw that ALWAYS throws: the walk still finishes and the loop goes idle (no spin)', () => {
    const w = walker(60)
    w.faults.draw = () => true
    w.loop.start()
    for (let i = 0; i < 200; i++) w.host.vsync()
    expect(w.position()).toBe(60)
    expect(w.loop.state()).toBe('idle')
    expect(w.host.pending).toBe(0)
    const calls = w.drawCalls()
    for (let i = 0; i < 50; i++) w.host.vsync()
    expect(w.drawCalls()).toBe(calls)
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('every other draw throws: the walk finishes and the last frame is drawn', () => {
    const w = walker(30)
    w.faults.draw = (n) => n % 2 === 0
    w.loop.start()
    for (let i = 0; i < 100; i++) w.host.vsync()
    expect(w.position()).toBe(30)
    expect(w.loop.state()).toBe('idle')
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('a step that throws once mid-walk: the walk still finishes', () => {
    const w = walker(40)
    w.faults.step = (n) => n === 10
    w.loop.start()
    for (let i = 0; i < 200; i++) w.host.vsync()
    expect(w.position()).toBe(40)
    expect(w.loop.state()).toBe('idle')
    expect(consoleError).toHaveBeenCalledWith(FRAME_FAILED_MESSAGE, 'TypeError: step broke')
  })

  it('msUntilChange throws once mid-walk: the loop resumes and the walk finishes', () => {
    const w = walker(40)
    w.faults.until = (n) => n === 7
    w.loop.start()
    for (let i = 0; i < 200; i++) {
      w.host.vsync()
      // A snapshot may arrive at any time; markDirty is what wakes an idle loop.
      if (i === 100) w.loop.markDirty()
    }
    expect(w.position()).toBe(40)
    expect(w.loop.state()).toBe('idle')
  })

  it('msUntilChange that always throws: sleeps (no spin), never throws out of the loop', () => {
    const w = walker(40)
    w.faults.until = () => true
    expect(() => {
      w.loop.start()
      for (let i = 0; i < 50; i++) w.host.vsync()
      w.loop.markDirty()
      w.loop.catchUp()
      for (let i = 0; i < 50; i++) w.host.vsync()
    }).not.toThrow()
    expect(w.host.pending).toBe(0)
    expect(w.loop.state()).toBe('idle')
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('throwing a non-Error value (string, null, object) is logged as its type only', () => {
    const w = walker(5)
    let n = 0
    const values: unknown[] = ['secret string', null, { token: HEX64 }]
    const loop = createLoop(
      {
        step: () => undefined,
        msUntilChange: () => Infinity,
        draw: () => {
          if (n < values.length) throw values[n++]
        }
      },
      w.host
    )
    loop.start()
    for (let i = 0; i < 3; i++) {
      w.host.vsync()
      loop.markDirty()
    }
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledWith(FRAME_FAILED_MESSAGE, 'thrown string')
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret')
  })

  it('stop/hide after a failure still stops scheduling; show draws again', () => {
    const w = walker(1000)
    w.faults.draw = (n) => n === 1
    w.loop.start()
    w.host.vsync()
    w.loop.setVisible(false)
    expect(w.host.pending).toBe(0)
    expect(w.loop.state()).toBe('stopped')
    w.loop.setVisible(true)
    w.host.vsync()
    expect(w.drawn()).toBeGreaterThan(0)
  })
})

describe('QA render loop — pathological thrown values', () => {
  // QA-F3 (MINOR, fixed): a thrown Error whose message getter throws (or is a Symbol) must not
  // make the catch itself throw, escape tick() and leave nothing scheduled.
  it('QA-F3: an Error with a throwing message getter does not escape the loop', () => {
    const host = new FakeHost()
    let throws = true
    const loop = createLoop(
      {
        step: () => true,
        msUntilChange: () => 0,
        draw: () => {
          if (!throws) return
          throws = false
          const error = new Error('x')
          Object.defineProperty(error, 'message', {
            get() {
              throw new Error('getter')
            }
          })
          throw error
        }
      },
      host
    )
    loop.start()
    expect(() => host.vsync()).not.toThrow()
    expect(host.pending).toBe(1)
  })
})
