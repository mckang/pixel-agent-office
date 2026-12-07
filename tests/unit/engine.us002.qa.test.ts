// QA office-renderer US-002: seating / palette / sim invariants under randomized churn, odd ids,
// pixel-level layering of characters vs foreground props (independent reference composition),
// nameplate sanitizing edge cases and label layout across scales.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  CLUSTERS,
  CLUSTER_COUNT,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH
} from '../../src/renderer/engine/layout'
import { PALETTES } from '../../src/renderer/engine/palette'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  renderCharacter
} from '../../src/renderer/engine/characters'
import { FOREGROUND_PROPS, drawOrder } from '../../src/renderer/engine/scene'
import { createWorld, reconcile, type Character } from '../../src/renderer/engine/sim'
import { settle } from './simSettle'
import { seededRandom } from '../../src/renderer/engine/sprites'
import { blit, createBuffer, type PixelBuffer } from '../../src/renderer/engine/room'
import { layoutLabels, type OverlayView } from '../../src/renderer/engine/render/overlay'
import {
  graphemes,
  nameplateText,
  sanitizeLabel,
  truncateToWidth
} from '../../src/renderer/engine/text'

function agent(id: string, startedAt: number, isMain = false): AgentState {
  return { id, type: isMain ? 'main' : 'helper', isMain, startedAt }
}

type Model = Map<string, { start: number; project: string; subs: Map<string, number> }>

function snapshot(model: Model): OfficeState {
  const sessions: Record<string, SessionState> = {}
  for (const [id, s] of model) {
    const agents: Record<string, AgentState> = { main: agent('main', s.start, true) }
    for (const [sub, at] of s.subs) agents[sub] = agent(sub, at)
    sessions[id] = { id, project: s.project, status: 'working', agents, lastEventAt: s.start }
  }
  return { sessions, updatedAt: 1 }
}

const placeOf = (c: Character): string =>
  `${c.cluster}|${c.seat.kind}:${c.seat.index}|${c.x},${c.y}|${c.palette}|${c.pose}`

describe('QA US-002: randomized churn keeps every invariant (AC2/AC3/AC4)', () => {
  for (const seed of [1, 7, 42, 99, 2026]) {
    it(`seed ${seed}: 400 snapshots of rapid add/remove`, () => {
      const rand = seededRandom(seed)
      const model: Model = new Map()
      const world = createWorld()
      let clock = 1000
      let nextSession = 0
      let nextSub = 0
      const firstSeen = new Map<string, number>()

      for (let round = 0; round < 400; round++) {
        // 1-4 random mutations between snapshots (rapid churn).
        const mutations = 1 + Math.floor(rand() * 4)
        for (let m = 0; m < mutations; m++) {
          clock += 1 + Math.floor(rand() * 5)
          const r = rand()
          const ids = [...model.keys()]
          if (r < 0.3 || ids.length === 0) {
            const id = `s-${nextSession++}`
            model.set(id, { start: clock, project: `p${id}`, subs: new Map() })
            firstSeen.set(id, round)
          } else if (r < 0.5) {
            model.delete(ids[Math.floor(rand() * ids.length)])
          } else if (r < 0.8) {
            const s = model.get(ids[Math.floor(rand() * ids.length)])!
            s.subs.set(`a-${nextSub++}`, clock)
          } else {
            const s = model.get(ids[Math.floor(rand() * ids.length)])!
            const subs = [...s.subs.keys()]
            if (subs.length > 0) s.subs.delete(subs[Math.floor(rand() * subs.length)])
          }
        }

        const before = new Map([...world.characters].map(([k, c]) => [k, placeOf(c)]))
        const beforeWaiting = [...world.seating.waiting]
        const beforeClusters = [...world.seating.clusters]
        const state = snapshot(model)
        reconcile(world, state)
        // US-004: newcomers walk in, removed characters walk out (their seats and clusters are
        // reused only once they are gone); the invariants hold once everyone has arrived.
        settle(world)

        // Exactly the agents of seated sessions are drawn.
        const seated = world.seating.clusters.filter((id): id is string => id !== undefined)
        const expectedKeys = seated.flatMap((id) =>
          Object.keys(state.sessions[id].agents).map((a) => `${id}/${a}`)
        )
        expect([...world.characters.keys()].sort()).toEqual(expectedKeys.sort())
        // At most 8 seated, distinct clusters; everyone else waits ("+N").
        expect(seated.length).toBe(Math.min(model.size, CLUSTER_COUNT))
        expect(new Set(seated).size).toBe(seated.length)
        expect(world.overflow).toBe(model.size - seated.length)
        expect(new Set([...seated, ...world.seating.waiting])).toEqual(new Set(model.keys()))
        // Nobody who stayed moved or changed colour (AC3/AC4).
        for (const [key, c] of world.characters) {
          if (before.has(key)) expect(placeOf(c)).toBe(before.get(key))
        }
        // Clusters that stayed occupied by the same session.
        beforeClusters.forEach((id, i) => {
          if (id !== undefined && model.has(id)) expect(world.seating.clusters[i]).toBe(id)
        })
        // A freed cluster went to the longest-waiting session (queue order preserved).
        const stillWaiting = beforeWaiting.filter((id) => model.has(id))
        const promoted = seated.filter((id) => stillWaiting.includes(id))
        expect(promoted).toEqual(expect.arrayContaining(stillWaiting.slice(0, promoted.length)))
        expect(world.seating.waiting.slice(0, stillWaiting.length - promoted.length)).toEqual(
          stillWaiting.slice(promoted.length)
        )
        // Distinct palettes among seated sessions; one palette per session.
        const bySession = new Map<string, Set<number>>()
        for (const c of world.characters.values()) {
          if (!bySession.has(c.sessionId)) bySession.set(c.sessionId, new Set())
          bySession.get(c.sessionId)!.add(c.palette)
        }
        for (const set of bySession.values()) expect(set.size).toBe(1)
        const sessionPalettes = seated.map((id) => world.palettes.get(id))
        expect(new Set(sessionPalettes).size).toBe(seated.length)
        // No two characters of one session share a seat ref; main agent in seat 0.
        for (const id of seated) {
          const mine = [...world.characters.values()].filter((c) => c.sessionId === id)
          const refs = mine.map((c) => `${c.seat.kind}:${c.seat.index}`)
          expect(new Set(refs).size).toBe(refs.length)
          expect(mine.find((c) => c.agentId === 'main')?.seat).toEqual({ kind: 'seat', index: 0 })
        }
        // Nameplates: one per seated session at its cluster.
        expect(world.nameplates.map((n) => n.sessionId).sort()).toEqual([...seated].sort())
      }
      expect(firstSeen.size).toBeGreaterThan(50)
    })
  }

  it('removing and re-adding the same session id reuses a free cluster without moving others', () => {
    const model: Model = new Map()
    for (let i = 0; i < 4; i++) model.set(`s${i}`, { start: i, project: 'p', subs: new Map() })
    const world = createWorld()
    reconcile(world, snapshot(model))
    const others = new Map(
      [...world.characters].filter(([k]) => !k.startsWith('s1/')).map(([k, c]) => [k, placeOf(c)])
    )
    model.delete('s1')
    reconcile(world, snapshot(model))
    model.set('s1', { start: 1, project: 'p', subs: new Map() })
    reconcile(world, snapshot(model))
    expect(world.characters.has('s1/main')).toBe(true)
    for (const [k, p] of others) expect(placeOf(world.characters.get(k)!)).toBe(p)
  })
})

describe('QA US-002: odd ids and payload shapes never throw', () => {
  it('handles prototype-like session and agent ids', () => {
    const ids = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf']
    const sessions: Record<string, SessionState> = Object.create(null)
    for (const id of ids) {
      const agents: Record<string, AgentState> = Object.create(null)
      agents['main'] = agent('main', 1, true)
      agents['__proto__'] = agent('__proto__', 2)
      agents['constructor'] = agent('constructor', 3)
      Object.defineProperty(sessions, id, {
        value: { id, project: id, status: 'working', agents, lastEventAt: 1 },
        enumerable: true
      })
    }
    // Structured clone (IPC) produces ordinary objects with own "__proto__" keys.
    const cloned = structuredClone({ sessions, updatedAt: 1 }) as OfficeState
    const world = createWorld()
    expect(() => reconcile(world, cloned)).not.toThrow()
    expect(world.seating.clusters.filter(Boolean).length).toBe(ids.length)
    expect(world.characters.size).toBe(ids.length * 3)
    expect(world.nameplates.map((n) => n.text).sort()).toEqual([...ids].sort())
  })

  it('tolerates sessions without agents, null agents and missing fields', () => {
    const world = createWorld()
    const state = {
      sessions: {
        a: { id: 'a', project: 'a', status: 'working', agents: {}, lastEventAt: 5 },
        b: { id: 'b', project: undefined, status: 'idle', agents: { x: null }, lastEventAt: 1 },
        c: { id: 'c', status: 'idle', agents: { main: { id: 'main', isMain: true } } }
      },
      updatedAt: 1
    } as unknown as OfficeState
    expect(() => reconcile(world, state)).not.toThrow()
    expect(() => reconcile(world, { sessions: {} } as OfficeState)).not.toThrow()
    settle(world) // US-004: c/main walks out first
    expect(world.characters.size).toBe(0)
  })
})

/** Independent reference: characters first (none overlap here), every foreground prop on top. */
function referenceCharacterLayer(characters: Character[], frame: number): PixelBuffer {
  const out = createBuffer(WORLD_WIDTH, WORLD_HEIGHT)
  for (const c of characters) {
    const img = renderCharacter(PALETTES[c.palette], c.pose, frame)
    const ox = c.x + POSE_OFFSET[c.pose].x
    const oy = c.y + POSE_OFFSET[c.pose].y
    for (let y = 0; y < CHARACTER_HEIGHT; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const wx = ox + x
        const wy = oy + y
        if (wx < 0 || wy < 0 || wx >= WORLD_WIDTH || wy >= WORLD_HEIGHT) continue
        const d = (wy * WORLD_WIDTH + wx) * 4
        out.data.set(img.data.subarray(s, s + 4), d)
      }
    }
  }
  for (const prop of FOREGROUND_PROPS) blit(out, prop.sprite, prop.x, prop.y)
  return out
}

/** The same composition following drawOrder (what render/world.ts does on a canvas). */
function drawOrderLayer(characters: Character[], frame: number): PixelBuffer {
  const out = createBuffer(WORLD_WIDTH, WORLD_HEIGHT)
  for (const item of drawOrder(characters)) {
    if (item.kind === 'prop') {
      blit(out, item.prop.sprite, item.prop.x, item.prop.y)
      continue
    }
    const c = item.character
    const img = renderCharacter(PALETTES[c.palette], c.pose, frame)
    const ox = c.x + POSE_OFFSET[c.pose].x
    const oy = c.y + POSE_OFFSET[c.pose].y
    for (let y = 0; y < CHARACTER_HEIGHT; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const wx = ox + x
        const wy = oy + y
        if (wx < 0 || wy < 0 || wx >= WORLD_WIDTH || wy >= WORLD_HEIGHT) continue
        out.data.set(img.data.subarray(s, s + 4), (wy * WORLD_WIDTH + wx) * 4)
      }
    }
  }
  return out
}

describe('QA US-002: layering of characters vs monitors and backrests (both rows)', () => {
  function fullOffice(): Character[] {
    const model: Model = new Map()
    for (let i = 0; i < CLUSTER_COUNT; i++) {
      // 3 seated subagents + 2 overflow (one per overflow spot, no sharers).
      const subs = new Map<string, number>()
      for (let s = 1; s <= 5; s++) subs.set(`sub-${s}`, i * 10 + s)
      model.set(`s${i}`, { start: i * 10, project: `p${i}`, subs })
    }
    const world = createWorld()
    reconcile(world, snapshot(model))
    return [...world.characters.values()]
  }

  it('characters never overlap each other in a full office (precondition of the reference)', () => {
    const chars = fullOffice()
    expect(chars).toHaveLength(CLUSTER_COUNT * 6)
    const boxes = chars.map((c) => ({
      x: c.x + POSE_OFFSET[c.pose].x,
      y: c.y + POSE_OFFSET[c.pose].y
    }))
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]
        const b = boxes[j]
        const overlap =
          a.x < b.x + CHARACTER_WIDTH &&
          b.x < a.x + CHARACTER_WIDTH &&
          a.y < b.y + CHARACTER_HEIGHT &&
          b.y < a.y + CHARACTER_HEIGHT
        expect(overlap, `${chars[i].key} vs ${chars[j].key}`).toBe(false)
      }
    }
  })

  it('drawOrder composes exactly like "props in front of every character", for both idle frames', () => {
    const chars = fullOffice()
    for (const frame of [0, 1]) {
      const expected = referenceCharacterLayer(chars, frame)
      const actual = drawOrderLayer(chars, frame)
      let diff = 0
      for (let i = 0; i < expected.data.length; i++) if (expected.data[i] !== actual.data[i]) diff++
      expect(diff).toBe(0)
    }
  })

  it('every seated character is partly covered by its own prop and still visible above it', () => {
    const chars = fullOffice().filter((c) => c.seat.kind === 'seat')
    for (const c of chars) {
      const cluster = CLUSTERS[c.cluster]
      const seat = cluster.seats[c.seat.index]
      const prop = FOREGROUND_PROPS.find(
        (p) => p.x === seat.tile.x * TILE && Math.abs(p.y - c.y) < 32
      )
      expect(prop, c.key).toBeDefined()
      // The prop is drawn after the character.
      const order = drawOrder(chars)
      const ci = order.findIndex((d) => d.kind === 'character' && d.character.key === c.key)
      const pi = order.findIndex((d) => d.kind === 'prop' && d.prop === prop)
      expect(pi, c.key).toBeGreaterThan(ci)
      // Head (top opaque row of the sprite) is above the prop's top edge.
      const headY = c.y + POSE_OFFSET[c.pose].y + (c.pose === 'sitDown' ? 1 : 3)
      expect(headY, c.key).toBeLessThan(prop!.y + 2)
    }
  })
})

describe('QA US-002: nameplate sanitizing edge cases (text only, display-safe)', () => {
  const cases: [string, string, string][] = [
    ['bidi override', 'evil\u202Etxt.exe', 'eviltxt.exe'],
    ['bidi isolates', '\u2066abc\u2069\u200Fdef\u200E', 'abcdef'],
    ['zero-width chars', 'a\u200Bb\u200Cc\u200Dd\u2060e\uFEFF', 'abcde'],
    ['hangul fillers', '\u3164\u115F\u1160\uFFA0', ''],
    ['braille blank', '⠀⠀x', 'x'],
    ['markup', '<img src=x onerror=alert(1)>', '<img src=x onerror=alert(1)>'],
    ['lone surrogate', 'a\uD800b', 'ab'],
    ['tag chars', 'x\u{E0041}\u{E007F}y', 'xy']
  ]
  for (const [name, input, out] of cases) {
    it(name, () => expect(sanitizeLabel(input)).toBe(out))
  }

  // QA US-002 m5 (fixed in US-003): newline/tab separators become one space, like main's
  // sanitizeDisplay, instead of being deleted with the other controls.
  it('m5: newlines and tabs collapse to one space (like main), not to nothing', () => {
    expect(sanitizeLabel('a\n\tb\r\nc')).toBe('a b c')
  })

  it('blank-only project falls back to the session id', () => {
    expect(nameplateText('\u3164\u200B\u202E', 'abcdef1234567')).toBe('session abcdef12')
  })

  it('caps very long input to 64 code points and keeps emoji graphemes whole on truncation', () => {
    const long = '🧑\u200D💻'.repeat(100) + 'x'.repeat(10_000)
    const s = sanitizeLabel(long)
    expect(Array.from(s).length).toBeLessThanOrEqual(64)
    const flags = '🇰🇷🇯🇵🇺🇸🇫🇷🇩🇪'
    const measure = (t: string): number => graphemes(t).length * 10
    const cut = truncateToWidth(flags, 35, measure)
    expect(cut.endsWith('…')).toBe(true)
    const body = cut.slice(0, -1)
    expect(flags.startsWith(body)).toBe(true)
    expect(graphemes(body).every((g) => Array.from(g).length === 2)).toBe(true)
  })

  it('handles a 1 MB string quickly', () => {
    const t0 = performance.now()
    sanitizeLabel('a\u202E'.repeat(500_000))
    expect(performance.now() - t0).toBeLessThan(200)
  })
})

describe('QA US-002: label layout across scales and DPRs', () => {
  const measure = (size: number) => (t: string) => graphemes(t).length * size * 0.62
  for (const [scale, dpr] of [
    [1, 1],
    [2, 1],
    [1, 1.5],
    [2, 2],
    [3, 2],
    [5, 2]
  ]) {
    it(`scale ${scale} dpr ${dpr}: 8 max-length nameplates + "+N" never overlap and stay inside`, () => {
      const model: Model = new Map()
      for (let i = 0; i < 12; i++) {
        model.set(`s${i}`, { start: i, project: 'W'.repeat(64), subs: new Map() })
      }
      const world = createWorld()
      reconcile(world, snapshot(model))
      const width = Math.round(WORLD_WIDTH * scale + 40 * dpr)
      const height = Math.round(WORLD_HEIGHT * scale + 30 * dpr)
      const view: OverlayView = {
        scale,
        left: 20,
        top: 15,
        dpr,
        width,
        height
      }
      const size = Math.max(Math.round(11 * dpr), Math.round(6 * scale))
      const labels = layoutLabels(world.nameplates, world.overflow, view, measure(size))
      expect(labels.filter((l) => l.kind === 'nameplate')).toHaveLength(8)
      expect(labels.find((l) => l.kind === 'overflow')?.text).toBe('+4')
      for (const a of labels) {
        expect(a.x).toBeGreaterThanOrEqual(0)
        expect(a.y).toBeGreaterThanOrEqual(0)
        expect(a.x + a.w).toBeLessThanOrEqual(width)
        expect(a.y + a.h).toBeLessThanOrEqual(height)
        for (const b of labels) {
          if (a === b) continue
          const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
          expect(overlap, `${a.text}@${a.x},${a.y} vs ${b.text}@${b.x},${b.y}`).toBe(false)
        }
      }
    })
  }
})
