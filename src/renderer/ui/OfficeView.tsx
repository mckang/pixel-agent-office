import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { MAIN_AGENT_ID, type OfficeState, type RedrawStats } from '../../shared/types'
import { browserLoopHost, createLoop } from '../engine/loop'
import {
  bubbleRequests,
  bubbleSignature,
  chatKeepOut,
  headObstacles,
  withoutText,
  type Bubble,
  type BubbleRequest,
  type Box,
  type HeadObstacle
} from '../engine/bubbles'
import {
  domObstacle,
  drawBoardText,
  drawBubbles,
  drawOverlay,
  overlaySignature,
  type Label,
  type OverlayView
} from '../engine/render/overlay'
import type { LayoutSummary, SceneSummary } from '../engine/scene'
import { LOUNGE_SPOTS } from '../engine/layout'
import { routineKind } from '../engine/routines'
import { WorldRenderer } from '../engine/render/world'
import { redrawRatios } from '../engine/render/damage'
import {
  characterKey,
  createWorld,
  type Character,
  reconcile,
  setAmbient,
  setRoutineSpeed,
  setSessionAttention,
  step,
  timeUntilChange,
  waitingClusters,
  worldParticles
} from '../engine/sim'
import { alignedWait, markerPosition, sessionCues, wakeAfter } from '../engine/cues'
import { CHARACTER_HEIGHT, CHARACTER_WIDTH, POSE_OFFSET } from '../engine/characters'
import { localMinutesOf, minuteOfDay } from '../engine/lighting'
import { cssToWorld, fitViewport } from '../engine/viewport'
import { hitBoard, hitTest } from '../engine/hit'
import {
  boardBox,
  boardKindsSignature,
  boardModel,
  boardProbe,
  boardRowCap,
  boardSprite,
  createBoardGuard,
  type BoardLabel,
  type BoardModel
} from '../engine/board'
import { logAmbientDisabled } from '../engine/ambientFailure'
import type { Sprite } from '../engine/sprites'
import { attentionClock } from './clock'
import { OfficeApprovalCards } from './ApprovalCard'
import { approvalAnchors } from './approvalAnchors'
import { waitingRunSessions, withRunApprovals, type CharacterAnchor } from './approvalModel'
import { createAmbientSource } from './ambientSource'
import {
  BOARD_TARGET_LABEL,
  characterTargets,
  hasBoardTarget,
  sameTarget,
  type CharacterTarget
} from './characterTargets'
import { panelSide, panelSideFor } from './panelSide'
import { isReplayView } from './replaySession'
import { replaySession } from './sharedReplaySession'
import { viewFeed } from './sharedViewFeed'
import type { ViewFrame } from './viewFeed'
import { createLightingClock } from './lightingClock'
import {
  agentSelection,
  BOARD_SELECTION,
  isBoardSelection,
  outlinedKeys,
  selection
} from './selection'

/**
 * The office (office-renderer US-001/US-002): the world canvas, blitted at the largest integer
 * scale that fits and letterboxed, plus a text overlay canvas at device-pixel resolution for
 * nameplates, the "+N" marker and speech bubbles (US-005). Each `OfficeState` snapshot is reconciled into the character
 * world (sessions seated at desk clusters, each character acting out its current tool or raising
 * its hand for an approval; US-004: walking in and out of the door and to the rack /
 * bookshelf). Runs the render loop: stopped while hidden, 8 fps while unfocused, every step
 * while anyone walks, asleep until the next sprite frame change while nothing moves.
 * `data-scale` / `data-loop` / `data-characters` (incl. characters still walking out) /
 * `data-overflow` on the world canvas expose the current state for E2E.
 * `obstacleRef`: a DOM control drawn over the office (the drawer toggle); bubbles avoid its box
 * (US-005 QA m20), re-measured on every resize / DPR change.
 * glanceability US-002: sessions without events for `QUIET_MS` are drawn dimmed. The cue is
 * derived from the snapshot and the wall clock (shared attention model); the loop's sleep is
 * capped at the next quiet / stale crossing, so it is drawn without polling.
 * glanceability US-001: a session waiting for an approval gets a pulsing `!` over each blocked
 * character, a highlight tint on its cluster's floor and its wait age after the nameplate. The
 * pulse is part of the simulation's sprite timing; sprite-only changes are drawn on a 250 ms
 * grid (≤ 4 draws/s however many characters breathe) and the age label wakes the loop only when
 * its text changes (≤ 1/s), so a waiting idle office still sleeps between changes.
 * glanceability US-005: a click picks the top-most character under the pointer (pure hit test
 * in world px, every integer scale / DPR / letterbox) and selects it; a click on empty floor
 * clears the selection. The selected and the keyboard-focused character are outlined (one
 * redraw per change, the loop stays asleep otherwise). An off-canvas list of buttons, one per
 * character with an accessible name, lets Tab / Shift+Tab cycle the characters and Enter open
 * the detail panel.
 * glanceability US-008: bubbles avoid the heads (and `!` markers) of characters standing still
 * when they can; `hideTargets` (preference) shows the tool name only in bubbles.
 * office-life US-007: the ambient settings (preferences + `prefers-reduced-motion`, both live)
 * are stored on the world with `setAmbient`. US-003: ambient life gates the idle routines (off →
 * breaks in progress end and characters walk back).
 * office-life US-005: day/night lighting from the local time (`Date`), re-read on every world
 * draw and by a wall-clock timer at the next lighting change (≤ 60 s apart, so a clock jump during
 * a long sleep is caught within a minute); only a change of the lit level redraws (full frame).
 * Day/night off → always day.
 * office-life US-006: typing sparks (sim, gated by ambient life) and the monitor glow of PCs
 * that are on (renderer, follows the lighting) are drawn with the world.
 * tenx-board US-001: the snapshot's 10x board (`state.tenx`) becomes the whiteboard rows: the
 * board sprite with phase chips in the world (redrawn only when the row kinds change) and the row
 * texts on the overlay (in its signature); the board is a hard obstacle for bubbles. A throw in
 * any of it turns only the board off for the run (one log line). US-002: the row cap follows the
 * view (re-applied on layout) and rows that would cover an approval cue are left out. US-003: a
 * click on the board while it shows rows (characters in front of it win) selects the board
 * (board detail panel); the keyboard list gains a "10x board" entry while there are projects.
 * command-center US-003: a live app-started run with a pending approval puts its session in the
 * existing approval cue (main agent's raised hand, marker, tint, wait age) unless the session
 * already waits for one, and the screen position of that session's character is published to
 * the approval anchors (only for those sessions, only when it changes) so its approval card
 * stands on it.
 * replay US-003: the world reads the view feed — a replayed session while this window replays a
 * recording (ADR-012 decision 6), else live. A switch (live ↔ replay, or another replay) starts a
 * fresh world, so the first snapshot's characters appear seated at once (no walk-in parade and
 * no blank frame on the way back to live: the cached live snapshot is applied in the same tick).
 * In replay the cues (wait ages, quiet) use the frame's `t` as now, no approval anchors are
 * published (run approval cards stay in the drawer's run rows) and characters are not selectable
 * (the detail panel shows live sessions only). A dim layer and a "REPLAY" marker show the mode.
 */
export function OfficeView({
  obstacleRef,
  hideTargets = false
}: {
  obstacleRef?: RefObject<HTMLElement | null>
  hideTargets?: boolean
}): React.JSX.Element {
  const [targets, setTargets] = useState<CharacterTarget[]>([])
  const [boardTarget, setBoardTarget] = useState(false)
  const hideTargetsRef = useRef(hideTargets)
  /** Set by the office effect: redraws the bubbles after `hideTargets` changed. */
  const refreshBubblesRef = useRef<(() => void) | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLCanvasElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const container = containerRef.current
    const world = worldRef.current
    const overlay = overlayRef.current
    if (!container || !world || !overlay) return
    const worldCtx = world.getContext('2d')
    const overlayCtx = overlay.getContext('2d')
    if (!worldCtx || !overlayCtx) {
      console.error('[pixel-office] 2D canvas context unavailable')
      return
    }

    const renderer = new WorldRenderer()
    let scene = createWorld()
    /** What the world shows: 'live' or `replay:<handle>` (a change → a fresh world). */
    let viewKey = 'live'
    container.dataset['view'] = 'live'
    /** The replay frame's time (the cues' "now" in replay); undefined while live. */
    let replayNow: number | undefined
    /** Routine speed set by the scene probe (kept across fresh worlds). */
    let routineSpeed: number | undefined
    let view: OverlayView | undefined
    let labels: Label[] = []
    let uiObstacles: Box[] = []
    let bubbles: Bubble[] = []
    let bubbleSlots: ReadonlyMap<string, number> = new Map()
    let bubbleSig = ''
    /** Content of the overlay last drawn ('' after a clear: always redrawn). */
    let overlaySig = ''
    let heads: HeadObstacle[] = []
    let keepOut: Box[] = []
    const measured = new Map<string, number>()
    let drawnVersion = -1
    let drawnLabels = -1
    let worldStale = true
    let overlayStale = true
    /** E2E only (scene probe gate): the next draw throws, to check the loop survives it. */
    let failNextDraw = false
    let latest: OfficeState | undefined
    /** Live runs waiting for an approval → when this renderer first saw them wait (cue age). */
    const runWaitSeen = new Map<string, number>()
    /** Sessions of runs waiting for an approval: their characters' positions are published. */
    let anchoredSessions = new Set<string>()
    /** Whiteboard rows of the latest snapshot (undefined: blank board) and their world sprite. */
    let board: BoardModel | undefined
    let boardImage: Sprite | undefined
    let boardKinds = ''
    /** Board texts last drawn (scene probe). */
    let boardLabels: BoardLabel[] = []
    const boardGuard = createBoardGuard(logAmbientDisabled, () => {
      board = undefined
      boardImage = undefined
      boardKinds = ''
      boardLabels = []
      worldStale = true
      overlayStale = true
      overlaySig = ''
      loop.markDirty()
      // The keyboard "10x board" entry goes with it (as the click target does).
      if (latest) publishTargets(latest)
    })
    /**
     * Derives the board from `state` (fail-safe); marks the world stale when its sprite changed.
     * The row cap follows the view (US-002: fewer rows rather than unreadable ones).
     */
    const applyBoard = (state: OfficeState | undefined): void => {
      if (!state) return
      boardGuard.run(() => {
        board = boardModel(state.tenx, boardRowCap(view))
        const kinds = boardKindsSignature(board)
        if (kinds !== boardKinds) {
          boardKinds = kinds
          boardImage = boardSprite(board)
          worldStale = true
        }
      }, undefined)
    }
    /** Wall-clock ms when the attention cues next change on their own (Infinity: never). */
    let attentionDueAt = Infinity
    /** Shared with the detail panel; offset only in E2E (scene probe gate). */
    const wallNow = (): number => attentionClock.now()
    /** "Now" of the cues: the replay frame's time while replaying, else the wall clock. */
    const cueNow = (): number => replayNow ?? wallNow()
    let outlined = outlinedKeys(selection.get())
    let targetsSig = ''
    /** E2E / demo only (scene gate): fixed local minutes for the lighting; null = the clock. */
    let localTimeOverride: number | null =
      window.pixelOffice.sceneProbe === true && typeof window.pixelOffice.localTime === 'number'
        ? minuteOfDay(window.pixelOffice.localTime)
        : null

    const localMinutes = (): number => localTimeOverride ?? localMinutesOf(new Date())

    /**
     * Day/night lighting at the current local time (day when day/night is off) handed to the
     * renderer; true when what is drawn changed (the renderer then redraws the whole frame).
     * Its timer wakes at the next lighting change (at most 60 s ahead) and redraws only when the
     * drawn lighting changed: at most one redraw per minute, no loop ticks otherwise (US-005
     * AC5). While hidden it only re-arms; showing the window draws, and every draw re-reads the
     * clock. A lighting throw → constant day for the run, one log, timer still re-armed
     * (OL-SRE-1).
     */
    const lighting = createLightingClock({
      dayNight: () => scene.ambient.dayNight,
      localMinutes,
      apply: (light) => {
        if (!renderer.setLighting(light)) return false
        worldStale = true
        return true
      },
      visible: () => document.visibilityState === 'visible',
      redraw: () => loop.markDirty(),
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (id) => window.clearTimeout(id)
    })
    const syncLighting = lighting.sync
    const scheduleLighting = lighting.schedule

    /**
     * Re-derives the attention cues (quiet sessions, approval waits and their age) at `now`;
     * true when anything changed.
     */
    const refreshAttention = (now: number): boolean => {
      if (!latest) return false
      const cues = sessionCues(latest, now)
      // In replay the frames move the clock (the next frame re-derives the cues).
      attentionDueAt = replayNow === undefined ? now + cues.msUntilChange : Infinity
      const changed = setSessionAttention(scene, cues.quiet, cues.waits)
      if (changed) overlayStale = true
      return changed
    }

    /** The detail panel docks away from the selected character (US-007, integration e2e-m1). */
    const syncPanelSide = (): void => {
      const { selected } = selection.get()
      // The board is top-centre: the panel keeps its default side (right, below the toggle).
      if (isBoardSelection(selected)) {
        panelSide.set('right')
        return
      }
      const agent = agentSelection(selected)
      const c = agent && scene.characters.get(characterKey(agent.sessionId, agent.agentId))
      if (c) panelSide.set(panelSideFor(c.x))
    }

    /** The character an approval card stands on: the session's main agent, else any agent. */
    const anchorCharacter = (sessionId: string): Character | undefined => {
      const main = scene.characters.get(characterKey(sessionId, MAIN_AGENT_ID))
      if (main?.present) return main
      for (const c of scene.characters.values()) {
        if (c.present && c.sessionId === sessionId) return c
      }
      return undefined
    }
    const noAnchors: ReadonlyMap<string, CharacterAnchor> = new Map()
    /** Screen positions (CSS px in the office) of the characters approval cards stand on. */
    const publishAnchors = (): void => {
      if (anchoredSessions.size === 0 || !view) {
        approvalAnchors.set(noAnchors)
        return
      }
      const k = view.scale / view.dpr
      const next = new Map<string, CharacterAnchor>()
      for (const sessionId of anchoredSessions) {
        const c = anchorCharacter(sessionId)
        if (!c) continue
        const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
        const top = Math.min(c.y + offset.y, markerPosition(c, 1).y)
        next.set(sessionId, {
          x: Math.round(view.left + (c.x + offset.x + CHARACTER_WIDTH / 2) * k),
          top: Math.round(view.top + top * k),
          bottom: Math.round(view.top + (c.y + offset.y + CHARACTER_HEIGHT) * k)
        })
      }
      approvalAnchors.set(next)
    }

    const draw = (): void => {
      if (failNextDraw) {
        failNextDraw = false
        throw new Error('injected draw failure (E2E)')
      }
      let requests: BubbleRequest[] | undefined
      const bubbleOptions = { hideTargets: hideTargetsRef.current }
      // The clock may have jumped (sleep / wake, time zone) since the last check (AC4).
      syncLighting()
      if (worldStale || drawnVersion !== scene.version) {
        // Characters that walked out of the door are removed by the simulation step.
        const count = String(scene.characters.size)
        if (world.dataset['characters'] !== count) world.dataset['characters'] = count
        renderer.draw(
          worldCtx,
          scene.characters.values(),
          waitingClusters(scene),
          outlined,
          worldParticles(scene),
          boardGuard.off() ? undefined : boardImage
        )
        drawnVersion = scene.version
        worldStale = false
        syncPanelSide()
        publishAnchors()
        // Bubbles follow their characters: redraw the overlay only when one moved or changed
        // (not on every sprite frame), so idle sleeping is unaffected.
        requests = bubbleRequests(scene.characters.values(), bubbleOptions)
        heads = headObstacles(scene.characters.values())
        keepOut = chatKeepOut(waitingClusters(scene))
        const sig = bubbleSignature(requests, heads, keepOut)
        if (sig !== bubbleSig) {
          bubbleSig = sig
          overlayStale = true
        }
      }
      if (drawnLabels !== scene.labelsVersion) {
        // Nameplates / "+N" can change without a snapshot (a held cluster freed by a leaver).
        world.dataset['overflow'] = String(scene.overflow)
        overlayStale = true
      }
      if (overlayStale && view) {
        if (!requests) {
          requests = bubbleRequests(scene.characters.values(), bubbleOptions)
          heads = headObstacles(scene.characters.values())
          keepOut = chatKeepOut(waitingClusters(scene))
          bubbleSig = bubbleSignature(requests, heads, keepOut)
        }
        // Skip the text redraw when its content is unchanged (office-life US-001: snapshots
        // and cue refreshes mark the overlay stale without changing what it shows).
        const shownBoard = boardGuard.off() ? undefined : board
        const sig = `${overlaySignature(scene.nameplates, scene.overflow, shownBoard)}\u0003${bubbleSig}`
        if (sig !== overlaySig) {
          overlaySig = sig
          labels = drawOverlay(overlayCtx, scene.nameplates, scene.overflow, view)
          const at = view
          const boardShown = boardGuard.run(() => {
            boardLabels = drawBoardText(overlayCtx, shownBoard, at, heads)
            return shownBoard !== undefined
          }, false)
          // The board just failed: clear its half-drawn text (labels only).
          if (shownBoard && boardGuard.off()) {
            labels = drawOverlay(overlayCtx, scene.nameplates, scene.overflow, view)
          }
          const extra: Box[] = boardShown ? [...uiObstacles, boardBox(view)] : uiObstacles
          const obstacles = extra.length > 0 ? [...labels, ...extra] : labels
          bubbles = drawBubbles(
            overlayCtx,
            requests,
            obstacles,
            view,
            bubbleSlots,
            measured,
            heads,
            keepOut
          )
          bubbleSlots = new Map(bubbles.map((b) => [b.key, b.slot]))
        }
        overlayStale = false
        drawnLabels = scene.labelsVersion
      }
    }

    const loop = createLoop(
      {
        step: (dt) => {
          const now = wallNow()
          const cues = now >= attentionDueAt && refreshAttention(now)
          return step(scene, dt) || cues
        },
        // Sprite-only changes are batched on the 250 ms pulse grid and cue changes (age label)
        // ride on those draws (cues.ts `alignedWait`, `wakeAfter`).
        msUntilChange: () =>
          wakeAfter(
            alignedWait(scene.time, timeUntilChange(scene)) * 1000,
            attentionDueAt - wallNow()
          ),
        draw
      },
      browserLoopHost(),
      (state) => {
        world.dataset['loop'] = state
      }
    )

    const layout = (): void => {
      const dpr = window.devicePixelRatio || 1
      const { clientWidth, clientHeight } = container
      const fit = fitViewport(clientWidth, clientHeight, dpr)
      if (world.width !== fit.deviceWidth) world.width = fit.deviceWidth
      if (world.height !== fit.deviceHeight) world.height = fit.deviceHeight
      world.style.width = `${fit.cssWidth}px`
      world.style.height = `${fit.cssHeight}px`
      world.style.left = `${fit.left}px`
      world.style.top = `${fit.top}px`
      world.dataset['scale'] = String(fit.scale)
      overlay.width = Math.round(clientWidth * dpr)
      overlay.height = Math.round(clientHeight * dpr)
      overlayCtx.clearRect(0, 0, overlay.width, overlay.height)
      overlaySig = ''
      measured.clear()
      view = {
        scale: fit.scale,
        left: fit.left,
        top: fit.top,
        dpr,
        width: overlay.width,
        height: overlay.height
      }
      const control = obstacleRef?.current
      const box = control
        ? domObstacle(control.getBoundingClientRect(), container.getBoundingClientRect(), view)
        : undefined
      uiObstacles = box ? [box] : []
      // The board's row cap depends on the scale / dpr.
      applyBoard(latest)
      worldStale = true
      overlayStale = true
      // The canvas may have been resized (which clears it): recompose and upload everything.
      renderer.fullRedraw()
      publishAnchors()
      loop.markDirty()
    }

    /** A fresh world for another view (live ↔ replay): seated at once, everything redrawn. */
    const resetWorld = (): void => {
      scene = createWorld()
      setAmbient(scene, ambient.current().settings)
      if (routineSpeed !== undefined) setRoutineSpeed(scene, routineSpeed)
      drawnVersion = -1
      drawnLabels = -1
      worldStale = true
      overlayStale = true
      overlaySig = ''
      bubbleSig = ''
      bubbleSlots = new Map()
      renderer.fullRedraw()
      // A replayed character is never selected; a live selection does not carry into replay.
      selection.clear()
    }

    const applyView = (view: ViewFrame): void => {
      const key = view.mode === 'live' ? 'live' : `replay:${view.handle}`
      if (key !== viewKey) {
        viewKey = key
        resetWorld()
        container.dataset['view'] = view.mode
      }
      replayNow = view.mode === 'replay' ? view.now : undefined
      applyState(view.state)
    }

    const applyState = (state: OfficeState): void => {
      // Bring the simulation up to now first: a snapshot arriving during a sleep must not be
      // stepped through the time that passed before it (walkers would jump ahead).
      loop.catchUp()
      if (replayNow === undefined) {
        // US-003: a run waiting for an approval shows the existing approval cue on its character.
        latest = withRunApprovals(state, runWaitSeen, wallNow())
        anchoredSessions = waitingRunSessions(state.runs)
      } else {
        // Replay: no runs, no cards on replayed characters (they stay in the run rows).
        latest = state
        anchoredSessions = new Set()
      }
      reconcile(scene, latest)
      publishAnchors()
      applyBoard(state)
      // Any new event undims its session at once.
      refreshAttention(cueNow())
      publishTargets(latest)
      world.dataset['characters'] = String(scene.characters.size)
      world.dataset['overflow'] = String(scene.overflow)
      overlayStale = true
      loop.markDirty()
    }

    /**
     * Keyboard list: the present characters (+ the board entry while it has projects),
     * re-published only when it changes.
     */
    const publishTargets = (state: OfficeState): void => {
      // Replayed characters are not selectable (the detail panel follows live sessions only).
      const replaying = replayNow !== undefined
      const next = replaying ? [] : characterTargets(scene.characters.values(), state)
      const withBoard = !replaying && hasBoardTarget(state, boardGuard.off())
      const sig = `${next.map((t) => `${t.key}\u0000${t.label}`).join('\u0001')}\u0002${withBoard}`
      if (sig === targetsSig) return
      targetsSig = sig
      setTargets(next)
      setBoardTarget(withBoard)
      const { focused } = selection.get()
      if (!focused) return
      const kept = isBoardSelection(focused) ? withBoard : next.some((t) => sameTarget(t, focused))
      if (!kept) selection.focus(null)
    }

    refreshBubblesRef.current = () => {
      overlayStale = true
      loop.markDirty()
    }

    // Ambient settings (office-life US-007): stored on the world for the ambient features.
    const ambient = createAmbientSource(
      { api: window.pixelOffice, matchMedia: (query) => window.matchMedia(query) },
      (state) => {
        // Life turned off ends breaks in progress (US-003): step soon so they walk back. A
        // day/night toggle redraws the whole frame in the new lighting (US-005).
        if (setAmbient(scene, state.settings)) {
          syncLighting()
          loop.markDirty()
        }
      }
    )
    setAmbient(scene, ambient.current().settings)

    const unsubscribeSelection = selection.subscribe(() => {
      syncPanelSide()
      const next = outlinedKeys(selection.get())
      if ([...next].join('\u0000') === [...outlined].join('\u0000')) return
      outlined = next
      worldStale = true
      loop.markDirty()
    })

    const onClick = (event: MouseEvent): void => {
      // Only clicks on the office itself (not on the off-canvas buttons inside it).
      if (event.target !== world && event.target !== overlay && event.target !== container) return
      if (!view) return
      const box = container.getBoundingClientRect()
      const at = cssToWorld(
        { scale: view.scale, left: view.left, top: view.top, dpr: view.dpr },
        event.clientX - box.left,
        event.clientY - box.top
      )
      if (replayNow !== undefined) {
        selection.clear()
        return
      }
      const key = at && hitTest(scene, at.x, at.y)
      const c = key !== undefined ? scene.characters.get(key) : undefined
      if (c) selection.select({ sessionId: c.sessionId, agentId: c.agentId })
      else if (at && hitBoard(at.x, at.y, boardGuard.off() ? undefined : board)) {
        selection.select(BOARD_SELECTION)
      } else selection.clear()
    }
    container.addEventListener('click', onClick)

    // E2E scene summary: only when main's dev/test gate allows it (office-renderer US-006).
    if (window.pixelOffice.sceneProbe === true) exposeScene()
    function tagOf(key: string): SceneSummary['characters'][number]['tag'] {
      const tag = renderer.drawnTags().get(key)
      return tag ? { text: tag.text, x: tag.x, y: tag.y, w: tag.w, h: tag.h } : null
    }
    function exposeScene(): void {
      Object.defineProperty(world, 'pixelOfficeScene', {
        configurable: true,
        get: (): SceneSummary => ({
          characters: [...scene.characters.values()].map((c) => ({
            key: c.key,
            sessionId: c.sessionId,
            agentId: c.agentId,
            cluster: c.cluster,
            seat: `${c.seat.kind}:${c.seat.index}`,
            palette: c.palette,
            pose: c.pose,
            x: c.x,
            y: c.y,
            state: c.state,
            facing: c.facing,
            action: c.action,
            anim: c.anim,
            raisedHand: c.raisedHand,
            screenOn: c.screenOn,
            attention: c.attention,
            routine: routineKind(c.routine),
            role: c.role ?? null,
            tag: tagOf(c.key)
          })),
          labels: labels.map((label) => ({ ...label })),
          // Boxes and kinds only: bubble text (tool names / targets) is never exposed here.
          bubbles: bubbles.map(withoutText),
          overflow: scene.overflow,
          view: view && { ...view },
          clockOffsetMs: attentionClock.offset(),
          ambient: {
            ...scene.ambient,
            reducedMotion: ambient.current().reducedMotion,
            prefsKnown: ambient.current().prefsKnown
          },
          lighting: {
            phase: renderer.lighting().phase,
            level: renderer.lighting().level,
            localTimeOverride
          },
          effects: renderer.effectCounts(),
          board: boardGuard.off() ? null : boardProbe(board, boardLabels)
        })
      })
      // Day/night lighting at a fixed local time in minutes since midnight (office-life US-005
      // E2E: each phase, clock jumps); null → the real clock again.
      Object.defineProperty(world, 'pixelOfficeSetLocalTime', {
        configurable: true,
        value: (minutes: unknown): void => {
          if (minutes === null) localTimeOverride = null
          else if (typeof minutes === 'number' && Number.isFinite(minutes)) {
            localTimeOverride = minuteOfDay(minutes)
          } else return
          if (syncLighting()) loop.markDirty()
          scheduleLighting()
        }
      })
      // Shifts the clock the attention cues use (quiet after 15 min) without waiting for it.
      Object.defineProperty(world, 'pixelOfficeSetClockOffset', {
        configurable: true,
        value: (ms: unknown): void => {
          if (typeof ms !== 'number' || !Number.isFinite(ms)) return
          attentionClock.setOffset(ms)
          loop.catchUp()
          if (refreshAttention(cueNow())) worldStale = true
          loop.markDirty()
        }
      })
      // Idle routine timers (rest delay, linger, cooldown) run this many times faster (office-life
      // US-003 E2E: breaks without waiting 20 s). Walking keeps its normal speed.
      Object.defineProperty(world, 'pixelOfficeSetRoutineSpeed', {
        configurable: true,
        value: (speed: unknown): void => {
          if (typeof speed !== 'number') return
          loop.catchUp()
          routineSpeed = speed
          if (setRoutineSpeed(scene, speed)) loop.markDirty()
        }
      })
      // What the world renderer's draws redrew (office-life US-001: partial redraws).
      Object.defineProperty(world, 'pixelOfficeDrawStats', {
        configurable: true,
        get: () => renderer.drawStats()
      })
      // Static room layout facts (office-life US-002): the lounge spots routines walk to.
      Object.defineProperty(world, 'pixelOfficeLayout', {
        configurable: true,
        get: (): LayoutSummary => ({
          lounge: LOUNGE_SPOTS.map((s) => ({
            use: s.use,
            x: s.tile.x,
            y: s.tile.y,
            facing: s.facing
          }))
        })
      })
      // Makes the next frame's draw throw once (maintenance US-002 AC2 E2E).
      Object.defineProperty(world, 'pixelOfficeFailNextDraw', {
        configurable: true,
        value: (): void => {
          failNextDraw = true
          worldStale = true
          loop.markDirty()
        }
      })
    }

    const redrawStats = (): RedrawStats => {
      const { draws, fullDraws, ratioSum } = renderer.drawStats()
      return { draws, fullDraws, ratioSum, ...redrawRatios({ draws, fullDraws, ratioSum }) }
    }
    // Frame stats for E2E/perf checks (demo gate only; `perf` is absent otherwise).
    window.pixelOffice.perf?.attach(() => {
      const stats = loop.frameStats()
      return {
        samples: loop.frameTimes(),
        p50: stats.p50,
        p95: stats.p95,
        max: stats.max,
        ...loop.counters(),
        loop: loop.state(),
        characters: scene.characters.size,
        redraw: redrawStats(),
        at: performance.now()
      }
    })

    // While the window is hidden the feed only keeps the latest snapshot (no reconcile, no React
    // updates; office-life US-001 AC4); on show it is applied once: `applyState` catches the loop
    // up first (a no-op after the hidden stop: no walker jump) and marks a full redraw.
    // replay US-003: the view feed (live snapshots, or this window's replay frames).
    const unsubscribeState = viewFeed().subscribe(applyView)

    const syncVisibility = (): void => loop.setVisible(document.visibilityState === 'visible')
    const syncFocus = (): void => loop.setFocused(document.hasFocus())

    // Device-pixel-ratio changes (moving to another display) don't resize the element.
    let dprQuery: MediaQueryList | undefined
    const watchDpr = (): void => {
      dprQuery?.removeEventListener('change', onDprChange)
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      dprQuery.addEventListener('change', onDprChange)
    }
    function onDprChange(): void {
      watchDpr()
      layout()
    }

    const resizeObserver = new ResizeObserver(layout)
    resizeObserver.observe(container)
    document.addEventListener('visibilitychange', syncVisibility)
    window.addEventListener('focus', syncFocus)
    window.addEventListener('blur', syncFocus)
    watchDpr()
    syncLighting()
    scheduleLighting()
    layout()
    syncVisibility()
    syncFocus()
    loop.start()

    return () => {
      lighting.stop()
      refreshBubblesRef.current = undefined
      window.pixelOffice.perf?.attach(undefined)
      unsubscribeState()
      ambient.dispose()
      unsubscribeSelection()
      container.removeEventListener('click', onClick)
      loop.stop()
      resizeObserver.disconnect()
      document.removeEventListener('visibilitychange', syncVisibility)
      window.removeEventListener('focus', syncFocus)
      window.removeEventListener('blur', syncFocus)
      dprQuery?.removeEventListener('change', onDprChange)
      approvalAnchors.set(new Map())
    }
  }, [obstacleRef])

  useEffect(() => {
    if (hideTargetsRef.current === hideTargets) return
    hideTargetsRef.current = hideTargets
    refreshBubblesRef.current?.()
  }, [hideTargets])

  // replay US-003: the dim layer (between the world and its text) and the marker.
  const session = replaySession()
  const replaying = useSyncExternalStore(session.subscribe, () => isReplayView(session.get()))

  return (
    <div className="office-view" ref={containerRef} data-testid="office-view">
      <canvas
        className="office-world"
        ref={worldRef}
        data-testid="office-canvas"
        role="img"
        aria-label={replaying ? 'Pixel office, replaying a recorded session' : 'Pixel office'}
      />
      {replaying && <div className="office-replay-dim" aria-hidden="true" />}
      <canvas
        className="office-overlay"
        ref={overlayRef}
        data-testid="office-overlay"
        aria-hidden="true"
      />
      <ul className="office-characters" aria-label="Office characters">
        {targets.map((target) => (
          <li key={target.key}>
            <button
              type="button"
              aria-label={target.label}
              data-character-key={target.key}
              onFocus={() => selection.focus(target)}
              onBlur={() => selection.focus(null)}
              onClick={() => selection.select(target)}
            >
              {target.label}
            </button>
          </li>
        ))}
        {boardTarget && (
          <li key="board">
            <button
              type="button"
              aria-label={BOARD_TARGET_LABEL}
              data-board-target="true"
              onFocus={() => selection.focus(BOARD_SELECTION)}
              onBlur={() => selection.focus(null)}
              onClick={() => selection.select(BOARD_SELECTION)}
            >
              {BOARD_TARGET_LABEL}
            </button>
          </li>
        )}
      </ul>
      {replaying && (
        <div className="replay-marker" data-testid="replay-marker">
          REPLAY
        </div>
      )}
      {/* command-center US-003: approval cards standing on their runs' characters. */}
      <OfficeApprovalCards />
    </div>
  )
}
