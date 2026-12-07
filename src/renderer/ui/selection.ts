// Selected character (glanceability US-005, ADR-004 §7): `{ sessionId, agentId } | null`, plus
// the character the keyboard list has focused (outlined too, no panel). Lives in the renderer;
// US-003 pushes main's `ui:select` into it through `selectSession`.
import { MAIN_AGENT_ID } from '../../shared/types'

export interface Selection {
  sessionId: string
  agentId: string
}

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

const same = (a: Selection | null, b: Selection | null): boolean =>
  a === b || (!!a && !!b && a.sessionId === b.sessionId && a.agentId === b.agentId)

const valid = (s: Selection | null): Selection | null =>
  s && typeof s.sessionId === 'string' && typeof s.agentId === 'string' && s.sessionId && s.agentId
    ? { sessionId: s.sessionId, agentId: s.agentId }
    : null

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
export const selectionKey = (s: Selection): string => `${s.sessionId}/${s.agentId}`

/** Character keys to outline: the selected and the keyboard-focused character. */
export function outlinedKeys(state: SelectionState): Set<string> {
  const keys = new Set<string>()
  if (state.selected) keys.add(selectionKey(state.selected))
  if (state.focused) keys.add(selectionKey(state.focused))
  return keys
}

/** The renderer's one selection. */
export const selection = createSelectionStore()
