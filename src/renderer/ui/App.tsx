import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { usePanelApprovalCount } from './approvalHooks'
import { drawerToggleLabel } from './approvalModel'
import { commandPanelShown } from './approvalPlacement'
import { CommandPanel } from './CommandPanel'
import { DebugLog } from './DebugLog'
import { DetailPanel } from './DetailPanel'
import { Drawer, DRAWER_ID } from './Drawer'
import { HistoryPanel } from './HistoryPanel'
import { HooksPanel } from './HooksPanel'
import { OfficeView } from './OfficeView'
import { ReplayBar, ReplayNotice } from './ReplayBar'
import { useReplayBarShown } from './replayHooks'
import { escapeAction } from './replayBarModel'
import { escapeLeavesReplay } from './replaySession'
import { replaySession } from './sharedReplaySession'
import { SessionsPanel } from './SessionsPanel'
import { StatusBar } from './StatusBar'
import { WindowSettings } from './WindowSettings'
import { drawerKeyAction } from './drawerModel'
import { usePrefs } from './prefs'
import { targetsHidden } from './prefsModel'
import { applySelectRequest, selection } from './selection'

export function App(): React.JSX.Element {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const openRef = useRef(false)
  const toggleRef = useRef<HTMLButtonElement>(null)

  const setOpen = useCallback((open: boolean) => {
    if (!open && openRef.current) {
      // Focus inside the drawer would be left on a hidden element: move it to the toggle.
      const drawer = document.getElementById(DRAWER_ID)
      if (drawer && drawer.contains(document.activeElement)) toggleRef.current?.focus()
    }
    openRef.current = open
    setDrawerOpen(open)
  }, [])

  const closeDrawer = useCallback(() => setOpen(false), [setOpen])
  // command-center INT-4 (real-CLI M1): with the drawer open, approval cards move from the
  // characters (which it may cover) into the run rows; before paint, so no frame shows both.
  useLayoutEffect(() => {
    commandPanelShown.set(drawerOpen)
  }, [drawerOpen])
  // command-center US-003 (QA F4): approval cards waiting in the closed panel mark the toggle.
  const panelApprovals = usePanelApprovalCount()
  const toggleAttention = !drawerOpen && panelApprovals > 0

  // Compact window (US-007 AC2): office only, so the drawer closes when compact turns on. The
  // first value seen is the starting state, not a transition (QA US-007 m3: starting compact
  // must not close a drawer opened before the next prefs push).
  const prefs = usePrefs()
  const compact = prefs?.compact === true
  const hideTargets = targetsHidden(prefs)
  const wasCompact = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (!prefs) return
    if (prefs.compact && wasCompact.current === false) setOpen(false)
    wasCompact.current = prefs.compact
  }, [prefs, setOpen])

  // Tray / notification clicks select a session (glanceability US-003 AC3).
  useEffect(
    () => window.pixelOffice.onSelectSession((request) => applySelectRequest(selection, request)),
    []
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const action = drawerKeyAction(event)
      if (action === 'toggle') {
        event.preventDefault()
        setOpen(!openRef.current)
      } else if (action === 'close' && !event.defaultPrevented) {
        // A panel that handled Escape itself (e.g. cancelled the Hooks preview) prevents default.
        // The drawer closes first; with it closed, Escape leaves a replay or cancels one still
        // starting (replay US-003), else clears the selected character (US-005).
        const session = replaySession()
        const next = escapeAction(openRef.current, escapeLeavesReplay(session.get()))
        if (next === 'close-drawer') setOpen(false)
        else if (next === 'exit-replay') session.exit()
        else selection.clear()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setOpen])

  // replay US-003: a successful start closes the drawer so the replayed office is in view.
  const onReplayStarted = useCallback(() => setOpen(false), [setOpen])
  const replayBar = useReplayBarShown()

  return (
    <main className="app">
      <div className={replayBar ? 'stage stage-replaying' : 'stage'}>
        <OfficeView obstacleRef={toggleRef} hideTargets={hideTargets} />
        <DetailPanel compact={compact} hideTargets={hideTargets} />
        <Drawer open={drawerOpen}>
          {/* command-center US-001: run a task in a recent project. */}
          <CommandPanel visible={drawerOpen} />
          {/* replay US-002: recorded sessions (ADR-012: a drawer section, the drawer has no tabs). */}
          <HistoryPanel visible={drawerOpen} onReplayStarted={onReplayStarted} />
          {/* The drawer covers a right-docked detail panel: a row click closes it. */}
          <SessionsPanel
            onSessionSelected={closeDrawer}
            visible={drawerOpen}
            hideTargets={hideTargets}
          />
          <WindowSettings />
          <HooksPanel />
          <DebugLog hideTargets={hideTargets} />
        </Drawer>
        <button
          ref={toggleRef}
          type="button"
          className={toggleAttention ? 'drawer-toggle drawer-toggle-attention' : 'drawer-toggle'}
          aria-label={drawerToggleLabel(panelApprovals, drawerOpen)}
          title={toggleAttention ? 'Panels (⌘\\) — approval waiting' : 'Panels (⌘\\)'}
          aria-expanded={drawerOpen}
          aria-controls={DRAWER_ID}
          data-testid="drawer-toggle"
          onClick={() => setOpen(!openRef.current)}
        >
          ≡{toggleAttention && <span className="drawer-toggle-badge" aria-hidden="true" />}
        </button>
        {/* replay US-003: bottom replay bar (only while replaying) and its end notice. */}
        <ReplayBar fallbackFocusRef={toggleRef} />
        <ReplayNotice />
      </div>
      <footer className="status-bar">
        <StatusBar />
      </footer>
    </main>
  )
}
