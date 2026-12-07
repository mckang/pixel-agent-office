// Pure hook-silence marker (glanceability US-009): `no hook events for 12m` while the hooks are
// installed and current, at least one session is known (not ended) and the hooks' socket has
// been silent for `HOOK_SILENCE_MS`. Kept apart from React so it can be unit-tested.
import { HOOK_SILENCE_MS, formatAge } from '../../shared/attention'
import type { HooksStatus, IngestStats, OfficeState } from '../../shared/types'

export interface HookSilenceInput {
  hooks: Pick<HooksStatus, 'state'> | undefined
  state: Pick<OfficeState, 'sessions'> | undefined
  /** When the hooks' socket last accepted an event (ms since the epoch, 0 = never). */
  lastSocketEventAt: number
}

/**
 * When the hooks were last heard from, or undefined when the marker cannot apply (hooks not
 * `installed-current`, no session). The socket's last accepted event is the hooks' signal
 * (ingest stats). Before the first socket event of this run the newest session event is the
 * baseline (sessions known only from the TCP debug listener), so the marker never starts at
 * "since the epoch".
 */
export function lastHookEventAt(input: HookSilenceInput): number | undefined {
  if (input.hooks?.state !== 'installed-current') return undefined
  const sessions = input.state?.sessions ?? {}
  const ids = Object.keys(sessions)
  if (ids.length === 0) return undefined
  if (Number.isFinite(input.lastSocketEventAt) && input.lastSocketEventAt > 0) {
    return input.lastSocketEventAt
  }
  let newest = 0
  for (const id of ids) newest = Math.max(newest, sessions[id].lastEventAt || 0)
  return newest > 0 ? newest : undefined
}

/** The marker text at `now`, or '' when it is not shown. */
export function hookSilenceText(input: HookSilenceInput, now: number): string {
  const last = lastHookEventAt(input)
  if (last === undefined) return ''
  const silentFor = now - last
  return silentFor >= HOOK_SILENCE_MS ? `no hook events for ${formatAge(silentFor)}` : ''
}

/**
 * Ms from `now` until `hookSilenceText` changes on its own (the marker appears, or its minute
 * label ticks); `Infinity` when it cannot appear. Once shown the label has minute granularity
 * (`formatAge` ≥ 1 min), so this is at most one minute.
 */
export function msUntilHookSilenceChange(input: HookSilenceInput, now: number): number {
  const last = lastHookEventAt(input)
  if (last === undefined) return Infinity
  const silentFor = now - last
  if (silentFor < HOOK_SILENCE_MS) return HOOK_SILENCE_MS - silentFor
  return 60_000 - (silentFor % 60_000)
}

/** The hooks' transport counter from the ingest stats (0 when unknown). */
export function socketLastEventAt(stats: Pick<IngestStats, 'socket'> | undefined): number {
  const at = stats?.socket?.lastEventAt
  return typeof at === 'number' && Number.isFinite(at) ? at : 0
}
