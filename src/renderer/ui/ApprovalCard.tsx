import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { approvalAnchors } from './approvalAnchors'
import { cardChanges } from './approvalArming'
import { useApprovalCards } from './approvalHooks'
import {
  APPROVAL_ARM_DELAY_MS,
  armsAt,
  canAnswer,
  countdownText,
  layoutCards,
  queueText,
  spotMoved,
  type ApprovalCardModel,
  type CardBox
} from './approvalModel'

/** Countdown refresh: one tick per second, only while a card is mounted (no idle timers). */
const TICK_MS = 1000

/** The wall clock, re-read once a second while the calling card is shown. */
function useSecondClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(id)
  }, [])
  return now
}

/** Typing in a field is never interrupted by a card taking the focus. */
function isEditing(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
}

/**
 * One approval card (command-center US-003): the oldest pending permission request of an
 * app-started run, with the tool name, the input preview (React text only), the time left until
 * the timeout denial and how many requests of the run wait. Both buttons stay disabled for
 * APPROVAL_ARM_DELAY_MS after the card mounts (sec CC-US003-M1: a double click on the previous
 * card in the same spot cannot answer this one unseen) and again after any card goes away or
 * moves (sec CC-US003-L2: a card sliding under the cursor cannot either); then Deny, which comes
 * first, takes the focus (unless the user is typing in a field), so Enter / Space is the safe
 * answer. Both buttons are disabled once one is pressed; the card goes away when the
 * next snapshot no longer lists the request (and the run's next request, if any, takes its place
 * as a new card). There is no "allow all": each request is answered on its own.
 */
export function ApprovalCard({
  card,
  placement,
  cardRef
}: {
  card: ApprovalCardModel
  placement: 'office' | 'panel'
  cardRef?: React.Ref<HTMLDivElement>
}): React.JSX.Element {
  const now = useSecondClock()
  const [armed, setArmed] = useState(false)
  const [decided, setDecided] = useState(false)
  const denyRef = useRef<HTMLButtonElement>(null)
  const mountedAt = useRef(Number.POSITIVE_INFINITY)
  const id = useId()
  const queue = queueText(card.count)
  const enabled = canAnswer(armed, decided)

  useLayoutEffect(() => {
    mountedAt.current = performance.now()
    // This card goes away: the others may now sit where it was (sec CC-US003-L2). Noted in the
    // same commit that removes it, before any further pointer or key event is handled.
    return () => cardChanges.note()
  }, [])

  useEffect(() => {
    // In the (scrolling) Command panel the new card is brought into view.
    if (placement === 'panel') denyRef.current?.scrollIntoView({ block: 'nearest' })
    // A new request mounts a new card; any card going away or moving re-arms every card.
    let timer: number | undefined
    const schedule = (): void => {
      window.clearTimeout(timer)
      const wait = armsAt(mountedAt.current, cardChanges.last()) - performance.now()
      if (wait <= 0) {
        setArmed(true)
        return
      }
      setArmed(false)
      timer = window.setTimeout(schedule, Math.min(wait, APPROVAL_ARM_DELAY_MS))
    }
    schedule()
    const unsubscribe = cardChanges.subscribe(schedule)
    return () => {
      unsubscribe()
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    // A disabled button cannot hold the focus: Deny takes it once the card is armed.
    if (!armed || isEditing(document.activeElement)) return
    denyRef.current?.focus({ preventScroll: true })
  }, [armed])

  function decide(decision: 'allow' | 'deny'): void {
    // Also by the clock: a change noted since the last render already disarms.
    if (!canAnswer(armed, decided)) return
    if (performance.now() < armsAt(mountedAt.current, cardChanges.last())) return
    setDecided(true)
    window.pixelOffice
      .decideRun({ runId: card.runId, requestId: card.requestId, decision })
      .catch((err: unknown) => {
        // Main may not have heard it: the user can answer again (the timeout still denies).
        console.error('[pixel-office] decideRun failed', err)
        setDecided(false)
      })
  }

  return (
    <div
      ref={cardRef}
      className={`approval-card approval-card-${placement}${armed ? '' : ' approval-card-arming'}`}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={card.preview ? `${id}-preview` : undefined}
      data-testid="approval-card"
      data-placement={placement}
      data-run-id={card.runId}
      data-request-id={card.requestId}
      data-armed={armed ? 'true' : 'false'}
    >
      <p id={`${id}-title`} className="approval-title">
        Allow <span className="approval-tool">{card.tool}</span>?
        {placement === 'office' && <span className="approval-project"> · {card.project}</span>}
      </p>
      {card.preview && (
        <p id={`${id}-preview`} className="approval-preview" data-testid="approval-preview">
          {card.preview}
        </p>
      )}
      <p className="approval-meta">
        <span data-testid="approval-countdown">
          Auto-deny in {countdownText(card.deadline, now)}
        </span>
        {queue && (
          <span className="approval-queue" data-testid="approval-queue">
            {queue}
          </span>
        )}
      </p>
      <div className="approval-actions">
        <button
          type="button"
          ref={denyRef}
          className="approval-deny"
          disabled={!enabled}
          onClick={() => decide('deny')}
        >
          Deny
        </button>
        <button
          type="button"
          className="approval-allow"
          disabled={!enabled}
          onClick={() => decide('allow')}
        >
          Allow
        </button>
        {!armed && <span className="approval-arm" aria-hidden="true" />}
      </div>
    </div>
  )
}

/** The office's approval cards: one per waiting run whose character is in the office. */
export function OfficeApprovalCards(): React.JSX.Element | null {
  const cards = useApprovalCards()
  const signature = useSyncExternalStore(approvalAnchors.subscribe, approvalAnchors.signature)
  const anchored = new Set(signature === '' ? [] : signature.split('\u0000'))
  // Stable order (by run) so the first card keeps its spot and later ones move aside (QA F3).
  const shown = cards
    .filter((c) => c.sessionId !== undefined && anchored.has(c.sessionId))
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
  const elements = useRef(new Map<string, HTMLDivElement>())
  const lastSpots = useRef(new Map<string, { left: number; top: number }>())
  // What the layout needs, as a value: the effect re-runs only when it changes.
  const layoutKey = JSON.stringify(shown.map((c) => [c.requestId, c.sessionId ?? '', c.count]))

  // All cards are placed together (none overlaps another), by writing their style from the
  // anchor store: a walking character moves its card without a React render.
  useLayoutEffect(() => {
    const entries = JSON.parse(layoutKey) as Array<[string, string, number]>
    if (entries.length === 0) return
    const place = (): void => {
      const boxes: CardBox[] = []
      let area: HTMLElement | null = null
      for (const [requestId, sessionId] of entries) {
        const el = elements.current.get(requestId)
        const anchor = approvalAnchors.get(sessionId)
        if (!el || !anchor) continue
        area ??= el.parentElement
        boxes.push({ key: requestId, anchor, width: el.offsetWidth, height: el.offsetHeight })
      }
      if (!area) return
      const spots = layoutCards(boxes, area.clientWidth, area.clientHeight)
      let moved = false
      for (const [key, spot] of spots) {
        const el = elements.current.get(key)
        if (!el) continue
        el.style.left = `${spot.left}px`
        el.style.top = `${spot.top}px`
        if (spotMoved(lastSpots.current.get(key), spot)) moved = true
        lastSpots.current.set(key, spot)
      }
      for (const key of [...lastSpots.current.keys()]) {
        if (!spots.has(key)) lastSpots.current.delete(key)
      }
      // A card placed somewhere else (sec CC-US003-L2): every card re-arms.
      if (moved) cardChanges.note()
    }
    place()
    return approvalAnchors.subscribe(place)
  }, [layoutKey])

  if (shown.length === 0) return null
  return (
    <>
      {shown.map((card) => (
        <ApprovalCard
          key={card.requestId}
          card={card}
          placement="office"
          cardRef={(el) => {
            if (el) elements.current.set(card.requestId, el)
            else elements.current.delete(card.requestId)
          }}
        />
      ))}
    </>
  )
}
