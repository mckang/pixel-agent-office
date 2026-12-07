// Off-canvas character list of the office (glanceability US-005 AC5): one focusable entry per
// character with an accessible name, so Tab / Shift+Tab cycle the characters. Pure.
import { MAIN_AGENT_ID, type OfficeState } from '../../shared/types'
import { sanitizeLabel } from '../engine/text'
import type { Selection } from './selection'

/** One entry of the off-canvas character list (keyboard selection, US-005 AC5). */
export interface CharacterTarget extends Selection {
  key: string
  /** Accessible name: `main agent, <project>` / `<type> subagent, <project>`. */
  label: string
}

export const sameTarget = (a: Selection, b: Selection): boolean =>
  a.sessionId === b.sessionId && a.agentId === b.agentId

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
