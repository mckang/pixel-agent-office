// Pure status-line text for the StatusBar (kept apart from React so it can be unit-tested).
import { attentionOf } from '../../shared/attention'
import type { OfficeState, ServerStatus } from '../../shared/types'

/** One segment per endpoint, e.g. "listening on 127.0.0.1:47821 · socket /…/pixel.sock". */
export function describeStatus(status: ServerStatus | undefined): string {
  if (!status) return 'starting event server…'
  const { tcp, socket } = status
  const parts = [tcp.state === 'listening' ? `listening on ${tcp.host}:${tcp.port}` : tcp.message]
  if (socket) parts.push(socket.state === 'listening' ? `socket ${socket.path}` : socket.message)
  if (status.renderer) parts.push(status.renderer.message)
  return parts.join(' · ')
}

/**
 * The status bar's attention chip (glanceability US-001 AC3): `N waiting` while N sessions wait
 * for a tool approval (the shared attention model, same count as the tray), '' with none.
 */
export function waitingChipText(state: Pick<OfficeState, 'sessions'> | undefined): string {
  if (!state) return ''
  const { waiting } = attentionOf(state, Date.now()).totals
  return waiting > 0 ? `${waiting} waiting` : ''
}
