// office-life Phase 6 hardening round 2 re-verify (QA-R1 / QA-R2 fixes), risk beyond the SDE's
// tests:
// - QA-R1: a fault first hit in a DRAW (worldParticles) while nothing else is pending: the loop
//   must not freeze or spin, the dedicated line is logged at once, the walker that arrives later
//   is seated; a corrupt particle that only the draw list reads (real data, no mock); the canvas
//   must not keep sparks painted after a trip in the wait path (version bump).
// - QA-R2: stateFeed stamp guard: equal-stamp answers (mute re-push) and a model with mute
//   re-pushes at the same stamp, checking delivered content never goes backwards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'

const fault = vi.hoisted(() => ({ draw: false }))
vi.mock('../../src/renderer/engine/particles', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/engine/particles')>()
  return {
    ...real,
    drawnParticles: (...args: Parameters<typeof real.drawnParticles>) => {
      if (fault.draw) throw new TypeError('draw list')
      return real.drawnParticles(...args)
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
  worldParticles,
  type World
} from '../../src/renderer/engine/sim'
import { createStateFeed, type StateFeedSources } from '../../src/renderer/ui/stateFeed'

const DT = 1 / 60
const T0 = 1_764_806_400_000

function session(
  id: string,
  tool: string | undefined,
  status: SessionState['status'] = 'working'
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
const calls = (message: string): unknown[][] =>
  (errors.mock.calls as unknown[][]).filter((c) => c[0] === message)
beforeEach(() => {
  fault.draw = false
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

function loopOver(
  world: World,
  host: FakeHost
): {
  loop: ReturnType<typeof createLoop>
  draws: () => number
  drawn: DrawnLog
} {
  let draws = 0
  const drawn: DrawnLog = []
  const loop = createLoop(
    {
      step: (dt) => step(world, dt),
      msUntilChange: () => timeUntilChange(world) * 1000,
      draw: () => {
        drawn.push(worldParticles(world).length)
        draws++
      }
    },
    host
  )
  return { loop, draws: () => draws, drawn }
}
type DrawnLog = number[]

describe('QA-R1 round 2: fault first hit in a draw', () => {
  it('nothing else pending: dedicated line at once, same cadence as a healthy run, a later walker is seated', () => {
    // The same deterministic run with and without the draw fault: the loop's tick series must
    // match (no spin, no stall), and effects turn off only in the faulty run.
    const run = (faulty: boolean): { ticks: number[]; world: World; seated: boolean } => {
      fault.draw = false
      const world = createWorld()
      // One resting (idle, no tool) character: no sparks; only its own routine moves.
      reconcile(world, office(session('s', undefined, 'idle')))
      steps(world, 20)
      const host = new FakeHost()
      const { loop, draws } = loopOver(world, host)
      loop.start()
      for (let i = 0; i < 60 * 6; i++) host.vsync()
      fault.draw = faulty
      loop.markDirty()
      const d0 = draws()
      host.vsync()
      host.vsync()
      expect(draws()).toBeGreaterThan(d0)
      if (faulty) {
        // Logged at once, from the draw (the shared line only once a step runs).
        expect(calls(ambientDisabledMessage('effects'))).toEqual([
          [ambientDisabledMessage('effects'), 'TypeError: draw list']
        ])
      }
      const ticks: number[] = []
      for (let k = 0; k < 6; k++) {
        const t = loop.counters().ticks
        for (let i = 0; i < 60 * 5; i++) host.vsync()
        ticks.push(loop.counters().ticks - t)
      }
      // A walker arrives later: the loop wakes and the walker reaches its seat.
      reconcile(world, office(session('s', undefined, 'idle'), session('t', 'Edit')))
      loop.markDirty()
      for (let i = 0; i < 60 * 20; i++) host.vsync()
      const seated = world.characters.get('t/main')!.state === 'seated'
      loop.stop()
      return { ticks, world, seated }
    }
    const healthy = run(false)
    errors.mockClear()
    const faulty = run(true)
    expect(healthy.world.effectsOff).toBe(false)
    expect(faulty.world.effectsOff).toBe(true)
    expect(faulty.ticks).toEqual(healthy.ticks)
    expect(faulty.ticks.at(-1)!).toBeLessThan(20)
    expect(faulty.seated).toBe(true)
    expect(healthy.seated).toBe(true)
    expect(calls(ambientDisabledMessage('effects'))).toHaveLength(1)
    expect(calls(FRAME_FAILED_MESSAGE).length).toBeLessThanOrEqual(1)
    expect(worldParticles(faulty.world)).toEqual([])
    const order = (errors.mock.calls as unknown[][]).map((c) => c[0])
    if (order.includes(FRAME_FAILED_MESSAGE)) {
      expect(order.indexOf(ambientDisabledMessage('effects'))).toBeLessThan(
        order.indexOf(FRAME_FAILED_MESSAGE)
      )
    }
  })

  it('a typist present: draw-first trip, typing goes on, no spark drawn after the trip', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit')))
    steps(world, 2)
    expect(worldParticles(world).length).toBeGreaterThan(0)
    const host = new FakeHost()
    const { loop, drawn } = loopOver(world, host)
    loop.start()
    host.vsync()
    fault.draw = true
    const from = drawn.length
    for (let i = 0; i < 60 * 5; i++) host.vsync()
    fault.draw = false
    for (let i = 0; i < 60 * 5; i++) host.vsync()
    expect(world.effectsOff).toBe(true)
    expect(drawn.slice(from).every((n) => n === 0)).toBe(true)
    expect(drawn.length - from).toBeGreaterThan(5)
    expect(calls(ambientDisabledMessage('effects'))).toHaveLength(1)
    expect(calls(FRAME_FAILED_MESSAGE)).toHaveLength(1)
    for (const c of world.characters.values()) expect(c.particles.live).toEqual([])
    loop.stop()
  })
})

describe('QA-R1 round 2: real corrupt data (no draw mock)', () => {
  it('a spark whose identity only the draw list reads: tripped in the draw, effects off, one line', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit')))
    steps(world, 2)
    const e = world.characters.get('s/main')!.particles
    expect(e.live.length).toBeGreaterThan(0)
    // `n` is read only by drawnParticles (not by emitterWait / updateEmitter).
    Object.defineProperty(e.live[0], 'n', {
      get() {
        throw new Error('bad spark')
      }
    })
    expect(() => timeUntilChange(world)).not.toThrow()
    expect(world.effectsOff).toBe(false)
    expect(worldParticles(world)).toEqual([])
    expect(world.effectsOff).toBe(true)
    expect(() => step(world, DT)).toThrow('bad spark')
    expect(() => steps(world, 3)).not.toThrow()
    expect(calls(ambientDisabledMessage('effects'))).toHaveLength(1)
  })

  it('wait-path trip with nothing else changing: the world version moves so painted sparks are redrawn away', () => {
    const world = createWorld()
    reconcile(world, office(session('s', 'Edit')))
    steps(world, 2)
    const c = world.characters.get('s/main')!
    // Stop typing; the risen sparks linger up to PARTICLE_STEP_S.
    reconcile(world, office(session('s', undefined, 'idle')))
    let guard = 0
    while (c.particles.live.length === 0 && guard++ < 10) {
      reconcile(world, office(session('s', 'Edit')))
      steps(world, 0.5)
      reconcile(world, office(session('s', undefined, 'idle')))
      step(world, DT)
    }
    expect(c.particles.live.length).toBeGreaterThan(0)
    const p = c.particles.live[0]
    Object.defineProperty(p, 'born', {
      get() {
        throw new Error('bad born')
      }
    })
    const v0 = world.version
    // The loop asks for the wait first (trip), then steps (rethrow), then draws if changed.
    timeUntilChange(world)
    expect(world.effectsOff).toBe(true)
    try {
      step(world, DT)
    } catch {
      // the one rethrow
    }
    // The canvas still shows the sparks drawn before the trip unless the version moves (the
    // OfficeView draw skips the world canvas when `drawnVersion === scene.version`).
    let moved = world.version !== v0
    for (let i = 0; i < 60 * 10 && !moved; i++) {
      step(world, DT)
      moved = world.version !== v0
    }
    expect(moved).toBe(true)
  })
})

// ---- QA-R2: state feed stamp guard ----

interface Pending<T> {
  resolve: (value: T) => void
}
function feedHarness(initiallyVisible = true): {
  sources: StateFeedSources
  push: (s: OfficeState) => void
  setVisible: (v: boolean) => void
  requests: Pending<OfficeState>[]
  hiddenRequests: () => number
} {
  let visible = initiallyVisible
  let onState: ((s: OfficeState) => void) | undefined
  let onVis: (() => void) | undefined
  const requests: Pending<OfficeState>[] = []
  let hiddenRequests = 0
  const sources: StateFeedSources = {
    onState: (cb) => {
      onState = cb
      return () => {}
    },
    getState: () =>
      new Promise<OfficeState>((resolve) => {
        if (!visible) hiddenRequests++
        requests.push({ resolve })
      }),
    visible: () => visible,
    onVisibility: (cb) => {
      onVis = cb
      return () => {}
    }
  }
  return {
    sources,
    push: (s) => onState?.(s),
    setVisible: (v) => {
      visible = v
      onVis?.()
    },
    requests,
    hiddenRequests: () => hiddenRequests
  }
}
const snap = (updatedAt: number, muted = false): OfficeState => ({
  sessions: { a: { ...session('a', undefined, 'idle'), ...(muted && { muted: true }) } },
  updatedAt
})
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
/** Drains pending microtasks (one IPC task's worth of promise reactions). */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('QA-R2 round 2: stamp guard', () => {
  it('mute changed while hidden and the show push missed: the equal-stamp answer carries it', async () => {
    const h = feedHarness()
    const seen: OfficeState[] = []
    createStateFeed(h.sources).subscribe((s) => seen.push(s))
    h.requests.shift()!.resolve(snap(10))
    await flush()
    h.setVisible(false)
    // main mutes while hidden; the gate holds the push and misses the show.
    h.setVisible(true)
    expect(h.requests).toHaveLength(1)
    h.requests.shift()!.resolve(snap(10, true))
    await flush()
    expect(seen.at(-1)!.sessions['a']!.muted).toBe(true)
    expect(h.hiddenRequests()).toBe(0)
  })

  it('an older answer than a mute push is dropped; an equal-stamp identical answer only re-delivers equal content', async () => {
    const h = feedHarness()
    const seen: OfficeState[] = []
    createStateFeed(h.sources).subscribe((s) => seen.push(s))
    h.requests.shift()!.resolve(snap(10))
    await flush()
    h.setVisible(false)
    h.setVisible(true)
    const answer = h.requests.shift()!
    h.push(snap(12, true))
    answer.resolve(snap(11))
    await flush()
    expect(seen.map((s) => s.updatedAt)).toEqual([10, 12])
    expect(seen.at(-1)!.sessions['a']!.muted).toBe(true)
  })

  // Model: main has a state (stamp, muted). Changes either bump the stamp or toggle mute at the
  // same stamp (a mute re-push). Messages travel on one ordered pipe (pushes and answers, each
  // answer carrying main's state at the time main handled the request). Main may miss a show
  // (no push on show). Hidden pushes are held by main's gate (not sent). Checks: no delivery and
  // no request while hidden, delivered stamps never decrease, delivered content at an equal stamp
  // is always main's content at that time or later, and after quiescence the office is current.
  it('400 seeded runs with mute re-pushes at equal stamps: never backwards, ends current', async () => {
    for (let seed = 1; seed <= 400; seed++) {
      let rnd = seed
      const rand = (): number => {
        rnd = (rnd * 1103515245 + 12345) & 0x7fffffff
        return rnd / 0x7fffffff
      }
      let visible = true
      let onState: ((s: OfficeState) => void) | undefined
      let onVis: (() => void) | undefined
      let mainStamp = 1
      let mainMuted = false
      /** Version of main's content (bumps on any change, incl. a mute at the same stamp). */
      let mainSeq = 0
      const seqOf = new Map<OfficeState, number>()
      const pipe: Array<() => void> = []
      const waiting: Array<(s: OfficeState) => void> = []
      let hiddenRequests = 0
      const mainSnap = (): OfficeState => {
        const s = snap(mainStamp, mainMuted)
        seqOf.set(s, mainSeq)
        return s
      }
      const sources: StateFeedSources = {
        onState: (cb) => {
          onState = cb
          return () => {}
        },
        getState: () =>
          new Promise<OfficeState>((resolve) => {
            if (!visible) hiddenRequests++
            waiting.push(resolve)
          }),
        visible: () => visible,
        onVisibility: (cb) => {
          onVis = cb
          return () => {}
        }
      }
      const delivered: OfficeState[] = []
      const feed = createStateFeed(sources)
      feed.subscribe((s) => {
        if (!visible) throw new Error('delivered while hidden')
        delivered.push(s)
      })
      let mainSeesVisible = true
      const pushIfVisible = (): void => {
        if (!mainSeesVisible) return
        const s = mainSnap()
        pipe.push(() => onState?.(s))
      }
      for (let i = 0; i < 60; i++) {
        const r = rand()
        if (r < 0.2) {
          mainStamp += 1 + Math.floor(rand() * 3)
          mainSeq++
          pushIfVisible()
        } else if (r < 0.35) {
          mainMuted = !mainMuted
          mainSeq++
          pushIfVisible()
        } else if (r < 0.5) {
          // main handles pending requests (answer queued on the ordered pipe)
          while (waiting.length > 0) {
            const resolve = waiting.shift()!
            const s = mainSnap()
            pipe.push(() => resolve(s))
          }
        } else if (r < 0.75) {
          // deliver some messages in order
          const n = 1 + Math.floor(rand() * 3)
          // Each IPC message is its own task: microtasks (the answer's .then) drain between.
          for (let k = 0; k < n && pipe.length > 0; k++) {
            pipe.shift()!()
            await drain()
          }
        } else if (r < 0.87) {
          visible = !visible
          // main sees the change unless it misses a show (20 %).
          if (!visible) mainSeesVisible = false
          else if (rand() < 0.8) {
            mainSeesVisible = true
            pushIfVisible()
          }
          onVis?.()
        } else {
          await Promise.resolve()
        }
      }
      // Quiesce: show, main answers everything, deliver everything.
      if (!visible) {
        visible = true
        onVis?.()
      }
      for (let round = 0; round < 5; round++) {
        while (waiting.length > 0) {
          const resolve = waiting.shift()!
          const s = mainSnap()
          pipe.push(() => resolve(s))
        }
        while (pipe.length > 0) {
          pipe.shift()!()
          await drain()
        }
      }
      expect(hiddenRequests, `seed ${seed}`).toBe(0)
      for (let k = 1; k < delivered.length; k++) {
        expect(delivered[k]!.updatedAt, `seed ${seed}`).toBeGreaterThanOrEqual(
          delivered[k - 1]!.updatedAt
        )
        expect(seqOf.get(delivered[k]!)!, `seed ${seed} content order`).toBeGreaterThanOrEqual(
          seqOf.get(delivered[k - 1]!)!
        )
      }
      // Ends current only if main pushed or was asked after its last change; a missed show with
      // a change while hidden is covered by the show's request (always made).
      const last = delivered.at(-1)
      // A show main missed followed by later changes stays stale until the next show (the
      // accepted ADR-006 residual): only assert currency when main's gate saw the last show.
      if (last && mainSeesVisible) {
        expect(last.updatedAt, `seed ${seed} stamp current`).toBe(mainStamp)
        expect(!!last.sessions['a']!.muted, `seed ${seed} mute current`).toBe(mainMuted)
      }
    }
  })
})
