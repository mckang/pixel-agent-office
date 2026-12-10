// office-life US-001 AC4: the office's hidden/show snapshot handling — the shared state feed, the
// render loop and the simulation wired like OfficeView (`applyState`: catchUp → reconcile →
// markDirty). While hidden no snapshot is reconciled and nothing is drawn; on show the latest one
// is applied once, the walker starts from where it was (no jump for the hidden time,
// office-renderer US-004) and a frame is drawn.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { TILE } from '../../src/renderer/engine/layout'
import { createLoop, type LoopHost } from '../../src/renderer/engine/loop'
import {
  WALK_SPEED_TILES,
  createWorld,
  reconcile,
  step,
  timeUntilChange
} from '../../src/renderer/engine/sim'
import { createStateFeed, type StateFeedSources } from '../../src/renderer/ui/stateFeed'

const MAX_STEP_PX = (WALK_SPEED_TILES * TILE) / 60 + 1e-9

function agent(id: string, tool?: string): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'helper',
    isMain: id === 'main',
    startedAt: 1,
    ...(tool ? { activities: [{ tool, since: 1, toolUseId: `${id}-${tool}` }] } : {})
  }
}

function office(tool: string | undefined, updatedAt: number): OfficeState {
  const session: SessionState = {
    id: 'a',
    project: 'a',
    status: tool ? 'working' : 'idle',
    agents: { main: agent('main', tool) },
    lastEventAt: 1
  }
  return { sessions: { a: session }, updatedAt }
}

function fakeHost(): LoopHost & { time: number; vsync(): void; advance(ms: number): void } {
  let id = 1
  const frames = new Map<number, () => void>()
  const timers = new Map<number, { cb: () => void; at: number }>()
  const h = {
    time: 0,
    now: () => h.time,
    requestFrame: (cb: () => void) => (frames.set(id, cb), id++),
    cancelFrame: (n: number) => void frames.delete(n),
    setTimer: (cb: () => void, ms: number) => (timers.set(id, { cb, at: h.time + ms }), id++),
    clearTimer: (n: number) => void timers.delete(n),
    /** Time passes with nothing scheduled running (hidden page). */
    advance: (ms: number) => void (h.time += ms),
    vsync: () => {
      h.time += 1000 / 60
      for (const [n, t] of [...timers]) {
        if (t.at <= h.time) {
          timers.delete(n)
          t.cb()
        }
      }
      const due = [...frames.values()]
      frames.clear()
      for (const cb of due) cb()
    }
  }
  return h
}

function setup(): {
  host: ReturnType<typeof fakeHost>
  loop: ReturnType<typeof createLoop>
  world: ReturnType<typeof createWorld>
  counts: { reconciles: number; draws: number }
  push: (state: OfficeState) => void
  setPageVisible: (visible: boolean) => void
  feed: ReturnType<typeof createStateFeed>
} {
  const host = fakeHost()
  const world = createWorld()
  const counts = { reconciles: 0, draws: 0 }
  const loop = createLoop(
    {
      step: (dt) => step(world, dt),
      msUntilChange: () => timeUntilChange(world) * 1000,
      draw: () => void counts.draws++
    },
    host
  )
  let push: (state: OfficeState) => void = () => undefined
  let visible = true
  const onVisibility = new Set<() => void>()
  const sources: StateFeedSources = {
    onState: (cb) => ((push = cb), () => undefined),
    getState: () => new Promise(() => {}),
    visible: () => visible,
    onVisibility: (cb) => (onVisibility.add(cb), () => onVisibility.delete(cb))
  }
  const feed = createStateFeed(sources)
  // OfficeView's `applyState`.
  feed.subscribe((state) => {
    loop.catchUp()
    counts.reconciles++
    reconcile(world, state)
    loop.markDirty()
  })
  loop.start()
  return {
    host,
    loop,
    world,
    counts,
    push: (state) => push(state),
    setPageVisible: (next) => {
      visible = next
      for (const cb of [...onVisibility]) cb()
    },
    feed
  }
}

describe('office while hidden: only the latest snapshot is kept, applied on show', () => {
  for (const order of ['feed first', 'loop first'] as const) {
    it(`hidden snapshots are neither reconciled nor drawn; show applies the latest once (${order})`, () => {
      const s = setup()
      s.push(office(undefined, 1))
      for (let i = 0; i < 120; i++) s.host.vsync()
      const c = s.world.characters.get('a/main')!
      expect(c.state).toBe('seated')
      const home = [c.px, c.py]

      // Hide (the page's visibilitychange reaches the feed and the loop).
      s.setPageVisible(false)
      s.loop.setVisible(false)
      const reconciles = s.counts.reconciles
      const draws = s.counts.draws
      const version = s.world.version
      // The demo rate: ~10 snapshots/s for 6 s, alternating tools.
      const tools = ['Bash', 'Read', undefined, 'WebFetch', 'Edit']
      for (let i = 0; i < 60; i++) {
        s.push(office(tools[i % tools.length], 100 + i))
        s.host.advance(100)
      }
      s.push(office('Bash', 999))
      expect(s.counts.reconciles).toBe(reconciles)
      expect(s.counts.draws).toBe(draws)
      expect(s.world.version).toBe(version)
      expect(s.loop.state()).toBe('stopped')
      expect(s.feed.latest()?.updatedAt).toBe(999)

      // Show: in either order of the two visibility listeners.
      if (order === 'feed first') {
        s.setPageVisible(true)
        s.loop.setVisible(true)
      } else {
        s.loop.setVisible(true)
        s.setPageVisible(true)
      }
      expect(s.counts.reconciles).toBe(reconciles + 1)
      s.host.vsync()
      expect(s.counts.draws).toBe(draws + 1)
      // The latest snapshot (Bash → walk to the rack) applies; the walker starts at its seat.
      expect(c.state).toBe('walkingToPlace')
      expect(Math.hypot(c.px - home[0]!, c.py - home[1]!)).toBeLessThanOrEqual(2 * MAX_STEP_PX)
      s.loop.stop()
    })
  }

  it('hidden with no snapshot in between: show redraws but reconciles nothing', () => {
    const s = setup()
    s.push(office(undefined, 1))
    for (let i = 0; i < 60; i++) s.host.vsync()
    s.setPageVisible(false)
    s.loop.setVisible(false)
    const reconciles = s.counts.reconciles
    const draws = s.counts.draws
    s.host.advance(5_000)
    s.setPageVisible(true)
    s.loop.setVisible(true)
    s.host.vsync()
    expect(s.counts.reconciles).toBe(reconciles)
    expect(s.counts.draws).toBe(draws + 1)
    s.loop.stop()
  })

  it('visible behaviour is unchanged: every snapshot is reconciled as it arrives', () => {
    const s = setup()
    for (let i = 0; i < 10; i++) {
      s.push(office(i % 2 ? 'Read' : undefined, i))
      s.host.vsync()
    }
    expect(s.counts.reconciles).toBe(10)
    s.loop.stop()
  })
})
