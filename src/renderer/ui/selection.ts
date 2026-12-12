// Selected character (glanceability US-005, ADR-004 §7): `{ sessionId, agentId } | null`, plus
// the character the keyboard list has focused (outlined too, no panel). Lives in the renderer;
// US-003 pushes main's `ui:select` into it through `selectSession`.
// tenx-board US-003: the selection is either a character (`kind` 'agent', the default when
// absent, so existing callers keep passing `{ sessionId, agentId }`) or the 10x whiteboard
// (`{ kind: 'board' }`, opens the board detail; never outlined).
import { MAIN_AGENT_ID } from '../../shared/types'

/** A character of the office. `kind` may be omitted (agent is the default). */
export interface AgentSelection {
  kind?: 'agent'
  sessionId: string
  agentId: string
}

/** The 10x whiteboard (tenx-board US-003). */
export interface BoardSelection {
  kind: 'board'
}

export type Selection = AgentSelection | BoardSelection

export const BOARD_SELECTION: BoardSelection = Object.freeze({ kind: 'board' })

export const isBoardSelection = (s: Selection | null | undefined): s is BoardSelection =>
  !!s && s.kind === 'board'

/** The selected character, or null (nothing selected, or the board). */
export const agentSelection = (s: Selection | null | undefined): AgentSelection | null =>
  s && s.kind !== 'board' ? s : null

export interface SelectionState {
  selected: Selection | null
  /** Keyboard focus in the off-canvas character list (outlined while focused). */
  focused: Selection | null
}

export interface SelectionStore {
  get: () => SelectionState
  select: (selection: Selection | null) => void
  /** Selects a session's lead character (its main agent), e.g. after a tray click (US-003). */
  selectSession: (sessionId: string) => void
  clear: () => void
  focus: (selection: Selection | null) => void
  subscribe: (listener: () => void) => () => void
}

const same = (a: Selection | null, b: Selection | null): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  if (isBoardSelection(a) || isBoardSelection(b)) return isBoardSelection(a) && isBoardSelection(b)
  return a.sessionId === b.sessionId && a.agentId === b.agentId
}

/** Normalised copy: `{ kind: 'board' }`, `{ sessionId, agentId }` (agent), or null if invalid. */
const valid = (s: Selection | null): Selection | null => {
  if (typeof s !== 'object' || s === null) return null
  if (s.kind === 'board') return BOARD_SELECTION
  if (s.kind !== undefined && s.kind !== 'agent') return null
  return typeof s.sessionId === 'string' &&
    typeof s.agentId === 'string' &&
    s.sessionId &&
    s.agentId
    ? { sessionId: s.sessionId, agentId: s.agentId }
    : null
}

export function createSelectionStore(): SelectionStore {
  let state: SelectionState = { selected: null, focused: null }
  const listeners = new Set<() => void>()
  const set = (next: SelectionState): void => {
    if (same(next.selected, state.selected) && same(next.focused, state.focused)) return
    state = next
    for (const listener of [...listeners]) listener()
  }
  return {
    get: () => state,
    select: (selection) => set({ ...state, selected: valid(selection) }),
    selectSession: (sessionId) =>
      set({ ...state, selected: valid({ sessionId, agentId: MAIN_AGENT_ID }) }),
    clear: () => set({ ...state, selected: null }),
    focus: (selection) => set({ ...state, focused: valid(selection) }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/**
 * Applies main's `ui:select` push (a tray / notification click, US-003): selects the session's
 * lead character. Anything that is not `{ sessionId: non-empty string }` is ignored.
 */
export function applySelectRequest(store: SelectionStore, request: unknown): void {
  if (typeof request !== 'object' || request === null) return
  const sessionId = (request as { sessionId?: unknown }).sessionId
  if (typeof sessionId === 'string' && sessionId !== '') store.selectSession(sessionId)
}

/** `${sessionId}/${agentId}`, the character key of the office world. */
export const selectionKey = (s: AgentSelection): string => `${s.sessionId}/${s.agentId}`

/** Character keys to outline: the selected and the keyboard-focused character (not the board). */
export function outlinedKeys(state: SelectionState): Set<string> {
  const keys = new Set<string>()
  const selected = agentSelection(state.selected)
  const focused = agentSelection(state.focused)
  if (selected) keys.add(selectionKey(selected))
  if (focused) keys.add(selectionKey(focused))
  return keys
}

/** The renderer's one selection. */
export const selection = createSelectionStore()
