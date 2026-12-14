import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PROJECT_TRUST_WARNING, type OfficeState, type ProjectOption } from '../../shared/types'
import { ApprovalCard } from './ApprovalCard'
import { cardLayout } from './approvalArming'
import { useAnchored, usePanelShown } from './approvalHooks'
import {
  APPROVAL_IN_OFFICE_TEXT,
  approvalCards,
  cardPlace,
  type ApprovalCardModel
} from './approvalModel'
import { projectLabel, runGate, runRows, STUCK_HINT } from './commandModel'
import { stateFeed } from './sharedStateFeed'

/**
 * Command panel (command-center US-001): pick a recent project, type a task, press Run (or
 * ⌘/Ctrl+Enter in the task box); main spawns `claude -p` there. The run list shows each run's
 * status, exit code and result summary from the state snapshots. Main hands out project keys and
 * display names only, never a path; the task goes to main once and is never shown back. Every
 * string from main is rendered as React text (summaries keep their line breaks via CSS).
 *
 * Workspace trust (ADR-011): the first Run in a folder that main does not trust yet comes back
 * as `needs-trust`; the panel then asks once (folder display name + the ADR's warning, Trust &
 * Run / Cancel). Only Trust & Run calls `trustProject` (main records the folder) and starts the
 * run; Cancel starts nothing.
 *
 * Supervision (US-004): each live run has a Stop button (main TERMs, then KILLs its process
 * group; the row turns `stopped`), and a run main flags as possibly stuck shows a Stop hint.
 *
 * Choose folder (US-002): main shows the native folder dialog (the panel sends nothing), checks
 * the folder like a listed one and remembers it; the panel then re-lists and selects the new key,
 * or shows main's fixed refusal. The first Run there still asks for trust.
 *
 * Approvals (US-003): a run waiting for an answer shows its approval card under its row while
 * the panel is shown (INT-4: the open drawer would cover a card on the character), or while its
 * character is not in the office (no session yet, or no hook events). With the drawer closed and
 * the character in the office, the card stands on it and the row only says so.
 */
export function CommandPanel({ visible = true }: { visible?: boolean } = {}): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectOption[]>([])
  const [projectKey, setProjectKey] = useState('')
  const [task, setTask] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [state, setState] = useState<OfficeState | undefined>(undefined)
  /** The folder waiting for the user's trust answer (key + display name), if any. */
  const [confirm, setConfirm] = useState<{ key: string; name: string } | undefined>(undefined)
  const cancelRef = useRef<HTMLButtonElement>(null)
  /** True while main's folder dialog is open. */
  const [choosing, setChoosing] = useState(false)
  /** Runs whose Stop was pressed (button disabled until the run ends). */
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (confirm) cancelRef.current?.focus()
  }, [confirm])

  useEffect(() => stateFeed().subscribe(setState), [])

  // Any commit may shift a panel card in normal flow (a row growing, a hint or a message above
  // it, the drawer shown): each card re-reads its own rect (sec CC-US003-L3). No card, no work.
  useLayoutEffect(() => {
    cardLayout.poke()
  })

  const refreshProjects = useCallback((select?: string) => {
    window.pixelOffice
      .listProjects()
      .then((list) => {
        const next = Array.isArray(list) ? list : []
        setProjects(next)
        // A pick that left the list is dropped (Run is disabled until a new pick).
        setProjectKey((key) => {
          const wanted = select ?? key
          return next.some((p) => p.key === wanted) ? wanted : ''
        })
      })
      .catch((err: unknown) => console.error('[pixel-office] listProjects failed', err))
  }, [])

  /** "Choose folder…": main's dialog; a valid folder is listed and selected. */
  async function chooseFolder(): Promise<void> {
    if (choosing) return
    setChoosing(true)
    setError(undefined)
    try {
      const result = await window.pixelOffice.chooseProject()
      if (result.ok) {
        setConfirm(undefined)
        refreshProjects(result.key)
      } else if (result.reason !== 'canceled') {
        setError(result.message)
      }
    } catch {
      setError('Could not open the folder dialog.')
    } finally {
      setChoosing(false)
    }
  }

  // On show: the recent-session list changes while the drawer is closed.
  useEffect(() => {
    if (visible) refreshProjects()
  }, [visible, refreshProjects])

  const runs = state?.runs
  const gate = runGate({ task, projectKey, projects, runs, starting })
  const rows = runRows(runs)
  const cards = new Map(approvalCards(runs).map((card) => [card.runId, card]))

  async function start(): Promise<void> {
    const result = await window.pixelOffice.startRun({ projectKey, task })
    if (result.ok) {
      setTask('')
      return
    }
    if (result.error === 'needs-trust') {
      const option = projects.find((p) => p.key === projectKey)
      setConfirm({ key: projectKey, name: option ? projectLabel(option) : '—' })
      return
    }
    setError(result.message)
  }

  async function run(): Promise<void> {
    if (!gate.enabled || confirm) return
    setStarting(true)
    setError(undefined)
    try {
      await start()
    } catch {
      setError('Could not start the run.')
    } finally {
      setStarting(false)
    }
  }

  /** Trust & Run: main records the folder (explicit confirm), then the run starts. */
  async function trustAndRun(): Promise<void> {
    if (!confirm || starting) return
    const key = confirm.key
    setStarting(true)
    setError(undefined)
    try {
      const trusted = await window.pixelOffice.trustProject({ projectKey: key })
      setConfirm(undefined)
      if (!trusted.ok) {
        setError(trusted.message)
        return
      }
      if (key === projectKey) await start()
    } catch {
      setConfirm(undefined)
      setError('Could not start the run.')
    } finally {
      setStarting(false)
    }
  }

  const message = error ?? gate.message

  function stop(runId: string): void {
    setStopping((current) => new Set(current).add(runId))
    window.pixelOffice.stopRun({ runId }).catch((err: unknown) => {
      console.error('[pixel-office] stopRun failed', err)
      setStopping((current) => {
        const next = new Set(current)
        next.delete(runId)
        return next
      })
    })
  }

  return (
    <section className="command-panel" aria-labelledby="command-title">
      <h2 id="command-title">Run a task</h2>
      <form
        className="command-form"
        onSubmit={(event) => {
          event.preventDefault()
          void run()
        }}
      >
        <div className="command-project">
          <label htmlFor="command-project">Project</label>
          <select
            id="command-project"
            value={projectKey}
            onChange={(event) => {
              setProjectKey(event.target.value)
              setError(undefined)
              setConfirm(undefined)
            }}
            onFocus={() => refreshProjects()}
          >
            <option value="">
              {projects.length === 0 ? 'No recent projects yet' : 'Pick a project…'}
            </option>
            {projects.map((option) => (
              <option key={option.key} value={option.key}>
                {projectLabel(option)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="command-choose"
            onClick={() => void chooseFolder()}
            disabled={choosing}
          >
            Choose folder…
          </button>
        </div>
        <label htmlFor="command-task" className="command-task-label">
          Task
        </label>
        <textarea
          id="command-task"
          value={task}
          rows={2}
          placeholder="What should Claude Code do?"
          spellCheck={false}
          onChange={(event) => {
            setTask(event.target.value)
            setError(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void run()
            }
          }}
        />
        <div className="command-actions">
          <button type="submit" disabled={!gate.enabled || confirm !== undefined}>
            Run
          </button>
          <span className="command-hint">⌘↩</span>
        </div>
        {message && (
          <p className="command-message" role="alert" data-testid="command-message">
            {message}
          </p>
        )}
      </form>
      {confirm && (
        <div
          className="command-trust"
          role="alertdialog"
          aria-labelledby="command-trust-title"
          aria-describedby="command-trust-text"
          data-testid="command-trust"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              setConfirm(undefined)
            }
          }}
        >
          <p id="command-trust-title" className="command-trust-title">
            Trust <span className="command-trust-name">{confirm.name}</span>?
          </p>
          <p id="command-trust-text" className="command-trust-text">
            {PROJECT_TRUST_WARNING}
          </p>
          <div className="command-trust-actions">
            <button type="button" onClick={() => void trustAndRun()} disabled={starting}>
              Trust &amp; Run
            </button>
            <button type="button" ref={cancelRef} onClick={() => setConfirm(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {rows.length > 0 && (
        <ul className="command-runs" aria-label="Runs">
          {rows.map((row) => (
            <li
              key={row.id}
              className={`command-run command-run-${row.status}`}
              data-run-id={row.id}
              data-status={row.status}
            >
              <div className="command-run-head">
                <span className="command-run-project">{row.project}</span>
                <span className="command-run-status" data-testid="run-status">
                  {row.statusText}
                </span>
                {row.duration && <span className="command-run-duration">{row.duration}</span>}
                {row.canStop && (
                  <button
                    type="button"
                    className="command-run-stop"
                    aria-label={`Stop run in ${row.project}`}
                    disabled={stopping.has(row.id)}
                    onClick={() => stop(row.id)}
                  >
                    Stop
                  </button>
                )}
              </div>
              {row.stuck && (
                <p className="command-run-stuck" data-testid="run-stuck">
                  {STUCK_HINT}
                </p>
              )}
              {cards.has(row.id) && <RunApproval card={cards.get(row.id)!} />}
              {row.summary && (
                <p className="command-run-summary" data-testid="run-summary">
                  {row.summary}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** A run row's approval: the card itself, or a pointer to it when it is in the office. */
function RunApproval({ card }: { card: ApprovalCardModel }): React.JSX.Element {
  const anchored = useAnchored(card.sessionId)
  const panelShown = usePanelShown()
  if (cardPlace(anchored, panelShown) === 'office') {
    return (
      <p className="command-run-approval" data-testid="run-approval-note">
        {APPROVAL_IN_OFFICE_TEXT}
      </p>
    )
  }
  return <ApprovalCard key={card.requestId} card={card} placement="panel" />
}
