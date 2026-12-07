import { useCallback, useEffect, useRef, useState } from 'react'
import type { HooksAction, HooksPlan } from '../../shared/types'
import { useHookSilence } from './hookSilence'
import {
  actionLabel,
  appliedMessage,
  canRequest,
  describeChange,
  describeHooksState,
  planSummary,
  tokenNotice
} from './hooksModel'
import { hooksStatusStore, useHooksStatus } from './hooksStatus'

/**
 * Claude Code hooks: status, Install / Uninstall → preview (events + command) → Confirm.
 * Nothing is written before Confirm (US-004 AC2). Text from main is rendered as React text only.
 * Escape cancels an open preview (before it would close the drawer) and returns focus to the
 * button that opened it.
 */
export function HooksPanel(): React.JSX.Element {
  // Shared with the status bar's hook-silence marker (glanceability US-009); refreshed on server
  // status changes, focus and visibility (see hooksStatus.ts).
  const status = useHooksStatus()
  const silence = useHookSilence()
  const [plan, setPlan] = useState<HooksPlan | undefined>(undefined)
  const [message, setMessage] = useState<{ text: string; error: boolean } | undefined>()
  const [busy, setBusy] = useState(false)
  // The token notice is shown once per launch until dismissed. Main keeps the dismissal (so a
  // page reload keeps it hidden, QA-US007-F2); this flag hides it at once, also from a status
  // refresh that was already in flight.
  const [noticeDismissed, setNoticeDismissed] = useState(false)
  const sectionRef = useRef<HTMLElement>(null)
  const actionButtons = useRef(new Map<HooksAction, HTMLButtonElement>())
  /** Action whose button gets focus back once a cancelled preview has closed. */
  const refocus = useRef<HooksAction | undefined>(undefined)

  const cancelPreview = useCallback((action: HooksAction) => {
    refocus.current = action
    setPlan(undefined)
  }, [])

  useEffect(() => {
    if (plan !== undefined || refocus.current === undefined) return
    const button = actionButtons.current.get(refocus.current)
    refocus.current = undefined
    if (button && !button.disabled) button.focus()
    else sectionRef.current?.focus()
  }, [plan])

  // Capture phase: runs before the app's Escape-closes-the-drawer handler, which skips events
  // whose default was prevented.
  useEffect(() => {
    if (!plan) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented || busy) return
      const section = sectionRef.current
      // Only while the preview is on screen (the drawer may be closed with the preview kept).
      if (!section || section.closest('[hidden]') !== null) return
      event.preventDefault()
      cancelPreview(plan.action)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [plan, busy, cancelPreview])

  async function request(action: HooksAction): Promise<void> {
    setBusy(true)
    setMessage(undefined)
    try {
      const result = await window.pixelOffice.planHooks(action)
      if (result.ok) setPlan(result.plan)
      else setMessage({ text: result.error, error: true })
    } catch {
      setMessage({ text: 'Could not prepare the preview.', error: true })
    } finally {
      setBusy(false)
    }
  }

  async function confirm(current: HooksPlan): Promise<void> {
    setBusy(true)
    try {
      const result = await window.pixelOffice.applyHooks(current.id)
      hooksStatusStore().publish(result.status)
      if (!result.ok) setMessage({ text: result.error, error: true })
      else if (!result.changed) setMessage({ text: 'Nothing to change.', error: false })
      else setMessage({ text: appliedMessage(current.action, result.backupPath), error: false })
    } catch {
      setMessage({ text: 'Could not apply the change.', error: true })
      hooksStatusStore().refresh()
    } finally {
      setPlan(undefined)
      setBusy(false)
    }
  }

  function dismissNotice(): void {
    setNoticeDismissed(true)
    window.pixelOffice
      .dismissTokenNotice()
      .then((next) => hooksStatusStore().publish(next))
      .catch((error: unknown) => console.error('[pixel-office] dismissTokenNotice failed', error))
  }

  const notice = tokenNotice(status)

  return (
    <section className="hooks-panel" aria-labelledby="hooks-title" ref={sectionRef} tabIndex={-1}>
      <h2 id="hooks-title">Claude Code hooks</h2>
      <p
        className={`hooks-status hooks-status-${status?.state ?? 'checking'}`}
        aria-live="polite"
        data-testid="hooks-status"
      >
        {describeHooksState(status)}
      </p>
      {silence && (
        <p className="hook-silence-note" data-testid="hooks-silence">
          {silence}
        </p>
      )}
      {status && <p className="hooks-path">settings: {status.settingsPath}</p>}
      {status?.installBlocked && <p className="hooks-note">{status.installBlocked}</p>}
      {!noticeDismissed && notice && (
        <div className="hooks-token-notice" aria-live="polite" data-testid="hooks-token-notice">
          <p>{notice}</p>
          <button type="button" onClick={dismissNotice}>
            Dismiss
          </button>
        </div>
      )}
      <div className="hooks-actions">
        {(['install', 'uninstall'] as const).map((action) => (
          <button
            key={action}
            ref={(button) => {
              if (button) actionButtons.current.set(action, button)
              else actionButtons.current.delete(action)
            }}
            type="button"
            disabled={busy || plan !== undefined || !canRequest(status, action)}
            onClick={() => void request(action)}
          >
            {actionLabel(action)}
          </button>
        ))}
      </div>
      {plan && (
        <div className="hooks-preview" role="dialog" aria-labelledby="hooks-preview-title">
          <h3 id="hooks-preview-title">{actionLabel(plan.action)}: preview</h3>
          <p>{planSummary(plan)}</p>
          {plan.changes.length > 0 && (
            <ul className="hooks-changes">
              {plan.changes.map((change) => (
                <li key={`${change.change}-${change.event}`}>{describeChange(change)}</li>
              ))}
            </ul>
          )}
          <p>Command (reads the token from the file at run time; the token is not stored):</p>
          <pre className="hooks-command">{plan.command}</pre>
          <div className="hooks-actions">
            <button type="button" disabled={busy} onClick={() => void confirm(plan)}>
              Confirm
            </button>
            <button type="button" disabled={busy} onClick={() => cancelPreview(plan.action)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {message && (
        <p
          className={message.error ? 'hooks-message hooks-message-error' : 'hooks-message'}
          role={message.error ? 'alert' : undefined}
        >
          {message.text}
        </p>
      )}
    </section>
  )
}
