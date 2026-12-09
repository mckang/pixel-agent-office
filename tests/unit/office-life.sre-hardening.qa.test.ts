// office-life Phase 6 hardening re-verify (QA, OL-SRE-1..3): risk beyond the SDE's tests.
// - effects fail-safe driven through the real render loop (one shared line + one dedicated line,
//   loop keeps ticking and drawing), sticky across Ambient life off/on, effects + routines
//   throwing in the same step;
// - lighting clock: sticky after a throw (toggling Day/night does not re-enable), hidden timer
//   wakes never apply, Day/night off never calls lightingAt, log payload is one capped line;
// - main's console forwarder: the dedicated lines pass sanitizing and share the 20-line cap;
// - state feed: a model-based run (ordered main → renderer pipe, main may miss a show) checking
//   that subscribers never see an older snapshot, nothing is delivered or requested while
//   hidden, one request per hidden → visible transition, and the office ends up current.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { ambientDisabledMessage } from '../../src/renderer/engine/ambientFailure'
import { DAY_LIGHTING, LIGHTING_RECHECK_MS, lightingAt } from '../../src/renderer/engine/lighting'
import { FRAME_FAILED_MESSAGE, createLoop, type LoopHost } from '../../src/renderer/engine/loop'
import { DEFAULT_AMBIENT } from '../../src/renderer/engine/ambient'
import {
  createWorld,
  reconcile,
  setAmbient,
  step,
  timeUntilChange,
  worldParticles,
  type World
} from '../../src/renderer/engine/sim'
import { createLightingClock } from '../../src/renderer/ui/lightingClock'
import { createStateFeed, type StateFeedSources } from '../../src/renderer/ui/stateFeed'
import { RENDERER_ERROR_LIMIT, createConsoleErrorForwarder } from '../../src/main/rendererHealth'
import type { Logger } from '../../src/main/logger'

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

function breakOn(target: object, key: string, message = 'boom'): void {
  Object.defineProperty(target, key, {
    configurable: true,
    get() {
      throw new Error(message)
    },
    set() {
      // ignored
    }
  })
}

let errors: ReturnType<typeof vi.spyOn>
const lines = (feature: 'routines' | 'effects' | 'lighting'): unknown[][] =>
  errors.mock.calls.filter((c: unknown[]) => c[0] === ambientDisabledMessage(feature))
const frameFailed = (): unknown[][] =>
  errors.mock.calls.filter((c: unknown[]) => c[0] === FRAME_FAILED_MESSAGE)

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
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

describe('QA: effects fail-safe through the real loop (OL-SRE-1/2)', () => {
  // QA-R1 (finding): the loop asks msUntilChange (timeUntilChange → emitterWait) BEFORE it
  // steps. A fault in an emitter's state (here: a corrupt spark entry) throws there first, the
  // loop treats that as "nothing pending" (Infinity) and never steps again, so the step-level
  // fail-safe is never reached: effects never turn off, the loop idles (walkers freeze at the
  // door) and only the shared frame line is logged, no dedicated line. Turning Ambient life off
  // clears the emitters and un-freezes it (the pre-fix workaround). Fixed in hardening round 2:
  // timeUntilChange and worldParticles trip the same fail-safe.
  it('corrupt spark state through the real loop: effects off, walker still reaches its seat', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    reconcile(world, office(session('s', 'Edit', 'working'), session('t', 'Edit', 'working')))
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
    world.characters.get('s/main')!.particles.live.push(undefined as never)
    const drawsBefore = draws
    for (let i = 0; i < 60 * 20; i++) host.vsync()
    expect(world.effectsOff).toBe(true)
    expect(walker.state).toBe('seated')
    expect(draws).toBeGreaterThan(drawsBefore)
    expect(lines('effects')).toHaveLength(1)
    expect(frameFailed()).toHaveLength(1)
    // Dedicated line is logged before the shared one (inside the step).
    const order = errors.mock.calls.map((c: unknown[]) => c[0])
    expect(order.indexOf(ambientDisabledMessage('effects'))).toBeLessThan(
      order.indexOf(FRAME_FAILED_MESSAGE)
    )
    loop.stop()
  })

  it('effects off is sticky across Ambient life off → on; no spark ever returns', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    breakOn(world.characters.get('s/main')!.particles, 'live')
    expect(() => step(world, DT)).toThrow('boom')
    expect(setAmbient(world, { ...DEFAULT_AMBIENT, life: false })).toBe(true)
    steps(world, 1)
    expect(setAmbient(world, { ...DEFAULT_AMBIENT, life: true })).toBe(true)
    for (let i = 0; i < 60 * 10; i++) {
      step(world, DT)
      expect(worldParticles(world)).toEqual([])
    }
    // A sleeping-friendly wait: effects off never forces a busy loop (no 0 wait from sparks).
    const typistOnly = createWorld()
    reconcile(typistOnly, office(session('s', 'Edit', 'working')))
    steps(typistOnly, 3)
    typistOnly.effectsOff = true
    expect(timeUntilChange(typistOnly)).toBeGreaterThan(0)
    expect(lines('effects')).toHaveLength(1)
  })

  it('effects and routines throwing in the same step: one rethrow, one line each, then quiet', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working'), session('i', undefined, 'idle')))
    steps(world, 2)
    breakOn(world.characters.get('s/main')!.particles, 'live', 'sparks')
    breakOn(world.characters.get('i/main')!, 'session', 'routine')
    let thrown = 0
    for (let i = 0; i < 60 * 5; i++) {
      try {
        step(world, DT)
      } catch {
        thrown++
      }
    }
    expect(thrown).toBe(1)
    expect(world.effectsOff).toBe(true)
    expect(world.routinesOff).toBe(true)
    expect(lines('effects')).toHaveLength(1)
    expect(lines('routines')).toHaveLength(1)
  })

  it('non-Error and multi-line throws: the dedicated line carries one capped line, no stack', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit', 'working')))
    steps(world, 2)
    const big = `first line ${'x'.repeat(5000)}\n    at secret (/Users/someone/file.ts:1:1)`
    const emitter = world.characters.get('s/main')!.particles
    Object.defineProperty(emitter, 'live', {
      configurable: true,
      get() {
        throw new Error(big)
      }
    })
    expect(() => step(world, DT)).toThrow()
    const [[, payload]] = lines('effects') as [[string, string]]
    expect(typeof payload).toBe('string')
    expect(payload).not.toContain('\n')
    expect(payload).not.toContain('secret')
    expect(payload.length).toBeLessThanOrEqual(300)
    expect(payload.startsWith('Error: first line')).toBe(true)

    // A thrown string: only its type.
    const w2 = createWorld()
    reconcile(w2, office(session('s', 'Edit', 'working')))
    steps(w2, 2)
    Object.defineProperty(w2.characters.get('s/main')!.particles, 'live', {
      configurable: true,
      get() {
        throw 'token=abc'
      }
    })
    expect(() => step(w2, DT)).toThrow()
    expect(lines('effects').at(-1)).toEqual([ambientDisabledMessage('effects'), 'thrown string'])
  })
})

describe('QA: lighting clock fail-safe (OL-SRE-1)', () => {
  function rig(over: { dayNight?: () => boolean; visible?: () => boolean; at?: () => never }): {
    lighting: ReturnType<typeof createLightingClock>
    applied: string[]
    timers: { callback: () => void; ms: number }[]
    redraws: () => number
    calls: { at: number }
  } {
    const applied: string[] = []
    const timers: { callback: () => void; ms: number }[] = []
    let redraws = 0
    let current = DAY_LIGHTING.key
    const calls = { at: 0 }
    const lighting = createLightingClock({
      dayNight: over.dayNight ?? (() => true),
      localMinutes: () => 23 * 60,
      apply: (light) => {
        applied.push(light.key)
        const changed = light.key !== current
        current = light.key
        return changed
      },
      visible: over.visible ?? (() => true),
      redraw: () => redraws++,
      setTimer: (callback, ms) => timers.push({ callback, ms }),
      clearTimer: () => {},
      lightingAt: (m) => {
        calls.at++
        if (over.at) over.at()
        return lightingAt(m)
      }
    })
    return { lighting, applied, timers, redraws: () => redraws, calls }
  }

  it('sticky: toggling Day/night after a throw never re-enables tint; one line for 100 syncs', () => {
    let dayNight = true
    const r = rig({
      dayNight: () => dayNight,
      at: () => {
        throw new Error('tz')
      }
    })
    for (let i = 0; i < 100; i++) {
      dayNight = i % 2 === 0
      expect(() => r.lighting.sync()).not.toThrow()
      expect(r.applied.at(-1)).toBe(DAY_LIGHTING.key)
    }
    expect(r.lighting.disabled()).toBe(true)
    expect(lines('lighting')).toEqual([[ambientDisabledMessage('lighting'), 'Error: tz']])
    r.lighting.schedule()
    expect(r.timers.at(-1)!.ms).toBe(LIGHTING_RECHECK_MS)
  })

  it('Day/night off: lightingAt is never called, a broken lightingAt never disables', () => {
    const r = rig({
      dayNight: () => false,
      at: () => {
        throw new Error('never')
      }
    })
    for (let i = 0; i < 10; i++) r.lighting.sync()
    expect(r.calls.at).toBe(0)
    expect(r.lighting.disabled()).toBe(false)
    expect(lines('lighting')).toEqual([])
  })

  it('hidden: timer wakes only re-arm (no apply, no redraw) — same as before the change', () => {
    const r = rig({ visible: () => false })
    r.lighting.schedule()
    for (let i = 0; i < 10; i++) r.timers[i]!.callback()
    expect(r.applied).toEqual([])
    expect(r.redraws()).toBe(0)
    expect(r.timers).toHaveLength(11)
    for (const t of r.timers) expect(t.ms).toBeLessThanOrEqual(60_000)
  })

  it('stop() clears the pending timer and schedule() replaces (never stacks) timers', () => {
    const cleared: number[] = []
    let id = 0
    const lighting = createLightingClock({
      dayNight: () => true,
      localMinutes: () => 12 * 60,
      apply: () => false,
      visible: () => true,
      redraw: () => {},
      setTimer: () => ++id,
      clearTimer: (t) => cleared.push(t)
    })
    lighting.schedule()
    lighting.schedule()
    expect(cleared).toEqual([1])
    lighting.stop()
    expect(cleared).toEqual([1, 2])
    lighting.stop()
    expect(cleared).toEqual([1, 2])
  })
})

describe("QA: main's console forwarder with the dedicated lines", () => {
  function forwarder(): {
    lines: string[]
    warn: string[]
    f: ReturnType<typeof createConsoleErrorForwarder>
  } {
    const out: string[] = []
    const warn: string[] = []
    const logger = {
      warn: (msg: string, fields?: { message?: string; count?: number }) => {
        warn.push(msg)
        if (fields?.message !== undefined) out.push(fields.message)
      }
    } as unknown as Logger
    return { lines: out, warn, f: createConsoleErrorForwarder(logger) }
  }
  // Chromium joins console.error args with a space and may append the stack on later lines.
  const joined = (feature: 'routines' | 'effects' | 'lighting', payload: string): string =>
    `${ambientDisabledMessage(feature)} ${payload}\n    at x (app://pixel-office/index.js:1:1)`

  it('each line is sanitized to one line and a 64-hex run is masked', () => {
    const { lines: out, f } = forwarder()
    f.onConsoleMessage('error', joined('lighting', `Error: ${'a'.repeat(64)}`))
    expect(out).toEqual([`${ambientDisabledMessage('lighting')} Error: [redacted]`])
  })

  it('the three dedicated lines count toward the 20-line cap (later errors only counted)', () => {
    const { lines: out, warn, f } = forwarder()
    for (let i = 0; i < RENDERER_ERROR_LIMIT - 2; i++) f.onConsoleMessage('error', `earlier ${i}`)
    f.onConsoleMessage('error', joined('effects', 'Error: boom'))
    f.onConsoleMessage('error', `${FRAME_FAILED_MESSAGE} Error: boom`)
    f.onConsoleMessage('error', joined('lighting', 'Error: tz'))
    f.onConsoleMessage('error', joined('routines', 'Error: r'))
    expect(out).toHaveLength(RENDERER_ERROR_LIMIT)
    expect(out.at(-2)).toBe(`${ambientDisabledMessage('effects')} Error: boom`)
    expect(f.suppressed()).toBe(2)
    f.flush()
    expect(warn.at(-1)).toBe('renderer console errors suppressed')
  })
})

describe('QA: state feed model run (OL-SRE-3, ADR-006)', () => {
  /** Small deterministic PRNG. */
  function rng(seed: number): () => number {
    let s = seed >>> 0
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0
      return s / 2 ** 32
    }
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }

  type Msg =
    { kind: 'push'; v: number } | { kind: 'answer'; v: number; done: (s: OfficeState) => void }

  async function run(seed: number, drainBeforeHide: boolean): Promise<void> {
    const rand = rng(seed)
    let v = 1
    let mainVisible = true
    let visible = true
    const inbox: ((s: OfficeState) => void)[] = []
    /** The state main answered the newest request with (main handles requests in order). */
    let lastAnswer = 0
    const pipe: Msg[] = []
    const visibility = new Set<() => void>()
    let pushTo: ((s: OfficeState) => void) | undefined
    let requests = 0
    let transitions = 0
    const sources: StateFeedSources = {
      onState: (cb) => {
        pushTo = cb
        return () => {}
      },
      getState: () => {
        requests++
        if (!visible) throw new Error('getState while hidden')
        return new Promise((done) => inbox.push(done))
      },
      visible: () => visible,
      onVisibility: (cb) => {
        visibility.add(cb)
        return () => visibility.delete(cb)
      }
    }
    const snap = (n: number): OfficeState => ({ sessions: {}, updatedAt: n })
    const feed = createStateFeed(sources)
    const seen: number[] = []
    feed.subscribe((s) => {
      if (!visible) throw new Error('delivered while hidden')
      seen.push(s.updatedAt)
    })
    const setVisible = (next: boolean): void => {
      if (next && !visible) transitions++
      visible = next
      for (const cb of [...visibility]) cb()
    }
    const deliver = async (): Promise<void> => {
      const m = pipe.shift()
      if (!m) return
      if (m.kind === 'push') pushTo!(snap(m.v))
      else m.done(snap(m.v))
      await flush()
    }

    for (let i = 0; i < 400; i++) {
      const r = rand()
      if (r < 0.25) {
        v++
        if (mainVisible) pipe.push({ kind: 'push', v })
      } else if (r < 0.35) {
        if (visible) {
          // Without draining, a push sent while visible may still be in flight across the
          // hide → show (see QA-R2).
          if (drainBeforeHide) while (pipe.length) await deliver()
          mainVisible = false
          setVisible(false)
        }
      } else if (r < 0.47) {
        if (!visible) {
          // Main may miss the show (the ADR-006 risk) or replay the current snapshot.
          const seesShow = rand() < 0.5
          if (seesShow) {
            mainVisible = true
            pipe.push({ kind: 'push', v })
          }
          setVisible(true)
        } else {
          // A visibility event without a transition.
          setVisible(true)
        }
      } else if (r < 0.65) {
        const done = inbox.shift()
        if (done) {
          if (inbox.length === 0) lastAnswer = v
          pipe.push({ kind: 'answer', v, done })
        }
      } else {
        await deliver()
      }
      expect(requests).toBe(1 + transitions)
    }
    // Settle: show, let main answer everything, deliver everything.
    if (!visible) setVisible(true)
    if (inbox.length) lastAnswer = v
    while (inbox.length) pipe.push({ kind: 'answer', v, done: inbox.shift()! })
    while (pipe.length) await deliver()

    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!)
    expect(requests).toBe(1 + transitions)
    if (drainBeforeHide) {
      // Current as of main's answer to the newest show request, and as of every push since.
      // (Changes main gates after a missed show while the window stays visible cannot reach the
      // renderer: accepted ADR-006 residual, recovered on the next show/focus.)
      const expected = mainVisible ? v : lastAnswer
      expect(feed.latest()?.updatedAt).toBe(expected)
      expect(seen.at(-1)).toBe(expected)
    }
  }

  it('300 random runs (pushes in flight across hide/show): monotonic, nothing while hidden, one request per show', async () => {
    for (let seed = 1; seed <= 300; seed++) await run(seed, false)
  })

  it('300 random runs (no push in flight across a hide): the office always ends current', async () => {
    for (let seed = 1; seed <= 300; seed++) await run(seed, true)
  })

  // QA-R2 (finding): the guard counts pushes that ARRIVE after the request, not pushes SENT
  // after it. Main's IPC to the window is ordered, so a push already in flight when the window
  // hid arrives before the show's getState answer although it is older; the newer answer is
  // dropped. If main also missed the show (the ADR-006 risk this fetch mitigates), no later
  // push corrects it: the office stays one state behind until the next push. Fixed in hardening
  // round 2: answers are compared by updatedAt.
  it('in-flight push across hide → show with a missed show: the newer answer is kept', async () => {
    const answers: ((s: OfficeState) => void)[] = []
    let visible = true
    let pushTo: ((s: OfficeState) => void) | undefined
    const visibility = new Set<() => void>()
    const feed = createStateFeed({
      onState: (cb) => {
        pushTo = cb
        return () => {}
      },
      getState: () => new Promise((d) => answers.push(d)),
      visible: () => visible,
      onVisibility: (cb) => {
        visibility.add(cb)
        return () => visibility.delete(cb)
      }
    })
    const seen: number[] = []
    feed.subscribe((s) => seen.push(s.updatedAt))
    answers[0]!({ sessions: {}, updatedAt: 1 })
    await flush()
    // Main sends state 2 (still in flight), then the window hides; main gates pushes.
    visible = false
    for (const cb of visibility) cb()
    // State 3 happens while hidden (not pushed). Main misses the show → no replay.
    visible = true
    for (const cb of visibility) cb()
    pushTo!({ sessions: {}, updatedAt: 2 }) // the in-flight push lands first (ordered IPC)
    answers[1]!({ sessions: {}, updatedAt: 3 }) // main answers the show's request with state 3
    await flush()
    expect(feed.latest()?.updatedAt).toBe(3)
  })

  it('rapid hide/show ×50 with every answer outstanding, then answered newest-first', async () => {
    const answers: ((s: OfficeState) => void)[] = []
    let visible = true
    const visibility = new Set<() => void>()
    const feed = createStateFeed({
      onState: () => () => {},
      getState: () => new Promise((d) => answers.push(d)),
      visible: () => visible,
      onVisibility: (cb) => {
        visibility.add(cb)
        return () => visibility.delete(cb)
      }
    })
    const seen: number[] = []
    feed.subscribe((s) => seen.push(s.updatedAt))
    for (let i = 0; i < 50; i++) {
      visible = false
      for (const cb of visibility) cb()
      visible = true
      for (const cb of visibility) cb()
    }
    expect(answers).toHaveLength(51)
    for (let i = answers.length - 1; i >= 0; i--) {
      answers[i]!({ sessions: {}, updatedAt: i })
      await flush()
    }
    expect(seen).toEqual([50])
  })
})
