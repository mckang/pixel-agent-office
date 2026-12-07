import { useEffect, useState } from 'react'
import type { ServerStatus } from '../../shared/types'
import { useHookSilence } from './hookSilence'
import { describeStatus, waitingChipText } from './statusModel'

/**
 * Rendered as React text only (never HTML); paths come from main. glanceability US-001: a
 * `N waiting` chip in the highlight colour before the status line while sessions wait for an
 * approval (nothing with none); it follows every state snapshot. US-009: a subtle
 * `no hook events for 12m` after the status line while installed hooks have been silent with
 * sessions known (see hookSilence.ts).
 */
export function StatusBar(): React.JSX.Element {
  const [status, setStatus] = useState<ServerStatus | undefined>(undefined)
  const [waiting, setWaiting] = useState('')
  const silence = useHookSilence()

  useEffect(() => {
    let pushed = false
    const unsubscribe = window.pixelOffice.onState((state) => {
      pushed = true
      setWaiting(waitingChipText(state))
    })
    // A pushed snapshot is newer than whatever this request returns.
    window.pixelOffice
      .getState()
      .then((state) => {
        if (!pushed) setWaiting(waitingChipText(state))
      })
      .catch((error: unknown) => console.error('[pixel-office] getState failed', error))
    return unsubscribe
  }, [])

  useEffect(() => {
    let pushed = false
    const unsubscribe = window.pixelOffice.onStatus((next) => {
      pushed = true
      setStatus(next)
    })
    // A pushed status is newer than whatever this request returns.
    window.pixelOffice
      .getStatus()
      .then((current) => {
        if (!pushed) setStatus(current)
      })
      .catch((error: unknown) => console.error('[pixel-office] getStatus failed', error))
    return unsubscribe
  }, [])

  const text = describeStatus(status)
  // Kept to one line (ellipsis in narrow windows); the full text is in the tooltip.
  return (
    <>
      {waiting && (
        <span className="waiting-chip" data-testid="waiting-chip">
          {waiting}
        </span>
      )}
      <p className={`status status-${status?.state ?? 'starting'}`} role="status" title={text}>
        {text}
      </p>
      {silence && (
        <span className="hook-silence" data-testid="hook-silence">
          {silence}
        </span>
      )}
    </>
  )
}
