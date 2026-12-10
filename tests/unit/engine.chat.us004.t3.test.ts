// office-life US-004 T3 (integration E2E F1, user decision 2026-12-09).
// Chat bubbles are decorative: they take only their default slot (centred, straight above the
// speaker; never lifted on a leader, never shifted) and are skipped when that slot is blocked.
// The floor highlight of a waiting cluster (`clusterTintRect`) is a hard obstacle for chat
// bubbles only. Real tool / approval bubble placement is byte-identical.
import { describe, expect, it } from 'vitest'
import {
  bubbleFontSize,
  bubbleSignature,
  chatKeepOut,
  layoutBubbles,
  withoutText,
  type Box,
  type BubbleRequest,
  type HeadObstacle
} from '../../src/renderer/engine/bubbles'
import { CLUSTERS, TILE } from '../../src/renderer/engine/layout'
import { clusterTintRect } from '../../src/renderer/engine/cues'
import { CHAT_SPOTS, chatSpotClear } from '../../src/renderer/engine/routines'
import {
  drawBubbles,
  fontSize,
  layoutLabels,
  nameplateTick,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { createWorld, reconcile, step } from '../../src/renderer/engine/sim'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { STEP_S } from './simSettle'
import { graphemes } from '../../src/renderer/engine/text'

const view = (scale: number, dpr: number): OverlayView => ({
  scale,
  dpr,
  left: 0,
  top: 0,
  width: Math.round((480 * scale) / dpr) * dpr,
  height: Math.round((272 * scale) / dpr) * dpr
})
const measureFor =
  (v: OverlayView) =>
  (text: string): number =>
    graphemes(text).length * bubbleFontSize(v) * 0.62

function req(key: string, x: number, y: number, extra: Partial<BubbleRequest> = {}): BubbleRequest {
  return {
    key,
    kind: 'tool',
    text: 'Edit main.ts',
    x,
    y,
    pose: 'standDown',
    isMain: false,
    ...extra
  }
}
const chatReq = (key: string, x: number, y: number, text = '♪'): BubbleRequest =>
  req(key, x, y, { kind: 'chat', text, pose: 'standSide' })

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

/** The chat bubble's default spot: what it gets alone in an empty room. */
function defaultSpot(v: OverlayView, r: BubbleRequest): Box {
  const [b] = layoutBubbles([r], [], v, measureFor(v))
  return { x: b.x, y: b.y, w: b.w, h: b.h }
}

describe('US-004 T3: chat bubbles take their default slot only', () => {
  it('alone, a chat bubble is slot 0: centred over the speaker, its tail straight down to the head', () => {
    for (const v of [view(1, 1), view(2, 2), view(3, 2)]) {
      const [b] = layoutBubbles([chatReq('c', 160, 120)], [], v, measureFor(v))
      expect(b.slot).toBe(0)
      expect(b.tail).toBeGreaterThan(0)
      // No leader: the tail ends at the head, no stem above it.
      expect(b.tipY - (b.y + b.h)).toBe(b.tail)
      expect(Math.abs(b.x + b.w / 2 - b.tipX)).toBeLessThanOrEqual(1)
    }
  })

  it('a blocked default slot skips the chat although a lifted slot is free; a tool bubble lifts there', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const spot = defaultSpot(v, chatReq('c', 160, 120))
    // A nameplate-like obstacle covering just the default slot.
    const plate: Box = { x: spot.x - 4, y: spot.y + 2, w: spot.w + 8, h: spot.h - 4 }
    expect(layoutBubbles([chatReq('c', 160, 120)], [plate], v, m)).toEqual([])
    const tool = layoutBubbles([req('t', 160, 120, { pose: 'standSide' })], [plate], v, m)
    expect(tool).toHaveLength(1)
    expect(tool[0].slot).toBeGreaterThan(0)
  })

  it('a previous lifted slot is ignored: the chat is back in slot 0 or skipped', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    for (let prev = 1; prev < 9; prev++) {
      const out = layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map([['c', prev]]))
      expect(out.map((b) => b.slot)).toEqual([0])
    }
  })

  it('a chat bubble whose default slot covers an approval cue is skipped (no lifted fallback)', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const heads: HeadObstacle[] = [{ key: 'w', x: 160, y: 104, w: 6, h: 6, cue: true }]
    expect(layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), heads)).toEqual([])
  })
})

describe('US-004 T3: waiting cluster highlights are hard obstacles for chat bubbles only', () => {
  it('chatKeepOut is the tint rect of every waiting cluster (unknown clusters ignored)', () => {
    expect(chatKeepOut([])).toEqual([])
    expect(chatKeepOut([0, 3, 999])).toEqual([clusterTintRect(0), clusterTintRect(3)])
  })

  it('a chat whose default slot touches the highlight is skipped; just outside it is shown', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const spot = defaultSpot(v, chatReq('c', 160, 120))
    // World px area overlapping the bottom row of the chat's default spot.
    const inside: Box = { x: 150, y: (spot.y + spot.h - 2) / v.scale, w: 40, h: 4 }
    expect(layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), [], [inside])).toEqual([])
    const above: Box = { x: 150, y: spot.y / v.scale - 10, w: 40, h: 8 }
    expect(
      layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), [], [above]).map((b) => b.slot)
    ).toEqual([0])
  })

  it('a tool / approval bubble ignores the highlight (identical layout with or without it)', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const reals = [
      req('t', 160, 120),
      req('a', 200, 120, { kind: 'approval', text: '? approve Edit' })
    ]
    const keepOut: Box[] = [{ x: 0, y: 0, w: 480, h: 272 }]
    expect(layoutBubbles(reals, [], v, m, new Map(), [], keepOut).map(withoutText)).toEqual(
      layoutBubbles(reals, [], v, m).map(withoutText)
    )
  })

  it('every chat spot × every waiting cluster: a shown chat bubble never intersects that highlight', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    let skipped = 0
    let shown = 0
    CLUSTERS.forEach((_, cluster) => {
      const keepOut = chatKeepOut([cluster])
      const zone = toDevice(v, keepOut[0])
      for (const pair of CHAT_SPOTS) {
        for (const tile of pair) {
          const out = layoutBubbles(
            [chatReq('c', tile.x * TILE, tile.y * TILE)],
            [],
            v,
            m,
            new Map(),
            [],
            keepOut
          )
          if (out.length === 0) skipped++
          for (const b of out) {
            shown++
            expect(b.slot).toBe(0)
            expect(intersects(b, zone)).toBe(false)
          }
        }
      }
    })
    // With the default slot only, no chat spot reaches a highlight (F1 came from lifted slots);
    // the keep-out is the guarantee should spots or clusters move.
    expect(shown + skipped).toBe(CLUSTERS.length * CHAT_SPOTS.length * 2)
    expect(shown).toBeGreaterThan(0)
  })

  it('the bubble signature changes when the highlight changes, and is unchanged without one', () => {
    const r = [chatReq('c', 160, 120)]
    expect(bubbleSignature(r, [], [])).toBe(bubbleSignature(r))
    const a = bubbleSignature(r, [], chatKeepOut([0]))
    expect(a).not.toBe(bubbleSignature(r))
    expect(a).not.toBe(bubbleSignature(r, [], chatKeepOut([1])))
  })

  it('drawBubbles passes the highlight on: the chat inside it is not drawn', () => {
    const ctx = {
      canvas: { width: 960, height: 544 },
      font: '',
      fillStyle: '',
      textBaseline: 'alphabetic',
      clearRect: () => undefined,
      fillRect: () => undefined,
      fillText: () => undefined,
      measureText: (t: string) => ({ width: graphemes(t).length * 12 })
    } as unknown as OverlayContext
    const r = [chatReq('c', 160, 120)]
    expect(drawBubbles(ctx, r, [], view(2, 2)).map((b) => b.kind)).toEqual(['chat'])
    const all: Box[] = [{ x: 0, y: 0, w: 480, h: 272 }]
    expect(drawBubbles(ctx, r, [], view(2, 2), undefined, new Map(), [], all)).toEqual([])
  })

  it('300 random scenes: real bubbles byte-identical with or without chats and highlights; chats slot 0, never in a highlight, never on a real bubble / cue / obstacle', () => {
    let seed = 11
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
    let chatsShown = 0
    for (let trial = 0; trial < 300; trial++) {
      const v = [view(1, 1), view(2, 2), view(3, 2)][trial % 3]
      const m = measureFor(v)
      const reals: BubbleRequest[] = []
      const chats: BubbleRequest[] = []
      const heads: HeadObstacle[] = []
      const n = 1 + Math.floor(rnd() * 8)
      for (let i = 0; i < n; i++) {
        const x = Math.floor(rnd() * 440)
        const y = 20 + Math.floor(rnd() * 220)
        const kind = rnd()
        if (kind < 0.4) chats.push(chatReq(`c${i}`, x, y))
        else
          reals.push(
            req(`r${i}`, x, y, kind < 0.6 ? { kind: 'approval', text: '? approve Bash' } : {})
          )
        if (rnd() < 0.3) heads.push({ key: `h${i}`, x, y: y - 10, w: 13, h: 22, cue: true })
      }
      const keepOut = chatKeepOut(CLUSTERS.map((_, i) => i).filter(() => rnd() < 0.25))
      const obstacles: Box[] = [{ x: 0, y: 0, w: 40 * v.scale, h: 20 * v.scale }]
      const previous = new Map(
        [...chats, ...reals].map((r) => [r.key, Math.floor(rnd() * 9)] as const)
      )
      const without = layoutBubbles(reals, obstacles, v, m, previous, heads)
      const all = layoutBubbles([...chats, ...reals], obstacles, v, m, previous, heads, keepOut)
      const real = all.filter((b) => b.kind !== 'chat')
      expect(real.map(withoutText)).toEqual(without.map(withoutText))
      const zones = keepOut.map((b) => toDevice(v, b))
      const cues = heads.map((h) => toDevice(v, h))
      for (const c of all.filter((b) => b.kind === 'chat')) {
        chatsShown++
        expect(c.slot).toBe(0)
        const request = chats.find((r) => r.key === c.key)!
        expect({ x: c.x, y: c.y, w: c.w, h: c.h }).toEqual(defaultSpot(v, request))
        for (const z of zones) expect(intersects(c, z)).toBe(false)
        for (const r of real) expect(intersects(c, r)).toBe(false)
        for (const h of cues) expect(intersects(c, h)).toBe(false)
        for (const o of obstacles) expect(intersects(c, o)).toBe(false)
      }
    }
    expect(chatsShown).toBeGreaterThan(50)
  })
})

describe('US-004 T3: chat spots whose bubbles a shown label would block are not offered', () => {
  const plates = CLUSTERS.map((c) => ({
    cluster: c.index,
    sessionId: `s${c.index}`,
    text: 'W'.repeat(64),
    x: c.nameplatePx.x,
    y: c.nameplatePx.y,
    wait: '12m stale?'
  }))

  it('without labels every chat spot is clear; with all of them some still are', () => {
    expect(CHAT_SPOTS.every((spot) => chatSpotClear(spot, [], false))).toBe(true)
    const clear = CHAT_SPOTS.filter((spot) => chatSpotClear(spot, plates, true))
    expect(clear.length).toBeGreaterThanOrEqual(6)
    expect(clear.length).toBeLessThan(CHAT_SPOTS.length)
    // One label blocks only the spots near it.
    const one = CHAT_SPOTS.filter((spot) => !chatSpotClear(spot, [plates[0]], false))
    expect(one.length).toBeGreaterThan(0)
    expect(one.length).toBeLessThan(CHAT_SPOTS.length - clear.length + 1)
  })

  it('on a clear spot the default chat slot is free of the largest labels at every scale / dpr', () => {
    for (const [scale, dpr] of [
      [1, 1],
      [1, 1.5],
      [1, 2],
      [2, 1],
      [2, 2],
      [3, 2],
      [4, 2],
      [6, 2]
    ]) {
      const v: OverlayView = {
        scale,
        left: 0,
        top: 0,
        dpr,
        width: 480 * scale,
        height: 272 * scale
      }
      const w = fontSize(v) * 0.62
      const labels = layoutLabels(plates, 999, v, (t) => Array.from(t).length * w)
      const obstacles: Box[] = labels.flatMap((l) =>
        l.kind === 'nameplate' ? [l, nameplateTick(l)] : [l]
      )
      for (const spot of CHAT_SPOTS.filter((sp) => chatSpotClear(sp, plates, true))) {
        for (const t of spot) {
          const out = layoutBubbles(
            [chatReq('c', t.x * TILE, t.y * TILE)],
            obstacles,
            v,
            measureFor(v)
          )
          expect(
            out.map((b) => b.slot),
            `${t.x},${t.y} at ${scale}/${dpr}`
          ).toEqual([0])
        }
      }
    }
  })

  it('sim: with most clusters taken, every chat starts on a spot clear of the shown labels', () => {
    const agent = (id: string): AgentState => ({ id, type: 'main', isMain: true, startedAt: 1 })
    const session = (id: string): SessionState => ({
      id,
      project: id,
      status: 'idle',
      agents: { main: agent('main') },
      lastEventAt: 1
    })
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const state: OfficeState = {
      sessions: Object.fromEntries(ids.map((id) => [id, session(id)])),
      updatedAt: 1
    }
    const world = createWorld()
    reconcile(world, state)
    let chats = 0
    const seen = new Set<string>()
    for (let i = 0; i < Math.round(1200 / STEP_S); i++) {
      step(world, STEP_S)
      for (const c of world.characters.values()) {
        const goal = c.routine.goal
        if (goal?.kind !== 'chat' || seen.has(`${c.key}@${goal.length}`)) continue
        seen.add(`${c.key}@${goal.length}`)
        chats++
        const pair = [goal.tile, goal.other].sort((p, q) => p.x - q.x) as [
          (typeof goal)['tile'],
          (typeof goal)['tile']
        ]
        expect(chatSpotClear(pair, world.nameplates, world.overflow > 0)).toBe(true)
      }
    }
    expect(world.nameplates.length).toBe(ids.length)
    expect(chats).toBeGreaterThan(0)
  })
})
