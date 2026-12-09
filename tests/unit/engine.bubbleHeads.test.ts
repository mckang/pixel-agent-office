// glanceability US-008: bubbles avoid other characters' heads and waiting characters' `!`
// markers (soft obstacles, m21 / US-001 QA F2), approval bubbles are never dropped; the
// `hideTargets` preference shows the tool name only. Office-renderer bubble invariants (no
// overlap between placed tool bubbles, inside the canvas, nothing under the ≡ toggle) are
// re-checked on a crowded office at every scale × DPR, including the compact window sizes.
import { describe, expect, it } from 'vitest'
import { MAIN_AGENT_ID, type AgentState, type SessionState } from '../../src/shared/types'
import {
  bubbleFontSize,
  bubbleRequests,
  bubbleSignature,
  bubbleText,
  headObstacles,
  layoutBubbles,
  shownBubbleText,
  type Box,
  type Bubble,
  type BubbleRequest,
  type HeadObstacle
} from '../../src/renderer/engine/bubbles'
import { CHARACTER_WIDTH, POSE_OFFSET } from '../../src/renderer/engine/characters'
import { MARKER_BUBBLE_LIFT, markerPosition, sessionCues } from '../../src/renderer/engine/cues'
import {
  domObstacle,
  fontSize,
  layoutLabels,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import {
  createWorld,
  isWalking,
  reconcile,
  setSessionAttention,
  step,
  type World
} from '../../src/renderer/engine/sim'
import { MARKER_HEIGHT, MARKER_WIDTH } from '../../src/renderer/engine/cues'
import { graphemes } from '../../src/renderer/engine/text'
import { fitViewport } from '../../src/renderer/engine/viewport'

const mono =
  (w: number) =>
  (text: string): number =>
    graphemes(text).length * w
const bmeasure = (v: OverlayView): ((t: string) => number) => mono(bubbleFontSize(v) * 0.62)

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (b: Box, v: OverlayView): boolean =>
  b.x >= 0 && b.y >= 0 && b.x + b.w <= v.width && b.y + b.h <= v.height

/** World px head box → device px (as `layoutBubbles` maps it). */
function headBox(head: HeadObstacle, v: OverlayView): Box {
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  const x = Math.round(ox + head.x * v.scale)
  const y = Math.round(oy + head.y * v.scale)
  return {
    x,
    y,
    w: Math.round(ox + (head.x + head.w) * v.scale) - x,
    h: Math.round(oy + (head.y + head.h) * v.scale) - y
  }
}

/** Bubble × other-character head pairs that intersect. */
function coveredHeads(
  bubbles: readonly Bubble[],
  heads: readonly HeadObstacle[],
  v: OverlayView
): string[] {
  const pairs: string[] = []
  for (const b of bubbles)
    for (const h of heads)
      if (h.key !== b.key && intersects(b, headBox(h, v))) pairs.push(`${b.key}>${h.key}`)
  return pairs
}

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

type HeadSubject = Parameters<typeof headObstacles>[0] extends Iterable<infer T> ? T : never

const head = (key: string, x: number, y: number, extra: Partial<HeadSubject> = {}): HeadObstacle =>
  headObstacles([
    {
      key,
      x,
      y,
      pose: 'standDown',
      state: 'seated',
      present: true,
      raisedHand: false,
      attention: null,
      ...extra
    }
  ])[0]

const view = (scale: number, dpr: number, left = 0, top = 0): OverlayView => ({
  scale,
  dpr,
  left,
  top,
  width: Math.round((480 * scale) / dpr + 2 * left) * dpr,
  height: Math.round((272 * scale) / dpr + 2 * top) * dpr
})

/**
 * Oracle: the 9 candidate boxes of `r` alone (a previous slot with nothing in the way is kept,
 * so asking for slot i returns candidate i).
 */
function candidatesOf(r: BubbleRequest, v: OverlayView): Box[] {
  return Array.from({ length: 9 }, (_, i) => {
    const [b] = layoutBubbles([r], [], v, bmeasure(v), new Map([[r.key, i]]))
    expect(b.slot).toBe(i)
    return { x: b.x, y: b.y, w: b.w, h: b.h }
  })
}

/** For every placed bubble: covering another head ⇒ none of its free candidates was clear. */
function expectClearWhenPossible(
  placed: readonly Bubble[],
  requests: readonly BubbleRequest[],
  hard: readonly Box[],
  heads: readonly HeadObstacle[],
  v: OverlayView
): void {
  const gap = Math.max(1, Math.round(v.dpr))
  const near = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
  for (const b of placed) {
    const others = heads.filter((h) => h.key !== b.key).map((h) => headBox(h, v))
    if (!others.some((h) => intersects(b, h))) continue
    const r = requests.find((x) => x.key === b.key)!
    // The bubbles in b's way when it was placed are a subset of all the others: a spot clear of
    // every other bubble, the hard obstacles and the heads would have been chosen.
    const blockers = [...hard, ...placed.filter((o) => o !== b)]
    const clear = candidatesOf(r, v).some(
      (c) => blockers.every((o) => !near(c, o)) && others.every((h) => !intersects(c, h))
    )
    expect(clear, `${b.key} covers a head although a clear spot existed`).toBe(false)
  }
}

describe('headObstacles', () => {
  const base = {
    key: 'k',
    x: 100,
    y: 60,
    pose: 'standDown' as const,
    state: 'seated',
    present: true,
    raisedHand: false,
    attention: null as string | null
  }

  it('covers the head of the 16 × 24 frame (rows 4–12, columns 3–12)', () => {
    const [h] = headObstacles([base])
    const o = POSE_OFFSET.standDown
    expect(h).toEqual({ key: 'k', x: 100 + o.x + 3, y: 60 + o.y + 4, w: 10, h: 9 })
    for (const pose of ['sitDown', 'sitUp', 'standUp', 'standSide'] as const) {
      const [p] = headObstacles([{ ...base, pose }])
      expect(p.y).toBe(60 + POSE_OFFSET[pose].y + 4)
    }
  })

  it('a raised hand widens it to column 15 and up to row 0', () => {
    const [h] = headObstacles([{ ...base, raisedHand: true }])
    const o = POSE_OFFSET.standDown
    expect(h).toEqual({
      key: 'k',
      x: 100 + o.x + 3,
      y: 60 + o.y,
      w: CHARACTER_WIDTH - 3,
      h: 13,
      cue: true
    })
  })

  it('a waiting character includes its `!` marker in both pulse frames (US-001 QA F2)', () => {
    const c = { ...base, raisedHand: true, attention: 'waiting' }
    const [h] = headObstacles([c])
    expect(h.y).toBe(60 + POSE_OFFSET.standDown.y + 1 - MARKER_BUBBLE_LIFT)
    for (const frame of [0, 1]) {
      const m = markerPosition(c, frame)
      const marker = { x: m.x, y: m.y, w: MARKER_WIDTH, h: MARKER_HEIGHT }
      expect(marker.x).toBeGreaterThanOrEqual(h.x)
      expect(marker.x + marker.w).toBeLessThanOrEqual(h.x + h.w)
      expect(marker.y).toBeGreaterThanOrEqual(h.y)
      expect(marker.y + marker.h).toBeLessThanOrEqual(h.y + h.h)
    }
  })

  it('only characters standing still: walkers and leavers are left out; key order', () => {
    const out = headObstacles([
      { ...base, key: 'z' },
      { ...base, key: 'a', state: 'atPlace' },
      { ...base, key: 'w1', state: 'entering' },
      { ...base, key: 'w2', state: 'walkingToPlace' },
      { ...base, key: 'w3', state: 'returning' },
      { ...base, key: 'l', state: 'leaving', present: false },
      { ...base, key: 'gone', present: false }
    ])
    expect(out.map((h) => h.key)).toEqual(['a', 'z'])
  })
})

describe('layoutBubbles with head obstacles (soft)', () => {
  const v = view(2, 1)

  it('moves off another character’s head when a clear spot exists', () => {
    // 'b' stands right behind 'a' (one bubble height higher): a's centred spot covers b's head.
    const a = req('a', 160, 128)
    const hb = head('b', 160, 116)
    const [natural] = layoutBubbles([a], [], v, bmeasure(v))
    expect(intersects(natural, headBox(hb, v))).toBe(true)
    const [b] = layoutBubbles([a], [], v, bmeasure(v), new Map(), [hb])
    expect(b.slot).not.toBe(natural.slot)
    expect(intersects(b, headBox(hb, v))).toBe(false)
    // The tip still points at a's own head.
    expect(b.tipX).toBe(natural.tipX)
    expect(b.tipY).toBe(natural.tipY)
  })

  it('never avoids its own head', () => {
    const a = req('a', 160, 128)
    const [plain] = layoutBubbles([a], [], v, bmeasure(v))
    const [own] = layoutBubbles([a], [], v, bmeasure(v), new Map(), [head('a', 160, 128)])
    expect(own).toEqual(plain)
  })

  it('soft: with every spot over a head, the bubble is still shown (least covered spot)', () => {
    const a = req('a', 160, 128)
    const wall: HeadObstacle = { key: 'crowd', x: 0, y: 0, w: 480, h: 272 }
    const out = layoutBubbles([a], [], v, bmeasure(v), new Map(), [wall])
    expect(out).toHaveLength(1)
    // Partly covered: picks the spot with the least head area.
    const partial: HeadObstacle = { key: 'p', x: 0, y: 0, w: 480, h: 112 }
    const [b] = layoutBubbles([a], [], v, bmeasure(v), new Map(), [partial])
    const area = (box: Box): number =>
      Math.max(0, Math.min(box.y + box.h, 112 * 2) - Math.max(box.y, 0)) * box.w
    const lowest = layoutBubbles([a], [], v, bmeasure(v)).length
    expect(lowest).toBe(1)
    expect(area(b)).toBeLessThan(area(layoutBubbles([a], [], v, bmeasure(v))[0]) + 1)
  })

  it('hard obstacles win: a spot clear of heads but over a nameplate is never taken', () => {
    const a = req('a', 160, 128)
    const [natural] = layoutBubbles([a], [], v, bmeasure(v))
    const plate: Box = { x: 0, y: 0, w: v.width, h: natural.y + natural.h - 1 }
    // Only slot 0 region is free of the plate? The plate covers everything above the bubble
    // bottom: nothing is free → the tool bubble is dropped, heads or not.
    expect(layoutBubbles([a], [plate], v, bmeasure(v), new Map(), [head('b', 160, 116)])).toEqual(
      []
    )
  })

  it('keeps its previous spot when that is clear of heads (no hopping)', () => {
    const a = req('a', 160, 128)
    const [first] = layoutBubbles([a], [], v, bmeasure(v), new Map(), [head('b', 160, 116)])
    const prev = new Map([['a', first.slot]])
    // A head far away appears: nothing changes.
    const [again] = layoutBubbles([a], [], v, bmeasure(v), prev, [
      head('b', 160, 116),
      head('c', 400, 200)
    ])
    expect(again.slot).toBe(first.slot)
    // The previous spot is not the first clear candidate, yet it is kept while clear.
    const spots = candidatesOf(a, v)
    const later = spots.findIndex(
      (box, i) => i > 0 && !intersects(box, headBox(head('b', 160, 116), v))
    )
    const [kept] = layoutBubbles([a], [], v, bmeasure(v), new Map([['a', 8]]), [])
    expect(kept.slot).toBe(8)
    expect(later).toBeGreaterThan(0)
  })

  it('approval bubbles are placed first, never dropped, drawn last, and avoid markers too', () => {
    const marked = head('m', 176, 116, { raisedHand: true, attention: 'waiting' })
    const approval = req('a', 160, 128, { kind: 'approval', text: '? approve Bash', lift: 8 })
    const [natural] = layoutBubbles([approval], [], v, bmeasure(v))
    const [b] = layoutBubbles([approval], [], v, bmeasure(v), new Map(), [marked])
    expect(b.kind).toBe('approval')
    if (intersects(natural, headBox(marked, v))) {
      expect(intersects(b, headBox(marked, v))).toBe(false)
    }
    const wall: Box = { x: 0, y: 0, w: v.width, h: v.height }
    const out = layoutBubbles([req('t', 100, 128), approval], [wall], v, bmeasure(v), new Map(), [
      marked
    ])
    expect(out.map((x) => x.key)).toEqual(['a'])
  })

  it('a tool bubble no longer covers a waiting neighbour’s marker when it can move', () => {
    let moved = 0
    for (const [scale, dpr] of [
      [1, 1],
      [2, 1],
      [2, 2],
      [3, 1.5]
    ] as const) {
      const vv = view(scale, dpr)
      for (let dx = -40; dx <= 40; dx += 8) {
        const marked = head('m', 200 + dx, 120, { raisedHand: true, attention: 'waiting' })
        const r = req('a', 200, 136, { text: 'Read some-file.ts' })
        const [natural] = layoutBubbles([r], [], vv, bmeasure(vv))
        if (!intersects(natural, headBox(marked, vv))) continue
        const [b] = layoutBubbles([r], [], vv, bmeasure(vv), new Map(), [marked])
        const clearExists = candidatesOf(r, vv).some((c) => !intersects(c, headBox(marked, vv)))
        expect(intersects(b, headBox(marked, vv)), `${scale}/${dpr} dx ${dx}`).toBe(!clearExists)
        if (clearExists) moved++
      }
    }
    expect(moved).toBeGreaterThan(5)
  })
})

// ---- Crowded office through the real simulation ------------------------------------------

function agent(id: string, tool?: [string, string?], isMain = id === MAIN_AGENT_ID): AgentState {
  const a: AgentState = { id, type: isMain ? 'main' : 'helper', isMain, startedAt: 1 }
  if (tool) {
    a.activities = [
      {
        tool: tool[0],
        ...(tool[1] === undefined ? {} : { target: tool[1] }),
        toolUseId: `${id}-0`,
        since: 1000
      }
    ]
  }
  return a
}

const NOW = 2_000_000

/**
 * 8 sessions × 4 agents (32 characters): every main runs Bash (the rack has 4 spots, the rest act
 * at their desks), and the even sessions' mains are blocked on an approval (8 → 4 markers incl.
 * the rack crowd); subagents edit / read / search with long targets.
 */
function crowdState(): { sessions: Record<string, SessionState> } {
  const sessions: Record<string, SessionState> = {}
  const subTools: [string, string][] = [
    ['Edit', 'src/renderer/engine/very-long-file-name.ts'],
    ['Read', 'docs/architecture/overview.md'],
    ['Grep', 'pattern-search'],
    ['WebFetch', 'docs.example.com']
  ]
  for (let s = 0; s < 8; s++) {
    const id = `s${s}`
    const waiting = s % 2 === 0
    const agents = [
      agent(MAIN_AGENT_ID, ['Bash', 'npm run test']),
      agent(`sub-${s}-1`, subTools[s % 4]),
      agent(`sub-${s}-2`, subTools[(s + 1) % 4]),
      agent(`sub-${s}-3`, subTools[(s + 2) % 4])
    ]
    sessions[id] = {
      id,
      project: `project-${s}`,
      status: 'working',
      agents: Object.fromEntries(agents.map((a) => [a.id, a])),
      lastEventAt: NOW - 1000,
      ...(waiting && {
        waiting: 'approval' as const,
        waitingSince: NOW - 5000,
        approval: {
          agentIds: [MAIN_AGENT_ID],
          tools: [{ agentId: MAIN_AGENT_ID, tool: 'Bash', toolUseId: `${MAIN_AGENT_ID}-0` }]
        }
      })
    }
  }
  return { sessions }
}

function settledCrowd(): World {
  const world = createWorld()
  const state = crowdState()
  reconcile(world, state)
  const cues = sessionCues(state, NOW)
  setSessionAttention(world, cues.quiet, cues.waits)
  for (let i = 0; i < 60 * 30; i++) {
    if (![...world.characters.values()].some((c) => isWalking(c.state))) break
    step(world, 1 / 60)
  }
  return world
}

/** The office stage as the app lays it out (`fitViewport`), letterbox included. */
function stageView(cssW: number, cssH: number, dpr: number): OverlayView {
  const fit = fitViewport(cssW, cssH, dpr)
  return {
    scale: fit.scale,
    dpr,
    left: fit.left,
    top: fit.top,
    width: Math.round(cssW * dpr),
    height: Math.round(cssH * dpr)
  }
}

/** The ≡ toggle (top/right 0.5rem, 2rem square) in device px. */
const toggleOf = (cssW: number, v: OverlayView): Box =>
  domObstacle(
    { left: cssW - 40, top: 8, right: cssW - 8, bottom: 40 },
    { left: 0, top: 0, right: 0, bottom: 0 },
    v
  )!

// Normal windows at DPR 1 / 1.5 / 2 plus the compact office (480 × 272 × scale 1 / 2, no
// letterbox; US-007).
const STAGES: [string, number, number, number][] = [
  ...[1, 1.5, 2].flatMap((dpr) =>
    (
      [
        [496, 320],
        [640, 420],
        [1000, 640],
        [1440, 900]
      ] as const
    ).map(([w, h]): [string, number, number, number] => [`${w}x${h}`, w, h, dpr])
  ),
  ['compact-1', 480, 272, 1],
  ['compact-2', 960, 544, 1],
  ['compact-1', 480, 272, 2],
  ['compact-2', 960, 544, 2]
]

describe('crowded office: heads avoided, invariants kept (all sizes × DPR, compact incl.)', () => {
  const world = settledCrowd()
  const chars = [...world.characters.values()]

  it('the crowd is what the scenario says (32 present, 4 waiting markers, rack in use)', () => {
    expect(chars.filter((c) => c.present)).toHaveLength(32)
    expect(chars.filter((c) => c.attention === 'waiting')).toHaveLength(4)
    expect(chars.filter((c) => c.state === 'atPlace').length).toBeGreaterThan(0)
    expect(chars.some((c) => isWalking(c.state))).toBe(false)
  })

  let fewerTotal = 0
  let withTotal = 0
  for (const [name, cssW, cssH, dpr] of STAGES) {
    it(`${name} @ DPR ${dpr}`, () => {
      const v = stageView(cssW, cssH, dpr)
      if (name.startsWith('compact')) {
        expect(v.left).toBe(0)
        expect(v.top).toBe(0)
      }
      const toggle = toggleOf(cssW, v)
      const labels = layoutLabels(world.nameplates, world.overflow, v, mono(fontSize(v) * 0.62))
      const obstacles = [...labels, toggle]
      const requests = bubbleRequests(chars)
      const heads = headObstacles(chars)
      const m = bmeasure(v)
      const before = layoutBubbles(requests, obstacles, v, m)
      const after = layoutBubbles(requests, obstacles, v, m, new Map(), heads)

      expectClearWhenPossible(after, requests, obstacles, heads, v)

      // Approval bubbles: every one shown, drawn last.
      const approvals = requests.filter((r) => r.kind === 'approval').map((r) => r.key)
      expect(approvals.length).toBe(4)
      for (const key of approvals) expect(after.find((b) => b.key === key)?.kind).toBe('approval')
      const firstApproval = after.findIndex((b) => b.kind === 'approval')
      expect(after.slice(firstApproval).every((b) => b.kind === 'approval')).toBe(true)

      for (const b of after) {
        expect(inside(b, v), `${b.key} inside`).toBe(true)
        if (b.kind !== 'tool') continue
        // Tool bubbles: no overlap with any other bubble, nameplate or the toggle.
        for (const o of after)
          if (o !== b) expect(intersects(b, o), `${b.key} × ${o.key}`).toBe(false)
        for (const o of obstacles) expect(intersects(b, o), `${b.key} × obstacle`).toBe(false)
      }
      // An approval bubble is not put under the toggle when it was not before.
      const underBefore = before.filter((b) => b.kind === 'approval' && intersects(b, toggle))
      const underAfter = after.filter((b) => b.kind === 'approval' && intersects(b, toggle))
      expect(underAfter.length).toBeLessThanOrEqual(underBefore.length)

      // Heads (incl. markers) covered: never more than without avoidance.
      const coveredBefore = coveredHeads(before, heads, v)
      const coveredAfter = coveredHeads(after, heads, v)
      expect(coveredAfter.length, coveredAfter.join(' ')).toBeLessThanOrEqual(coveredBefore.length)
      const markers = heads.filter(
        (h) => chars.find((c) => c.key === h.key)?.attention === 'waiting'
      )
      const markersBefore = coveredHeads(before, markers, v).length
      const markersAfter = coveredHeads(after, markers, v).length
      expect(markersAfter).toBeLessThanOrEqual(markersBefore)
      fewerTotal += coveredBefore.length - coveredAfter.length
      withTotal += coveredAfter.length
      // Avoidance costs few bubbles: at most 2 fewer shown than without it.
      expect(after.length).toBeGreaterThanOrEqual(before.length - 2)
    })
  }

  it('head avoidance clearly reduces covered heads overall', () => {
    expect(fewerTotal).toBeGreaterThan(withTotal)
  })
})

describe('hideTargets: tool name only', () => {
  const session = (agents: AgentState[], extra: Partial<SessionState> = {}): SessionState => ({
    id: 'sess',
    project: 'proj',
    status: 'working',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  })
  const subject = { agentId: MAIN_AGENT_ID, isMain: true, present: true }

  it('shownBubbleText: tool only for tool bubbles with a target; approvals unchanged', () => {
    const a = agent(MAIN_AGENT_ID, ['Edit', 'secret/plan.md'])
    const content = bubbleText(subject, a, session([a]))!
    expect(shownBubbleText(content, false)).toBe('Edit secret/plan.md')
    expect(shownBubbleText(content, true)).toBe('Edit')
    const noTarget = agent(MAIN_AGENT_ID, ['TodoWrite'])
    expect(shownBubbleText(bubbleText(subject, noTarget, session([noTarget]))!, true)).toBe(
      'TodoWrite'
    )
    const mcp = agent(MAIN_AGENT_ID, ['mcp__github__create_issue', 'owner/repo'])
    expect(shownBubbleText(bubbleText(subject, mcp, session([mcp]))!, true)).toBe(
      'github:create_issue'
    )
    const blocked = session([agent(MAIN_AGENT_ID, ['Bash', 'rm -rf build'])], {
      waiting: 'approval',
      approval: { agentIds: [MAIN_AGENT_ID], tools: [{ agentId: MAIN_AGENT_ID, tool: 'Bash' }] }
    })
    const approval = bubbleText(subject, blocked.agents[MAIN_AGENT_ID], blocked)!
    expect(shownBubbleText(approval, true)).toBe('? approve Bash')
  })

  it('a target without a usable tool name shows no bubble at all while hidden', () => {
    const a = agent(MAIN_AGENT_ID, ['​', 'private/notes.txt'])
    const content = bubbleText(subject, a, session([a]))!
    expect(content.text).toBe('private/notes.txt')
    expect(shownBubbleText(content, true)).toBe('')
    const chars = [
      { key: 'k', x: 0, y: 0, pose: 'sitDown' as const, isMain: true, bubble: content }
    ]
    expect(bubbleRequests(chars, { hideTargets: true })).toEqual([])
    expect(bubbleRequests(chars).map((r) => r.text)).toEqual(['private/notes.txt'])
  })

  it('requests carry no target text and the signature changes with the toggle', () => {
    const world = settledCrowd()
    const shown = bubbleRequests(world.characters.values())
    const hidden = bubbleRequests(world.characters.values(), { hideTargets: true })
    expect(hidden.map((r) => r.key)).toEqual(shown.map((r) => r.key))
    const targets = [
      'npm run test',
      'very-long-file-name',
      'overview.md',
      'pattern-search',
      'docs.example.com'
    ]
    for (const r of hidden) for (const t of targets) expect(r.text).not.toContain(t)
    expect(new Set(hidden.map((r) => r.text))).toEqual(
      new Set(['? approve Bash', 'Bash', 'Edit', 'Read', 'Grep', 'WebFetch'])
    )
    expect(bubbleSignature(hidden)).not.toBe(bubbleSignature(shown))
    // Placed bubbles hold only the tool text too.
    const v = view(2, 1)
    for (const b of layoutBubbles(hidden, [], v, bmeasure(v)))
      for (const t of targets) expect(b.text).not.toContain(t)
  })
})

describe('bubbleSignature with heads', () => {
  it('changes when a head appears, moves or goes; unchanged without heads', () => {
    const r = [req('a', 1, 2)]
    expect(bubbleSignature(r, [])).toBe(bubbleSignature(r))
    const h = head('b', 10, 20)
    const s1 = bubbleSignature(r, [h])
    expect(s1).not.toBe(bubbleSignature(r))
    expect(bubbleSignature(r, [{ ...h, x: h.x + 1 }])).not.toBe(s1)
    expect(bubbleSignature(r, [h])).toBe(s1)
  })

  it('is stable across marker pulse frames (the head box covers both)', () => {
    const world = settledCrowd()
    const a = bubbleSignature(
      bubbleRequests(world.characters.values()),
      headObstacles(world.characters.values())
    )
    for (let i = 0; i < 30; i++) step(world, 1 / 60) // across a 250 ms pulse flip
    const b = bubbleSignature(
      bubbleRequests(world.characters.values()),
      headObstacles(world.characters.values())
    )
    expect(b).toBe(a)
  })
})
