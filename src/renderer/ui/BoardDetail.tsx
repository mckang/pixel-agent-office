import { useCallback, useEffect, useState } from 'react'
import type { OfficeState } from '../../shared/types'
import { boardDetailModel } from './boardDetailModel'
import { BoardDetailView } from './BoardDetailView'
import { selection } from './selection'
import { stateFeed } from './sharedStateFeed'
import type { PanelSide } from './panelSide'

/**
 * Detail panel of the 10x whiteboard (tenx-board US-003, design §4): opened by a click on the
 * board or its keyboard entry. Per project: `project — epic · phase`, the paused epic in full
 * while a maintenance story runs, the active story and the story board from `status.md` (id,
 * title, status) with the active story marked; "story board unavailable" when main has none and
 * an "unknown" note when `state.json` could not be read. React text nodes only. Updates with
 * every snapshot; closes on Esc / close (App) and as soon as the board has no project.
 */
export function BoardDetail({
  compact = false,
  side = 'right'
}: {
  compact?: boolean
  side?: PanelSide
}): React.JSX.Element | null {
  const [state, setState] = useState<OfficeState | undefined>(undefined)

  // Snapshots from the shared feed: none while the window is hidden, the latest on show.
  useEffect(() => stateFeed().subscribe(setState), [])

  const model = state ? boardDetailModel(state) : undefined
  const empty = !!state && !model

  useEffect(() => {
    // The board emptied (every 10x session left): close, like a vanished character.
    if (empty) selection.clear()
  }, [empty])

  const close = useCallback(() => selection.clear(), [])
  if (!model) return null
  return <BoardDetailView model={model} onClose={close} compact={compact} side={side} />
}
