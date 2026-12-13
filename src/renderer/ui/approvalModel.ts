// Approval card model (command-center US-003): which approval card each live app-started run
// shows, its countdown text, where it sits next to its character, and the office's view of a run
// waiting for an answer (the existing approval cue on the run's character).
// Pure: no DOM, no React. Every string from main (tool, preview, project) is sanitised and capped
// again here before it becomes React text.
import {
  APPROVAL_PREVIEW_MAX_CHARS,
  MAIN_AGENT_ID,
  type OfficeState,
  type RunView,
  type SessionState
} from '../../shared/types'
import { ELLIPSIS, sanitizeLabel } from '../engine/text'
import { isLiveRun, PROJECT_NAME_MAX_CHARS } from './commandModel'

/** Longest tool name shown (main caps it at 64 too). */
export const APPROVAL_TOOL_MAX_CHARS = 64

/**
 * A new card keeps Allow and Deny disabled this long (sec CC-US003-M1): the second click of a
 * double click on the previous card (or a held Enter) can never answer a request not yet seen.
 */
export const APPROVAL_ARM_DELAY_MS = 500

/** A card's buttons answer only once armed and before an answer was sent. */
export const canAnswer = (armed: boolean, decided: boolean): boolean => armed && !decided

/**
 * When a card mounted at `mountedAt` may answer (sec CC-US003-L2/L3): APPROVAL_ARM_DELAY_MS after
 * the later of its own mount and the last time its own on-screen rect changed (`lastChangeAt`),
 * so a card that slides under the cursor never takes the second click of a double click.
 */
export const armsAt = (mountedAt: number, lastChangeAt: number): number =>
  Math.max(mountedAt, lastChangeAt) + APPROVAL_ARM_DELAY_MS

/**
 * Display-safe `text` in at most `maxChars` code points; a longer text keeps `maxChars - 1` and
 * ends in `…` (QA F5: two long tool names sharing a prefix never look complete and equal).
 */
export function labelWithCut(text: unknown, maxChars: number): string {
  const label = sanitizeLabel(text, maxChars + 1)
  const chars = Array.from(label)
  if (chars.length <= maxChars) return label
  return `${chars.slice(0, maxChars - 1).join('')}${ELLIPSIS}`
}

/**
 * Where a run's approval card is shown (INT-4, real-CLI M1): while the Command panel (the drawer)
 * is shown, always in the run's row, because the open drawer would lie over a card on the
 * character; otherwise on the character when it is in the office (`anchored`), else in the row
 * (the closed drawer's toggle then says so, QA F4). One place per card, never both: the office
 * and the panel both derive it from the same two inputs.
 */
export function cardPlace(anchored: boolean, panelShown: boolean): 'office' | 'panel' {
  return anchored && !panelShown ? 'office' : 'panel'
}

/** Shown on a run row while its approval card stands on its character in the office. */
export const APPROVAL_IN_OFFICE_TEXT = 'Waiting for your approval — see its character.'

/** The head (oldest) request of one run's queue, as its card shows it. */
export interface ApprovalCardModel {
  runId: string
  /** Project display name of the run. */
  project: string
  /** The run's session (its character carries the card), once known. */
  sessionId?: string
  requestId: string
  tool: string
  /** '' when the input has no command / path / URL / pattern. */
  preview: string
  /** Main clock (ms since the epoch) of the timeout denial. */
  deadline: number
  /** Requests of this run waiting (≥ 1): the card shows `1 of N` when more than one. */
  count: number
}

const ID_SHAPE = /^[A-Za-z0-9-]{1,64}$/

/**
 * One card per live run with pending requests: the oldest request (main lists them oldest
 * first), plus how many wait. Malformed entries are skipped; ended runs never show a card (main
 * denied their requests).
 */
export function approvalCards(runs: readonly RunView[] | undefined): ApprovalCardModel[] {
  const out: ApprovalCardModel[] = []
  for (const run of runs ?? []) {
    if (!run || !isLiveRun(run.status) || typeof run.id !== 'string' || !ID_SHAPE.test(run.id)) {
      continue
    }
    const pending = Array.isArray(run.pending)
      ? run.pending.filter(
          (p) =>
            p !== null &&
            typeof p === 'object' &&
            typeof p.requestId === 'string' &&
            ID_SHAPE.test(p.requestId) &&
            typeof p.deadline === 'number' &&
            Number.isFinite(p.deadline)
        )
      : []
    const head = pending[0]
    if (!head) continue
    const sessionId =
      typeof run.sessionId === 'string' && run.sessionId !== '' ? run.sessionId : undefined
    out.push({
      runId: run.id,
      project: sanitizeLabel(run.projectName, PROJECT_NAME_MAX_CHARS) || '—',
      ...(sessionId !== undefined && { sessionId }),
      requestId: head.requestId,
      tool: labelWithCut(head.tool, APPROVAL_TOOL_MAX_CHARS) || 'Tool',
      preview: sanitizeLabel(head.preview, APPROVAL_PREVIEW_MAX_CHARS),
      deadline: head.deadline,
      count: pending.length
    })
  }
  return out
}

/**
 * Time left until the timeout denial: `4:59`, `0:07`, `0:00` (whole seconds rounded up, so the
 * card reads `0:00` only once the deadline has passed).
 */
export function countdownText(deadline: number, now: number): string {
  const left = Number.isFinite(deadline) && Number.isFinite(now) ? deadline - now : 0
  const total = Math.max(0, Math.ceil(left / 1000))
  const s = total % 60
  const m = Math.floor(total / 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

/** `1 of 3` when more requests of the run wait behind the shown one, else ''. */
export function queueText(count: number): string {
  return Number.isInteger(count) && count > 1 ? `1 of ${count}` : ''
}

/**
 * Sessions of live runs with a pending request (the office tracks their characters' positions
 * for the cards).
 */
export function waitingRunSessions(runs: readonly RunView[] | undefined): Set<string> {
  const out = new Set<string>()
  for (const card of approvalCards(runs)) if (card.sessionId) out.add(card.sessionId)
  return out
}

/**
 * The office's view of `state` with every session of a run waiting for an answer marked as
 * waiting for an approval of its main agent (the existing approval cue: raised hand, `!`
 * marker, cluster tint, wait age). Sessions already waiting for an approval (their own
 * Notification event) are left as they are. `firstSeen` remembers when the renderer first saw
 * each run waiting (`runId` → ms) so the wait age keeps counting across snapshots; entries of runs
 * no longer waiting are dropped. Returns `state` itself when nothing changes.
 */
export function withRunApprovals(
  state: OfficeState,
  firstSeen: Map<string, number>,
  now: number
): OfficeState {
  const cards = approvalCards(state.runs)
  const waitingRuns = new Set(cards.map((c) => c.runId))
  for (const runId of [...firstSeen.keys()]) if (!waitingRuns.has(runId)) firstSeen.delete(runId)
  let sessions: Record<string, SessionState> | undefined
  for (const card of cards) {
    if (!firstSeen.has(card.runId)) firstSeen.set(card.runId, now)
    const sid = card.sessionId
    if (!sid || !Object.hasOwn(state.sessions, sid)) continue
    const session = state.sessions[sid]
    if (!session || session.waiting === 'approval') continue
    sessions ??= { ...state.sessions }
    sessions[sid] = {
      ...session,
      waiting: 'approval',
      approval: { agentIds: [MAIN_AGENT_ID], tools: [] },
      waitingSince: firstSeen.get(card.runId) ?? now
    }
  }
  return sessions ? { ...state, sessions } : state
}

/** Where a character is on screen: CSS px inside the office area. */
export interface CharacterAnchor {
  /** Horizontal centre of the character. */
  x: number
  /** Top and bottom of its sprite. */
  top: number
  bottom: number
}

/** Room kept free between the card and the character (above its `!` marker), CSS px. */
export const CARD_GAP = 6
/** Minimum distance from the office's edges, CSS px. */
export const CARD_MARGIN = 6

/**
 * Top-left (CSS px) of a `width × height` card on a character in a `areaWidth × areaHeight`
 * office: centred above its head (clear of the marker), below its feet when there is no room
 * above, always inside the area (clamped to the margins).
 */
export function cardPlacement(input: {
  anchor: CharacterAnchor
  width: number
  height: number
  areaWidth: number
  areaHeight: number
}): { left: number; top: number } {
  const { anchor, width, height, areaWidth, areaHeight } = input
  const clamp = (value: number, max: number): number =>
    Math.max(CARD_MARGIN, Math.min(value, Math.max(CARD_MARGIN, max)))
  const left = clamp(anchor.x - width / 2, areaWidth - width - CARD_MARGIN)
  const above = anchor.top - CARD_GAP - height
  const top =
    above >= CARD_MARGIN
      ? above
      : clamp(anchor.bottom + CARD_GAP / 2, areaHeight - height - CARD_MARGIN)
  return { left: Math.round(left), top: Math.round(top) }
}

/** A card to lay out: its character's anchor and its rendered size. */
export interface CardBox {
  key: string
  anchor: CharacterAnchor
  width: number
  height: number
}

interface Spot {
  left: number
  top: number
}

/** Candidate positions tried per card before giving up on a free spot. */
const LAYOUT_TRIES = 64
/** Offset per card when no free spot exists (a tiny office with many cards). */
export const CARD_CASCADE = 24

/**
 * Positions of several cards in the office (QA F3): each card in `boxes` order starts at its own
 * `cardPlacement` and, if it would overlap a card placed before it, moves to the nearest free
 * spot beside, below or above the cards in the way, always inside the office. When some card
 * finds no free spot that way (a small office), all cards are stacked in columns instead (QA
 * RV-2: no card covers another's buttons); only when even that does not fit are cards cascaded
 * by CARD_CASCADE per card.
 */
export function layoutCards(
  boxes: readonly CardBox[],
  areaWidth: number,
  areaHeight: number
): Map<string, Spot> {
  const out = new Map<string, Spot>()
  const placed: Array<Spot & { width: number; height: number }> = []
  const clamp = (value: number, max: number): number =>
    Math.round(Math.max(CARD_MARGIN, Math.min(value, Math.max(CARD_MARGIN, max))))
  for (const box of boxes) {
    const { width, height } = box
    const natural = cardPlacement({ anchor: box.anchor, width, height, areaWidth, areaHeight })
    const clampLeft = (left: number): number => clamp(left, areaWidth - width - CARD_MARGIN)
    const clampTop = (top: number): number => clamp(top, areaHeight - height - CARD_MARGIN)
    const blocker = (spot: Spot): (typeof placed)[number] | undefined =>
      placed.find(
        (r) =>
          spot.left < r.left + r.width + CARD_GAP &&
          r.left < spot.left + width + CARD_GAP &&
          spot.top < r.top + r.height + CARD_GAP &&
          r.top < spot.top + height + CARD_GAP
      )
    const distance = (spot: Spot): number =>
      Math.hypot(spot.left - natural.left, spot.top - natural.top)
    const queue: Spot[] = [natural]
    const seen = new Set<string>()
    let best: Spot | undefined
    for (let tries = 0; tries < LAYOUT_TRIES && queue.length > 0; tries++) {
      const spot = queue.shift()!
      const id = `${spot.left},${spot.top}`
      if (seen.has(id)) continue
      seen.add(id)
      const r = blocker(spot)
      if (!r) {
        if (!best || distance(spot) < distance(best)) best = spot
        continue
      }
      queue.push(
        { left: clampLeft(r.left + r.width + CARD_GAP), top: spot.top },
        { left: clampLeft(r.left - width - CARD_GAP), top: spot.top },
        { left: spot.left, top: clampTop(r.top + r.height + CARD_GAP) },
        { left: spot.left, top: clampTop(r.top - height - CARD_GAP) }
      )
    }
    if (!best) {
      const stacked = stackCards(boxes, areaWidth, areaHeight)
      if (stacked) return stacked
    }
    const spot = best ?? {
      left: clampLeft(natural.left + placed.length * CARD_CASCADE),
      top: clampTop(natural.top + placed.length * CARD_CASCADE)
    }
    placed.push({ ...spot, width, height })
    out.set(box.key, spot)
  }
  return out
}

/**
 * All cards in `boxes` order stacked top to bottom with CARD_GAP between them, in as few columns
 * as fit the office (one column: each card keeps its natural left; more: side by side from the
 * left margin, each column as wide as the widest card). Undefined when no column count fits.
 */
function stackCards(
  boxes: readonly CardBox[],
  areaWidth: number,
  areaHeight: number
): Map<string, Spot> | undefined {
  const roomW = areaWidth - 2 * CARD_MARGIN
  const roomH = areaHeight - 2 * CARD_MARGIN
  const widest = Math.max(...boxes.map((b) => b.width))
  const natural = new Map(
    boxes.map((b) => [
      b.key,
      cardPlacement({ anchor: b.anchor, width: b.width, height: b.height, areaWidth, areaHeight })
    ])
  )
  const heightOf = (group: readonly CardBox[]): number =>
    group.reduce((sum, b) => sum + b.height, 0) + (group.length - 1) * CARD_GAP
  for (let columns = 1; columns <= boxes.length; columns++) {
    if (columns * widest + (columns - 1) * CARD_GAP > roomW) return undefined
    const perColumn = Math.ceil(boxes.length / columns)
    const groups: CardBox[][] = []
    for (let i = 0; i < boxes.length; i += perColumn) groups.push(boxes.slice(i, i + perColumn))
    if (groups.some((g) => heightOf(g) > roomH)) continue
    const out = new Map<string, Spot>()
    groups.forEach((group, column) => {
      // One column stays near the characters: it starts as low as its natural tops allow.
      const naturalTop = Math.min(...group.map((b) => natural.get(b.key)!.top))
      let top =
        columns === 1
          ? Math.max(CARD_MARGIN, Math.min(naturalTop, areaHeight - CARD_MARGIN - heightOf(group)))
          : CARD_MARGIN
      for (const b of group) {
        const left =
          columns === 1 ? natural.get(b.key)!.left : CARD_MARGIN + column * (widest + CARD_GAP)
        out.set(b.key, { left: Math.round(left), top: Math.round(top) })
        top += b.height + CARD_GAP
      }
    })
    return out
  }
  return undefined
}

/** Whether two placements differ (a card moved). */
export const spotMoved = (a: Spot | undefined, b: Spot): boolean =>
  a !== undefined && (a.left !== b.left || a.top !== b.top)

/** Cards shown in the Command panel: their run's character is not in the office. */
export function panelCardCount(
  cards: readonly ApprovalCardModel[],
  anchored: ReadonlySet<string>
): number {
  let n = 0
  for (const card of cards) if (card.sessionId === undefined || !anchored.has(card.sessionId)) n++
  return n
}

/** Name of the drawer toggle; it says so while approvals wait in the closed panel (QA F4). */
export function drawerToggleLabel(panelApprovals: number, open: boolean): string {
  if (open || !Number.isInteger(panelApprovals) || panelApprovals <= 0) return 'Toggle panels'
  return `Toggle panels (${panelApprovals} approval${panelApprovals === 1 ? '' : 's'} waiting)`
}
