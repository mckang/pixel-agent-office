// Shared attention model (ADR-004 §1, glanceability design §1): what needs the user's attention,
// derived from an OfficeState snapshot and the current time. Pure (no Electron, DOM or clock):
// main (tray, notifications) and the renderer (office cues, panels) call the same function, so
// their counts never disagree.
import type { OfficeState, SessionState } from './types'

/** An approval wait this old with no further event is marked `stale?` (never dropped). */
export const STALE_WAIT_MS = 10 * 60_000
/** A session without events for this long is quiet (drawn dimmed). */
export const QUIET_MS = 15 * 60_000
/** No hook event at all for this long while sessions are known → hook-silence marker (US-009). */
export const HOOK_SILENCE_MS = 10 * 60_000

export interface SessionAttention {
  /** The session waits for a tool approval. */
  waitingApproval: boolean
  /** When the approval wait started (only while `waitingApproval`). */
  waitingSince?: number
  /** How long the approval wait has lasted, ms (only while `waitingApproval`). */
  waitAgeMs?: number
  /** The approval wait has lasted `STALE_WAIT_MS` or longer (maybe denied with Esc). */
  staleWait: boolean
  /** No event for `QUIET_MS` or longer and not waiting for an approval. */
  quiet: boolean
  /** Time since the session's last event, ms (≥ 0). */
  quietForMs: number
  /** Distinct tool names the approval wait is tied to, in scope order (empty when unknown). */
  blockedTools: string[]
}

export interface Attention {
  sessions: Record<string, SessionAttention>
  /** Every session is counted once: waiting, else quiet, else active. */
  totals: { waiting: number; active: number; quiet: number }
}

const nonNegative = (ms: number): number => (Number.isFinite(ms) && ms > 0 ? ms : 0)

function sessionAttention(session: SessionState, now: number): SessionAttention {
  const quietForMs = nonNegative(now - session.lastEventAt)
  const waitingApproval = session.waiting === 'approval'
  if (!waitingApproval) {
    return {
      waitingApproval,
      staleWait: false,
      quiet: quietForMs >= QUIET_MS,
      quietForMs,
      blockedTools: []
    }
  }
  // A snapshot from a main without `waitingSince` (older build): the last event is the best
  // lower bound for when the wait started.
  const waitingSince = session.waitingSince ?? session.lastEventAt
  const waitAgeMs = nonNegative(now - waitingSince)
  const blockedTools = [...new Set((session.approval?.tools ?? []).map((ref) => ref.tool))]
  return {
    waitingApproval,
    waitingSince,
    waitAgeMs,
    staleWait: waitAgeMs >= STALE_WAIT_MS,
    quiet: false,
    quietForMs,
    blockedTools
  }
}

/** The attention state of every session of `state` at `now` (ms since the epoch, main clock). */
export function attentionOf(state: Pick<OfficeState, 'sessions'>, now: number): Attention {
  const sessions = state.sessions ?? {}
  const totals = { waiting: 0, active: 0, quiet: 0 }
  const entries = Object.keys(sessions).map((id) => {
    const attention = sessionAttention(sessions[id], now)
    if (attention.waitingApproval) totals.waiting++
    else if (attention.quiet) totals.quiet++
    else totals.active++
    return [id, attention] as const
  })
  // `Object.fromEntries` keeps an id such as "__proto__" as an own key.
  return { sessions: Object.fromEntries(entries), totals }
}

const rank = (a: SessionAttention): number => (a.waitingApproval ? 0 : a.quiet ? 2 : 1)

/**
 * Session ids in display order (session list, tray): waiting for an approval (oldest wait
 * first), then active, then quiet — each by most recent event first; ties by id.
 */
export function sessionOrder(attention: Pick<Attention, 'sessions'>): string[] {
  const { sessions } = attention
  return Object.keys(sessions).sort((x, y) => {
    const a = sessions[x]
    const b = sessions[y]
    const byRank = rank(a) - rank(b)
    if (byRank !== 0) return byRank
    if (a.waitingApproval) {
      const byWait = (a.waitingSince ?? 0) - (b.waitingSince ?? 0)
      if (byWait !== 0) return byWait
    }
    const byQuiet = a.quietForMs - b.quietForMs
    if (byQuiet !== 0) return byQuiet
    return x < y ? -1 : x > y ? 1 : 0
  })
}

/**
 * A short age label: `0:42` under a minute, `3m` under an hour, then `1h 5m`. Negative or
 * non-finite input reads as `0:00`.
 */
export function formatAge(ms: number): string {
  const seconds = Math.floor(nonNegative(ms) / 1000)
  if (seconds < 60) return `0:${String(seconds).padStart(2, '0')}`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * Ms from `now` until some session's attention changes on its own (a non-waiting session turns
 * quiet, an approval wait turns stale); `Infinity` when nothing is pending. The renderer's
 * loop sleeps at most this long, so a crossing is drawn without polling.
 */
export function msUntilAttentionChange(state: Pick<OfficeState, 'sessions'>, now: number): number {
  const sessions = state.sessions ?? {}
  let next = Infinity
  for (const id of Object.keys(sessions)) {
    const session = sessions[id]
    const due =
      session.waiting === 'approval'
        ? (session.waitingSince ?? session.lastEventAt) + STALE_WAIT_MS
        : session.lastEventAt + QUIET_MS
    if (due > now) next = Math.min(next, due - now)
  }
  return next
}
