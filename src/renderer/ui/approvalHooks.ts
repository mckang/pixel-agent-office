// React hooks of the approval cards (command-center US-003).
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { OfficeState } from '../../shared/types'
import { approvalAnchors } from './approvalAnchors'
import { approvalCards, panelCardCount, type ApprovalCardModel } from './approvalModel'
import { commandPanelShown } from './approvalPlacement'
import { stateFeed } from './sharedStateFeed'

/** The approval cards of the latest snapshot (re-derived on each snapshot only). */
export function useApprovalCards(): ApprovalCardModel[] {
  const [state, setState] = useState<OfficeState | undefined>(undefined)
  useEffect(() => stateFeed().subscribe(setState), [])
  return approvalCards(state?.runs)
}

/** Whether `sessionId`'s character is in the office (its card sits there, not in the panel). */
export function useAnchored(sessionId: string | undefined): boolean {
  const signature = useSyncExternalStore(approvalAnchors.subscribe, approvalAnchors.signature)
  return sessionId !== undefined && signature.split('\u0000').includes(sessionId)
}

/** Whether the Command panel (the drawer) is shown: then every card sits in its run's row. */
export function usePanelShown(): boolean {
  return useSyncExternalStore(commandPanelShown.subscribe, commandPanelShown.get)
}

/**
 * How many approval cards sit in the Command panel (their run's character is not in the office):
 * the closed drawer's toggle shows them (QA F4). Re-renders only when the number changes.
 */
export function usePanelApprovalCount(): number {
  const [count, setCount] = useState(0)
  useEffect(() => {
    let cards: ApprovalCardModel[] = []
    const update = (): void => {
      const signature = approvalAnchors.signature()
      setCount(panelCardCount(cards, new Set(signature === '' ? [] : signature.split('\u0000'))))
    }
    const unsubscribeState = stateFeed().subscribe((state) => {
      cards = approvalCards(state?.runs)
      update()
    })
    const unsubscribeAnchors = approvalAnchors.subscribe(update)
    return () => {
      unsubscribeState()
      unsubscribeAnchors()
    }
  }, [])
  return count
}
