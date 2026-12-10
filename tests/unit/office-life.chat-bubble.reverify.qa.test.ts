// office-life integration QA re-verify (US-004 T3 / integration E2E F1).
// Drives the real sim with every cluster occupied and runs the same overlay pipeline as
// OfficeView (labels → obstacles, headObstacles, chatKeepOut(waitingClusters), layoutBubbles)
// on every sampled frame, while clusters start and stop waiting for an approval mid-chat.
// Invariants: a shown chat bubble is always its default spot (slot 0, never lifted), never
// inside a waiting cluster's highlight; a chat whose default spot becomes blocked is skipped.
// Also measures how often chats still show a bubble when most clusters are occupied.
import { describe, expect, it } from 'vitest'
import {
  bubbleFontSize,
  bubbleRequests,
  chatKeepOut,
  headObstacles,
  layoutBubbles,
  type Box,
  type BubbleRequest
} from '../../src/renderer/engine/bubbles'
import { CLUSTERS } from '../../src/renderer/engine/layout'
import { fontSize, layoutLabels, type OverlayView } from '../../src/renderer/engine/render/overlay'
import {
  createWorld,
  reconcile,
  setSessionAttention,
  step,
  waitingClusters,
  type World
} from '../../src/renderer/engine/sim'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { STEP_S } from './simSettle'
import { graphemes } from '../../src/renderer/engine/text'

const viewOf = (scale: number, dpr: number): OverlayView => ({
  scale,
  dpr,
  left: 0,
  top: 0,
  width: 480 * scale,
  height: 272 * scale
})

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const toDevice = (v: OverlayView, b: Box): Box => {
  const x = Math.round(v.left * v.dpr + b.x * v.scale)
  const y = Math.round(v.top * v.dpr + b.y * v.scale)
  return {
    x,
    y,
    w: Math.round(v.left * v.dpr + (b.x + b.w) * v.scale) - x,
    h: Math.round(v.top * v.dpr + (b.y + b.h) * v.scale) - y
  }
}

function busyWorld(agentsPerSession: number): { world: World; ids: string[] } {
  const ids = CLUSTERS.map((c) => `s${c.index}`)
  const session = (id: string): SessionState => {
    const agents: Record<string, AgentState> = {
      main: { id: 'main', type: 'main', isMain: true, startedAt: 1 }
    }
    for (let i = 1; i < agentsPerSession; i++) {
      agents[`sub${i}`] = { id: `sub${i}`, type: 'helper', isMain: false, startedAt: 1 + i }
    }
    return { id, project: `project-${id}`, status: 'idle', agents, lastEventAt: 1 }
  }
  const state: OfficeState = {
    sessions: Object.fromEntries(ids.map((id) => [id, session(id)])),
    updatedAt: 1
  }
  const world = createWorld()
  reconcile(world, state)
  return { world, ids }
}

interface Stats {
  chats: number
  chatFrames: number
  shownFrames: number
  chatsWithBubble: number
  skippedByWaitMidChat: number
  frames: number
}

/** Runs `minutes` of sim time, sampling the overlay at 10 Hz; asserts the invariants. */
function run(
  agentsPerSession: number,
  v: OverlayView,
  minutes: number,
  toggleWaits: boolean,
  seed: number
): Stats {
  const { world, ids } = busyWorld(agentsPerSession)
  expect(world.nameplates.length).toBe(CLUSTERS.length)
  let rnd = seed
  const rand = (): number => {
    rnd = (rnd * 1103515245 + 12345) % 2147483648
    return rnd / 2147483648
  }
  const w = fontSize(v) * 0.62
  const measureLabel = (t: string): number => Array.from(t).length * w
  const measureBubble = (t: string): number => graphemes(t).length * bubbleFontSize(v) * 0.62
  const stats: Stats = {
    chats: 0,
    chatFrames: 0,
    shownFrames: 0,
    chatsWithBubble: 0,
    skippedByWaitMidChat: 0,
    frames: 0
  }
  const seen = new Set<string>()
  const withBubble = new Set<string>()
  let previous = new Map<string, number>()
  let shownBefore = new Set<string>()
  let waitsBefore = ''
  const steps = Math.round((minutes * 60) / STEP_S)
  for (let i = 0; i < steps; i++) {
    step(world, STEP_S)
    // Every ~20 s of sim time, a random set of sessions starts / stops waiting.
    if (toggleWaits && i % 1200 === 600) {
      const waits = new Map<string, string>()
      for (const id of ids) if (rand() < 0.35) waits.set(id, '0:10')
      setSessionAttention(world, new Set(), waits)
    }
    if (i % 6 !== 0) continue
    stats.frames++
    const chars = [...world.characters.values()]
    for (const c of chars) {
      const goal = c.routine.goal
      if (goal?.kind !== 'chat') continue
      const id = `${[c.key, goal.partner].sort().join('|')}@${goal.length}`
      if (!seen.has(id)) {
        seen.add(id)
        stats.chats++
      }
    }
    const requests: BubbleRequest[] = bubbleRequests(chars)
    const heads = headObstacles(chars)
    const keepOut = chatKeepOut(waitingClusters(world))
    const labels = layoutLabels(world.nameplates, world.overflow, v, measureLabel)
    const bubbles = layoutBubbles(requests, labels, v, measureBubble, previous, heads, keepOut)
    previous = new Map(bubbles.map((b) => [b.key, b.slot]))
    const zones = keepOut.map((k) => toDevice(v, k))
    const chatReqs = requests.filter((r) => r.kind === 'chat')
    if (chatReqs.length > 0) stats.chatFrames++
    const shown = new Set<string>()
    for (const b of bubbles) {
      if (b.kind !== 'chat') continue
      shown.add(b.key)
      expect(b.slot, `chat ${b.key} lifted / shifted`).toBe(0)
      // Default spot = what it gets alone in an empty room.
      const r = chatReqs.find((q) => q.key === b.key)!
      const [alone] = layoutBubbles([r], [], v, measureBubble)
      expect({ x: b.x, y: b.y, w: b.w, h: b.h }).toEqual({
        x: alone.x,
        y: alone.y,
        w: alone.w,
        h: alone.h
      })
      for (const z of zones) {
        expect(intersects(b, z), `chat ${b.key} inside waiting highlight`).toBe(false)
      }
      for (const l of labels) expect(intersects(b, l), `chat ${b.key} on a label`).toBe(false)
      const c = world.characters.get(b.key)!
      const goal = c.routine.goal
      if (goal?.kind === 'chat')
        withBubble.add(`${[c.key, goal.partner].sort().join('|')}@${goal.length}`)
    }
    if (chatReqs.length > 0 && shown.size > 0) stats.shownFrames++
    // A chat shown last frame that is not shown now while the waits changed: skipped, not lifted.
    const waitsNow = waitingClusters(world).join(',')
    if (waitsNow !== waitsBefore) {
      for (const key of shownBefore) {
        if (!shown.has(key) && chatReqs.some((r) => r.key === key)) stats.skippedByWaitMidChat++
      }
    }
    waitsBefore = waitsNow
    shownBefore = shown
  }
  stats.chatsWithBubble = withBubble.size
  return stats
}

describe('office-life re-verify (US-004 T3 / E2E F1): chats in a full office', () => {
  it('8 clusters occupied, no waits: chats keep showing bubbles (scale 2 / dpr 2, 10 min)', () => {
    const s = run(2, viewOf(2, 2), 10, false, 7)
    console.log('[qa] full office, no waits', JSON.stringify(s))
    expect(s.chats).toBeGreaterThanOrEqual(5)
    // Most chats show at least one bubble during their turns.
    expect(s.chatsWithBubble / s.chats).toBeGreaterThanOrEqual(0.6)
    expect(s.shownFrames / s.chatFrames).toBeGreaterThanOrEqual(0.4)
  })

  for (const [scale, dpr] of [
    [2, 2],
    [3, 2],
    [1, 2],
    [4, 1]
  ] as const) {
    it(`8 clusters occupied, waits toggling mid-chat: chat never lifted or in a highlight (scale ${scale} / dpr ${dpr})`, () => {
      const s = run(2, viewOf(scale, dpr), 8, true, 11 + scale * 3 + dpr)
      console.log(`[qa] full office, waits toggling ${scale}/${dpr}`, JSON.stringify(s))
      expect(s.chats).toBeGreaterThan(0)
      expect(s.shownFrames).toBeGreaterThan(0)
    })
  }
})

describe('office-life re-verify (US-004 T3 / E2E F1): the cluster above a chat fills up mid-chat', () => {
  it('a chat under a cluster that becomes occupied and waiting skips its bubble, never lifts it', () => {
    const v = viewOf(2, 2)
    const w = fontSize(v) * 0.62
    const measureLabel = (t: string): number => Array.from(t).length * w
    const measureBubble = (t: string): number => graphemes(t).length * bubbleFontSize(v) * 0.62
    const session = (id: string, agents: number): SessionState => {
      const a: Record<string, AgentState> = {
        main: { id: 'main', type: 'main', isMain: true, startedAt: 1 }
      }
      for (let i = 1; i < agents; i++) {
        a[`sub${i}`] = { id: `sub${i}`, type: 'helper', isMain: false, startedAt: 1 + i }
      }
      return { id, project: `p-${id}`, status: 'idle', agents: a, lastEventAt: 1 }
    }
    let skipped = 0
    let shownThenFilled = 0
    for (let trial = 0; trial < 12; trial++) {
      const world = createWorld()
      const few: OfficeState = {
        sessions: { a: session('a', 3), b: session('b', 3) },
        updatedAt: 1
      }
      reconcile(world, few)
      let previous = new Map<string, number>()
      const frame = (): { chat: BubbleRequest[]; shown: Map<string, { slot: number }> } => {
        const chars = [...world.characters.values()]
        const requests = bubbleRequests(chars)
        const keepOut = chatKeepOut(waitingClusters(world))
        const labels = layoutLabels(world.nameplates, world.overflow, v, measureLabel)
        const bubbles = layoutBubbles(
          requests,
          labels,
          v,
          measureBubble,
          previous,
          headObstacles(chars),
          keepOut
        )
        previous = new Map(bubbles.map((b) => [b.key, b.slot]))
        const zones = keepOut.map((k) => toDevice(v, k))
        const shown = new Map<string, { slot: number }>()
        for (const b of bubbles) {
          if (b.kind !== 'chat') continue
          expect(b.slot).toBe(0)
          for (const z of zones) expect(intersects(b, z)).toBe(false)
          for (const l of labels) expect(intersects(b, l)).toBe(false)
          shown.set(b.key, b)
        }
        return { chat: requests.filter((r) => r.kind === 'chat'), shown }
      }
      // Run until a chat bubble is shown (with only 2 clusters taken, most spots are clear).
      let speaker: string | undefined
      for (let i = 0; i < Math.round((300 + trial * 37) / STEP_S) && !speaker; i++) {
        step(world, STEP_S)
        if (i % 6 === 0 && i * STEP_S > trial * 20) {
          const f = frame()
          speaker = [...f.shown.keys()][0]
        }
      }
      if (!speaker) continue
      shownThenFilled++
      // Every cluster taken and waiting, mid-chat.
      const all: OfficeState = {
        sessions: Object.fromEntries(
          CLUSTERS.map((c) => [`s${c.index}`, session(`s${c.index}`, 1)]).concat([
            ['a', few.sessions.a],
            ['b', few.sessions.b]
          ])
        ),
        updatedAt: 2
      }
      reconcile(world, all)
      setSessionAttention(
        world,
        new Set(),
        new Map(Object.keys(all.sessions).map((id) => [id, '0:10']))
      )
      // Watch that chat for its remaining turns.
      for (let i = 0; i < Math.round(30 / STEP_S); i++) {
        step(world, STEP_S)
        if (i % 6 !== 0) continue
        const f = frame()
        if (f.chat.some((r) => r.key === speaker) && !f.shown.has(speaker)) skipped++
      }
    }
    console.log(
      '[qa] fill-up mid-chat',
      JSON.stringify({ shownThenFilled, skippedFrames: skipped })
    )
    expect(shownThenFilled).toBeGreaterThan(0)
    // The scenario really happened: a chatting speaker lost its bubble (skipped, not lifted).
    expect(skipped).toBeGreaterThan(0)
  })
})
