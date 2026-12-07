// office-renderer US-002 AC1/AC2/AC4: stable desk clusters, seats, overflow and "+N".
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CLUSTERS, CLUSTER_COUNT, POSITION_OFFSETS, TILE } from '../../src/renderer/engine/layout'
import {
  EMPTY_SEATING,
  assignSeats,
  clusterOf,
  seatPosition,
  type SeatRef,
  type SeatingState
} from '../../src/renderer/engine/seating'

/** A session with a main agent and `subagents` subagents, started at `start`. */
function session(id: string, subagents = 0, start = 1000): SessionState {
  const agents: Record<string, AgentState> = {
    main: { id: 'main', type: 'main', isMain: true, startedAt: start }
  }
  for (let i = 1; i <= subagents; i++) {
    agents[`sub-${i}`] = { id: `sub-${i}`, type: 'helper', isMain: false, startedAt: start + i }
  }
  return { id, project: `proj-${id}`, status: 'working', agents, lastEventAt: start }
}

function office(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: 1 }
}

const seatsOf = (seating: SeatingState, id: string): Record<string, SeatRef> =>
  Object.fromEntries(seating.seats.get(id) ?? [])

describe('assignSeats', () => {
  it('gives each session its own cluster, main agent in seat 0, subagents next to it', () => {
    const seating = assignSeats(EMPTY_SEATING, office(session('a', 2, 1), session('b', 0, 2)))
    expect(seating.clusters.slice(0, 2)).toEqual(['a', 'b'])
    expect(seating.waiting).toEqual([])
    expect(seatsOf(seating, 'a')).toEqual({
      main: { kind: 'seat', index: 0 },
      'sub-1': { kind: 'seat', index: 1 },
      'sub-2': { kind: 'seat', index: 2 }
    })
    expect(seatsOf(seating, 'b')).toEqual({ main: { kind: 'seat', index: 0 } })
  })

  it('seats new sessions oldest first, regardless of key order', () => {
    const seating = assignSeats(
      EMPTY_SEATING,
      office(session('late', 0, 300), session('early', 0, 100), session('mid', 0, 200))
    )
    expect(seating.clusters.slice(0, 3)).toEqual(['early', 'mid', 'late'])
  })

  it('puts subagents beyond 3 on overflow spots, sharing spots with an offset beyond 2', () => {
    const seating = assignSeats(EMPTY_SEATING, office(session('a', 7)))
    const seats = seatsOf(seating, 'a')
    expect(seats['sub-3']).toEqual({ kind: 'seat', index: 3 })
    expect(seats['sub-4']).toEqual({ kind: 'overflow', index: 0 })
    expect(seats['sub-7']).toEqual({ kind: 'overflow', index: 3 })
    const positions = Object.values(seats).map((ref) => seatPosition(0, ref))
    // No two characters at exactly the same point.
    expect(new Set(positions.map((p) => `${p.x},${p.y}`)).size).toBe(positions.length)
    const shared = seatPosition(0, { kind: 'overflow', index: 2 })
    expect(shared.tile).toEqual(CLUSTERS[0].overflow[0])
    expect([shared.dx, shared.dy]).toEqual(POSITION_OFFSETS[1])
  })

  it('handles a huge number of subagents without throwing', () => {
    const seating = assignSeats(EMPTY_SEATING, office(session('a', 40)))
    expect(seating.seats.get('a')?.size).toBe(41)
    for (const ref of seating.seats.get('a')!.values())
      expect(() => seatPosition(0, ref)).not.toThrow()
  })

  it('keeps everyone in place when others are added, removed or reordered (AC4)', () => {
    let seating = assignSeats(
      EMPTY_SEATING,
      office(session('a', 2, 1), session('b', 1, 2), session('c', 3, 3))
    )
    const before = { a: seatsOf(seating, 'a'), c: seatsOf(seating, 'c') }
    const clusterA = clusterOf(seating, 'a')
    const clusterC = clusterOf(seating, 'c')
    // b leaves, a new session arrives, key order reversed.
    seating = assignSeats(
      seating,
      office(session('d', 0, 4), session('c', 3, 3), session('a', 2, 1))
    )
    expect(clusterOf(seating, 'a')).toBe(clusterA)
    expect(clusterOf(seating, 'c')).toBe(clusterC)
    expect(clusterOf(seating, 'b')).toBe(-1)
    expect(seatsOf(seating, 'a')).toEqual(before.a)
    expect(seatsOf(seating, 'c')).toEqual(before.c)
    // The freed cluster (b's) goes to the newcomer.
    expect(clusterOf(seating, 'd')).toBe(1)
  })

  it('frees a removed subagent seat without moving the others; a new one takes the free seat', () => {
    let seating = assignSeats(EMPTY_SEATING, office(session('a', 5)))
    const s = session('a', 5)
    delete s.agents['sub-2']
    seating = assignSeats(seating, office(s))
    expect(seatsOf(seating, 'a')).toEqual({
      main: { kind: 'seat', index: 0 },
      'sub-1': { kind: 'seat', index: 1 },
      'sub-3': { kind: 'seat', index: 3 },
      'sub-4': { kind: 'overflow', index: 0 },
      'sub-5': { kind: 'overflow', index: 1 }
    })
    s.agents['late'] = { id: 'late', type: 'x', isMain: false, startedAt: 9999 }
    seating = assignSeats(seating, office(s))
    // Overflow agents are not promoted (no reshuffle); the newcomer takes seat 2.
    expect(seatsOf(seating, 'a')['late']).toEqual({ kind: 'seat', index: 2 })
    expect(seatsOf(seating, 'a')['sub-4']).toEqual({ kind: 'overflow', index: 0 })
  })

  it('reserves seat 0 for the main agent even if it appears after subagents', () => {
    const s = session('a', 2)
    const main = s.agents['main']
    delete s.agents['main']
    let seating = assignSeats(EMPTY_SEATING, office(s))
    expect(seatsOf(seating, 'a')['sub-1']).toEqual({ kind: 'seat', index: 1 })
    s.agents['main'] = main
    seating = assignSeats(seating, office(s))
    expect(seatsOf(seating, 'a')['main']).toEqual({ kind: 'seat', index: 0 })
  })

  it('queues sessions beyond 8 and hands a freed cluster to the longest-waiting one', () => {
    const sessions = Array.from({ length: 11 }, (_, i) => session(`s${i}`, 0, 100 + i))
    let seating = assignSeats(EMPTY_SEATING, office(...sessions))
    expect(seating.clusters).toEqual(sessions.slice(0, CLUSTER_COUNT).map((s) => s.id))
    expect(seating.waiting).toEqual(['s8', 's9', 's10'])
    expect(seating.seats.has('s9')).toBe(false)

    // A later arrival queues behind those already waiting.
    const s11 = session('s11', 0, 50)
    seating = assignSeats(seating, office(...sessions, s11))
    expect(seating.waiting).toEqual(['s8', 's9', 's10', 's11'])

    // s3 leaves: s8 (waited longest) gets cluster 3; nobody else moves.
    const remaining = [...sessions.filter((s) => s.id !== 's3'), s11]
    seating = assignSeats(seating, office(...remaining))
    expect(seating.clusters[3]).toBe('s8')
    expect(seating.clusters.filter((_, i) => i !== 3)).toEqual([
      's0',
      's1',
      's2',
      's4',
      's5',
      's6',
      's7'
    ])
    expect(seating.waiting).toEqual(['s9', 's10', 's11'])
    expect(seatsOf(seating, 's8')).toEqual({ main: { kind: 'seat', index: 0 } })

    // A waiting session that disappears just leaves the queue.
    seating = assignSeats(seating, office(...remaining.filter((s) => s.id !== 's10')))
    expect(seating.waiting).toEqual(['s9', 's11'])
  })

  it('tolerates empty or odd snapshots', () => {
    expect(assignSeats(EMPTY_SEATING, { sessions: {} })).toEqual({
      clusters: EMPTY_SEATING.clusters,
      waiting: [],
      seats: new Map()
    })
    const noAgents: SessionState = {
      id: 'x',
      project: '',
      status: 'idle',
      agents: {},
      lastEventAt: 5
    }
    const seating = assignSeats(EMPTY_SEATING, office(noAgents))
    expect(seating.clusters[0]).toBe('x')
    expect(seating.seats.get('x')?.size).toBe(0)
  })
})

describe('seatPosition', () => {
  it('maps seats to their chairs with the pose facing the desk', () => {
    for (const cluster of CLUSTERS) {
      for (const seat of cluster.seats) {
        const pos = seatPosition(cluster.index, { kind: 'seat', index: seat.index })
        expect(pos.tile).toEqual(seat.tile)
        expect([pos.x, pos.y]).toEqual([seat.tile.x * TILE, seat.tile.y * TILE])
        expect(pos.pose).toBe(seat.facing === 'down' ? 'sitDown' : 'sitUp')
      }
    }
  })

  it('stands overflow characters on the cluster overflow spots', () => {
    const pos = seatPosition(5, { kind: 'overflow', index: 1 })
    expect(pos.tile).toEqual(CLUSTERS[5].overflow[1])
    expect(pos.pose).toBe('standDown')
  })
})
