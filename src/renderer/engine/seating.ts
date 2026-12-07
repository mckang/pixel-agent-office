// Stable desk assignment (ADR-003 §4, design §2/§3). Pure: no DOM.
// Each session gets one desk cluster for as long as it exists; its main agent sits in seat 0,
// subagents take seats 1-3 and then the cluster's overflow spots. Existing characters never
// move. With more sessions than clusters the extra ones wait (shown as "+N"); a freed cluster
// goes to the session that has waited longest. US-004: seats of characters still walking out
// (`held`) are not reused until they are gone; a cluster with such seats is not handed out.
import { MAIN_AGENT_ID, type OfficeState, type SessionState } from '../../shared/types'
import {
  CLUSTERS,
  CLUSTER_COUNT,
  POSITION_OFFSETS,
  SEATS_PER_CLUSTER,
  TILE,
  type Tile
} from './layout'
import type { Pose } from './characters'

/** A seat at the cluster's desks (0 = lead) or the n-th overflow spot (sharing spots beyond 2). */
export type SeatRef = { kind: 'seat'; index: number } | { kind: 'overflow'; index: number }

export interface SeatingState {
  /** Session id per cluster (undefined = free). */
  readonly clusters: readonly (string | undefined)[]
  /** Sessions without a cluster, longest-waiting first. */
  readonly waiting: readonly string[]
  /** Seat per agent id, per seated session. */
  readonly seats: ReadonlyMap<string, ReadonlyMap<string, SeatRef>>
}

/** Seats held by characters that are still walking out, by cluster (keys from `seatKey`). */
export type HeldSeats = ReadonlyMap<number, ReadonlySet<string>>

export function seatKey(ref: SeatRef): string {
  return `${ref.kind}:${ref.index}`
}

export const EMPTY_SEATING: SeatingState = {
  clusters: Array.from({ length: CLUSTER_COUNT }, () => undefined),
  waiting: [],
  seats: new Map()
}

function isMainAgent(id: string, session: SessionState): boolean {
  return id === MAIN_AGENT_ID || session.agents[id]?.isMain === true
}

/** When a session started: its earliest agent (sessions with no agents sort by last event). */
function sessionStart(session: SessionState): number {
  let start = Number.POSITIVE_INFINITY
  for (const agent of Object.values(session.agents ?? {})) {
    if (Number.isFinite(agent?.startedAt)) start = Math.min(start, agent.startedAt)
  }
  return Number.isFinite(start) ? start : (session.lastEventAt ?? 0)
}

const byStartThenId =
  <T>(startOf: (item: T) => number, idOf: (item: T) => string) =>
  (a: T, b: T): number =>
    startOf(a) - startOf(b) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0)

function seatAgents(
  session: SessionState,
  prev: ReadonlyMap<string, SeatRef> | undefined,
  held: ReadonlySet<string> | undefined
): Map<string, SeatRef> {
  const agents = session.agents ?? {}
  const next = new Map<string, SeatRef>()
  const takenSeats = new Set<number>()
  const takenOverflow = new Set<number>()
  for (const key of held ?? []) {
    const [kind, index] = key.split(':')
    if (kind === 'seat') takenSeats.add(Number(index))
    else if (kind === 'overflow') takenOverflow.add(Number(index))
  }
  // Existing agents keep their places.
  for (const [id, ref] of prev ?? []) {
    if (!Object.hasOwn(agents, id)) continue
    next.set(id, ref)
    if (ref.kind === 'seat') takenSeats.add(ref.index)
    else takenOverflow.add(ref.index)
  }
  const newcomers = Object.keys(agents)
    .filter((id) => !next.has(id))
    .sort(
      byStartThenId(
        (id) => agents[id]?.startedAt ?? 0,
        (id) => id
      )
    )
  for (const id of newcomers) {
    let ref: SeatRef | undefined
    if (isMainAgent(id, session) && !takenSeats.has(0)) {
      ref = { kind: 'seat', index: 0 }
    } else {
      // Seat 0 stays reserved for the lead.
      for (let index = 1; index < SEATS_PER_CLUSTER && !ref; index++) {
        if (!takenSeats.has(index)) ref = { kind: 'seat', index }
      }
      let index = 0
      while (!ref) {
        if (!takenOverflow.has(index)) ref = { kind: 'overflow', index }
        index++
      }
    }
    next.set(id, ref)
    if (ref.kind === 'seat') takenSeats.add(ref.index)
    else takenOverflow.add(ref.index)
  }
  return next
}

/**
 * Next seating for `state`: removes gone sessions/agents (freeing their seats), queues new
 * sessions (oldest first), gives free clusters to the longest-waiting sessions and seats new
 * agents. Assignments of everything that is still present are kept as they are. `held` seats
 * (characters still walking out) are skipped for newcomers, and a free cluster with held seats
 * is not given to a waiting session until they are released.
 */
export function assignSeats(
  prev: SeatingState,
  state: Pick<OfficeState, 'sessions'>,
  held: HeldSeats = new Map()
): SeatingState {
  const sessions = state.sessions ?? {}
  const present = (id: string | undefined): id is string =>
    id !== undefined && Object.hasOwn(sessions, id)

  const clusters = prev.clusters.map((id) => (present(id) ? id : undefined))
  const known = new Set<string>([...clusters.filter(present), ...prev.waiting.filter(present)])
  const arrivals = Object.keys(sessions)
    .filter((id) => !known.has(id))
    .sort(
      byStartThenId(
        (id) => sessionStart(sessions[id]),
        (id) => id
      )
    )
  const waiting = [...prev.waiting.filter(present), ...arrivals]

  for (let cluster = 0; cluster < clusters.length && waiting.length > 0; cluster++) {
    if (clusters[cluster] === undefined && !(held.get(cluster)?.size ?? 0)) {
      clusters[cluster] = waiting.shift()
    }
  }

  const seats = new Map<string, Map<string, SeatRef>>()
  clusters.forEach((id, cluster) => {
    if (id !== undefined) {
      seats.set(id, seatAgents(sessions[id], prev.seats.get(id), held.get(cluster)))
    }
  })
  return { clusters, waiting, seats }
}

/** Cluster index of a seated session, or -1. */
export function clusterOf(seating: SeatingState, sessionId: string): number {
  return seating.clusters.indexOf(sessionId)
}

export interface SeatPosition {
  /** The tile the character occupies. */
  tile: Tile
  pose: Pose
  /** Extra world px offset (characters sharing an overflow spot). */
  dx: number
  dy: number
  /** World px of the character's tile top-left, including the offset. */
  x: number
  y: number
}

/** Where a seat reference of a cluster is in the world and how the character is drawn there. */
export function seatPosition(cluster: number, ref: SeatRef): SeatPosition {
  const layout = CLUSTERS[cluster]
  if (ref.kind === 'seat') {
    const seat = layout.seats[ref.index]
    const pose: Pose = seat.facing === 'down' ? 'sitDown' : 'sitUp'
    return { tile: seat.tile, pose, dx: 0, dy: 0, x: seat.tile.x * TILE, y: seat.tile.y * TILE }
  }
  const spots = layout.overflow
  const tile = spots[ref.index % spots.length]
  const share = Math.floor(ref.index / spots.length)
  const [dx, dy] = POSITION_OFFSETS[share % POSITION_OFFSETS.length]
  return { tile, pose: 'standDown', dx, dy, x: tile.x * TILE + dx, y: tile.y * TILE + dy }
}
