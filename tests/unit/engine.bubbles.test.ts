// office-renderer US-005: speech bubbles — text (tool + target, MCP naming, approval, idle,
// hostile input), placement (above the head, no overlaps where space allows, inside the canvas,
// follows walkers, approval first), drawing (fillRect/fillText only), sim wiring, and QA US-004
// m18 (nameplate nearer its own cluster + a tick pointing at it).
import { describe, expect, it } from 'vitest'
import { MAIN_AGENT_ID, type AgentState, type SessionState } from '../../src/shared/types'
import {
  APPROVAL_PREFIX,
  APPROVAL_TOOL_CHARS,
  BUBBLE_MAX_WORLD_WIDTH,
  BUBBLE_SLOTS,
  bubbleFontSize,
  bubbleRequests,
  bubbleSignature,
  bubbleText,
  cleanBubbleText,
  layoutBubbles,
  toolLabel,
  withoutText,
  type Box,
  type BubbleRequest,
  type BubbleSubject
} from '../../src/renderer/engine/bubbles'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET
} from '../../src/renderer/engine/characters'
import { CLUSTERS, PLACES, RACK, TILE } from '../../src/renderer/engine/layout'
import {
  domObstacle,
  drawBubbles,
  fontSize,
  layoutLabels,
  nameplateTick,
  type ElementRect,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { seatPosition } from '../../src/renderer/engine/seating'
import { createWorld, reconcile, step, type Nameplate } from '../../src/renderer/engine/sim'
import { ELLIPSIS, graphemes } from '../../src/renderer/engine/text'
import { fitViewport } from '../../src/renderer/engine/viewport'

/** Monospace stand-in: every grapheme is `w` px wide. */
const mono =
  (w: number) =>
  (text: string): number =>
    graphemes(text).length * w

const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0\u2800]/u

function agent(
  id: string,
  tools: [string, string?][] = [],
  isMain = id === MAIN_AGENT_ID
): AgentState {
  const a: AgentState = { id, type: isMain ? 'main' : 'helper', isMain, startedAt: 1 }
  if (tools.length > 0) {
    a.activities = tools.map(([tool, target], i) => ({
      tool,
      ...(target === undefined ? {} : { target }),
      toolUseId: `${id}-${i}`,
      since: 1000 + i
    }))
  }
  return a
}

function session(
  agents: AgentState[],
  extra: Partial<SessionState> = {},
  id = 'sess'
): SessionState {
  return {
    id,
    project: 'proj',
    status: 'working',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  }
}

const subject = (agentId = MAIN_AGENT_ID, present = true): BubbleSubject => ({
  agentId,
  isMain: agentId === MAIN_AGENT_ID,
  present
})

describe('toolLabel', () => {
  it('keeps ordinary tool names and shortens MCP tools to server:tool', () => {
    expect(toolLabel('Edit')).toBe('Edit')
    expect(toolLabel('mcp__github__create_issue')).toBe('github:create_issue')
    expect(toolLabel('mcp__srv__do')).toBe('srv:do')
    expect(toolLabel('mcp__a__b__c')).toBe('a:b__c')
    expect(toolLabel('mcp__lonely')).toBe('lonely')
    expect(toolLabel('mcp____')).toBe('mcp____')
  })

  it('sanitizes tool names and ignores non-strings', () => {
    expect(toolLabel('Ed\u202eit')).toBe('Edit')
    expect(toolLabel('mcp__ev\u200bil__t\u0000ool')).toBe('evil:tool')
    expect(toolLabel(undefined)).toBe('')
    expect(toolLabel(42)).toBe('')
  })
})

describe('bubbleText', () => {
  it('shows `<tool> <target>` of the current (newest) activity', () => {
    const a = agent(MAIN_AGENT_ID, [
      ['Read', 'old.ts'],
      ['Edit', 'main.ts']
    ])
    expect(bubbleText(subject(), a, session([a]))).toEqual({
      kind: 'tool',
      text: 'Edit main.ts',
      tool: 'Edit'
    })
    const b = agent(MAIN_AGENT_ID, [['Bash', 'npm run']])
    expect(bubbleText(subject(), b, session([b]))?.text).toBe('Bash npm run')
    const c = agent(MAIN_AGENT_ID, [['WebSearch', '(search)']])
    expect(bubbleText(subject(), c, session([c]))?.text).toBe('WebSearch (search)')
    const d = agent(MAIN_AGENT_ID, [['mcp__linear__list_issues']])
    expect(bubbleText(subject(), d, session([d]))?.text).toBe('linear:list_issues')
    const e = agent(MAIN_AGENT_ID, [['Task', 'Explore']])
    expect(bubbleText(subject(), e, session([e]))?.text).toBe('Task Explore')
  })

  it('shows nothing for an idle agent, a missing agent or a character walking out', () => {
    const idle = agent(MAIN_AGENT_ID)
    expect(bubbleText(subject(), idle, session([idle]))).toBeUndefined()
    expect(bubbleText(subject(), undefined, undefined)).toBeUndefined()
    const busy = agent(MAIN_AGENT_ID, [['Edit', 'x.ts']])
    expect(bubbleText(subject(MAIN_AGENT_ID, false), busy, session([busy]))).toBeUndefined()
    const blank = agent(MAIN_AGENT_ID, [['\u200b', '\u202e']])
    expect(bubbleText(subject(), blank, session([blank]))).toBeUndefined()
  })

  it('reads `? approve <tool>` for the agent an approval blocks, with its scoped tool', () => {
    const main = agent(MAIN_AGENT_ID, [['Edit', 'a.ts']])
    const sub = agent('sub-1', [['Bash', 'rm']])
    const s = session([main, sub], {
      waiting: 'approval',
      approval: {
        agentIds: ['sub-1'],
        tools: [{ agentId: 'sub-1', tool: 'Bash', toolUseId: 'sub-1-0' }]
      }
    })
    expect(bubbleText(subject('sub-1'), sub, s)).toEqual({
      kind: 'approval',
      text: `${APPROVAL_PREFIX} Bash`
    })
    // The main agent is not blocked: it keeps its tool bubble.
    expect(bubbleText(subject(), main, s)).toEqual({
      kind: 'tool',
      text: 'Edit a.ts',
      tool: 'Edit'
    })
  })

  it('uses the newest scoped tool of that agent, MCP-shortened', () => {
    const sub = agent('sub-1', [['Read', 'x']])
    const s = session([agent(MAIN_AGENT_ID), sub], {
      waiting: 'approval',
      approval: {
        agentIds: ['sub-1'],
        tools: [
          { agentId: 'sub-1', tool: 'Read' },
          { agentId: 'other', tool: 'Write' },
          { agentId: 'sub-1', tool: 'mcp__github__merge_pr' }
        ]
      }
    })
    expect(bubbleText(subject('sub-1'), sub, s)?.text).toBe('? approve github:merge_pr')
  })

  it('falls back to a generic `? approve` (agent-level or orphaned wait)', () => {
    const main = agent(MAIN_AGENT_ID)
    const agentLevel = session([main], {
      waiting: 'approval',
      approval: { agentIds: [MAIN_AGENT_ID], tools: [] }
    })
    expect(bubbleText(subject(), main, agentLevel)).toEqual({
      kind: 'approval',
      text: APPROVAL_PREFIX
    })
    const orphaned = session([main], {
      waiting: 'approval',
      approval: { agentIds: ['gone'], tools: [{ agentId: 'gone', tool: 'Bash' }], orphaned: true }
    })
    expect(bubbleText(subject(), main, orphaned)?.text).toBe(APPROVAL_PREFIX)
    const malformed = session([main], {
      waiting: 'approval',
      approval: {
        agentIds: [MAIN_AGENT_ID],
        tools: [null, 7, { agentId: MAIN_AGENT_ID, tool: 3 }] as never
      }
    })
    expect(bubbleText(subject(), main, malformed)?.text).toBe(APPROVAL_PREFIX)
  })

  it('an input wait is not an approval', () => {
    const main = agent(MAIN_AGENT_ID, [['Edit', 'a.ts']])
    expect(bubbleText(subject(), main, session([main], { waiting: 'input' }))?.kind).toBe('tool')
  })

  describe('hostile targets are re-sanitized (AC4)', () => {
    const cases: [string, string, string][] = [
      ['bidi override', 'evil\u202egnp.exe', 'evilgnp.exe'],
      ['bidi isolates', '\u2066x\u2069\u200e\u200fy', 'xy'],
      ['zero-width', 'a\u200bb\u200cc\u200dd\ufeffe\u2060f', 'abcdef'],
      ['C0/C1 controls', 'a\u0000b\u0007c\u001b[31md\u009be', 'abc[31mde'],
      ['line breaks and tabs', 'a\nb\tc\r\nd\u0085e\u2028f\u2029g', 'a b c d e f g'],
      ['blank fillers', '\u3164\u115f\u1160\uffa0\u2800x', 'x'],
      ['lone surrogates', '\ud800x\udc00', 'x'],
      ['markup stays literal', '<img src=x onerror=alert(1)>', '<img src=x onerror=alert(1)>'],
      ['script tag', '</script><b>hi</b>', '</script><b>hi</b>'],
      // ZWJ is a format char: stripped (as by ingest), so a family emoji shows as its parts.
      ['emoji', 'deploy 🚀👨\u200d👩\u200d👧', 'deploy 🚀👨👩👧'],
      ['Hangul', '보고서.md', '보고서.md'],
      ['zalgo marks capped', 'Z\u0301\u0302\u0303\u0304o', 'Z\u0301\u0302o']
    ]
    for (const [name, target, want] of cases) {
      it(name, () => {
        const a = agent(MAIN_AGENT_ID, [['Edit', target]])
        const text = bubbleText(subject(), a, session([a]))!.text
        expect(text).toBe(`Edit ${want}`)
        expect(text).not.toMatch(FORBIDDEN)
      })
    }

    it('very long targets are capped before measuring', () => {
      const a = agent(MAIN_AGENT_ID, [['Edit', 'x'.repeat(100_000)]])
      const text = bubbleText(subject(), a, session([a]))!.text
      expect(Array.from(text).length).toBeLessThanOrEqual(5 + 64)
    })

    it('random hostile strings never keep invisible or direction-changing characters', () => {
      const alphabet = [
        'a',
        'Z',
        ' ',
        '\n',
        '\t',
        '\u0000',
        '\u001f',
        '\u007f',
        '\u0085',
        '\u009f',
        '\u00ad',
        '\u061c',
        '\u200b',
        '\u200d',
        '\u200e',
        '\u202a',
        '\u202e',
        '\u2066',
        '\u2069',
        '\u2028',
        '\ufeff',
        '\ud800',
        '\udfff',
        '\u3164',
        '\u2800',
        '\u0301',
        '한',
        '😀',
        '<',
        '>',
        '&'
      ]
      let seed = 12345
      const rand = (n: number): number => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31
        return seed % n
      }
      for (let i = 0; i < 500; i++) {
        let target = ''
        for (let j = 0, len = rand(40); j < len; j++) target += alphabet[rand(alphabet.length)]
        let tool = ''
        for (let j = 0, len = rand(10); j < len; j++) tool += alphabet[rand(alphabet.length)]
        const a = agent(MAIN_AGENT_ID, [[tool, target]])
        const out = bubbleText(subject(), a, session([a]))?.text ?? ''
        expect(out).not.toMatch(FORBIDDEN)
        expect(out).toBe(out.trim())
        expect(out).not.toMatch(/ {2}/)
      }
    })
  })

  it('cleanBubbleText ignores non-strings', () => {
    expect(cleanBubbleText(undefined)).toBe('')
    expect(cleanBubbleText({})).toBe('')
  })
})

// --- layout -----------------------------------------------------------------------------------

const view = (scale: number, dpr: number, left = 0, top = 0): OverlayView => ({
  scale,
  dpr,
  left,
  top,
  width: Math.round((480 * scale) / dpr + 2 * left) * dpr,
  height: Math.round((272 * scale) / dpr + 2 * top) * dpr
})

const bmeasure = (v: OverlayView): ((t: string) => number) => mono(bubbleFontSize(v) * 0.62)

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

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const inside = (b: Box, v: OverlayView): boolean =>
  b.x >= 0 && b.y >= 0 && b.x + b.w <= v.width && b.y + b.h <= v.height

function seatedOffice(text = 'Edit some-file-name.ts'): BubbleRequest[] {
  return CLUSTERS.flatMap((c) =>
    c.seats.map((s) => {
      const p = seatPosition(c.index, { kind: 'seat', index: s.index })
      return req(`${c.index}/${s.index}`, p.x, p.y, { pose: p.pose, text, isMain: s.index === 0 })
    })
  )
}

const plates: Nameplate[] = CLUSTERS.map((c) => ({
  cluster: c.index,
  sessionId: `s${c.index}`,
  text: 'W'.repeat(64),
  x: c.nameplatePx.x,
  y: c.nameplatePx.y
}))

const COMBOS: [number, number][] = [
  [1, 1],
  [2, 1],
  [3, 1],
  [4, 1],
  [1, 1.5],
  [2, 1.5],
  [2, 2],
  [3, 2],
  [4, 2]
]

describe('layoutBubbles', () => {
  it('puts the bubble right above the head, tail pointing at it', () => {
    const v = view(3, 1)
    const [b] = layoutBubbles([req('a', 160, 128)], [], v, bmeasure(v))
    const top = (128 + POSE_OFFSET.standDown.y + 1) * 3
    expect(b.tipX).toBe((160 + CHARACTER_WIDTH / 2) * 3)
    expect(b.tipY).toBe(top)
    expect(b.slot).toBe(0)
    expect(b.tail).toBeGreaterThan(0)
    expect(b.y + b.h + b.tail).toBe(top)
    expect(b.x + b.w / 2).toBeCloseTo(b.tipX, -1)
    expect(b.tailX).toBeGreaterThan(b.x)
    expect(b.tailX).toBeLessThan(b.x + b.w)
    expect(b.text).toBe('Edit main.ts')
    expect(b.textX).toBeGreaterThan(b.x)
    expect(b.textY).toBe(b.y + b.h / 2)
  })

  it('applies the letterbox offset (CSS px × dpr) like the nameplates', () => {
    const v = view(2, 2, 10, 7)
    const [b] = layoutBubbles([req('a', 160, 128)], [], v, bmeasure(v))
    expect(b.tipX).toBe(20 + (160 + 8) * 2)
    expect(b.tipY).toBe(14 + (128 - 8 + 1) * 2)
  })

  it('truncates long text with … to the maximum bubble width', () => {
    for (const [scale, dpr] of COMBOS) {
      const v = view(scale, dpr)
      const [b] = layoutBubbles(
        [req('a', 160, 128, { text: `Edit ${'very-long-file-name-'.repeat(5)}.ts` })],
        [],
        v,
        bmeasure(v)
      )
      expect(b.text.endsWith(ELLIPSIS)).toBe(true)
      expect(b.w).toBeLessThanOrEqual(BUBBLE_MAX_WORLD_WIDTH * scale + 1)
    }
  })

  it('approval bubbles keep `? approve` whole and the tool readable at every combo (QA m19)', () => {
    for (const [scale, dpr] of COMBOS) {
      const v = view(scale, dpr)
      const m = bmeasure(v)
      const approve = (text: string): string =>
        layoutBubbles([req('a', 160, 128, { kind: 'approval', text })], [], v, m)[0].text
      for (const tool of ['Write', 'Bash', 'WebFetch', 'MultiEdit', 'TodoWrite']) {
        expect(approve(`${APPROVAL_PREFIX} ${tool}`)).toBe(`${APPROVAL_PREFIX} ${tool}`)
      }
      // A long tool is cut, never the prefix.
      const long = approve(`${APPROVAL_PREFIX} github:create_pull_request_review`)
      expect(long.startsWith(`${APPROVAL_PREFIX} github:`)).toBe(true)
      expect(long.endsWith(ELLIPSIS)).toBe(true)
      expect(approve(APPROVAL_PREFIX)).toBe(APPROVAL_PREFIX)
      // Tool bubbles keep the 80-world-px cap.
      const [t] = layoutBubbles(
        [req('t', 160, 128, { text: `${APPROVAL_PREFIX} github:create_pull_request_review` })],
        [],
        v,
        m
      )
      expect(t.w).toBeLessThanOrEqual(BUBBLE_MAX_WORLD_WIDTH * scale + 1)
    }
  })

  it('an approval bubble is never wider than the prefix + tool allowance or the overlay', () => {
    const v = view(1, 1.5)
    const m = bmeasure(v)
    const [b] = layoutBubbles(
      [req('a', 160, 128, { kind: 'approval', text: `${APPROVAL_PREFIX} ${'x'.repeat(60)}` })],
      [],
      v,
      m
    )
    const pad = b.textX - b.x
    expect(b.w).toBeLessThanOrEqual(
      Math.ceil(m(`${APPROVAL_PREFIX} ${'M'.repeat(APPROVAL_TOOL_CHARS)}`)) + 2 * pad
    )
    const narrow = { ...v, width: 60 }
    const [c] = layoutBubbles(
      [req('a', 0, 128, { kind: 'approval', text: `${APPROVAL_PREFIX} Write` })],
      [],
      narrow,
      m
    )
    expect(c.w).toBeLessThanOrEqual(60)
  })

  it('shows at most one bubble per character', () => {
    const v = view(2, 1)
    const out = layoutBubbles([req('a', 160, 128), req('a', 300, 128)], [], v, bmeasure(v))
    expect(out).toHaveLength(1)
  })

  it('moves a bubble aside or up instead of overlapping a neighbour', () => {
    const v = view(2, 1)
    const out = layoutBubbles([req('a', 160, 128), req('b', 176, 128)], [], v, bmeasure(v))
    expect(out).toHaveLength(2)
    expect(intersects(out[0], out[1])).toBe(false)
    expect(out.map((b) => b.slot)).toContain(0)
  })

  it('avoids nameplates and other obstacles', () => {
    const v = view(2, 1)
    const head = (128 - 8) * 2
    const obstacle: Box = { x: 300, y: head - 30, w: 80, h: 30 }
    const [b] = layoutBubbles([req('a', 160, 128)], [obstacle], v, bmeasure(v))
    expect(intersects(b, obstacle)).toBe(false)
    expect(b.slot).not.toBe(0)
  })

  it('drops tool bubbles with no free spot, but always shows an approval bubble (on top)', () => {
    const v = view(2, 1)
    const wall: Box = { x: 0, y: 0, w: v.width, h: v.height }
    expect(layoutBubbles([req('a', 160, 128)], [wall], v, bmeasure(v))).toEqual([])
    const out = layoutBubbles(
      [req('a', 160, 128), req('b', 160, 128, { kind: 'approval', text: '? approve Bash' })],
      [wall],
      v,
      bmeasure(v)
    )
    expect(out.map((b) => b.key)).toEqual(['b'])
  })

  it('approval wins the spot over a tool bubble and is drawn last', () => {
    const v = view(1, 1)
    // Ten characters on one tile: only a few can be shown.
    const crowd = Array.from({ length: 10 }, (_, i) => req(`k${i}`, 160, 128))
    crowd.push(req('zz', 160, 128, { kind: 'approval', text: '? approve Bash' }))
    const out = layoutBubbles(crowd, [], v, bmeasure(v))
    expect(out.length).toBeLessThan(crowd.length)
    expect(out[out.length - 1].key).toBe('zz')
    expect(out[out.length - 1].slot).toBe(0)
  })

  it('keeps last frame’s spots and priority (no hopping)', () => {
    const v = view(2, 1)
    const reqs = [req('a', 160, 128), req('b', 176, 128)]
    const first = layoutBubbles(reqs, [], v, bmeasure(v))
    const slots = new Map(first.map((b) => [b.key, b.slot]))
    // 'b' was shown at a non-zero slot; with 'a' gone it would take slot 0, but keeps its spot.
    const bSlot = slots.get('b')!
    const again = layoutBubbles([reqs[1]], [], v, bmeasure(v), slots)
    expect(again[0].slot).toBe(bSlot)
    // A newcomer does not push out a bubble that was already shown.
    const crowd = Array.from({ length: 12 }, (_, i) =>
      req(`k${String(i).padStart(2, '0')}`, 160, 128)
    )
    const shown = layoutBubbles(crowd.slice(5), [], v, bmeasure(v))
    const prev = new Map(shown.map((b) => [b.key, b.slot]))
    const later = layoutBubbles(crowd, [], v, bmeasure(v), prev)
    for (const b of shown) expect(later.find((x) => x.key === b.key)?.slot).toBe(b.slot)
    expect(BUBBLE_SLOTS).toBe(9)
  })

  it('follows a walker: the bubble moves with the character', () => {
    const v = view(3, 2)
    const a = layoutBubbles([req('w', 100, 150)], [], v, bmeasure(v))[0]
    const b = layoutBubbles([req('w', 117, 141)], [], v, bmeasure(v))[0]
    expect(b.tipX - a.tipX).toBe(17 * 3)
    expect(b.tipY - a.tipY).toBe(-9 * 3)
    expect(b.x - a.x).toBe(17 * 3)
  })

  it('clamps bubbles inside the canvas at the room edges (top row, right wall)', () => {
    for (const [scale, dpr] of COMBOS) {
      const v = view(scale, dpr)
      const rack = PLACES.find((p) => p.kind === 'RACK')!
      const out = layoutBubbles(
        [
          req('top', rack.tile.x * TILE, rack.tile.y * TILE, {
            pose: 'standUp',
            text: 'Bash npm run'
          }),
          req('right', (RACK.x + 6) * TILE, 64, { text: 'Edit '.repeat(20) }),
          req('left', 0, 40, { text: 'Read '.repeat(20) })
        ],
        [],
        v,
        bmeasure(v)
      )
      expect(out).toHaveLength(3)
      for (const b of out) expect(inside(b, v), `${b.key} at ${scale}/${dpr}`).toBe(true)
    }
  })

  for (const [scale, dpr] of COMBOS) {
    it(`full office at scale ${scale} dpr ${dpr}: no overlaps among bubbles + nameplates, all inside`, () => {
      const v = view(scale, dpr)
      const labels = layoutLabels(plates, 3, v, mono(fontSize(v) * 0.62))
      const reqs = seatedOffice()
      reqs[5] = { ...reqs[5], kind: 'approval', text: '? approve Bash' }
      const out = layoutBubbles(reqs, labels, v, bmeasure(v))
      expect(out.find((b) => b.key === reqs[5].key)?.kind).toBe('approval')
      for (const b of out) {
        expect(inside(b, v), b.key).toBe(true)
        for (const l of labels) expect(intersects(b, l), `${b.key} over ${l.sessionId}`).toBe(false)
        for (const o of out)
          if (o !== b) expect(intersects(b, o), `${b.key} × ${o.key}`).toBe(false)
      }
      // Space allows most bubbles at every view but the cramped scale 1 / dpr 1.5.
      const min = scale === 1 && dpr === 1.5 ? 10 : scale * dpr >= 2 && scale >= 2 ? 24 : 20
      expect(out.length).toBeGreaterThanOrEqual(min)
    })
  }

  it('one busy character per cluster: every bubble straight above its head', () => {
    for (const [scale, dpr] of COMBOS) {
      const v = view(scale, dpr)
      const labels = layoutLabels(plates, 0, v, mono(fontSize(v) * 0.62))
      const reqs = seatedOffice('Edit main.ts').filter((r) => r.key.endsWith('/0'))
      const out = layoutBubbles(reqs, labels, v, bmeasure(v))
      expect(out).toHaveLength(8)
      for (const b of out) expect(b.tail, `${b.key} ${scale}/${dpr}`).toBeGreaterThan(0)
    }
  })
})

describe('bubbleRequests / bubbleSignature / withoutText', () => {
  const chars = [
    {
      key: 'b',
      x: 1,
      y: 2,
      pose: 'sitUp' as const,
      isMain: false,
      bubble: { kind: 'tool' as const, text: 'Edit x' }
    },
    { key: 'a', x: 3, y: 4, pose: 'sitDown' as const, isMain: true, bubble: undefined },
    {
      key: 'c',
      x: 5,
      y: 6,
      pose: 'standUp' as const,
      isMain: false,
      bubble: { kind: 'approval' as const, text: '? approve' }
    }
  ]

  it('lists characters with a bubble in key order', () => {
    expect(bubbleRequests(chars).map((r) => r.key)).toEqual(['b', 'c'])
  })

  it('signature changes with position, pose, kind or text — not otherwise', () => {
    const base = bubbleSignature(bubbleRequests(chars))
    expect(bubbleSignature(bubbleRequests(chars))).toBe(base)
    const moved = chars.map((c) => (c.key === 'b' ? { ...c, x: 2 } : c))
    expect(bubbleSignature(bubbleRequests(moved))).not.toBe(base)
    const retext = chars.map((c) =>
      c.key === 'b' ? { ...c, bubble: { kind: 'tool' as const, text: 'Edit y' } } : c
    )
    expect(bubbleSignature(bubbleRequests(retext))).not.toBe(base)
    const idle = chars.map((c) => (c.key === 'a' ? { ...c, x: 99 } : c))
    expect(bubbleSignature(bubbleRequests(idle))).toBe(base)
  })

  it('withoutText drops the text only', () => {
    const v = view(2, 1)
    const [b] = layoutBubbles([req('a', 160, 128, { text: 'Bash secret-ish' })], [], v, bmeasure(v))
    const box = withoutText(b)
    expect(Object.keys(box)).not.toContain('text')
    expect(JSON.stringify(box)).not.toContain('Bash')
    expect(box).toMatchObject({ key: 'a', kind: 'tool', x: b.x, y: b.y, w: b.w, h: b.h })
  })
})

describe('drawBubbles', () => {
  function fakeCtx(): {
    ctx: OverlayContext
    calls: string[]
    measuredCount: () => number
  } {
    const calls: string[] = []
    let measured = 0
    const ctx = {
      canvas: { width: 960, height: 544 },
      font: '',
      fillStyle: '' as string | CanvasGradient | CanvasPattern,
      textBaseline: 'alphabetic' as CanvasTextBaseline,
      clearRect: () => calls.push('clear'),
      fillRect: () => calls.push('rect'),
      fillText: (text: string) => calls.push(`text ${text}`),
      measureText: (text: string) => {
        measured++
        return { width: graphemes(text).length * 7 } as TextMetrics
      }
    } satisfies OverlayContext
    return { ctx, calls, measuredCount: () => measured }
  }

  it('draws boxes and text with fillRect / fillText only, never clearing the labels', () => {
    const { ctx, calls } = fakeCtx()
    const v = view(2, 1)
    const out = drawBubbles(
      ctx,
      [req('a', 100, 128), req('b', 300, 128, { kind: 'approval', text: '? approve Bash' })],
      [],
      v
    )
    expect(out.map((b) => b.key)).toEqual(['a', 'b'])
    expect(calls).not.toContain('clear')
    expect(calls.filter((c) => c.startsWith('text '))).toEqual([
      'text Edit main.ts',
      'text ? approve Bash'
    ])
    expect(ctx.font).toBe(`${bubbleFontSize(v)}px ui-monospace, 'SF Mono', Menlo, monospace`)
    expect(ctx.textBaseline).toBe('middle')
  })

  it('does nothing without bubbles, and caches text widths across frames', () => {
    const { ctx, calls, measuredCount } = fakeCtx()
    expect(drawBubbles(ctx, [], [], view(2, 1))).toEqual([])
    expect(calls).toEqual([])
    const cache = new Map<string, number>()
    const reqs = [req('a', 100, 128, { text: 'Edit ' + 'x'.repeat(60) })]
    drawBubbles(ctx, reqs, [], view(2, 1), undefined, cache)
    const first = measuredCount()
    drawBubbles(ctx, reqs, [], view(2, 1), undefined, cache)
    expect(measuredCount()).toBe(first)
  })
})

describe('sim wiring', () => {
  const state = (s: SessionState): { sessions: Record<string, SessionState> } => ({
    sessions: { [s.id]: s }
  })

  it('present characters carry their bubble; idle ones none; leavers lose it', () => {
    const world = createWorld()
    const main = agent(MAIN_AGENT_ID, [['Edit', 'main.ts']])
    const idle = agent('sub-1')
    reconcile(world, state(session([main, idle])))
    expect(world.characters.get('sess/main')?.bubble).toEqual({
      kind: 'tool',
      text: 'Edit main.ts',
      tool: 'Edit'
    })
    expect(world.characters.get('sess/sub-1')?.bubble).toBeUndefined()
    reconcile(
      world,
      state(
        session([main, agent('sub-1', [['Bash', 'git status']])], {
          waiting: 'approval',
          approval: { agentIds: ['sub-1'], tools: [{ agentId: 'sub-1', tool: 'Bash' }] }
        })
      )
    )
    expect(world.characters.get('sess/sub-1')?.bubble).toEqual({
      kind: 'approval',
      text: '? approve Bash'
    })
    reconcile(world, { sessions: {} })
    for (const c of world.characters.values()) expect(c.bubble).toBeUndefined()
  })

  it('a walker to the rack keeps its bubble and the request follows its position', () => {
    const world = createWorld()
    reconcile(world, state(session([agent(MAIN_AGENT_ID)])))
    reconcile(world, state(session([agent(MAIN_AGENT_ID, [['Bash', 'npm test']])])))
    const c = world.characters.get('sess/main')!
    expect(c.state).toBe('walkingToPlace')
    const seen = new Set<string>()
    for (let i = 0; i < 60 * 15 && c.state !== 'atPlace'; i++) {
      step(world, 1 / 60)
      const [r] = bubbleRequests(world.characters.values())
      expect(r).toMatchObject({ key: c.key, text: 'Bash npm test', x: c.x, y: c.y, pose: c.pose })
      seen.add(`${r.x},${r.y}`)
    }
    expect(c.state).toBe('atPlace')
    expect(seen.size).toBeGreaterThan(20)
  })
})

describe('nameplates read as their own cluster’s (QA US-004 m18)', () => {
  const sprites: Box[] = [
    ...PLACES.map((p) => ({
      x: p.tile.x * TILE + POSE_OFFSET.standUp.x,
      y: p.tile.y * TILE + POSE_OFFSET.standUp.y,
      w: CHARACTER_WIDTH,
      h: CHARACTER_HEIGHT
    })),
    ...CLUSTERS.flatMap((cluster) =>
      [
        ...cluster.seats.map((s) => ({ kind: 'seat' as const, index: s.index })),
        ...cluster.overflow.map((_, i) => ({ kind: 'overflow' as const, index: i }))
      ].map((ref) => {
        const pos = seatPosition(cluster.index, ref)
        return {
          x: pos.x + POSE_OFFSET[pos.pose].x,
          y: pos.y + POSE_OFFSET[pos.pose].y,
          w: CHARACTER_WIDTH,
          h: CHARACTER_HEIGHT
        }
      })
    )
  ]

  it('the anchor sits 5 px above the aisle middle, below its own cluster', () => {
    for (const c of CLUSTERS) expect(c.nameplatePx.y).toBe((c.rect.y + 4) * TILE + 8)
  })

  for (const [scale, dpr] of COMBOS) {
    it(`scale ${scale} dpr ${dpr}: nearer its own seated characters than the next row, tick up, nothing covered`, () => {
      const v = view(scale, dpr)
      const labels = layoutLabels(plates, 0, v, mono(fontSize(v) * 0.62))
      for (const label of labels) {
        const cluster = CLUSTERS.find((c) => `s${c.index}` === label.sessionId)!
        const ownBottom = (cluster.rect.y + 3) * TILE + POSE_OFFSET.sitUp.y + CHARACTER_HEIGHT
        const nextTop = (cluster.rect.y + 6) * TILE + POSE_OFFSET.sitDown.y
        const top = label.y / scale
        const bottom = (label.y + label.h) / scale
        expect(top - ownBottom, `${label.sessionId} gap to own row`).toBeLessThan(nextTop - bottom)
        const tick = nameplateTick(label)
        expect(tick.y + tick.h).toBe(label.y)
        expect(Math.abs(tick.x + tick.w / 2 - (label.x + label.w / 2))).toBeLessThanOrEqual(1)
        for (const box of [label, tick]) {
          const world = { x: box.x / scale, y: box.y / scale, w: box.w / scale, h: box.h / scale }
          for (const s of sprites) expect(intersects(world, s)).toBe(false)
        }
      }
    })
  }
})

// --- QA US-005 m20: the drawer toggle (≡) is an obstacle ----------------------------------------

describe('QA m20: bubbles avoid the drawer toggle', () => {
  /** The toggle's CSS rect (top/right 0.5rem, 2rem square) in a `cssW × cssH` stage at (0,0). */
  const toggleRect = (cssW: number): ElementRect => ({
    left: cssW - 40,
    top: 8,
    right: cssW - 8,
    bottom: 40
  })
  const realView = (cssW: number, cssH: number, dpr: number): OverlayView => {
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

  it('domObstacle maps the client rect to overlay device px, rounded outwards and clipped', () => {
    const v = { dpr: 1.5, width: 750, height: 480 }
    expect(
      domObstacle(
        { left: 460, top: 8, right: 492, bottom: 40 },
        { left: 0, top: 0, right: 500, bottom: 320 },
        v
      )
    ).toEqual({ x: 690, y: 12, w: 48, h: 48 })
    // Relative to the overlay's own position on the page.
    expect(
      domObstacle(
        { left: 10.3, top: 20.6, right: 20.2, bottom: 30.1 },
        { left: 10, top: 20, right: 0, bottom: 0 },
        { dpr: 1, width: 100, height: 100 }
      )
    ).toEqual({ x: 0, y: 0, w: 11, h: 11 })
    // Clipped to the overlay; nothing for a hidden (zero-size) or outside element.
    expect(
      domObstacle(
        { left: 90, top: -5, right: 120, bottom: 5 },
        { left: 0, top: 0, right: 0, bottom: 0 },
        { dpr: 1, width: 100, height: 100 }
      )
    ).toEqual({ x: 90, y: 0, w: 10, h: 5 })
    expect(
      domObstacle(
        { left: 5, top: 5, right: 5, bottom: 5 },
        { left: 0, top: 0, right: 500, bottom: 320 },
        v
      )
    ).toBeUndefined()
    expect(
      domObstacle(
        { left: 900, top: 5, right: 950, bottom: 30 },
        { left: 0, top: 0, right: 0, bottom: 0 },
        v
      )
    ).toBeUndefined()
  })

  it('a top-right bubble moves out from under the toggle (or is dropped), at every DPR', () => {
    let moved = 0
    for (const dpr of [1, 1.5, 2]) {
      for (const [cssW, cssH] of [
        [496, 320],
        [640, 420],
        [1000, 640]
      ]) {
        const v = realView(cssW, cssH, dpr)
        const toggle = domObstacle(toggleRect(cssW), { left: 0, top: 0, right: 0, bottom: 0 }, v)!
        const m = bmeasure(v)
        // Characters near the top-right corner, whose natural bubble spot is under the toggle.
        for (let wx = 480 - 20; wx >= 480 - 80; wx -= 4) {
          for (const wy of [6, 20, 34]) {
            const r = req('a', wx, wy, { text: 'Grep engine' })
            const [natural] = layoutBubbles([r], [], v, m)
            if (!intersects(natural, toggle)) continue
            const [b] = layoutBubbles([r], [toggle], v, m)
            if (!b) continue // a tool bubble with no free spot is dropped, never hidden
            moved++
            expect(intersects(b, toggle), `${cssW}x${cssH}@${dpr} ${wx},${wy}`).toBe(false)
            expect(inside(b, v)).toBe(true)
          }
        }
      }
    }
    expect(moved).toBeGreaterThan(10)
  })

  it('the full office keeps tool bubbles off the toggle; nameplates never reach it', () => {
    for (const dpr of [1, 1.5, 2]) {
      for (const [cssW, cssH] of [
        [496, 320],
        [640, 420]
      ]) {
        const v = realView(cssW, cssH, dpr)
        const toggle = domObstacle(toggleRect(cssW), { left: 0, top: 0, right: 0, bottom: 0 }, v)!
        const labels = layoutLabels(plates, 1, v, mono(fontSize(v) * 0.62))
        for (const l of labels) expect(intersects(l, toggle)).toBe(false)
        const out = layoutBubbles(seatedOffice(), [...labels, toggle], v, bmeasure(v))
        expect(out.length).toBeGreaterThan(0)
        for (const b of out) if (b.kind === 'tool') expect(intersects(b, toggle)).toBe(false)
      }
    }
  })
})
