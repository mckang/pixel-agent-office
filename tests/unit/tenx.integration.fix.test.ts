// tenx-board integration fix pass (US-004 T2):
// - TX-EPIC-L1: main publishes at most TENX_PROJECTS_MAX projects + a `more` count; the snapshot
//   carries it; the board's `+N` and the detail panel count the unsent projects.
// - QA EPIC F1: a check in flight when the window hides starts no further lstat / read (also for
//   status.md).
// - US-004 m1 / E2E F1: placeTags keeps tags off every approval cue and off each other in
//   crowded spots, and leaves the accepted place (right of the frame) alone when it is free.
// - QA EPIC F4: the keyboard "10x board" entry follows the board fail-safe.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { toSnapshot } from '../../src/main/state/snapshot'
import type { TenxFileStat, TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import { createTenxBoardService, TENX_PROJECTS_MAX, type TenxFs } from '../../src/main/tenx/service'
import { boardModel, boardProbe, unsentProjects } from '../../src/renderer/engine/board'
import { CLUSTERS, WORLD_WIDTH, type Rect } from '../../src/renderer/engine/layout'
import { DAY_LIGHTING } from '../../src/renderer/engine/lighting'
import {
  cueBoxes,
  placeTags,
  ROLE_KEYS,
  tagBox,
  TAG_ROW,
  TAG_ROW_LOW,
  type RoleKey
} from '../../src/renderer/engine/roles'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import { seatPosition, type SeatRef } from '../../src/renderer/engine/seating'
import {
  createWorld,
  placeSpot,
  reconcile,
  step,
  type Character
} from '../../src/renderer/engine/sim'
import { headObstacles } from '../../src/renderer/engine/bubbles'
import { boardDetailModel } from '../../src/renderer/ui/boardDetailModel'
import { BoardDetailView } from '../../src/renderer/ui/BoardDetailView'
import { hasBoardTarget } from '../../src/renderer/ui/characterTargets'
import type {
  AgentState,
  OfficeState,
  SessionState,
  TenxBoard,
  TenxProject
} from '../../src/shared/types'
import { fakeCanvasFactory, fakeTarget, installImageData } from './fakeCanvas'

beforeAll(() => installImageData())

const VALID = JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001' })
const STATUS = [
  '## Story Board — tenx-board',
  '| Story | Title | Status |',
  '|---|---|---|',
  '| US-001 | First | done |',
  ''
].join('\n')
const noTimers = { setTimeout: () => 1, clearTimeout: () => undefined }
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const dirStat = (mtimeMs = 1): TenxStat => ({
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs, size: VALID.length, ino: 1 } }
})
const statusStat = (mtimeMs = 1): TenxFileStat => ({
  kind: 'file',
  signature: { mtimeMs, size: STATUS.length, ino: 2 }
})
const refs = (n: number, from = 0): ProjectRef[] =>
  Array.from({ length: n }, (_, i) => ({
    cwd: `/w/p${from + i}`,
    firstSeen: from + i,
    sessionIds: [`s${from + i}`]
  }))

// --- TX-EPIC-L1 ------------------------------------------------------------------------------

describe('TX-EPIC-L1: main caps the published projects', () => {
  const fs: TenxFs = {
    findRoot: async (cwd) => cwd,
    statTenx: async () => dirStat(),
    readState: async () => ({ kind: 'text', text: VALID })
  }

  it('no `more` at or under the cap; above it the first-seen 16 + the rest as a count', async () => {
    let live = refs(TENX_PROJECTS_MAX)
    const service = createTenxBoardService({ projects: () => live, fs, timers: noTimers })
    service.setVisible(true)
    await flush()
    expect(service.board()?.projects).toHaveLength(16)
    expect(service.board()).not.toHaveProperty('more')
    live = refs(20)
    await service.refreshNow()
    const board = service.board()!
    expect(board.projects.map((p) => p.project)).toEqual(
      Array.from({ length: 16 }, (_, i) => `p${i}`)
    )
    expect(board.more).toBe(4)
    // An early project leaves: the next one moves up, the count follows.
    live = refs(20).filter((r) => r.cwd !== '/w/p0')
    await service.refreshNow()
    expect(service.board()!.projects[0]!.project).toBe('p1')
    expect(service.board()!.projects[15]!.project).toBe('p16')
    expect(service.board()!.more).toBe(3)
  })

  it('the snapshot copies a positive integer `more` only', () => {
    const state = { sessions: {}, updatedAt: 0 } as OfficeState
    const project = { key: 'p1', project: 'a', status: 'ok' } as TenxProject
    expect(toSnapshot(state, undefined, { projects: [project], more: 5 }).tenx?.more).toBe(5)
    for (const more of [0, -1, 1.5, Number.NaN, '3' as unknown as number]) {
      expect(toSnapshot(state, undefined, { projects: [project], more }).tenx).not.toHaveProperty(
        'more'
      )
    }
  })
})

describe('TX-EPIC-L1: the renderer counts the unsent projects', () => {
  const project = (i: number): TenxProject => ({
    key: `p${i}`,
    project: `proj${i}`,
    status: 'ok',
    epic: 'e',
    phase: '4',
    phaseLabel: 'P4 build',
    story: 'US-001'
  })
  const board = (n: number, more?: number): TenxBoard => ({
    projects: Array.from({ length: n }, (_, i) => project(i)),
    ...(more !== undefined && { more })
  })

  it('`+N` is the true remainder (sent beyond the rows + unsent)', () => {
    const big = boardModel(board(16, 48), 3)!
    expect(big.rows.map((r) => r.kind)).toEqual(['build', 'build', 'more'])
    expect(big.rows[2]!.more).toBe(62)
    expect(boardProbe(big)!.more).toBe(62)
    // Fits by rows, but main held some back: a `+N` row still appears.
    const few = boardModel(board(2, 3), 3)!
    expect(few.rows.map((r) => r.kind)).toEqual(['build', 'build', 'more'])
    expect(few.rows[2]!.more).toBe(3)
    const one = boardModel(board(1, 1), 1)!
    expect(one.rows.map((r) => r.kind)).toEqual(['more'])
    expect(one.rows[0]!.more).toBe(2)
    // No `more`: unchanged.
    expect(boardModel(board(3), 3)!.rows.map((r) => r.kind)).toEqual(['build', 'build', 'build'])
  })

  it('an invalid `more` counts as 0', () => {
    for (const more of [0, -2, 1.5, Number.NaN, Infinity, '4', null]) {
      expect(unsentProjects({ more: more as number })).toBe(0)
      expect(boardModel(board(3, more as number), 3)!.rows).toHaveLength(3)
    }
  })

  it('the detail panel lists the sent projects and notes the hidden ones', () => {
    const model = boardDetailModel({ tenx: board(16, 48) })!
    expect(model.projects).toHaveLength(16)
    expect(model.more).toBe(48)
    const html = renderToStaticMarkup(
      createElement(BoardDetailView, { model, onClose: () => undefined })
    )
    expect(html).toContain('data-field="more"')
    expect(html).toContain('+48 more projects not shown.')
    const single = boardDetailModel({ tenx: board(2, 1) })!
    expect(
      renderToStaticMarkup(
        createElement(BoardDetailView, { model: single, onClose: () => undefined })
      )
    ).toContain('+1 more project not shown.')
    const none = boardDetailModel({ tenx: board(2) })!
    expect(none).not.toHaveProperty('more')
    expect(
      renderToStaticMarkup(
        createElement(BoardDetailView, { model: none, onClose: () => undefined })
      )
    ).not.toContain('data-field="more"')
  })
})

// --- QA EPIC F1 ------------------------------------------------------------------------------

describe('QA EPIC F1: no lstat / read starts after the window hid', () => {
  function files(): {
    fs: TenxFs
    calls: string[]
    block: (op: 'statTenx' | 'statStatus') => (value: unknown) => void
  } {
    const calls: string[] = []
    const gates = new Map<string, (value: unknown) => void>()
    const pending = new Set<string>()
    const gated = <T>(op: string, value: () => T): Promise<T> => {
      calls.push(op)
      if (!pending.has(op)) return Promise.resolve(value())
      pending.delete(op)
      return new Promise<T>((resolve) => gates.set(op, () => resolve(value())))
    }
    let statusMtime = 1
    const fs: TenxFs = {
      findRoot: async (cwd) => cwd,
      statTenx: () => gated('statTenx', () => dirStat()),
      readState: () => gated('readState', (): TenxRead => ({ kind: 'text', text: VALID })),
      statStatus: () => gated('statStatus', () => statusStat(statusMtime++)),
      readStatus: () => gated('readStatus', (): TenxRead => ({ kind: 'text', text: STATUS }))
    }
    return {
      fs,
      calls,
      block: (op) => {
        pending.add(op)
        return (value) => gates.get(op)?.(value)
      }
    }
  }

  it('hide while status.md is being stat-ed: no status read, the story rows are kept', async () => {
    const f = files()
    const service = createTenxBoardService({ projects: () => refs(1), fs: f.fs, timers: noTimers })
    service.setVisible(true)
    await flush()
    expect(service.board()!.projects[0]!.stories).toHaveLength(1)
    const release = f.block('statStatus')
    const run = service.refreshNow()
    await flush()
    service.setVisible(false)
    f.calls.length = 0
    release(undefined)
    await run
    // status.md changed (new mtime each stat), but the window hid: nothing read.
    expect(f.calls).toEqual([])
    expect(service.board()!.projects[0]!.stories).toEqual([
      { id: 'US-001', title: 'First', status: 'done' }
    ])
  })

  it('hide while `.10x` is being stat-ed: no state.json / status.md access afterwards', async () => {
    const f = files()
    const service = createTenxBoardService({ projects: () => refs(1), fs: f.fs, timers: noTimers })
    service.setVisible(true)
    await flush()
    const before = JSON.stringify(service.board())
    const release = f.block('statTenx')
    const run = service.refreshNow()
    await flush()
    service.setVisible(false)
    f.calls.length = 0
    release(undefined)
    await run
    expect(f.calls).toEqual([])
    expect(JSON.stringify(service.board())).toBe(before)
    // Shown again: checked at once.
    service.setVisible(true)
    await flush()
    expect(f.calls).toContain('statTenx')
  })
})

// --- US-004 m1 / E2E F1 ----------------------------------------------------------------------

function at(
  key: string,
  pos: { x: number; y: number; pose: Character['pose'] },
  over: Partial<Character> = {}
): Character {
  const sitting = pos.pose === 'sitDown' || pos.pose === 'sitUp'
  return {
    key,
    palette: 1,
    pose: pos.pose,
    anim: 'idle',
    frame: 0,
    flip: false,
    x: pos.x,
    y: pos.y,
    sortY: sitting ? pos.y + 8 : pos.y + 15,
    attention: null,
    marker: -1,
    screenOn: false,
    cluster: 0,
    seat: { kind: 'seat', index: 0 },
    state: 'seated',
    present: true,
    raisedHand: false,
    ...over
  } as Character
}
const waiting: Partial<Character> = {
  attention: 'waiting',
  marker: 0,
  raisedHand: true,
  anim: 'raise'
}
const overlap = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Every placed tag: in the world, off every cue box, off every other placed tag. */
function placementProblems(chars: Character[]): string[] {
  const placed = placeTags(chars)
  const cues = chars.flatMap((c) => cueBoxes(c).map((box) => ({ key: c.key, box })))
  const out: string[] = []
  const list = [...placed]
  list.forEach(([key, box], i) => {
    if (box.x < 0 || box.x + box.w > WORLD_WIDTH) out.push(`${key} outside`)
    for (const q of cues) if (overlap(box, q.box)) out.push(`${key} tag on ${q.key} cue`)
    for (const [other, b] of list.slice(i + 1)) {
      if (overlap(box, b)) out.push(`${key} tag on ${other} tag`)
    }
  })
  return out
}

describe('US-004 m1 / E2E F1: tags in crowded spots', () => {
  it('uncrowded: four tagged seats keep the accepted place (right of the frame, face row)', () => {
    for (const cluster of CLUSTERS) {
      const chars = [0, 1, 2, 3].map((i) =>
        at(`s/${i}`, seatPosition(cluster.index, { kind: 'seat', index: i }), {
          role: ROLE_KEYS[i]
        })
      )
      const placed = placeTags(chars)
      for (const c of chars) expect(placed.get(c.key)).toEqual(tagBox(c, c.role!))
    }
  })

  it('tag vs tag: no two drawn tags overlap with every seat + up to 8 overflow agents tagged', () => {
    const problems: string[] = []
    for (const cluster of [CLUSTERS[0], CLUSTERS[5], CLUSTERS[CLUSTERS.length - 1]]) {
      for (let n = 0; n <= 8; n++) {
        const seats: SeatRef[] = [
          ...[0, 1, 2, 3].map((index) => ({ kind: 'seat' as const, index })),
          ...Array.from({ length: n }, (_, index) => ({ kind: 'overflow' as const, index }))
        ]
        const chars = seats.map((s, i) =>
          at(`c/${i}`, seatPosition(cluster!.index, s), { role: ROLE_KEYS[i % ROLE_KEYS.length] })
        )
        problems.push(...placementProblems(chars).map((p) => `c${cluster!.index} n${n}: ${p}`))
        // The renderer draws exactly the placed tags.
        const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
        r.setLighting(DAY_LIGHTING)
        r.draw(fakeTarget(WORLD_WIDTH, 272).target, chars)
        const drawn = [...r.drawnTags()].map(([k, t]) => [k, { x: t.x, y: t.y, w: t.w, h: t.h }])
        expect(drawn.sort()).toEqual([...placeTags(chars)].sort())
      }
    }
    expect(problems).toEqual([])
  })

  it('waiters among sharers: no tag on any raised arm or marker (overflow and places)', () => {
    const problems: string[] = []
    const c = CLUSTERS[0]!.index
    for (let n = 1; n <= 8; n++) {
      const seats: SeatRef[] = [
        ...[0, 1, 2, 3].map((index) => ({ kind: 'seat' as const, index })),
        ...Array.from({ length: n }, (_, index) => ({ kind: 'overflow' as const, index }))
      ]
      for (let w = 0; w < seats.length; w++) {
        const chars = seats.map((s, i) =>
          at(`c/${i}`, seatPosition(c, s), {
            role: ROLE_KEYS[i % ROLE_KEYS.length],
            ...(i === w ? waiting : {})
          })
        )
        problems.push(...placementProblems(chars).map((p) => `n${n} w${w}: ${p}`))
      }
    }
    for (const kind of ['RACK', 'BOOKSHELF'] as const) {
      for (let n = 2; n <= 6; n++) {
        for (let w = 0; w < n; w++) {
          const chars = Array.from({ length: n }, (_, i) => {
            const p = placeSpot(kind, i)
            return at(
              `${kind}/${i}`,
              { x: p.x, y: p.y, pose: 'standUp' },
              {
                state: 'atPlace',
                role: ROLE_KEYS[i % ROLE_KEYS.length],
                ...(i === w ? waiting : {})
              }
            )
          })
          problems.push(...placementProblems(chars).map((p) => `${kind} n${n} w${w}: ${p}`))
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('a moved tag tries the left side, then the torso row; a flipped waiter’s arm is on the left', () => {
    const c = CLUSTERS[3]!.index
    const a = at('a', seatPosition(c, { kind: 'overflow', index: 0 }), { role: 'sde' })
    // A second tagged character standing exactly where a's right tag goes.
    const right = tagBox(a, 'sde')
    const b = at('b', { x: right.x, y: a.y, pose: a.pose }, { role: 'qa-engineer', ...waiting })
    const placed = placeTags([a, b])
    const pa = placed.get('a')!
    expect(pa.x).toBe(a.x - pa.w)
    expect(pa.y).toBe(a.y - 8 + TAG_ROW)
    // Block both face-row spots: the torso row is used.
    const leftBox: Rect = { ...pa }
    const blocker = at('z', { x: leftBox.x - 11, y: a.y, pose: a.pose }, { ...waiting })
    const placed2 = placeTags([a, b, blocker])
    const p2 = placed2.get('a')
    expect(p2?.y).toBe(a.y - 8 + TAG_ROW_LOW)
    expect(placementProblems([a, b, blocker])).toEqual([])
    const flipped = cueBoxes(
      at('f', { x: 100, y: 100, pose: 'standSide' }, { ...waiting, flip: true })
    )
    expect(flipped[0]).toEqual({ x: 100, y: 92, w: 4, h: 13 })
  })

  it('E2E F1 journey: one session with 6 role subagents + Explore — SEC and SRE both readable', () => {
    const T0 = 1_764_806_400_000
    const types = ['sde', 'qa-engineer', 'security-engineer', 'e2e-tester', 'dba', 'sre', 'Explore']
    const agents: Record<string, AgentState> = {
      main: { id: 'main', type: 'main', isMain: true, startedAt: T0 }
    }
    types.forEach((type, i) => {
      agents[`a${i}`] = { id: `a${i}`, type, isMain: false, startedAt: T0 + i }
    })
    const s: SessionState = { id: 's', project: 'p', status: 'working', agents, lastEventAt: T0 }
    const world = createWorld()
    reconcile(world, { sessions: { s } })
    for (let i = 0; i < 60 * 30; i++) step(world, 1 / 60)
    const chars = [...world.characters.values()]
    expect(chars.every((c) => c.state === 'seated')).toBe(true)
    expect(placementProblems(chars)).toEqual([])
    const placed = placeTags(chars)
    const tagged = chars.filter((c) => c.role).map((c) => c.role as RoleKey)
    expect(tagged.sort()).toEqual([...ROLE_KEYS].sort())
    // Every role keeps a readable tag in this layout.
    expect([...placed.keys()].length).toBe(6)
    // The bubble obstacles follow the placed tags.
    const heads = headObstacles(chars)
    for (const [key, box] of placed) {
      expect(heads.some((h) => h.key === key && h.x === box.x && h.y === box.y)).toBe(true)
    }
  })
})

// --- QA EPIC F4 ------------------------------------------------------------------------------

describe('QA EPIC F4: keyboard board entry follows the board fail-safe', () => {
  it('no entry while the board is switched off, like the click path', () => {
    const state = {
      tenx: {
        projects: [{ key: 'p1', project: 'a', status: 'ok' } as TenxProject]
      }
    }
    expect(hasBoardTarget(state)).toBe(true)
    expect(hasBoardTarget(state, false)).toBe(true)
    expect(hasBoardTarget(state, true)).toBe(false)
    expect(hasBoardTarget(undefined, true)).toBe(false)
  })
})
