// office-renderer US-006 — independent QA tests (qa-engineer).
// - Demo scenario through the whole main → renderer pipeline (parse → schema → reducer →
//   toSnapshot → structuredClone like IPC → reconcile) over many cycles and several seeds: the
//   office stays at 6 sessions / ≤ 20 characters, never overflows, one raised hand per cycle that
//   clears, and the Sessions panel and the office agree on every agent's current tool.
// - m10: with a wall clock that jumps back and forth, the office (`currentActivityOf`) and the
//   Sessions panel (`activityOf` → shared `currentActivity`) still name the same tool.
// - m8 loop edges: snapshot while asleep (focused / unfocused / hidden), focus changes during a
//   sleep, and sim time keeping pace with the clock across interrupted sleeps.
import { describe, expect, it } from 'vitest'
import {
  DEMO_CYCLE_MS,
  DEMO_PRELUDE_MS,
  demoCycle,
  demoPrelude,
  toDemoEvent
} from '../../src/main/demo/scenario'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { currentActivityOf } from '../../src/renderer/engine/actions'
import {
  createLoop,
  STEP_MS,
  UNFOCUSED_FRAME_MS,
  type LoopHost
} from '../../src/renderer/engine/loop'
import { createWorld, reconcile, step, timeUntilChange } from '../../src/renderer/engine/sim'
import { activityOf } from '../../src/renderer/ui/sessionsModel'
import { type IngestEvent, type OfficeState } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function timeline(cycles: number, seed: number): { at: number; payload: unknown }[] {
  const out = demoPrelude(seed).map((s) => ({ at: s.at, payload: s.payload }))
  for (let c = 0; c < cycles; c++) {
    const offset = DEMO_PRELUDE_MS + c * DEMO_CYCLE_MS
    for (const s of demoCycle(c, seed)) out.push({ at: offset + s.at, payload: s.payload })
  }
  return out
}

describe('QA US-006: demo scenario through the full pipeline, many cycles', () => {
  for (const seed of [20261205, 1, 99]) {
    it(`seed ${seed}: 12 cycles — 6 sessions, ≤ 20 characters, no overflow, one raised hand per cycle, panel = office`, () => {
      const cycles = 12
      const steps = timeline(cycles, seed)
      let state = initialState()
      const world = createWorld()
      let idx = 0
      const raisedPerCycle = new Map<number, number>()
      let raisedBefore = false
      const toolsSeen = new Set<string>()
      for (let t = 0; t <= DEMO_PRELUDE_MS + cycles * DEMO_CYCLE_MS; t += 100) {
        while (idx < steps.length && steps[idx]!.at <= t) {
          const result = toDemoEvent(steps[idx]!.payload as Record<string, unknown>, T0 + t)
          expect(result.ok).toBe(true)
          if (result.ok) state = reduce(state, result.event, T0 + t)
          idx++
        }
        if (t % 1000 === 0) state = tick(state, T0 + t)
        const snap = structuredClone(toSnapshot(state)) as OfficeState
        reconcile(world, snap)
        step(world, 0.1)
        if (t < DEMO_PRELUDE_MS + 1000) continue
        const sessions = Object.keys(snap.sessions)
        // The rotating session is away for 1.5 s per cycle (SessionEnd → next SessionStart).
        expect(sessions.length).toBeGreaterThanOrEqual(5)
        expect(sessions.length).toBeLessThanOrEqual(6)
        // US-004: characters of removed agents are still walking out for a few seconds; count
        // those still in the snapshot (the walkers-out are bounded separately).
        const present = [...world.characters.values()].filter((c) => c.present).length
        expect(present).toBeLessThanOrEqual(20)
        expect(present).toBeGreaterThanOrEqual(17)
        expect(world.characters.size - present).toBeLessThanOrEqual(4)
        expect(world.overflow).toBe(0)
        for (const session of Object.values(snap.sessions)) {
          expect(session.status).not.toBe('stale')
          for (const agent of Object.values(session.agents)) {
            // Office and Sessions panel name the same current call.
            const office = currentActivityOf(agent)
            const panel = activityOf(agent)
            if (agent.done === undefined) {
              if (office) {
                expect(panel.startsWith(office.tool)).toBe(true)
                toolsSeen.add(office.tool)
              } else expect(panel).toBe('—')
            }
          }
        }
        const raised = [...world.characters.values()].filter((c) => c.raisedHand)
        expect(raised.length).toBeLessThanOrEqual(1)
        const cycle = Math.floor((t - DEMO_PRELUDE_MS) / DEMO_CYCLE_MS)
        if (raised.length === 1 && !raisedBefore) {
          raisedPerCycle.set(cycle, (raisedPerCycle.get(cycle) ?? 0) + 1)
        }
        raisedBefore = raised.length === 1
      }
      // Every cycle raises exactly one hand once (and it went down again in between).
      for (let c = 0; c < cycles; c++) expect(raisedPerCycle.get(c)).toBe(1)
      expect(raisedBefore).toBe(false)
      for (const tool of ['Edit', 'Read', 'Bash', 'WebFetch', 'Task']) {
        expect([...toolsSeen]).toContain(tool)
      }
      expect([...toolsSeen].some((tool) => tool.startsWith('mcp__'))).toBe(true)
    })
  }

  it('character keys are never reused for a different agent across session replacement', () => {
    const steps = timeline(6, 20261205)
    const sessionIds = new Set<string>()
    for (const s of steps) {
      const p = s.payload as { hook_event_name: string; session_id: string }
      if (p.hook_event_name === 'SessionStart') {
        expect(sessionIds.has(p.session_id)).toBe(false)
        sessionIds.add(p.session_id)
      }
    }
    expect(sessionIds.size).toBe(6 + 6)
  })
})

describe('QA US-006 m10: office and Sessions panel agree with a skewed wall clock', () => {
  const ev = (kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent => ({
    kind,
    name: kind,
    sessionId: 's',
    project: 'p',
    receivedAt: T0,
    ...extra
  })

  it('random tool streams with the clock jumping back and forth (up to ±10 s)', () => {
    const tools = ['Edit', 'Read', 'Bash', 'WebFetch', 'mcp__x__y', 'Task', 'Grep', 'Write']
    let seed = 11
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    let state = initialState()
    let now = T0
    const open: string[] = []
    let disagreements = 0
    for (let i = 0; i < 3000; i++) {
      now += rnd(5) === 0 ? rnd(20_000) - 10_000 : rnd(50)
      const agentId = ['main', 'x', 'y'][rnd(3)]!
      if (open.length > 0 && rnd(3) === 0) {
        const id = open.splice(rnd(open.length), 1)[0]!
        const [who, tool] = id.split(':')
        state = reduce(
          state,
          ev('PostToolUse', { tool, toolUseId: id, ...(who === 'main' ? {} : { agentId: who }) }),
          now
        )
      } else {
        const tool = tools[rnd(tools.length)]!
        const id = `${agentId}:${tool}:${i}`
        open.push(id)
        const sub = agentId === 'main' ? {} : { agentId }
        state = reduce(state, ev('PreToolUse', { tool, toolUseId: id, ...sub }), now)
      }
      const snap = structuredClone(toSnapshot(state)) as OfficeState
      for (const agent of Object.values(snap.sessions['s']?.agents ?? {})) {
        if (agent.done !== undefined) continue
        const office = currentActivityOf(agent)?.tool
        const panel = activityOf(agent)
        if (office === undefined ? panel !== '—' : !panel.startsWith(office)) disagreements++
      }
    }
    expect(disagreements).toBe(0)
  })
})

/** Fake host: manual clock, rAF and timers. */
function fakeHost(): LoopHost & {
  time: number
  frames: Map<number, () => void>
  timers: Map<number, { cb: () => void; due: number }>
  advance(ms: number): void
} {
  let id = 0
  const host = {
    time: 0,
    frames: new Map<number, () => void>(),
    timers: new Map<number, { cb: () => void; due: number }>(),
    now: () => host.time,
    requestFrame: (cb: () => void) => {
      host.frames.set(++id, cb)
      return id
    },
    cancelFrame: (n: number) => void host.frames.delete(n),
    setTimer: (cb: () => void, ms: number) => {
      host.timers.set(++id, { cb, due: host.time + ms })
      return id
    },
    clearTimer: (n: number) => void host.timers.delete(n),
    /** Advances the clock in display refreshes (16.67 ms), firing timers and rAF callbacks. */
    advance(ms: number) {
      const end = host.time + ms
      while (host.time < end) {
        host.time = Math.min(end, host.time + STEP_MS)
        for (const [n, t] of [...host.timers]) {
          if (t.due <= host.time) {
            host.timers.delete(n)
            t.cb()
          }
        }
        const frames = [...host.frames]
        host.frames.clear()
        for (const [, cb] of frames) cb()
      }
    }
  }
  return host
}

describe('QA US-006 m8: loop edges with a real world', () => {
  function setup(): {
    host: ReturnType<typeof fakeHost>
    loop: ReturnType<typeof createLoop>
    world: ReturnType<typeof createWorld>
    draws: number[]
  } {
    const host = fakeHost()
    const world = createWorld()
    const draws: number[] = []
    const loop = createLoop(
      {
        step: (dt) => step(world, dt),
        msUntilChange: () => timeUntilChange(world) * 1000,
        draw: () => draws.push(host.time)
      },
      host
    )
    reconcile(world, {
      sessions: {
        s: {
          id: 's',
          project: 'p',
          status: 'idle',
          lastEventAt: T0,
          agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: T0 } }
        }
      }
    } as unknown as OfficeState)
    loop.start()
    return { host, loop, world, draws }
  }

  /** Advances until the loop sleeps on a timer > 200 ms away. */
  function untilLongSleep(s: ReturnType<typeof setup>): void {
    for (let i = 0; i < 400; i++) {
      s.host.advance(STEP_MS)
      const due = Math.min(...[...s.host.timers.values()].map((t) => t.due))
      if (s.loop.state() === 'sleeping' && due - s.host.time > 200) return
    }
    throw new Error('never slept long')
  }

  it('focused: a snapshot during a long sleep is drawn on the next refresh', () => {
    const s = setup()
    untilLongSleep(s)
    const before = s.draws.length
    const at = s.host.time
    s.loop.markDirty()
    s.host.advance(STEP_MS)
    expect(s.draws.length).toBe(before + 1)
    expect(s.draws.at(-1)! - at).toBeLessThanOrEqual(STEP_MS + 0.01)
  })

  it('unfocused: a snapshot during a long sleep is drawn within one unfocused (8 fps) frame', () => {
    const s = setup()
    s.loop.setFocused(false)
    untilLongSleep(s)
    const before = s.draws.length
    const at = s.host.time
    s.loop.markDirty()
    s.host.advance(UNFOCUSED_FRAME_MS + 2 * STEP_MS)
    expect(s.draws.length).toBe(before + 1)
    expect(s.draws[before]! - at).toBeLessThanOrEqual(UNFOCUSED_FRAME_MS + STEP_MS + 0.01)
  })

  it('hidden: a snapshot neither schedules nor draws; visible again draws once', () => {
    const s = setup()
    untilLongSleep(s)
    s.loop.setVisible(false)
    expect(s.host.timers.size + s.host.frames.size).toBe(0)
    const before = s.draws.length
    s.loop.markDirty()
    expect(s.host.timers.size + s.host.frames.size).toBe(0)
    s.host.advance(3_000)
    expect(s.draws.length).toBe(before)
    expect(s.loop.state()).toBe('stopped')
    s.loop.setVisible(true)
    s.host.advance(STEP_MS)
    expect(s.draws.length).toBe(before + 1)
  })

  it('focus changes during a sleep never schedule two callbacks at once', () => {
    const s = setup()
    for (let i = 0; i < 50; i++) {
      untilLongSleep(s)
      s.loop.setFocused(i % 2 === 0 ? false : true)
      s.loop.markDirty()
      expect(s.host.timers.size + s.host.frames.size).toBeLessThanOrEqual(1)
      s.host.advance(97)
      expect(s.host.timers.size + s.host.frames.size).toBeLessThanOrEqual(1)
    }
  })

  it('sim time keeps pace with the clock across interrupted sleeps (frames stay in phase)', () => {
    const s = setup()
    const startSim = s.world.time
    const startClock = s.host.time
    for (let i = 0; i < 40; i++) {
      untilLongSleep(s)
      s.host.advance(100 + (i % 7) * 30)
      s.loop.markDirty()
    }
    s.host.advance(2_000)
    const sim = (s.world.time - startSim) * 1000
    const clock = s.host.time - startClock
    // Within one sprite-frame wait (the loop may be mid-sleep right now).
    expect(clock - sim).toBeGreaterThanOrEqual(-STEP_MS)
    expect(clock - sim).toBeLessThanOrEqual(1_300)
  })

  it('idle character: ~2 draws per 1.6 s, never 60 Hz', () => {
    const s = setup()
    s.host.advance(500)
    const before = s.draws.length
    s.host.advance(16_000)
    const perSecond = (s.draws.length - before) / 16
    expect(perSecond).toBeGreaterThan(1)
    expect(perSecond).toBeLessThanOrEqual(1.4)
  })
})
