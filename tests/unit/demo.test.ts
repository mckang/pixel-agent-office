// office-renderer US-006 AC1: demo gate, scenario determinism and validity through the same
// parse/schema/reducer path as live hooks, and the timer-driven runner.
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEMO_ENV,
  SCENE_PROBE_ENV,
  devSwitchesAllowed,
  instrumentArg,
  instrumentationFor
} from '../../src/main/demo/gate'
import {
  DEMO_AGENT_COUNT,
  DEMO_CYCLE_MS,
  DEMO_PRELUDE_MS,
  DEMO_SEED,
  DEMO_SESSION_COUNT,
  demoCycle,
  demoPrelude,
  startDemoScenario,
  toDemoEvent,
  type DemoStep,
  type DemoTimers
} from '../../src/main/demo/scenario'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { agentAction, isHandRaised } from '../../src/renderer/engine/actions'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

describe('demo gate (ADR-003 §7)', () => {
  const off = { demo: false, perf: false, scene: false }

  it('unpackaged: PIXEL_OFFICE_DEMO=1 turns on demo, perf and scene', () => {
    expect(instrumentationFor({ [DEMO_ENV]: '1' }, false)).toEqual({
      demo: true,
      perf: true,
      scene: true
    })
  })

  it('unpackaged: the scene probe alone gives the scene only', () => {
    expect(instrumentationFor({ [SCENE_PROBE_ENV]: '1' }, false)).toEqual({
      demo: false,
      perf: false,
      scene: true
    })
  })

  it('nothing set, or values other than "1" → all off', () => {
    expect(instrumentationFor({}, false)).toEqual(off)
    for (const value of ['0', 'true', 'yes', '', ' ', '11']) {
      expect(instrumentationFor({ [DEMO_ENV]: value, [SCENE_PROBE_ENV]: value }, false)).toEqual(
        off
      )
    }
    expect(instrumentationFor({ [DEMO_ENV]: ' 1 ' }, false).demo).toBe(true)
  })

  it('packaged: ignored without PIXEL_OFFICE_USER_DATA (blank counts as unset)', () => {
    const env = { [DEMO_ENV]: '1', [SCENE_PROBE_ENV]: '1' }
    expect(instrumentationFor(env, true)).toEqual(off)
    expect(instrumentationFor({ ...env, PIXEL_OFFICE_USER_DATA: '   ' }, true)).toEqual(off)
    expect(devSwitchesAllowed({}, true)).toBe(false)
  })

  it('packaged: allowed with an isolated userData (test runs)', () => {
    const env = { [DEMO_ENV]: '1', PIXEL_OFFICE_USER_DATA: '/tmp/x' }
    expect(instrumentationFor(env, true)).toEqual({ demo: true, perf: true, scene: true })
    expect(devSwitchesAllowed({ PIXEL_OFFICE_USER_DATA: '/tmp/x' }, true)).toBe(true)
  })

  it('preload argv value', () => {
    expect(instrumentArg(off)).toBeUndefined()
    expect(instrumentArg({ demo: false, perf: false, scene: true })).toBe('scene')
    expect(instrumentArg({ demo: true, perf: true, scene: true })).toBe('perf,scene')
  })
})

const T0 = 1_800_000_000_000

/** Prelude + `cycles` cycles with absolute times, validated like a POSTed body. */
function timeline(cycles: number, seed = DEMO_SEED): Array<{ at: number; event: IngestEvent }> {
  const steps: DemoStep[] = [...demoPrelude(seed)]
  for (let c = 0; c < cycles; c++) {
    const offset = DEMO_PRELUDE_MS + c * DEMO_CYCLE_MS
    for (const step of demoCycle(c, seed))
      steps.push({ at: offset + step.at, payload: step.payload })
  }
  return steps.map((step) => {
    const result = toDemoEvent(step.payload, T0 + step.at)
    if (!result.ok) throw new Error(`refused: ${result.error} ${JSON.stringify(step.payload)}`)
    return { at: step.at, event: result.event }
  })
}

function agentCount(state: OfficeState): number {
  return Object.values(state.sessions).reduce((n, s) => n + Object.keys(s.agents).length, 0)
}

/** Replays the timeline through the reducer with a 1 s expiry tick, sampling the state. */
function replay(
  cycles: number,
  sample: (state: OfficeState, at: number) => void,
  seed = DEMO_SEED
): OfficeState {
  let state = initialState()
  let nextTick = 1_000
  for (const { at, event } of timeline(cycles, seed)) {
    while (nextTick <= at) {
      state = tick(state, T0 + nextTick)
      sample(state, nextTick)
      nextTick += 1_000
    }
    state = reduce(state, event, T0 + at)
    sample(state, at)
  }
  return state
}

describe('demo scenario timeline', () => {
  it('is deterministic for a seed and differs between seeds', () => {
    expect(demoPrelude()).toEqual(demoPrelude())
    expect(demoCycle(3)).toEqual(demoCycle(3))
    expect(demoCycle(0)).not.toEqual(demoCycle(1))
    expect(demoCycle(0, 1)).not.toEqual(demoCycle(0, 2))
  })

  it('steps are sorted, inside their prelude / cycle, and every payload passes the schema', () => {
    const prelude = demoPrelude()
    expect(prelude.every((s, i) => i === 0 || s.at >= prelude[i - 1]!.at)).toBe(true)
    expect(prelude.every((s) => s.at >= 0 && s.at < DEMO_PRELUDE_MS)).toBe(true)
    for (let c = 0; c < 4; c++) {
      const steps = demoCycle(c)
      expect(steps.every((s, i) => i === 0 || s.at >= steps[i - 1]!.at)).toBe(true)
      expect(steps.every((s) => s.at >= 0 && s.at < DEMO_CYCLE_MS)).toBe(true)
    }
    const events = timeline(4)
    expect(events.length).toBeGreaterThan(400)
    // No unknown kinds: everything is a real hook event with real semantics.
    expect(events.every(({ event }) => event.kind !== 'unknown')).toBe(true)
  })

  it('every tool call is ended within its cycle (except the spawner Task, ended next cycle)', () => {
    const open = new Map<string, number>()
    for (const { at, event } of timeline(3)) {
      if (event.kind === 'PreToolUse') open.set(event.toolUseId!, at)
      if (event.kind === 'PostToolUse' || event.kind === 'PostToolUseFailure') {
        expect(open.has(event.toolUseId!)).toBe(true)
        open.delete(event.toolUseId!)
      }
    }
    expect([...open.keys()]).toEqual(['toolu_demo_task_3'])
  })

  it('uses varied tools: Edit/Read/Grep/Bash/WebFetch/mcp__*/Task', () => {
    const tools = new Set(timeline(2).flatMap(({ event }) => (event.tool ? [event.tool] : [])))
    for (const tool of ['Edit', 'Write', 'Read', 'Grep', 'Bash', 'WebFetch', 'Task']) {
      expect(tools).toContain(tool)
    }
    expect([...tools].some((tool) => tool.startsWith('mcp__'))).toBe(true)
    // Targets are the schema's short summaries (basenames, hosts, command heads).
    const targets = timeline(1).flatMap(({ event }) => (event.target ? [event.target] : []))
    expect(targets.every((t) => t.length <= 120 && !t.includes('/Users/'))).toBe(true)
  })

  it('reaches 6 sessions / 20 agents after the prelude, with realistic project names', () => {
    const state = replay(0, () => {})
    expect(Object.keys(state.sessions)).toHaveLength(DEMO_SESSION_COUNT)
    expect(agentCount(state)).toBe(DEMO_AGENT_COUNT)
    const projects = Object.values(state.sessions).map((s) => s.project)
    expect(projects).toContain('checkout-service')
    expect(projects).toContain('블로그-리뉴얼')
    expect(projects.every((p) => p.length > 0)).toBe(true)
  })

  it('over cycles: approval wait + clear, subagent finish + spawn, session end + new start', () => {
    const sessionIds = new Set<string>()
    let approvals = 0
    let raisedNow = false
    let raisedTransitions = 0
    let doneSeen = 0
    const counts: number[] = []
    const actions = new Set<string>()
    let idleMain = false
    const final = replay(3, (state, at) => {
      for (const id of Object.keys(state.sessions)) sessionIds.add(id)
      const snap = toSnapshot(state)
      let raised = false
      for (const session of Object.values(snap.sessions)) {
        if (session.waiting === 'approval') approvals++
        for (const agent of Object.values(session.agents)) {
          if (agent.done !== undefined) doneSeen++
          actions.add(agentAction(agent))
          if (isHandRaised(session, agent.id, agent.isMain)) raised = true
          if (agent.isMain && session.status === 'idle') idleMain = true
        }
        // Never stale: every session gets events every cycle.
        expect(session.status).not.toBe('stale')
      }
      if (raised && !raisedNow) raisedTransitions++
      raisedNow = raised
      if (at > DEMO_PRELUDE_MS) counts.push(agentCount(state))
    })
    expect(approvals).toBeGreaterThan(0)
    // One raised hand per cycle, each cleared again.
    expect(raisedTransitions).toBe(3)
    expect(raisedNow).toBe(false)
    expect(doneSeen).toBeGreaterThan(0)
    // 6 steady sessions + 3 replacements of the rotating one.
    expect(sessionIds.size).toBe(DEMO_SESSION_COUNT + 3)
    expect(Object.keys(final.sessions)).toHaveLength(DEMO_SESSION_COUNT)
    expect(Math.max(...counts)).toBe(DEMO_AGENT_COUNT)
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(DEMO_AGENT_COUNT - 3)
    for (const action of ['type', 'read', 'rack', 'shelf', 'work', 'idle']) {
      expect(actions).toContain(action)
    }
    expect(idleMain).toBe(true)
  })
})

describe('startDemoScenario (runner)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function fakeRunner(seed?: number): {
    events: IngestEvent[]
    advance: (ms: number) => void
    stop: () => void
    pending: () => number
  } {
    let clock = 0
    let nextId = 1
    const timers = new Map<number, { at: number; callback: () => void }>()
    const fake: DemoTimers = {
      setTimeout: (callback, ms) => {
        const id = nextId++
        timers.set(id, { at: clock + ms, callback })
        return id
      },
      clearTimeout: (handle) => void timers.delete(handle as number)
    }
    const events: IngestEvent[] = []
    const scenario = startDemoScenario({
      emit: (event) => events.push(event),
      now: () => clock,
      timers: fake,
      seed
    })
    const advance = (ms: number): void => {
      const end = clock + ms
      for (;;) {
        const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!due || due[1].at > end) break
        timers.delete(due[0])
        clock = due[1].at
        due[1].callback()
      }
      clock = end
    }
    return { events, advance, stop: scenario.stop, pending: () => timers.size }
  }

  it('emits each step at its time, keeps exactly one timer, loops into new cycles', () => {
    const { events, advance, pending } = fakeRunner()
    const prelude = demoPrelude()
    // Steps at t=0 go out immediately.
    expect(events.length).toBe(prelude.filter((s) => s.at === 0).length)
    advance(DEMO_PRELUDE_MS - 1)
    expect(events.length).toBe(prelude.length)
    expect(pending()).toBe(1)
    advance(2 * DEMO_CYCLE_MS + 1)
    const expected = timeline(2).length
    expect(events.length).toBeGreaterThanOrEqual(expected)
    expect(events.every((e) => e.kind !== 'unknown')).toBe(true)
  })

  it('same seed → same events (receivedAt aside)', () => {
    const a = fakeRunner(7)
    const b = fakeRunner(7)
    a.advance(30_000)
    b.advance(30_000)
    const strip = (events: IngestEvent[]): unknown[] =>
      events.map((event) => ({ ...event, receivedAt: 0 }))
    expect(strip(a.events)).toEqual(strip(b.events))
  })

  it('stop() cancels the timer; nothing more is emitted', () => {
    const { events, advance, stop, pending } = fakeRunner()
    advance(500)
    const count = events.length
    stop()
    expect(pending()).toBe(0)
    advance(60_000)
    expect(events.length).toBe(count)
  })

  it('after a long stall it resumes the timeline instead of replaying a burst', () => {
    let clock = 0
    let pendingRun: (() => void) | undefined
    const events: IngestEvent[] = []
    const scenario = startDemoScenario({
      emit: (event) => events.push(event),
      now: () => clock,
      timers: {
        setTimeout: (callback) => {
          pendingRun = callback
          return 1
        },
        clearTimeout: () => {
          pendingRun = undefined
        }
      }
    })
    const first = events.length
    clock = 3_600_000 // the machine slept for an hour
    pendingRun?.()
    // Only the overdue step (and anything due with it) — not an hour of events.
    expect(events.length - first).toBeLessThan(10)
    scenario.stop()
  })

  it('works with real timers too (unref’d, stoppable)', async () => {
    vi.useFakeTimers()
    const events: IngestEvent[] = []
    const scenario = startDemoScenario({ emit: (event) => events.push(event) })
    await vi.advanceTimersByTimeAsync(DEMO_PRELUDE_MS)
    expect(events.length).toBe(demoPrelude().length)
    scenario.stop()
    await vi.advanceTimersByTimeAsync(DEMO_CYCLE_MS)
    expect(events.length).toBe(demoPrelude().length)
  })
})
