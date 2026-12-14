import { useCallback, useEffect, useRef, useState } from 'react'
import type { RecordingsListResult } from '../../shared/types'
import { HISTORY_DELETE_FAILED_TEXT, HISTORY_ERROR_TEXT, historyView } from './historyModel'

/** Changes that arrive together (a delete, then a toggle) are re-listed once. */
const CHANGE_DEBOUNCE_MS = 100

/**
 * History (replay US-002, ADR-012 decision 7): the recorded sessions, newest first, as a drawer
 * section next to Command. Main lists them from its session index; a row carries an opaque
 * handle only (replay starts from it in US-003), never a session id or a file name. The list is
 * fetched when the drawer opens, after "Delete all…", and when main says the recordings changed
 * (deleted from the app menu / tray, recording turned on or off) while the drawer is open.
 */
export function HistoryPanel({ visible = true }: { visible?: boolean } = {}): React.JSX.Element {
  /** The latest listing and when it arrived (row start times are shown relative to that day). */
  const [listed, setListed] = useState<{ result: RecordingsListResult; at: number } | undefined>(
    undefined
  )
  const [listFailed, setListFailed] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const [deleting, setDeleting] = useState(false)
  /** One listing at a time: a refresh asked for meanwhile runs once after it (latest wins). */
  const fetching = useRef(false)
  const again = useRef<{ opened: boolean } | undefined>(undefined)
  const visibleRef = useRef(visible)
  /** A change arrived while the drawer was closed or the window hidden: re-list when shown. */
  const stale = useRef(false)

  /** Fetches the list; `opened` (the drawer was just opened) also clears an old delete error. */
  const refresh = useCallback((opened = false) => {
    const run = (clearDeleteError: boolean): void => {
      if (fetching.current) {
        again.current = { opened: clearDeleteError || (again.current?.opened ?? false) }
        return
      }
      fetching.current = true
      stale.current = false
      window.pixelOffice
        .listRecordings()
        .then((result) => {
          setListed({ result, at: Date.now() })
          setListFailed(false)
          if (clearDeleteError) setDeleteFailed(false)
        })
        .catch((err: unknown) => {
          console.error('[pixel-office] listRecordings failed', err)
          setListFailed(true)
        })
        .finally(() => {
          fetching.current = false
          const next = again.current
          again.current = undefined
          if (next) run(next.opened)
        })
    }
    run(opened)
  }, [])

  useEffect(() => {
    visibleRef.current = visible
    if (visible) refresh(true)
  }, [visible, refresh])

  // QA-US002-M1: main pushes "recordings changed" (no payload). Debounced; only re-listed while
  // the drawer is open and the window shown, otherwise on the next open / show.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const relistIfShown = (): void => {
      if (visibleRef.current && !document.hidden) refresh()
      else stale.current = true
    }
    const unsubscribe = window.pixelOffice.onRecordingsChanged(() => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        relistIfShown()
      }, CHANGE_DEBOUNCE_MS)
    })
    const onVisibility = (): void => {
      if (!document.hidden && stale.current && visibleRef.current) refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [refresh])

  async function deleteAll(): Promise<void> {
    if (deleting) return
    setDeleting(true)
    setDeleteFailed(false)
    try {
      const outcome = await window.pixelOffice.deleteRecordings()
      if ('cancelled' in outcome) return
      if ('error' in outcome) setDeleteFailed(true)
      refresh()
    } catch {
      setDeleteFailed(true)
    } finally {
      setDeleting(false)
    }
  }

  const view = historyView(listed?.result, listed?.at ?? 0)
  const hasRows = view.rows.length > 0
  const message = deleteFailed
    ? HISTORY_DELETE_FAILED_TEXT
    : listFailed
      ? HISTORY_ERROR_TEXT
      : view.error

  return (
    <section className="history-panel" aria-labelledby="history-title" data-testid="history">
      <div className="history-header">
        <h2 id="history-title">History</h2>
        <button
          type="button"
          className="history-delete"
          onClick={() => void deleteAll()}
          disabled={deleting || !hasRows}
          data-testid="history-delete"
        >
          Delete all…
        </button>
      </div>
      {message && (
        <p className="history-message" role="alert" data-testid="history-message">
          {message}
        </p>
      )}
      {view.empty && (
        <p className="history-empty" data-testid="history-empty">
          {view.empty}
        </p>
      )}
      {view.note && <p className="history-note">{view.note}</p>}
      {hasRows && (
        <ul className="history-list" aria-label="Recorded sessions">
          {view.rows.map((row) => (
            <li
              key={row.handle}
              className={row.unavailable ? 'history-row history-row-unavailable' : 'history-row'}
              data-testid="history-row"
              data-handle={row.handle}
              data-state={row.tag ?? 'ended'}
              aria-label={row.label}
            >
              <span className="history-project">{row.project}</span>
              <span className="history-start">{row.start}</span>
              <span className="history-duration">{row.duration}</span>
              <span className="history-agents">{row.agents}</span>
              <span className="history-waits">{row.waits}</span>
              {row.tag && (
                <span className={`history-tag history-tag-${row.tag}`} data-testid="history-tag">
                  {row.tag}
                </span>
              )}
              {row.unavailable && (
                <span className="history-tag history-tag-unavailable">unavailable</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
