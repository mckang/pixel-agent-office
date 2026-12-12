// Off-canvas character list of the office (glanceability US-005 AC5): one focusable entry per
// character with an accessible name, so Tab / Shift+Tab cycle the characters. Pure.
// tenx-board US-003: plus a "10x board" entry while the whiteboard shows projects.
import { MAIN_AGENT_ID, type OfficeState } from '../../shared/types'
import { sanitizeLabel } from '../engine/text'
import { agentSelection, isBoardSelection, type AgentSelection, type Selection } from './selection'

/** One entry of the off-canvas character list (keyboard selection, US-005 AC5). */
export interface CharacterTarget extends AgentSelection {
  key: string
  /** Accessible name: `main agent, <project>` / `<type> subagent, <project>`. */
  label: string
}

export const sameTarget = (a: Selection, b: Selection): boolean => {
  if (isBoardSelection(a) || isBoardSelection(b)) return isBoardSelection(a) && isBoardSelection(b)
  const x = agentSelection(a)
  const y = agentSelection(b)
  return !!x && !!y && x.sessionId === y.sessionId && x.agentId === y.agentId
}

/** Accessible name and text of the whiteboard's keyboard entry (tenx-board US-003). */
export const BOARD_TARGET_LABEL = '10x board'

/**
 * Whether the keyboard list has a board entry: the snapshot's board has projects and the board
 * is not switched off by its fail-safe (`boardOff`, like the click path; integration QA F4).
 */
export function hasBoardTarget(
  state: Pick<OfficeState, 'tenx'> | undefined,
  boardOff = false
): boolean {
  if (boardOff) return false
  const projects = state?.tenx?.projects
  return Array.isArray(projects) && projects.length > 0
}

/**
 * The characters still in the office (not walking out) in reading order: by cluster, main first,
 * then by seat.
 */
export function characterTargets(
  characters: Iterable<{
    key: string
    sessionId: string
    agentId: string
    cluster: number
    isMain: boolean
    present: boolean
    seat: { index: number }
  }>,
  state: Pick<OfficeState, 'sessions'>
): CharacterTarget[] {
  const list = [...characters].filter((c) => c.present)
  list.sort(
    (a, b) =>
      a.cluster - b.cluster ||
      Number(b.isMain) - Number(a.isMain) ||
      a.seat.index - b.seat.index ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
  return list.map((c) => {
    const session = Object.hasOwn(state.sessions, c.sessionId)
      ? state.sessions[c.sessionId]
      : undefined
    const agent =
      session && Object.hasOwn(session.agents, c.agentId) ? session.agents[c.agentId] : undefined
    const project = sanitizeLabel(session?.project) || 'session'
    const who =
      c.isMain || c.agentId === MAIN_AGENT_ID
        ? 'main agent'
        : `${sanitizeLabel(agent?.type) || 'unknown'} subagent`
    return { key: c.key, sessionId: c.sessionId, agentId: c.agentId, label: `${who}, ${project}` }
  })
}
