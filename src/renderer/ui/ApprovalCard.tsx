import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { flushSync } from 'react-dom'
import { approvalAnchors } from './approvalAnchors'
import { cardLayout, createCardArm, type CardRect } from './approvalArming'
import { useApprovalCards, usePanelShown } from './approvalHooks'
import {
  APPROVAL_ARM_DELAY_MS,
  canAnswer,
  cardPlace,
  countdownText,
  layoutCards,
  queueText,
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

/** The card's box on screen (zeros while its drawer is hidden). */
function rectOf(el: HTMLElement | null): CardRect {
  if (!el) return { left: 0, top: 0, width: 0, height: 0 }
  const r = el.getBoundingClientRect()
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

/**
 * One approval card (command-center US-003): the oldest pending permission request of an
 * app-started run, with the tool name, the input preview (React text only), the time left until
 * the timeout denial and how many requests of the run wait. Both buttons stay disabled for
 * APPROVAL_ARM_DELAY_MS after the card mounts (sec CC-US003-M1: a double click on the previous
 * card in the same spot cannot answer this one unseen) and again after its own on-screen rect
 * changes (sec CC-US003-L2/L3: a card sliding under the cursor cannot either; cards elsewhere
 * coming and going leave it armed, L4); then Deny, which comes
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
  cardRef?: (el: HTMLDivElement | null) => void
}): React.JSX.Element {
  const now = useSecondClock()
  const [armed, setArmed] = useState(false)
  const [decided, setDecided] = useState(false)
  const denyRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [arm] = useState(() => createCardArm())
  /** The armed state as last rendered, for the out-of-React re-checks. */
  const armedNow = useRef(false)
  /** Re-runs the arm timer (set by the arming effect). */
  const rearm = useRef<() => void>(() => undefined)
  const id = useId()
  const queue = queueText(card.count)
  const enabled = canAnswer(armed, decided)

  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el
      cardRef?.(el)
    },
    [cardRef]
  )

  useLayoutEffect(() => {
    arm.mount(rectOf(rootRef.current))
    // This card going away may move the others: they re-read their rects (after the commit).
    return () => cardLayout.poke()
  }, [arm])

  // Every commit of this card (mount, countdown, queue): its size or its neighbours may change.
  useLayoutEffect(() => {
    cardLayout.poke()
  })

  useEffect(() => {
    // In the (scrolling) Command panel the new card is brought into view.
    if (placement === 'panel') denyRef.current?.scrollIntoView({ block: 'nearest' })
    // Arms APPROVAL_ARM_DELAY_MS after mount, and again after each move of its own rect.
    let timer: number | undefined
    const schedule = (): void => {
      window.clearTimeout(timer)
      const wait = arm.armsAt() - performance.now()
      if (wait <= 0) {
        armedNow.current = true
        setArmed(true)
        return
      }
      if (armedNow.current) {
        armedNow.current = false
        // Rendered disabled before any later pointer or key event is handled.
        flushSync(() => setArmed(false))
      }
      timer = window.setTimeout(schedule, Math.min(wait, APPROVAL_ARM_DELAY_MS))
    }
    const check = (): void => {
      if (arm.observe(rectOf(rootRef.current))) schedule()
    }
    rearm.current = schedule
    schedule()
    check()
    const unsubscribe = cardLayout.subscribe(check)
    const poke = (): void => cardLayout.poke()
    const resize = new ResizeObserver(poke)
    if (rootRef.current) resize.observe(rootRef.current)
    window.addEventListener('resize', poke)
    document.addEventListener('scroll', poke, { capture: true, passive: true })
    return () => {
      unsubscribe()
      resize.disconnect()
      window.removeEventListener('resize', poke)
      document.removeEventListener('scroll', poke, { capture: true })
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
    if (!canAnswer(armed, decided)) return
    // The live rect and the clock: a move no observer has reported yet refuses and re-arms.
    if (!arm.mayAnswer(rectOf(rootRef.current))) {
      armedNow.current = false
      setArmed(false)
      rearm.current()
      return
    }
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
      ref={setRoot}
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

/**
 * The office's approval cards: one per waiting run whose character is in the office, while the
 * drawer is closed (INT-4: with it open, the cards sit in the run rows instead).
 */
export function OfficeApprovalCards(): React.JSX.Element | null {
  const cards = useApprovalCards()
  const signature = useSyncExternalStore(approvalAnchors.subscribe, approvalAnchors.signature)
  const panelShown = usePanelShown()
  const anchored = new Set(signature === '' ? [] : signature.split('\u0000'))
  // Stable order (by run) so the first card keeps its spot and later ones move aside (QA F3).
  const shown = cards
    .filter(
      (c) =>
        c.sessionId !== undefined && cardPlace(anchored.has(c.sessionId), panelShown) === 'office'
    )
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
  const elements = useRef(new Map<string, HTMLDivElement>())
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
      for (const [key, spot] of spots) {
        const el = elements.current.get(key)
        if (!el) continue
        el.style.left = `${spot.left}px`
        el.style.top = `${spot.top}px`
      }
      // Each card re-reads its own rect: one placed somewhere else re-arms (sec CC-US003-L2).
      cardLayout.poke()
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
