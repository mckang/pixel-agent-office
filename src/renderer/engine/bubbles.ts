// Speech bubbles (office-renderer US-005, ADR-003 §1/§2, design §3 `bubbles.ts`). Pure: no DOM.
// A busy character shows `<tool> <target>` above its head; a character blocked on a tool
// approval shows `? approve <tool>`; an idle one shows nothing. The target is already minimised
// and sanitized by ingest (no command arguments, URL paths, search patterns); the text is
// sanitized again here before it can reach `fillText` (the overlay never uses DOM/HTML).
// `layoutBubbles` places them in device pixels: above the head (following walkers), shifted up
// or sideways to avoid other bubbles and the nameplates, clamped inside the overlay; approval
// bubbles go first and are always shown, others are dropped when there is no free spot.
// glanceability US-008: other characters' heads (and a waiting character's `!` marker) are soft
// obstacles — a spot covering one is used only when no clear spot exists; `hideTargets` shows
// the tool name only.
// office-life US-004: two characters chatting on a break take turns showing a wordless `chat`
// bubble with a fixed symbol (CHAT_SYMBOLS only, never session data). Chat bubbles are placed
// after every real bubble and are skipped when they would overlap one, a nameplate or an
// approval cue (a waiting character's marker / raised hand): real bubbles always win.
// US-004 T2: the symbol is a small pixel sprite (sprites.ts `CHAT_SPRITES`) drawn at the world's
// integer scale, the bubble sized to it; a walking character showing a cue (marker / raised
// hand) is a hard obstacle for chat bubbles only (real bubbles ignore walkers, as before).
// US-004 T3 (integration E2E F1): chat bubbles are decorative, so they take only their default
// slot (centred, straight above the speaker: no lifted slot, no long leader) or are skipped, and
// the floor highlight of a waiting cluster is a hard obstacle for them (`chatKeepOut`).
// tenx-board US-004: a still character's 10x role tag (beside its head) is a soft obstacle too,
// listed under the character's own key (its own bubble, above the head, never avoids it).
import type { AgentState, SessionState } from '../../shared/types'
import { currentActivityOf, isHandRaised } from './actions'
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from './characters'
import { clusterTintRect, MARKER_BUBBLE_LIFT } from './cues'
import type { OverlayView } from './render/overlay'
import type { TagSubject } from './roles'
import { shownTagSpots } from './roleTagGuard'
import { CHAT_SPRITES } from './sprites'
import { sanitizeLabel, truncateToWidth } from './text'

/**
 * `tool`: what the agent runs now. `approval`: it waits for the user to approve a tool. `chat`:
 * a wordless chat symbol (US-004).
 */
export type BubbleKind = 'tool' | 'approval' | 'chat'

/**
 * The only symbols a chat bubble ever shows (US-004 AC3: no generated text, no session data).
 * Ids of the pixel sprites in `CHAT_SPRITES` (never drawn as text).
 */
export const CHAT_SYMBOLS: readonly string[] = ['…', '☕', '♪']

export interface BubbleContent {
  kind: BubbleKind
  /** Sanitized, not yet truncated (that depends on the overlay's scale). */
  text: string
  /**
   * The tool label alone (possibly empty), present only when `text` also carries a target: what
   * the bubble says while targets are hidden (US-008).
   */
  tool?: string
}

/** The character fields bubble text depends on. */
export interface BubbleSubject {
  agentId: string
  isMain: boolean
  /** False while the character walks out (removed from the snapshot): no bubble. */
  present: boolean
}

export const APPROVAL_PREFIX = '? approve'

/** Combining marks kept after one base character (as main's `sanitizeDisplay`: no "Zalgo"). */
const MAX_MARKS = 2
const MARK = /\p{M}/u

/** `sanitizeLabel` (controls, format, bidi, fillers removed; line breaks → space) + mark cap. */
export function cleanBubbleText(text: unknown): string {
  let out = ''
  let marks = 0
  for (const ch of sanitizeLabel(text)) {
    if (MARK.test(ch)) {
      if (marks >= MAX_MARKS) continue
      marks++
    } else {
      marks = 0
    }
    out += ch
  }
  return out.trim()
}

/**
 * Display name of a tool: MCP tools (`mcp__<server>__<tool>`) read `server:tool`, everything
 * else is the (sanitized) name as sent.
 */
export function toolLabel(tool: unknown): string {
  if (typeof tool !== 'string') return ''
  if (tool.startsWith('mcp__')) {
    const rest = tool.slice('mcp__'.length)
    const split = rest.indexOf('__')
    if (split > 0 && split < rest.length - 2) {
      const server = cleanBubbleText(rest.slice(0, split))
      const name = cleanBubbleText(rest.slice(split + 2))
      if (server && name) return `${server}:${name}`
    }
    const short = cleanBubbleText(rest.replace(/^_+|_+$/g, ''))
    if (short) return short
  }
  return cleanBubbleText(tool)
}

/** The tool an approval wait is tied to for this agent (the newest scoped call), if any. */
function approvalTool(session: SessionState | undefined, agentId: string): string {
  const tools = session?.approval?.tools
  if (!Array.isArray(tools)) return ''
  for (let i = tools.length - 1; i >= 0; i--) {
    const ref = tools[i] as unknown
    if (typeof ref !== 'object' || ref === null) continue
    const { agentId: owner, tool } = ref as { agentId?: unknown; tool?: unknown }
    if (owner !== agentId) continue
    const label = toolLabel(tool)
    if (label) return label
  }
  return ''
}

/**
 * What the character's bubble says: `? approve <tool>` (or `? approve`) while an approval
 * blocks it, `<tool> <target>` while its agent runs a tool, nothing when idle or walking out.
 */
export function bubbleText(
  character: BubbleSubject,
  agent: AgentState | undefined,
  session: SessionState | undefined
): BubbleContent | undefined {
  if (!character.present) return undefined
  if (isHandRaised(session, character.agentId, character.isMain)) {
    const tool = approvalTool(session, character.agentId)
    return { kind: 'approval', text: tool ? `${APPROVAL_PREFIX} ${tool}` : APPROVAL_PREFIX }
  }
  const activity = currentActivityOf(agent)
  if (!activity) return undefined
  const tool = toolLabel(activity.tool)
  const target = cleanBubbleText(activity.target)
  const text = [tool, target].filter(Boolean).join(' ')
  if (!text) return undefined
  return target ? { kind: 'tool', text, tool } : { kind: 'tool', text }
}

/**
 * The text a bubble shows: everything, or with `hideTargets` the tool name only (an approval
 * never carries a target). Empty: no bubble (a target without a tool name is never shown).
 */
export function shownBubbleText(bubble: BubbleContent, hideTargets: boolean): string {
  if (!hideTargets || bubble.kind === 'approval') return bubble.text
  return bubble.tool ?? bubble.text
}

export interface BubbleOptions {
  /** US-008 privacy toggle: tool bubbles show the tool name only. */
  hideTargets?: boolean
}

/** One bubble to place: a character with something to say, at its current world position. */
export interface BubbleRequest {
  key: string
  kind: BubbleKind
  text: string
  /** World px of the character (tile top-left plus offset, as drawn). */
  x: number
  y: number
  pose: Pose
  isMain: boolean
  /**
   * World px the tip moves up from the head: a character with an approval marker (glanceability
   * US-001) gets its bubble above the marker, so the marker is never covered. 0 / absent: head.
   */
  lift?: number
}

/** Characters with a bubble, in key order (stable across frames). */
export function bubbleRequests(
  characters: Iterable<{
    key: string
    x: number
    y: number
    pose: Pose
    isMain: boolean
    bubble?: BubbleContent
    /** `waiting`: the character shows the approval marker (bubble goes above it). */
    attention?: string | null
    /** Chat symbol shown while chatting (US-004); a real bubble of the character wins. */
    chat?: string
  }>,
  options: BubbleOptions = {}
): BubbleRequest[] {
  const hideTargets = options.hideTargets === true
  const out: BubbleRequest[] = []
  for (const c of characters) {
    const content: BubbleContent | undefined =
      c.bubble ??
      (c.chat !== undefined && CHAT_SYMBOLS.includes(c.chat)
        ? { kind: 'chat', text: c.chat }
        : undefined)
    if (!content) continue
    const text = shownBubbleText(content, hideTargets)
    if (!text) continue
    out.push({
      key: c.key,
      kind: content.kind,
      text,
      x: c.x,
      y: c.y,
      pose: c.pose,
      isMain: c.isMain,
      ...(c.attention === 'waiting' && { lift: MARKER_BUBBLE_LIFT })
    })
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * Changes whenever any bubble's text, kind or anchor changes, or a head obstacle appears, moves
 * or goes (the overlay redraws only then).
 */
export function bubbleSignature(
  requests: readonly BubbleRequest[],
  heads: readonly HeadObstacle[] = [],
  keepOut: readonly Box[] = []
): string {
  const bubbles = requests
    .map(
      (r) => `${r.key}\u0000${r.kind}\u0000${r.x},${r.y},${r.pose},${r.lift ?? 0}\u0000${r.text}`
    )
    .join('\u0001')
  const withHeads =
    heads.length === 0
      ? bubbles
      : `${bubbles}\u0002${heads.map((h) => `${h.key}\u0000${h.x},${h.y},${h.w},${h.h}${h.cue ? '!' : ''}${h.moving ? '~' : ''}`).join('\u0001')}`
  if (keepOut.length === 0) return withHeads
  return `${withHeads}\u0004${keepOut.map((b) => `${b.x},${b.y},${b.w},${b.h}`).join('\u0001')}`
}

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/**
 * World px areas a chat bubble never enters (US-004 T3): the floor highlight of every waiting
 * cluster (`clusterTintRect`), so a chat symbol is never read as part of an approval wait.
 */
export function chatKeepOut(waitingClusters: Iterable<number>): Box[] {
  const out: Box[] = []
  for (const cluster of waitingClusters) {
    const rect = clusterTintRect(cluster)
    if (rect) out.push({ x: rect.x, y: rect.y, w: rect.w, h: rect.h })
  }
  return out
}

/**
 * A character's head in world px (US-008, ADR-004 §8, m21): a soft obstacle for the other
 * characters' bubbles. Includes the raised hand of a blocked character and, while it waits for
 * an approval, its `!` marker in both pulse frames (US-001 QA F2).
 */
export interface HeadObstacle extends Box {
  /** Character key: a bubble never avoids its own head. */
  key: string
  /**
   * An approval cue (the `!` marker of a waiting character, or a raised hand): a chat bubble
   * never covers it (US-004 AC3).
   */
  cue?: true
  /**
   * A walking character showing a cue (US-004 T2): a hard obstacle for chat bubbles only, never
   * a soft head obstacle for real bubbles (their placement ignores walkers).
   */
  moving?: true
}

/**
 * Head rows / columns of the 16 × 24 frame: the hair outline starts on row 4 (standing; row 5
 * seated) and the chin ends by row 12; the face spans columns 3–12. A raised arm uses columns
 * 12–15 from row 0.
 */
const HEAD_TOP_ROW = 4
const HEAD_END_ROW = 13
const HEAD_LEFT_COL = 3
const HEAD_END_COL = 13
const RAISED_HAND_END_COL = CHARACTER_WIDTH

/**
 * Head obstacles of the characters standing still (seated, or standing at the rack / shelf).
 * Walkers are left out: they pass under bubbles in a moment, and avoiding them would make every
 * bubble they pass hop away and back. Stable across sprite frames (the marker box covers both
 * pulse frames), so it changes only when a character arrives, leaves or its cue changes.
 * Exception (US-004 T2): a walker showing a cue (`!` marker or raised hand) is listed with
 * `moving`, so chat bubbles never cover it; its box spans the whole frame width (the raised arm
 * is mirrored when walking left) from the marker / hand top down to the chin.
 * A still character with a 10x role also lists its tag box (US-004), after its head.
 */
export function headObstacles(
  characters: Iterable<
    TagSubject & {
      state: string
      present: boolean
      raisedHand: boolean
    }
  >
): HeadObstacle[] {
  const out: HeadObstacle[] = []
  const list = [...characters]
  // Tags where the renderer draws them (moved / left out in crowded spots; none once off).
  const tags = shownTagSpots(list)
  for (const c of list) {
    if (!c.present) continue
    const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
    if (c.state !== 'seated' && c.state !== 'atPlace') {
      if (c.attention !== 'waiting' && !c.raisedHand) continue
      const top = c.attention === 'waiting' ? 1 - MARKER_BUBBLE_LIFT : 0
      out.push({
        key: c.key,
        x: c.x + offset.x,
        y: c.y + offset.y + top,
        w: CHARACTER_WIDTH,
        // One row more than the head: the walk cycle may bob by a pixel.
        h: HEAD_END_ROW + 1 - top,
        cue: true,
        moving: true
      })
      continue
    }
    const top = c.attention === 'waiting' ? 1 - MARKER_BUBBLE_LIFT : c.raisedHand ? 0 : HEAD_TOP_ROW
    const right = c.raisedHand ? RAISED_HAND_END_COL : HEAD_END_COL
    out.push({
      key: c.key,
      x: c.x + offset.x + HEAD_LEFT_COL,
      y: c.y + offset.y + top,
      w: right - HEAD_LEFT_COL,
      h: HEAD_END_ROW - top,
      ...((c.attention === 'waiting' || c.raisedHand) && { cue: true as const })
    })
    // The role tag (US-004): soft, never a cue (approval cues stay hard for chat bubbles only).
    const tag = tags.get(c.key)
    if (tag) out.push({ key: c.key, ...tag })
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

export interface Bubble extends Box {
  key: string
  kind: BubbleKind
  /** Truncated text (never exposed through the E2E scene summary). */
  text: string
  /**
   * Text origin (left, middle baseline), device px. Chat bubbles: top-left of the symbol sprite,
   * drawn with `iconScale` device px per sprite pixel.
   */
  textX: number
  textY: number
  /** Chat bubbles only: device px per sprite pixel (the world's integer scale). */
  iconScale?: number
  /**
   * Device px of the point the tail points at (top of the character's frame, or of its approval
   * marker).
   */
  tipX: number
  tipY: number
  /** Device px x where the tail leaves the box bottom. */
  tailX: number
  /** Tail height under the box (0 when the box had to be clamped over the head). */
  tail: number
  /** Candidate position used (kept next frame when still free, so bubbles don't hop). */
  slot: number
}

/** A bubble's geometry and kind without its text (for the E2E scene summary). */
export function withoutText(bubble: Bubble): Omit<Bubble, 'text'> {
  const copy: Partial<Bubble> = { ...bubble }
  delete copy.text
  return copy as Omit<Bubble, 'text'>
}

/** Widest bubble in world px (about 4–5 desks), text included. */
export const BUBBLE_MAX_WORLD_WIDTH = 80

/**
 * Approval bubbles may grow past `BUBBLE_MAX_WORLD_WIDTH` so the tool still reads at scale 1
 * (US-005 QA m19): room for `? approve ` plus this many (wide) characters of the tool name. Only
 * the tool part is truncated; the prefix always stays whole.
 */
export const APPROVAL_TOOL_CHARS = 12

/** Bubble font size in device px: a little smaller than nameplates, legible at scale 1. */
export function bubbleFontSize(view: Pick<OverlayView, 'scale' | 'dpr'>): number {
  return Math.max(Math.round(10 * view.dpr), Math.round(5 * view.scale))
}

/** Lifts (straight above the head, then one or two bubble heights higher) tried in order. */
const LIFTS = 3
/** Candidate positions per bubble: each lift × (centred, extending right, extending left). */
export const BUBBLE_SLOTS = LIFTS * 3

/** `? approve <tool>` within `maxWidth`: the tool is truncated first, the prefix kept whole. */
function approvalBubbleText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number
): string {
  const lead = `${APPROVAL_PREFIX} `
  if (!text.startsWith(lead) || measure(text) <= maxWidth) {
    return truncateToWidth(text, maxWidth, measure)
  }
  const tool = truncateToWidth(text.slice(lead.length), maxWidth - measure(lead), measure)
  const out = tool ? lead + tool : APPROVAL_PREFIX
  // Proportional fallback fonts may not add up exactly: never exceed the cap.
  return measure(out) <= maxWidth ? out : truncateToWidth(text, maxWidth, measure)
}

const overlaps = (a: Box, b: Box, margin: number): boolean =>
  a.x < b.x + b.w + margin &&
  b.x < a.x + a.w + margin &&
  a.y < b.y + b.h + margin &&
  b.y < a.y + a.h + margin

const overlapArea = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value))

/**
 * Bubble boxes in device px for `view`. `obstacles` (nameplates, "+N") are avoided like other
 * bubbles; `previous` maps keys drawn last time to their slot (those keep priority and their
 * spot). Order of placement: approval bubbles, then bubbles shown last time, then main agents,
 * then by key. A non-approval bubble with no free spot is dropped; an approval bubble always
 * shows (at its least-covered candidate). At most one bubble per character.
 * `heads` (world px, US-008) are soft: among the free spots, one covering no other character's
 * head is taken whenever there is one (the previous spot first); otherwise the free spot
 * covering the least head area. They never cause a bubble to be dropped.
 * Chat bubbles (US-004) are placed after all tool and approval bubbles; for them the approval
 * cues among `heads` and the `keepOut` areas (world px, see `chatKeepOut`) are hard obstacles.
 * A chat bubble only ever takes its default slot (0: centred straight above the speaker); when
 * that is not free it is dropped (US-004 T3).
 */
export function layoutBubbles(
  requests: readonly BubbleRequest[],
  obstacles: readonly Box[],
  view: OverlayView,
  measure: (text: string) => number,
  previous: ReadonlyMap<string, number> = new Map(),
  heads: readonly HeadObstacle[] = [],
  keepOut: readonly Box[] = []
): Bubble[] {
  const size = bubbleFontSize(view)
  const padX = Math.max(2, Math.round(size * 0.4))
  const textHeight = Math.round(size * 1.35)
  const tail = Math.max(2, Math.round(size * 0.35))
  const gap = Math.max(1, Math.round(view.dpr))
  const originX = Math.round(view.left * view.dpr)
  const originY = Math.round(view.top * view.dpr)
  const maxText = Math.max(0, BUBBLE_MAX_WORLD_WIDTH * view.scale - 2 * padX)
  const approvalMaxText = Math.min(
    Math.max(0, view.width - 2 * padX),
    Math.max(maxText, measure(`${APPROVAL_PREFIX} ${'M'.repeat(APPROVAL_TOOL_CHARS)}`))
  )

  // Chat bubbles (US-004) always after every real one: real bubbles win placement.
  const rank = (r: BubbleRequest): number =>
    (r.kind === 'approval' ? 0 : r.kind === 'tool' ? 4 : 8) +
    (previous.has(r.key) ? 0 : 2) +
    (r.isMain ? 0 : 1)
  const order = [...new Map(requests.map((r) => [r.key, r])).values()].sort(
    (a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )

  const headBoxes: HeadObstacle[] = heads.map((head) => {
    const x = Math.round(originX + head.x * view.scale)
    const y = Math.round(originY + head.y * view.scale)
    return {
      key: head.key,
      x,
      y,
      w: Math.round(originX + (head.x + head.w) * view.scale) - x,
      h: Math.round(originY + (head.y + head.h) * view.scale) - y,
      ...(head.cue && { cue: true as const }),
      ...(head.moving && { moving: true as const })
    }
  })
  // Walkers (only listed when they show a cue) are never soft obstacles: real bubble placement
  // is exactly what it was without them.
  const softBoxes = headBoxes.filter((head) => head.moving !== true)
  // Approval cues, still or walking, and the waiting clusters' highlights are hard obstacles
  // for chat bubbles (US-004 AC3, T3).
  const toDevice = (area: Box): Box => {
    const x = Math.round(originX + area.x * view.scale)
    const y = Math.round(originY + area.y * view.scale)
    return {
      x,
      y,
      w: Math.round(originX + (area.x + area.w) * view.scale) - x,
      h: Math.round(originY + (area.y + area.h) * view.scale) - y
    }
  }
  const chatHard: Box[] = [
    ...headBoxes.filter((head) => head.cue === true),
    ...keepOut.map(toDevice)
  ]
  // Chat symbols are pixel sprites at the world's integer scale with a 2 world px margin.
  const iconScale = Math.max(1, Math.round(view.scale))
  const iconPad = 2 * iconScale

  const placed: Bubble[] = []
  for (const request of order) {
    const icon = request.kind === 'chat' ? CHAT_SPRITES[request.text] : undefined
    // Only the CHAT_SYMBOLS sprites can be drawn in a chat bubble; anything else is dropped.
    if (request.kind === 'chat' && (!icon || !CHAT_SYMBOLS.includes(request.text))) continue
    const text = icon
      ? request.text
      : request.kind === 'approval'
        ? approvalBubbleText(request.text, approvalMaxText, measure)
        : truncateToWidth(request.text, maxText, measure)
    if (!text) continue
    const w = icon ? icon.w * iconScale + 2 * iconPad : Math.ceil(measure(text)) + 2 * padX
    const h = icon ? icon.h * iconScale + 2 * iconPad : textHeight
    const offset = POSE_OFFSET[request.pose] ?? { x: 0, y: 0 }
    const tipX = Math.round(originX + (request.x + offset.x + CHARACTER_WIDTH / 2) * view.scale)
    const lift = Number.isFinite(request.lift) ? Math.max(0, request.lift!) : 0
    const tipY = Math.round(originY + (request.y + offset.y + 1 - lift) * view.scale)
    const inset = Math.min(Math.round(w / 2), tail + padX)

    const candidates: Box[] = []
    for (let lift = 0; lift < LIFTS; lift++) {
      const bottom = tipY - tail - lift * (h + gap)
      for (const left of [tipX - Math.round(w / 2), tipX - inset, tipX - w + inset]) {
        candidates.push({
          x: clamp(left, 0, Math.max(0, view.width - w)),
          y: clamp(bottom - h, 0, Math.max(0, view.height - h)),
          w,
          h
        })
      }
    }
    const blockers =
      request.kind === 'chat' ? [...obstacles, ...placed, ...chatHard] : [...obstacles, ...placed]
    const others = softBoxes.filter((head) => head.key !== request.key)
    const free = (box: Box): boolean => blockers.every((b) => !overlaps(box, b, gap))
    const headCover = (box: Box): number =>
      others.reduce((sum, head) => sum + overlapArea(box, head), 0)
    const before = previous.get(request.key)
    // The previous spot first (no hopping), then the candidates in order. A chat bubble has its
    // default slot only (decorative: never lifted on a leader, never shifted sideways).
    const tryOrder = request.kind === 'chat' ? [0] : candidates.map((_, i) => i)
    if (request.kind !== 'chat' && before !== undefined && candidates[before]) {
      tryOrder.unshift(before)
    }
    let slot = -1
    let best = Infinity
    for (const i of tryOrder) {
      if (!free(candidates[i])) continue
      const covered = headCover(candidates[i])
      if (covered < best) {
        best = covered
        slot = i
        if (covered === 0) break
      }
    }
    if (slot < 0) {
      // Tool and chat bubbles with no free spot are dropped; approvals always show.
      if (request.kind !== 'approval') continue
      let bestHard = Infinity
      candidates.forEach((box, i) => {
        const covered = blockers.reduce((sum, b) => sum + overlapArea(box, b), 0)
        const soft = headCover(box)
        if (covered < bestHard || (covered === bestHard && soft < best)) {
          bestHard = covered
          best = soft
          slot = i
        }
      })
    }
    const box = candidates[slot]
    const bottom = box.y + box.h
    const tailHeight = tipY - bottom >= tail ? tail : 0
    placed.push({
      key: request.key,
      kind: request.kind,
      text,
      ...box,
      ...(icon
        ? { textX: box.x + iconPad, textY: box.y + iconPad, iconScale }
        : { textX: box.x + padX, textY: box.y + box.h / 2 }),
      tipX,
      tipY,
      tailX: clamp(tipX, box.x + tail + 1, box.x + box.w - tail - 1),
      tail: tailHeight,
      slot
    })
  }
  // Draw order: chat first, approval bubbles last (on top if one had to overlap), else by key.
  const layer = (kind: BubbleKind): number => (kind === 'approval' ? 2 : kind === 'tool' ? 1 : 0)
  return placed.sort(
    (a, b) => layer(a.kind) - layer(b.kind) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
}
