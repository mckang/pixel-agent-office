// Pure model of the 10x board detail panel (tenx-board US-003, design §4; no DOM, no React).
// Every string comes from main's sanitised board, is sanitised and capped again here (control
// characters removed, length-capped) and rendered as React text only (AC4).
import type { OfficeState, TenxProject } from '../../shared/types'
import { unsentProjects } from '../engine/board'
import { sanitizeLabel } from '../engine/text'
import { EMPTY_CELL } from './debugLogModel'

/** Display caps (spec §2; main applies the same). */
export const BOARD_DETAIL_CAPS = Object.freeze({
  project: 64,
  epic: 48,
  phaseLabel: 24,
  story: 16,
  title: 80,
  status: 24
})

/** Most story rows shown per project (main sends ≤ 40). */
export const BOARD_DETAIL_MAX_STORIES = 40

export interface BoardDetailStory {
  /** React key (unique within the project). */
  key: string
  id: string
  title: string
  status: string
  /** The project's active story (highlighted with a marker and `aria-current`). */
  active: boolean
}

export interface BoardDetailProject {
  /** Main's opaque project key (React key / E2E hook). */
  key: string
  project: string
  /** `project — epic · phaseLabel`. */
  heading: string
  epic: string
  phaseLabel: string
  /** Active story id (`—` when none). */
  story: string
  /** `.10x/state.json` could not be read: the other fields are placeholders. */
  unknown: boolean
  /** `maintenance active, paused: <epic> <phase> <story>` while a maintenance story runs. */
  paused?: string
  /** Undefined: the story board is unavailable (no / unreadable `status.md`, no table). */
  stories?: BoardDetailStory[]
}

export interface BoardDetailModel {
  projects: BoardDetailProject[]
  /** Live 10x projects main did not send (over its cap): noted under the list. */
  more?: number
}

const text = (value: unknown, cap: number): string => sanitizeLabel(value, cap) || EMPTY_CELL

function projectModel(p: TenxProject, index: number): BoardDetailProject {
  const project = sanitizeLabel(p.project, BOARD_DETAIL_CAPS.project) || '?'
  const unknown = p.status !== 'ok'
  const epic = text(p.epic, BOARD_DETAIL_CAPS.epic)
  const phaseLabel = sanitizeLabel(p.phaseLabel, BOARD_DETAIL_CAPS.phaseLabel) || '?'
  const story = text(p.story, BOARD_DETAIL_CAPS.story)
  const key = sanitizeLabel(p.key, 32) || `#${index}`
  const model: BoardDetailProject = {
    key,
    project,
    heading: `${project} — ${epic} · ${phaseLabel}`,
    epic,
    phaseLabel,
    story,
    unknown
  }
  if (p.paused && typeof p.paused === 'object') {
    const pausedEpic = text(p.paused.epic, BOARD_DETAIL_CAPS.epic)
    const pausedPhase = sanitizeLabel(p.paused.phaseLabel, BOARD_DETAIL_CAPS.phaseLabel) || '?'
    const pausedStory = text(p.paused.story, BOARD_DETAIL_CAPS.story)
    model.paused = `maintenance active, paused: ${pausedEpic} ${pausedPhase} ${pausedStory}`
  }
  if (Array.isArray(p.stories)) {
    const active = sanitizeLabel(p.activeStory ?? p.story, BOARD_DETAIL_CAPS.story)
    model.stories = p.stories.slice(0, BOARD_DETAIL_MAX_STORIES).map((row, i) => {
      const id = text(row?.id, BOARD_DETAIL_CAPS.story)
      return {
        key: `${i}:${id}`,
        id,
        title: text(row?.title, BOARD_DETAIL_CAPS.title),
        status: text(row?.status, BOARD_DETAIL_CAPS.status),
        active: active !== '' && active !== EMPTY_CELL && id === active
      }
    })
  }
  return model
}

/**
 * The board detail for `state`, or undefined when the board has no projects (the panel then
 * closes, like a vanished character's).
 */
export function boardDetailModel(
  state: Pick<OfficeState, 'tenx'> | undefined
): BoardDetailModel | undefined {
  const projects = state?.tenx?.projects
  if (!Array.isArray(projects) || projects.length === 0) return undefined
  const model: BoardDetailModel = { projects: projects.map(projectModel) }
  const more = unsentProjects(state?.tenx)
  if (more > 0) model.more = more
  return model
}
