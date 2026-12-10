// office-life US-004 T2 (QA F1/F2 polish).
// F1: chat symbols are tiny hand-made pixel sprites (CHAT_SPRITES), drawn in the chat bubble as
//     solid scale × scale blocks (no fillText, no font / emoji), the box sized to the sprite.
// F2: a walking character showing a cue (approval `!` marker / raised hand) is a hard obstacle
//     for chat bubbles only; real bubble placement is byte-identical with or without walkers.
import { describe, expect, it } from 'vitest'
import {
  CHAT_SYMBOLS,
  bubbleFontSize,
  bubbleSignature,
  headObstacles,
  layoutBubbles,
  withoutText,
  type Box,
  type BubbleRequest,
  type HeadObstacle
} from '../../src/renderer/engine/bubbles'
import {
  ANIM_FRAMES,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  characterRows,
  type Pose
} from '../../src/renderer/engine/characters'
import { MARKER_HEIGHT, MARKER_WIDTH, markerPosition } from '../../src/renderer/engine/cues'
import {
  drawBubbles,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { CHAT_SPRITES, PALETTE, TRANSPARENT } from '../../src/renderer/engine/sprites'
import { graphemes } from '../../src/renderer/engine/text'

const view = (scale: number, dpr: number): OverlayView => ({
  scale,
  dpr,
  left: 0,
  top: 0,
  width: 480 * scale,
  height: 272 * scale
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
const chatReq = (key: string, x: number, y: number, text = '…'): BubbleRequest =>
  req(key, x, y, { kind: 'chat', text })

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** A recording 2D context: fillRect calls with their colour, fillText calls. */
function recorder(): {
  ctx: OverlayContext
  rects: { x: number; y: number; w: number; h: number; colour: string }[]
  texts: string[]
} {
  const rects: { x: number; y: number; w: number; h: number; colour: string }[] = []
  const texts: string[] = []
  const ctx: OverlayContext = {
    canvas: { width: 480 * 4, height: 272 * 4 },
    font: '',
    fillStyle: '',
    textBaseline: 'alphabetic',
    clearRect: () => undefined,
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, colour: String(ctx.fillStyle) })
    },
    fillText: (t: string) => texts.push(t),
    measureText: (t: string) => ({ width: graphemes(t).length * 12 })
  } as unknown as OverlayContext
  return { ctx, rects, texts }
}

describe('F1: chat symbols are pixel sprites', () => {
  it('every CHAT_SYMBOLS id has a small sprite (≤ 8 × 7, 7 rows), and no other id does', () => {
    expect(Object.keys(CHAT_SPRITES).sort()).toEqual([...CHAT_SYMBOLS].sort())
    const looks = new Set<string>()
    for (const id of CHAT_SYMBOLS) {
      const s = CHAT_SPRITES[id]
      expect(s.h).toBe(7)
      expect(s.w).toBeGreaterThanOrEqual(6)
      expect(s.w).toBeLessThanOrEqual(8)
      const opaque = s.rows.join('').replaceAll(TRANSPARENT, '').length
      expect(opaque, id).toBeGreaterThanOrEqual(8)
      for (const ch of s.rows.join('')) if (ch !== TRANSPARENT) expect(PALETTE[ch]).toBeDefined()
      looks.add(s.rows.join('/'))
    }
    expect(looks.size).toBe(CHAT_SYMBOLS.length)
  })

  it('the chat box is sized to the sprite at the world scale (2 world px margin)', () => {
    for (const [scale, dpr] of [
      [1, 1],
      [2, 1],
      [2, 2],
      [3, 2],
      [4, 2]
    ]) {
      const v = view(scale, dpr)
      for (const id of CHAT_SYMBOLS) {
        const [b] = layoutBubbles([chatReq('c', 200, 120, id)], [], v, measureFor(v))
        const s = CHAT_SPRITES[id]
        expect(b.w).toBe((s.w + 4) * scale)
        expect(b.h).toBe((s.h + 4) * scale)
        expect(b.iconScale).toBe(scale)
        expect(b.textX).toBe(b.x + 2 * scale)
        expect(b.textY).toBe(b.y + 2 * scale)
        expect(b.text).toBe(id)
      }
    }
  })

  it('drawBubbles paints the sprite as solid scale-px blocks and never calls fillText for a chat', () => {
    for (const scale of [1, 2, 3]) {
      const v = view(scale, Math.min(scale, 2))
      for (const id of CHAT_SYMBOLS) {
        const { ctx, rects, texts } = recorder()
        const [b] = drawBubbles(ctx, [chatReq('c', 200, 120, id)], [], v)
        expect(texts).toEqual([])
        // Rebuild the pixels painted inside the icon area after the bubble body.
        const s = CHAT_SPRITES[id]
        const painted = new Map<string, string>()
        const iconRects = rects.filter((r) => {
          const inside =
            r.x >= b.textX &&
            r.y >= b.textY &&
            r.x + r.w <= b.textX + s.w * scale &&
            r.y + r.h <= b.textY + s.h * scale
          return inside && Object.values(PALETTE).includes(r.colour) && r.h === scale
        })
        for (const r of iconRects) {
          expect((r.x - b.textX) % scale).toBe(0)
          expect(r.w % scale).toBe(0)
          for (let px = r.x; px < r.x + r.w; px += scale) {
            painted.set(`${(px - b.textX) / scale},${(r.y - b.textY) / scale}`, r.colour)
          }
        }
        const expected = new Map<string, string>()
        s.rows.forEach((row, y) => {
          for (let x = 0; x < row.length; x++) {
            if (row[x] !== TRANSPARENT) expected.set(`${x},${y}`, PALETTE[row[x]])
          }
        })
        expect(painted).toEqual(expected)
      }
    }
  })

  it('a chat request with an id that is not a CHAT_SYMBOLS sprite is never laid out or drawn', () => {
    const v = view(2, 2)
    for (const text of ['secret /Users/me', '☕☕', 'toString', '__proto__', '']) {
      expect(layoutBubbles([chatReq('c', 200, 120, text)], [], v, measureFor(v))).toEqual([])
      const { ctx, texts } = recorder()
      expect(drawBubbles(ctx, [chatReq('c', 200, 120, text)], [], v)).toEqual([])
      expect(texts).toEqual([])
    }
  })

  it('tool and approval bubbles still draw their text', () => {
    const { ctx, texts } = recorder()
    drawBubbles(
      ctx,
      [req('t', 100, 120), req('a', 300, 120, { kind: 'approval', text: '? approve Bash' })],
      [],
      view(2, 2)
    )
    expect(texts.sort()).toEqual(['? approve Bash', 'Edit main.ts'])
  })
})

describe('F2: walking characters with a cue are hard obstacles for chat bubbles only', () => {
  const base = {
    key: 'w',
    x: 200,
    y: 100,
    pose: 'standSide' as Pose,
    state: 'returning',
    present: true,
    raisedHand: false,
    attention: null as string | null
  }

  it('headObstacles lists a walker only while it shows a cue, flagged `moving`', () => {
    const out = headObstacles([
      { ...base, key: 'a' },
      { ...base, key: 'b', raisedHand: true },
      { ...base, key: 'c', raisedHand: true, attention: 'waiting' },
      { ...base, key: 'd', raisedHand: true, present: false },
      { ...base, key: 'e', state: 'walkingToPlace', raisedHand: true },
      { ...base, key: 'f', state: 'entering', raisedHand: true }
    ])
    expect(out.map((h) => [h.key, h.cue, h.moving])).toEqual([
      ['b', true, true],
      ['c', true, true],
      ['e', true, true],
      ['f', true, true]
    ])
    // Still characters are never `moving`.
    const still = headObstacles([{ ...base, state: 'seated', raisedHand: true }])
    expect(still[0].moving).toBeUndefined()
  })

  it('a walker’s box covers the whole frame width, its marker (both pulse frames) and its raised arm mirrored or not', () => {
    const o = POSE_OFFSET.standSide
    const c = { ...base, raisedHand: true, attention: 'waiting' }
    const [h] = headObstacles([c])
    expect(h.x).toBe(base.x + o.x)
    expect(h.w).toBe(CHARACTER_WIDTH)
    for (const frame of [0, 1]) {
      const m = markerPosition(c, frame)
      expect(m.x).toBeGreaterThanOrEqual(h.x)
      expect(m.x + MARKER_WIDTH).toBeLessThanOrEqual(h.x + h.w)
      expect(m.y).toBeGreaterThanOrEqual(h.y)
      expect(m.y + MARKER_HEIGHT).toBeLessThanOrEqual(h.y + h.h)
    }
    // Raised hand only: hair, eyes and the arm of every walkRaise frame, mirrored or not.
    const [r] = headObstacles([{ ...base, raisedHand: true }])
    const misses: string[] = []
    for (const pose of ['standDown', 'standUp', 'standSide'] as const) {
      for (let f = 0; f < ANIM_FRAMES.walkRaise; f++) {
        for (const flip of [false, true]) {
          characterRows(pose, f, 'walkRaise', flip).forEach((row, y) => {
            for (let x = 0; x < row.length; x++) {
              const key = row[x]!
              const relevant = 'hHe'.includes(key) || (y < 4 && key !== '.')
              const wx = base.x + POSE_OFFSET[pose].x + x
              const wy = base.y + POSE_OFFSET[pose].y + y
              const inside = wx >= r.x && wx < r.x + r.w && wy >= r.y && wy < r.y + r.h
              if (relevant && !inside) misses.push(`${pose}#${f}${flip ? 'm' : ''} (${x},${y})`)
            }
          })
        }
      }
    }
    expect(misses).toEqual([])
  })

  it('a chat bubble never covers a walking cued character; a tool bubble ignores the walker', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    // The walker passes right where the chat's centred spot is (just above the chatter's head).
    const walker = headObstacles([
      { ...base, x: 160, y: 108, raisedHand: true, attention: 'waiting' }
    ])
    expect(walker).toHaveLength(1)
    const free = layoutBubbles([chatReq('c', 160, 120)], [], v, m)
    expect(intersects(free[0], scaled(walker[0], v))).toBe(true)
    const avoided = layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), walker)
    for (const b of avoided) expect(intersects(b, scaled(walker[0], v))).toBe(false)
    // Real bubbles: exactly as without the walker.
    const tool = [req('t', 160, 120)]
    expect(layoutBubbles(tool, [], v, m, new Map(), walker).map(withoutText)).toEqual(
      layoutBubbles(tool, [], v, m).map(withoutText)
    )
  })

  it('the bubble signature changes when a cued walker appears or moves', () => {
    const requests = [chatReq('c', 160, 120)]
    const a = headObstacles([{ ...base, raisedHand: true }])
    const b = headObstacles([{ ...base, x: base.x + 1, raisedHand: true }])
    expect(bubbleSignature(requests, a)).not.toBe(bubbleSignature(requests))
    expect(bubbleSignature(requests, a)).not.toBe(bubbleSignature(requests, b))
  })

  it('300 random scenes: real bubbles identical with or without walkers; chats never on a walker cue', () => {
    let seed = 11
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
    let avoided = 0
    for (let trial = 0; trial < 300; trial++) {
      const v = [view(1, 1), view(2, 2), view(3, 2), view(2, 1)][trial % 4]
      const m = measureFor(v)
      const requests: BubbleRequest[] = []
      const still: HeadObstacle[] = []
      const walkers: HeadObstacle[] = []
      const n = 1 + Math.floor(rnd() * 8)
      for (let i = 0; i < n; i++) {
        const x = Math.floor(rnd() * 440)
        const y = 20 + Math.floor(rnd() * 220)
        const kind = rnd()
        const symbol = CHAT_SYMBOLS[Math.floor(rnd() * CHAT_SYMBOLS.length)]
        if (kind < 0.45) requests.push(chatReq(`c${i}`, x, y, symbol))
        else
          requests.push(
            req(`r${i}`, x, y, kind < 0.6 ? { kind: 'approval', text: '? approve Bash' } : {})
          )
        if (rnd() < 0.3) {
          still.push(...headObstacles([{ ...base, key: `s${i}`, x, y, state: 'seated' }]))
        }
        if (rnd() < 0.6) {
          walkers.push(
            ...headObstacles([
              {
                ...base,
                key: `w${i}`,
                x: Math.floor(rnd() * 460),
                y: 16 + Math.floor(rnd() * 230),
                raisedHand: true,
                attention: rnd() < 0.5 ? 'waiting' : null
              }
            ])
          )
        }
      }
      const obstacles: Box[] = [{ x: 0, y: 0, w: 40 * v.scale, h: 20 * v.scale }]
      const heads = [...still, ...walkers]
      const without = layoutBubbles(requests, obstacles, v, m, new Map(), still)
      const withWalkers = layoutBubbles(requests, obstacles, v, m, new Map(), heads)
      const real = (bs: typeof without): unknown[] =>
        bs.filter((b) => b.kind !== 'chat').map(withoutText)
      expect(real(withWalkers)).toEqual(real(without))
      for (const c of withWalkers.filter((b) => b.kind === 'chat')) {
        for (const w of walkers) expect(intersects(c, scaled(w, v))).toBe(false)
      }
      if (
        without.filter((b) => b.kind === 'chat').length >
        withWalkers.filter((b) => b.kind === 'chat').length
      ) {
        avoided++
      }
    }
    // The walkers did matter in some scenes.
    expect(avoided).toBeGreaterThan(0)
  })
})

/** A world-px head box in device px, rounded as layoutBubbles does (origin 0). */
function scaled(h: Box, v: OverlayView): Box {
  const x = Math.round(h.x * v.scale)
  const y = Math.round(h.y * v.scale)
  return {
    x,
    y,
    w: Math.round((h.x + h.w) * v.scale) - x,
    h: Math.round((h.y + h.h) * v.scale) - y
  }
}
