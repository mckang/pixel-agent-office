// glanceability US-005: hit test (pointer → world at every integer scale / DPR / letterbox,
// top-most y-sorted sprite box), selection outline, selection store, event feed + recent tools,
// detail panel model formatting, keyboard character list, shared attention clock.
import { describe, expect, it, vi } from 'vitest'
import { QUIET_MS, STALE_WAIT_MS } from '../../src/shared/attention'
import type { AgentState, IngestEvent, OfficeState, SessionState } from '../../src/shared/types'
import { CHARACTER_HEIGHT, CHARACTER_WIDTH } from '../../src/renderer/engine/characters'
import { characterBox, hitTest } from '../../src/renderer/engine/hit'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { SELECTION } from '../../src/renderer/engine/palette'
import { createBuffer, outlineBuffer, setPixel } from '../../src/renderer/engine/room'
import { createWorld, reconcile, type Character } from '../../src/renderer/engine/sim'
import { cssToWorld, fitViewport } from '../../src/renderer/engine/viewport'
import { characterTargets } from '../../src/renderer/ui/characterTargets'
import { createClock } from '../../src/renderer/ui/clock'
import {
  DETAIL_TEXT_MAX,
  detailModel,
  endedModel,
  formatExactAge,
  HIDDEN_TARGET
} from '../../src/renderer/ui/detailModel'
import { createEventFeed } from '../../src/renderer/ui/eventFeed'
import { createRecentTools, RECENT_TOOLS_MAX } from '../../src/renderer/ui/recentTools'
import { createSelectionStore, outlinedKeys } from '../../src/renderer/ui/selection'
import { settle } from './simSettle'

const T0 = 1_764_806_400_000

function agent(id: string, extra: Partial<AgentState> = {}): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'Explore',
    isMain: id === 'main',
    startedAt: T0,
    ...extra
  }
}

function session(id: string, extra: Partial<SessionState> = {}, subagents = 0): SessionState {
  const agents: Record<string, AgentState> = { main: agent('main') }
  for (let i = 1; i <= subagents; i++) agents[`sub-${i}`] = agent(`sub-${i}`, { startedAt: T0 + i })
  return {
    id,
    project: `proj-${id}`,
    status: 'working',
    agents,
    lastEventAt: T0,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

function seatedWorld(state: OfficeState): ReturnType<typeof createWorld> {
  const world = createWorld()
  reconcile(world, state)
  settle(world)
  return world
}

// ---------------------------------------------------------------------------------------------

describe('cssToWorld', () => {
  const sizes: [number, number][] = [
    [496, 292],
    [1000, 640],
    [1101, 700],
    [1440, 900]
  ]
  for (const dpr of [1, 1.5, 2, 3]) {
    for (const [w, h] of sizes) {
      it(`maps CSS points onto world pixels at ${w}×${h} DPR ${dpr}`, () => {
        const fit = fitViewport(w, h, dpr)
        const placement = { scale: fit.scale, left: fit.left, top: fit.top, dpr }
        const cssPerWorld = fit.scale / dpr
        for (const [wx, wy] of [
          [0, 0],
          [17, 33],
          [WORLD_WIDTH - 1, WORLD_HEIGHT - 1],
          [240, 136]
        ]) {
          // The centre of the world pixel on screen.
          const cx = fit.left + (wx + 0.5) * cssPerWorld
          const cy = fit.top + (wy + 0.5) * cssPerWorld
          expect(cssToWorld(placement, cx, cy)).toEqual({ x: wx, y: wy })
        }
        // Letterbox and beyond the world: nothing.
        expect(cssToWorld(placement, fit.left - 0.5, fit.top + 10)).toBeUndefined()
        expect(cssToWorld(placement, fit.left + 10, fit.top - 0.5)).toBeUndefined()
        expect(cssToWorld(placement, fit.left + fit.cssWidth + 0.5, fit.top + 1)).toBeUndefined()
        expect(cssToWorld(placement, fit.left + 1, fit.top + fit.cssHeight + 0.5)).toBeUndefined()
      })
    }
  }

  it('survives junk input', () => {
    expect(cssToWorld({ scale: 0, left: 0, top: 0, dpr: Number.NaN }, 5, 5)).toEqual({ x: 5, y: 5 })
    expect(cssToWorld({ scale: 2, left: 0, top: 0, dpr: 1 }, Number.NaN, 5)).toBeUndefined()
  })
})

describe('hitTest', () => {
  const state = office(session('a', {}, 2), session('b'))
  const world = seatedWorld(state)
  const chars = [...world.characters.values()]

  it('picks the character whose sprite box (incl. the head) contains the point', () => {
    for (const c of chars) {
      const box = characterBox(c)
      expect(box.w).toBe(CHARACTER_WIDTH)
      expect(box.h).toBe(CHARACTER_HEIGHT)
      // Head row near the top, the middle and the last row / column of the box.
      for (const [dx, dy] of [
        [8, 5],
        [8, 12],
        [0, 0],
        [15, 23]
      ]) {
        const hit = hitTest(world, box.x + dx, box.y + dy)
        expect(hit === c.key || overlapsFront(chars, c, box.x + dx, box.y + dy)).toBe(true)
      }
      expect(hitTest(world, box.x + 8, box.y + 6)).toBe(c.key)
    }
  })

  it('returns undefined on empty floor and outside the world', () => {
    expect(hitTest(world, 2, WORLD_HEIGHT - 2)).toBeUndefined()
    expect(hitTest(world, -1, -1)).toBeUndefined()
    expect(hitTest(world, Number.NaN, 4)).toBeUndefined()
  })

  it('takes the top-most (front, y-sorted) character where two overlap', () => {
    const back = { ...chars[0]!, key: 'back', sortY: 100, x: 50, y: 80, pose: 'standDown' as const }
    const front = {
      ...chars[0]!,
      key: 'front',
      sortY: 110,
      x: 54,
      y: 90,
      pose: 'standDown' as const
    }
    const fake = {
      characters: new Map<string, Character>([
        ['back', back],
        ['front', front]
      ])
    }
    const overlap = characterBox(front)
    expect(hitTest(fake, overlap.x + 2, overlap.y + 2)).toBe('front')
    // Only the back one is under this point.
    const b = characterBox(back)
    expect(hitTest(fake, b.x + 1, b.y + 1)).toBe('back')
    // Same sortY: the right-hand one is drawn later.
    const right = { ...front, key: 'right', sortY: 100, x: 52, y: 80 }
    const fake2 = {
      characters: new Map<string, Character>([
        ['back', back],
        ['right', right]
      ])
    }
    expect(hitTest(fake2, 60, characterBox(right).y + 4)).toBe('right')
  })

  it('ignores characters walking out of the door', () => {
    const c = chars[0]!
    const box = characterBox(c)
    const leaving = { characters: new Map([[c.key, { ...c, present: false }]]) }
    expect(hitTest(leaving, box.x + 8, box.y + 8)).toBeUndefined()
  })

  it('end to end: a click at the centre of each character selects it at every scale and DPR', () => {
    for (const dpr of [1, 2]) {
      for (const [w, h] of [
        [496, 292],
        [1000, 640],
        [1600, 1000]
      ] as const) {
        const fit = fitViewport(w, h, dpr)
        const placement = { scale: fit.scale, left: fit.left, top: fit.top, dpr }
        for (const c of chars) {
          const box = characterBox(c)
          const cx = fit.left + (box.x + 8.5) * (fit.scale / dpr)
          const cy = fit.top + (box.y + 6.5) * (fit.scale / dpr)
          const at = cssToWorld(placement, cx, cy)!
          expect(hitTest(world, at.x, at.y)).toBe(c.key)
        }
      }
    }
  })
})

function overlapsFront(chars: Character[], c: Character, x: number, y: number): boolean {
  return chars.some((o) => {
    if (o === c) return false
    const b = characterBox(o)
    const inside = x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
    return inside && (o.sortY > c.sortY || (o.sortY === c.sortY && o.x > c.x))
  })
}

describe('outlineBuffer', () => {
  it('rings the opaque pixels (4-neighbourhood) without covering them', () => {
    const src = createBuffer(3, 3)
    setPixel(src, 1, 1, '#123456')
    const out = outlineBuffer(src, SELECTION)
    expect([out.width, out.height]).toEqual([5, 5])
    const alpha = (x: number, y: number): number => out.data[(y * out.width + x) * 4 + 3]!
    // The source pixel (1,1) is at (2,2) in the outline: transparent.
    expect(alpha(2, 2)).toBe(0)
    for (const [x, y] of [
      [1, 2],
      [3, 2],
      [2, 1],
      [2, 3]
    ]) {
      expect(alpha(x!, y!)).toBe(255)
      expect([...out.data.slice((y! * 5 + x!) * 4, (y! * 5 + x!) * 4 + 3)]).toEqual([255, 255, 255])
    }
    // Diagonals stay empty.
    expect(alpha(1, 1)).toBe(0)
    expect(alpha(3, 3)).toBe(0)
  })

  it('reaches the extra border for pixels on the source edge', () => {
    const src = createBuffer(2, 1)
    setPixel(src, 0, 0, '#000000')
    const out = outlineBuffer(src, SELECTION)
    expect(out.data[(1 * out.width + 0) * 4 + 3]).toBe(255)
  })
})

describe('selection store', () => {
  it('selects, clears, ignores no-op changes and invalid values', () => {
    const store = createSelectionStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.select({ sessionId: 's', agentId: 'main' })
    expect(store.get().selected).toEqual({ sessionId: 's', agentId: 'main' })
    store.select({ sessionId: 's', agentId: 'main' })
    expect(listener).toHaveBeenCalledTimes(1)
    store.select({ sessionId: '', agentId: 'main' })
    expect(store.get().selected).toBeNull()
    store.clear()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('selectSession picks the lead (main) character (US-003 ui:select)', () => {
    const store = createSelectionStore()
    store.selectSession('abc')
    expect(store.get().selected).toEqual({ sessionId: 'abc', agentId: 'main' })
  })

  it('keeps keyboard focus apart from the selection; both are outlined', () => {
    const store = createSelectionStore()
    store.focus({ sessionId: 'a', agentId: 'main' })
    store.select({ sessionId: 'b', agentId: 'sub' })
    expect(outlinedKeys(store.get())).toEqual(new Set(['a/main', 'b/sub']))
    store.focus(null)
    store.clear()
    expect(outlinedKeys(store.get()).size).toBe(0)
  })

  it('unsubscribes', () => {
    const store = createSelectionStore()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    off()
    store.selectSession('x')
    expect(listener).not.toHaveBeenCalled()
  })
})

function event(kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent {
  return {
    kind,
    name: kind,
    sessionId: 's',
    project: 'p',
    receivedAt: T0,
    ...extra
  }
}

describe('event feed', () => {
  it('subscribes to the source once, replays the buffer on request and fans out live events', () => {
    let push: (e: IngestEvent) => void = () => undefined
    const source = vi.fn((cb: (e: IngestEvent) => void) => {
      push = cb
      return () => undefined
    })
    const feed = createEventFeed(source, 3)
    const first: string[] = []
    feed.subscribe((e) => first.push(e.name))
    for (const n of ['a', 'b', 'c', 'd']) push(event('Stop', { name: n }))
    const late: string[] = []
    const plain: string[] = []
    feed.subscribe((e) => late.push(e.name), { replay: true })
    feed.subscribe((e) => plain.push(e.name))
    push(event('Stop', { name: 'e' }))
    expect(source).toHaveBeenCalledTimes(1)
    expect(first).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(late).toEqual(['b', 'c', 'd', 'e'])
    expect(plain).toEqual(['e'])
  })

  it('a throwing listener does not stop the others', () => {
    let push: (e: IngestEvent) => void = () => undefined
    const feed = createEventFeed((cb) => {
      push = cb
      return () => undefined
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const got: string[] = []
    feed.subscribe(() => {
      throw new Error('boom')
    })
    feed.subscribe((e) => got.push(e.name))
    push(event('Stop'))
    expect(got).toEqual(['Stop'])
    error.mockRestore()
  })
})

describe('recent tools', () => {
  it('records PreToolUse per agent, newest first, at most 16, deduplicated by toolUseId', () => {
    const store = createRecentTools()
    for (let i = 0; i < 20; i++) {
      store.add(
        event('PreToolUse', {
          tool: 'Read',
          target: `f${i}.ts`,
          toolUseId: `t${i}`,
          receivedAt: T0 + i
        })
      )
    }
    store.add(event('PreToolUse', { tool: 'Read', toolUseId: 't19', receivedAt: T0 + 50 }))
    store.add(event('PostToolUse', { tool: 'Bash', receivedAt: T0 + 60 }))
    store.add(event('PreToolUse', { tool: 'Grep', agentId: 'sub-1', receivedAt: T0 + 70 }))
    const main = store.get('s', 'main')
    expect(main).toHaveLength(RECENT_TOOLS_MAX)
    expect(main[0]).toEqual({ tool: 'Read', target: 'f19.ts', toolUseId: 't19', at: T0 + 19 })
    expect(main.at(-1)!.target).toBe('f4.ts')
    expect(store.get('s', 'sub-1').map((t) => t.tool)).toEqual(['Grep'])
    expect(store.get('nope', 'main')).toEqual([])
  })

  it('orders out-of-order deliveries by receivedAt and notifies subscribers', () => {
    const store = createRecentTools()
    const listener = vi.fn()
    store.subscribe(listener)
    store.add(event('PreToolUse', { tool: 'B', receivedAt: T0 + 2 }))
    store.add(event('PreToolUse', { tool: 'A', receivedAt: T0 + 1 }))
    expect(store.get('s', 'main').map((t) => t.tool)).toEqual(['B', 'A'])
    expect(listener).toHaveBeenCalledTimes(2)
    expect(store.version()).toBe(2)
  })

  it('forgets the least recently active agent beyond the cap', () => {
    const store = createRecentTools(16, 2)
    store.add(event('PreToolUse', { tool: 'X', sessionId: 'a' }))
    store.add(event('PreToolUse', { tool: 'X', sessionId: 'b' }))
    store.add(event('PreToolUse', { tool: 'X', sessionId: 'a' }))
    store.add(event('PreToolUse', { tool: 'X', sessionId: 'c' }))
    expect(store.get('b', 'main')).toEqual([])
    expect(store.get('a', 'main')).toHaveLength(2)
  })
})

describe('formatExactAge', () => {
  it.each([
    [0, '0:00'],
    [999, '0:00'],
    [42_000, '0:42'],
    [12 * 60_000 + 5_000, '12:05'],
    [3_600_000 + 5 * 60_000 + 9_000, '1:05:09'],
    [-5, '0:00'],
    [Number.NaN, '0:00']
  ])('%s ms → %s', (ms, text) => {
    expect(formatExactAge(ms)).toBe(text)
  })
})

describe('detailModel', () => {
  const sel = { sessionId: 'a', agentId: 'main' }

  it('shows project, agent type, current tool + target, durations, approval and quiet state', () => {
    const s = session('a', {
      agents: {
        main: agent('main', {
          activities: [
            { tool: 'Read', target: 'a.ts', toolUseId: '1', since: T0 + 1_000 },
            { tool: 'Bash', target: 'npm test', toolUseId: '2', since: T0 + 2_000 }
          ]
        })
      },
      lastEventAt: T0 + 2_000
    })
    const m = detailModel(office(s), sel, T0 + 14_000, [
      { tool: 'Bash', target: 'npm test', at: T0 + 2_000 },
      { tool: 'Read', target: 'a.ts', at: T0 + 1_000 }
    ])!
    expect(m.project).toBe('proj-a')
    expect(m.agentType).toBe('main agent')
    expect(m.status).toBe('running')
    expect(m.current).toBe('Bash · npm test +1')
    expect(m.currentFor).toBe('0:12')
    expect(m.running).toBe('0:14')
    expect(m.approval).toBe('none')
    expect(m.quiet).toBe('active')
    expect(m.recent.map((r) => `${r.text} ${r.ago}`)).toEqual([
      'Bash · npm test 12s ago',
      'Read · a.ts 13s ago'
    ])
  })

  it('subagent type; done; idle', () => {
    const s = session('a', {}, 1)
    expect(detailModel(office(s), { sessionId: 'a', agentId: 'sub-1' }, T0, [])!.agentType).toBe(
      'subagent · Explore'
    )
    expect(detailModel(office(s), sel, T0, [])!.status).toBe('idle')
    expect(detailModel(office(s), sel, T0, [])!.current).toBe('—')
    s.agents['sub-1']!.done = T0 + 3_000
    const done = detailModel(office(s), { sessionId: 'a', agentId: 'sub-1' }, T0 + 60_000, [])!
    expect(done.status).toBe('done')
    expect(done.running).toBe('0:02')
  })

  it('approval: exact age for the blocked agent, `stale?` from 10 min, session-level for others', () => {
    const s = session(
      'a',
      {
        waiting: 'approval',
        waitingSince: T0,
        approval: { agentIds: ['main'], tools: [] },
        lastEventAt: T0
      },
      1
    )
    const m = detailModel(office(s), sel, T0 + 42_000, [])!
    expect(m.approval).toBe('needs approval · 0:42')
    expect(m.blocked).toBe(true)
    const stale = detailModel(office(s), sel, T0 + STALE_WAIT_MS + 5_000, [])!
    expect(stale.approval).toBe('needs approval · 10:05 · stale?')
    // A waiting session is never quiet.
    expect(stale.quiet).toBe('active')
    const other = detailModel(office(s), { sessionId: 'a', agentId: 'sub-1' }, T0 + 42_000, [])!
    expect(other.approval).toBe('session waiting · 0:42')
    expect(other.blocked).toBe(false)
    expect(
      detailModel(
        office({ ...s, waiting: 'input', approval: undefined, waitingSince: undefined }),
        sel,
        T0,
        []
      )!.approval
    ).toBe('waiting for input')
  })

  it('quiet state: `quiet 23m`', () => {
    const s = session('a', { lastEventAt: T0 })
    expect(detailModel(office(s), sel, T0 + QUIET_MS - 1, [])!.quiet).toBe('active')
    expect(detailModel(office(s), sel, T0 + 23 * 60_000, [])!.quiet).toBe('quiet 23m')
  })

  it('hideTargets replaces every target with `hidden`', () => {
    const s = session('a', {
      agents: {
        main: agent('main', { activities: [{ tool: 'Read', target: 'secret.ts', since: T0 }] })
      }
    })
    const m = detailModel(office(s), sel, T0, [{ tool: 'Read', target: 'secret.ts', at: T0 }], {
      hideTargets: true
    })!
    expect(m.current).toBe(`Read · ${HIDDEN_TARGET}`)
    expect(m.recent[0]!.text).toBe(`Read · ${HIDDEN_TARGET}`)
    expect(JSON.stringify(m)).not.toContain('secret')
  })

  it('sanitizes text again (controls, bidi, length) and keeps it as plain strings', () => {
    const s = session('a', {
      project: 'evil‮<b>x</b>\u0007',
      agents: {
        main: agent('main', {
          activities: [{ tool: 'Bash​', target: `${'y'.repeat(300)}\nrm`, since: T0 }]
        })
      }
    })
    const m = detailModel(office(s), sel, T0, [])!
    expect(m.project).toBe('evil<b>x</b>')
    expect(m.current.startsWith('Bash · ')).toBe(true)
    expect(Array.from(m.current.slice('Bash · '.length)).length).toBeLessThanOrEqual(
      DETAIL_TEXT_MAX
    )
  })

  it('undefined when the agent or session is gone (or a prototype key); ended keeps the facts', () => {
    const s = session('a')
    expect(detailModel(office(s), { sessionId: 'b', agentId: 'main' }, T0, [])).toBeUndefined()
    expect(detailModel(office(s), { sessionId: 'a', agentId: 'sub-9' }, T0, [])).toBeUndefined()
    expect(
      detailModel(office(s), { sessionId: '__proto__', agentId: 'main' }, T0, [])
    ).toBeUndefined()
    expect(detailModel(office(s), { sessionId: 'a', agentId: 'toString' }, T0, [])).toBeUndefined()
    const before = detailModel(
      office({
        ...s,
        waiting: 'approval',
        waitingSince: T0,
        approval: { agentIds: ['main'], tools: [] },
        agents: { main: agent('main', { activities: [{ tool: 'Read', since: T0 }] }) }
      }),
      sel,
      T0 + 1_000,
      []
    )!
    const ended = endedModel(before)
    expect(ended.status).toBe('ended')
    expect(ended.project).toBe('proj-a')
    expect(ended.current).toBe('—')
    expect(ended.approval).toBe('none')
    expect(ended).not.toHaveProperty('currentFor')
  })
})

describe('characterTargets', () => {
  it('lists present characters by cluster, main first, with accessible names', () => {
    const state = office(session('a', {}, 2), session('b', { project: '' }))
    const world = seatedWorld(state)
    const list = characterTargets(world.characters.values(), state)
    expect(list).toHaveLength(4)
    const a = list.filter((t) => t.sessionId === 'a')
    expect(a[0]!.label).toBe('main agent, proj-a')
    expect(a.slice(1).map((t) => t.label)).toEqual([
      'Explore subagent, proj-a',
      'Explore subagent, proj-a'
    ])
    expect(list.find((t) => t.sessionId === 'b')!.label).toBe('main agent, session')
    // Clusters ascending.
    const clusters = list.map((t) => world.characters.get(t.key)!.cluster)
    expect([...clusters].sort((x, y) => x - y)).toEqual(clusters)
    const leaving = [...world.characters.values()].map((c) => ({
      ...c,
      present: c.sessionId !== 'b'
    }))
    expect(characterTargets(leaving, state).some((t) => t.sessionId === 'b')).toBe(false)
  })
})

describe('attention clock', () => {
  it('adds the offset and notifies only on change', () => {
    const clock = createClock(() => 1_000)
    const listener = vi.fn()
    clock.subscribe(listener)
    clock.setOffset(500)
    clock.setOffset(500)
    clock.setOffset(Number.NaN)
    expect(clock.now()).toBe(1_500)
    expect(clock.offset()).toBe(500)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
