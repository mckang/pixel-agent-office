// glanceability US-001: the approval cue — marker on exactly the blocked characters, cluster
// floor tint in a reserved highlight colour, wait age (+ `stale?`) after the nameplate, the
// status bar's `N waiting`, and the loop deadlines that keep a waiting idle office asleep
// between pulse flips and age changes.
import { describe, expect, it } from 'vitest'
import { STALE_WAIT_MS, QUIET_MS } from '../../src/shared/attention'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  characterColours,
  characterRows,
  type Pose
} from '../../src/renderer/engine/characters'
import {
  MARKER_BUBBLE_LIFT,
  MARKER_HEIGHT,
  MARKER_WIDTH,
  PULSE_HALF_PERIOD_S,
  TINT_MIX,
  WAKE_GRID_S,
  alignedWait,
  clusterTintRect,
  markerFrame,
  markerPosition,
  msUntilWaitLabelChange,
  paintClusterTint,
  sessionCues,
  timeToNextPulse,
  waitAgeText,
  wakeAfter
} from '../../src/renderer/engine/cues'
import { CLUSTERS, TILE } from '../../src/renderer/engine/layout'
import { createLoop, type LoopHost } from '../../src/renderer/engine/loop'
import { HIGHLIGHT, HIGHLIGHT_LIGHT, PALETTES } from '../../src/renderer/engine/palette'
import {
  NAMEPLATE_MAX_WORLD_WIDTH,
  domObstacle,
  drawOverlay,
  fontSize,
  layoutLabels,
  waitSuffixes,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import {
  bubbleFontSize,
  bubbleRequests,
  bubbleSignature,
  layoutBubbles,
  type Box,
  type BubbleRequest
} from '../../src/renderer/engine/bubbles'
import { hexToRgb, paintFloorOnly, paintRoom } from '../../src/renderer/engine/room'
import { seatPosition } from '../../src/renderer/engine/seating'
import {
  createWorld,
  reconcile,
  setQuietSessions,
  setSessionAttention,
  step,
  timeUntilChange,
  waitingClusters,
  type Nameplate,
  type World
} from '../../src/renderer/engine/sim'
import { MARKER_FRAMES, PALETTE } from '../../src/renderer/engine/sprites'
import { graphemes } from '../../src/renderer/engine/text'
import { fitViewport } from '../../src/renderer/engine/viewport'
import { waitingChipText } from '../../src/renderer/ui/statusModel'
import { settle, STEP_S } from './simSettle'

const T0 = 1_764_806_400_000

function agents(subagents: number): Record<string, AgentState> {
  const out: Record<string, AgentState> = {
    main: { id: 'main', type: 'main', isMain: true, startedAt: T0 }
  }
  for (let i = 1; i <= subagents; i++) {
    out[`sub-${i}`] = { id: `sub-${i}`, type: 'helper', isMain: false, startedAt: T0 + i }
  }
  return out
}

function session(id: string, subagents = 0, extra: Partial<SessionState> = {}): SessionState {
  return {
    id,
    project: `proj-${id}`,
    status: 'working',
    agents: agents(subagents),
    lastEventAt: T0,
    ...extra
  }
}

/** A session waiting for an approval that blocks `agentIds` (since `since`). */
function waiting(
  id: string,
  subagents: number,
  agentIds: string[],
  since = T0,
  orphaned = false
): SessionState {
  return session(id, subagents, {
    status: 'working',
    waiting: 'approval',
    waitingSince: since,
    lastEventAt: since,
    approval: {
      agentIds,
      tools: agentIds.map((agentId, i) => ({ agentId, tool: 'Bash', toolUseId: `t${i}` })),
      ...(orphaned && { orphaned: true as const })
    }
  })
}

function office(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: T0 }
}

/** reconcile + the cues OfficeView applies right after every snapshot. */
function apply(world: World, state: OfficeState, now: number): boolean {
  reconcile(world, state)
  const cues = sessionCues(state, now)
  return setSessionAttention(world, cues.quiet, cues.waits)
}

const attention = (world: World): Record<string, string | null> =>
  Object.fromEntries([...world.characters.values()].map((c) => [c.key, c.attention]))

const marked = (world: World): string[] =>
  [...world.characters.values()]
    .filter((c) => c.attention === 'waiting' && c.marker >= 0)
    .map((c) => c.key)
    .sort()

const rgbDistance = (a: string, b: string): number => {
  const [ar, ag, ab] = hexToRgb(a)
  const [br, bg, bb] = hexToRgb(b)
  return Math.hypot(ar - br, ag - bg, ab - bb)
}

// ---------------------------------------------------------------------------------------------

describe('highlight colour (reserved)', () => {
  it('is far from every session palette colour and its derived shades', () => {
    const colours = new Set<string>()
    for (const p of PALETTES) {
      for (const colour of Object.values(characterColours(p))) colours.add(colour)
    }
    for (const colour of colours) {
      expect(rgbDistance(HIGHLIGHT, colour), `${HIGHLIGHT} vs ${colour}`).toBeGreaterThanOrEqual(48)
      expect(colour).not.toBe(HIGHLIGHT_LIGHT)
    }
  })

  it('is used by no room / prop colour except the marker keys', () => {
    for (const [key, colour] of Object.entries(PALETTE)) {
      if (key === 'a' || key === 'A') continue
      expect(rgbDistance(HIGHLIGHT, colour), key).toBeGreaterThanOrEqual(40)
    }
    // The static room never contains it.
    const room = paintRoom()
    const [r, g, b] = hexToRgb(HIGHLIGHT)
    for (let i = 0; i < room.data.length; i += 4) {
      const same = room.data[i] === r && room.data[i + 1] === g && room.data[i + 2] === b
      if (same) throw new Error(`highlight pixel in the room at ${i / 4}`)
    }
  })
})

describe('marker sprite and pulse', () => {
  it('two 5 × 10 `!` frames: highlight and its light partner, same outline', () => {
    expect([MARKER_WIDTH, MARKER_HEIGHT]).toEqual([5, 10])
    const [a, b] = MARKER_FRAMES
    expect(a.rows.join('')).toMatch(/a/)
    expect(a.rows.join('')).not.toMatch(/A/)
    expect(b.rows.join('')).toMatch(/A/)
    expect(a.rows.map((r) => r.replace(/a/g, '#'))).toEqual(b.rows.map((r) => r.replace(/A/g, '#')))
    expect(PALETTE['a']).toBe(HIGHLIGHT)
    expect(PALETTE['A']).toBe(HIGHLIGHT_LIGHT)
  })

  it('pulses at 2 Hz: a frame change every 250 ms, in sync for every marker', () => {
    expect(PULSE_HALF_PERIOD_S).toBe(0.25)
    const frames = [0, 0.1, 0.25, 0.4, 0.5, 0.74, 0.75, 1].map(markerFrame)
    expect(frames).toEqual([0, 0, 1, 1, 0, 0, 1, 0])
    expect(timeToNextPulse(0)).toBeCloseTo(0.25)
    expect(timeToNextPulse(0.1)).toBeCloseTo(0.15)
    expect(timeToNextPulse(0.25)).toBeCloseTo(0.25)
    // 30 steps of 1/60 s sum to 0.4999…: still the step that flips.
    let t = 0
    for (let i = 0; i < 30; i++) t += 1 / 60
    expect(t).not.toBe(0.5)
    expect(markerFrame(t)).toBe(0)
    expect(timeToNextPulse(t)).toBeCloseTo(0.25)
    expect(markerFrame(-1)).toBe(0)
    expect(markerFrame(Number.NaN)).toBe(0)
    expect(timeToNextPulse(Number.NaN)).toBeCloseTo(0.25)
    // Never 0: the loop must be able to sleep.
    for (let t = 0; t < 2; t += 0.0137) expect(timeToNextPulse(t)).toBeGreaterThan(0)
  })

  it('sits centred above the head, clear of the raised hand, and the bubble tip lands on its top', () => {
    const poses: Pose[] = ['sitDown', 'sitUp', 'standDown', 'standUp', 'standSide']
    for (const pose of poses) {
      const rows = characterRows(pose, 0, 'raise')
      const headTop = rows.findIndex((row) => row.slice(4, 12).includes('k'))
      for (const frame of [0, 1]) {
        const at = markerPosition({ x: 100, y: 100, pose }, frame)
        const frameTop = 100 + POSE_OFFSET[pose].y
        // Horizontally centred on the 16 px frame (odd width: within half a pixel).
        expect(Math.abs(at.x - 100 + MARKER_WIDTH / 2 - CHARACTER_WIDTH / 2)).toBeLessThanOrEqual(
          0.5
        )
        // Bottom above the head's outline.
        expect(at.y + MARKER_HEIGHT - frameTop, pose).toBeLessThanOrEqual(headTop)
        // Raised hand columns (12..15) are right of the marker.
        expect(at.x - 100 + MARKER_WIDTH).toBeLessThanOrEqual(12)
      }
      // The lifted tip is at (or above) the top of the bobbed marker.
      const tipWorld = 100 + POSE_OFFSET[pose].y + 1 - MARKER_BUBBLE_LIFT
      expect(tipWorld).toBeLessThanOrEqual(markerPosition({ x: 100, y: 100, pose }, 1).y)
      expect(rows).toHaveLength(CHARACTER_HEIGHT)
    }
  })
})

describe('wait age text and its deadline', () => {
  it('formats the age, `stale?` from 10 min', () => {
    expect(waitAgeText(42_000, false)).toBe('0:42')
    expect(waitAgeText(3 * 60_000 + 5_000, false)).toBe('3m')
    expect(waitAgeText(STALE_WAIT_MS, true)).toBe('10m stale?')
    expect(waitAgeText(65 * 60_000, true)).toBe('1h 5m stale?')
  })

  it('changes at most once per second: next second under a minute, else next minute', () => {
    expect(msUntilWaitLabelChange(0)).toBe(1000)
    expect(msUntilWaitLabelChange(42_300)).toBe(700)
    expect(msUntilWaitLabelChange(59_999)).toBe(1)
    expect(msUntilWaitLabelChange(60_000)).toBe(60_000)
    expect(msUntilWaitLabelChange(3 * 60_000 + 15_000)).toBe(45_000)
    expect(msUntilWaitLabelChange(-5)).toBe(1000)
    expect(msUntilWaitLabelChange(Number.NaN)).toBe(1000)
    // Simulated: the label text never changes twice within one second.
    let last = waitAgeText(0, false)
    let lastChange = -Infinity
    for (let age = 0; age < 15 * 60_000; age += 250) {
      const text = waitAgeText(age, age >= STALE_WAIT_MS)
      if (text !== last) {
        expect(age - lastChange).toBeGreaterThanOrEqual(1000)
        // The deadline computed just before predicted this change.
        expect(msUntilWaitLabelChange(age - 250)).toBeLessThanOrEqual(250)
        lastChange = age
        last = text
      }
    }
  })
})

describe('sessionCues (scheduling deadlines)', () => {
  it('a fresh wait → next change within 1 s; quiet / stale crossings still counted', () => {
    const state = office(waiting('w', 0, ['main'], T0), session('idle', 0))
    const cues = sessionCues(state, T0 + 42_300)
    expect([...cues.waits]).toEqual([['w', '0:42']])
    expect([...cues.quiet]).toEqual([])
    expect(cues.msUntilChange).toBe(700)
  })

  it('a minutes-old wait wakes once a minute; the stale crossing gets `stale?`', () => {
    const state = office(waiting('w', 0, ['main'], T0))
    const at = T0 + 9 * 60_000 + 30_000
    const cues = sessionCues(state, at)
    expect(cues.waits.get('w')).toBe('9m')
    expect(cues.msUntilChange).toBe(30_000)
    expect(sessionCues(state, at + 30_000).waits.get('w')).toBe('10m stale?')
  })

  it('no wait → only quiet crossings; nothing pending → Infinity', () => {
    const state = office(session('a', 0))
    expect(sessionCues(state, T0 + 1000).msUntilChange).toBe(QUIET_MS - 1000)
    const quiet = sessionCues(state, T0 + QUIET_MS)
    expect([...quiet.quiet]).toEqual(['a'])
    expect(quiet.msUntilChange).toBe(Infinity)
    expect(sessionCues(office(), T0).msUntilChange).toBe(Infinity)
  })
})

describe('sim: marker set, tint clusters, nameplate age', () => {
  it('marks exactly the scoped characters of a waiting session', () => {
    const world = createWorld()
    apply(world, office(waiting('w', 2, ['sub-1']), session('calm', 1)), T0 + 5_000)
    expect(attention(world)).toEqual({
      'w/main': null,
      'w/sub-1': 'waiting',
      'w/sub-2': null,
      'calm/main': null,
      'calm/sub-1': null
    })
    expect(marked(world)).toEqual(['w/sub-1'])
    expect(waitingClusters(world)).toEqual([world.seating.clusters.indexOf('w')])
    const plate = world.nameplates.find((p) => p.sessionId === 'w')!
    expect(plate.wait).toBe('0:05')
    expect(world.nameplates.find((p) => p.sessionId === 'calm')!.wait).toBeUndefined()
  })

  it('an orphaned wait marks the main agent; several scoped agents are all marked', () => {
    const world = createWorld()
    apply(
      world,
      office(waiting('o', 1, ['gone'], T0, true), waiting('m', 2, ['main', 'sub-2'])),
      T0
    )
    expect(marked(world)).toEqual(['m/main', 'm/sub-2', 'o/main'])
    expect(waitingClusters(world).length).toBe(2)
  })

  it('needs the attention model too: a raised hand without the session cue gets no marker', () => {
    const world = createWorld()
    reconcile(world, office(waiting('w', 0, ['main'])))
    expect(world.characters.get('w/main')?.raisedHand).toBe(true)
    expect(marked(world)).toEqual([])
    expect(waitingClusters(world)).toEqual([])
  })

  it('clears within one snapshot when the wait ends (marker, tint and age)', () => {
    const world = createWorld()
    apply(world, office(waiting('w', 1, ['main', 'sub-1'])), T0 + 1000)
    expect(marked(world)).toHaveLength(2)
    const version = world.version
    const labels = world.labelsVersion
    expect(apply(world, office(session('w', 1, { lastEventAt: T0 + 2000 })), T0 + 2000)).toBe(true)
    expect(marked(world)).toEqual([])
    expect(attention(world)).toEqual({ 'w/main': null, 'w/sub-1': null })
    expect([...world.characters.values()].every((c) => c.marker === -1)).toBe(true)
    expect(waitingClusters(world)).toEqual([])
    expect(world.nameplates[0]?.wait).toBeUndefined()
    expect(world.version).toBeGreaterThan(version)
    expect(world.labelsVersion).toBeGreaterThan(labels)
  })

  it('age changes bump labelsVersion only when the text changes; quiet keeps the waits', () => {
    const world = createWorld()
    const state = office(waiting('w', 0, ['main']))
    apply(world, state, T0 + 1000)
    const labels = world.labelsVersion
    const cuesSame = sessionCues(state, T0 + 1500)
    expect(setSessionAttention(world, cuesSame.quiet, cuesSame.waits)).toBe(false)
    expect(world.labelsVersion).toBe(labels)
    const later = sessionCues(state, T0 + 2000)
    expect(setSessionAttention(world, later.quiet, later.waits)).toBe(true)
    expect(world.labelsVersion).toBe(labels + 1)
    expect(world.nameplates[0]?.wait).toBe('0:02')
    // setQuietSessions (US-002 API) leaves the approval cue in place.
    setQuietSessions(world, new Set())
    expect(marked(world)).toEqual(['w/main'])
  })

  it('a character walking out loses its marker; a newcomer of a waiting session gets one', () => {
    const world = createWorld()
    apply(world, office(waiting('w', 1, ['main', 'sub-1'])), T0)
    apply(world, office(waiting('w', 0, ['main'])), T0)
    expect(world.characters.get('w/sub-1')?.present).toBe(false)
    expect(world.characters.get('w/sub-1')?.attention).toBeNull()
    expect(marked(world)).toEqual(['w/main'])
    apply(world, office(waiting('w', 2, ['main', 'sub-2'])), T0)
    expect(world.characters.get('w/sub-2')?.state).toBe('entering')
    expect(marked(world)).toEqual(['w/main', 'w/sub-2'])
  })

  it('the pulse is a visible change every 250 ms; timeUntilChange never overshoots it', () => {
    const world = createWorld()
    apply(world, office(waiting('w', 0, ['main'])), T0)
    settle(world)
    const c = world.characters.get('w/main')!
    const flips: number[] = []
    let last = c.marker
    for (let i = 0; i < 120; i++) {
      expect(timeUntilChange(world)).toBeLessThanOrEqual(PULSE_HALF_PERIOD_S + 1e-9)
      const changed = step(world, STEP_S)
      if (c.marker !== last) {
        expect(changed).toBe(true)
        flips.push(world.time)
        last = c.marker
      }
    }
    // 2 s → 8 flips (±1 at the window edges), 250 ms apart.
    expect(flips.length).toBeGreaterThanOrEqual(7)
    for (let i = 1; i < flips.length; i++) expect(flips[i]! - flips[i - 1]!).toBeCloseTo(0.25, 1)
  })
})

describe('wake grid: sprite changes batched on the pulse grid, cue changes ride along', () => {
  it('alignedWait rounds a sprite change up to the next 250 ms point; 0 / Infinity pass', () => {
    expect(WAKE_GRID_S).toBe(PULSE_HALF_PERIOD_S)
    expect(alignedWait(0, 0)).toBe(0)
    expect(alignedWait(3.3, Infinity)).toBe(Infinity)
    expect(alignedWait(0, 0.1)).toBeCloseTo(0.25)
    expect(alignedWait(0.1, 0.15)).toBeCloseTo(0.15) // due exactly on 0.25
    expect(alignedWait(1.01, 0.3)).toBeCloseTo(0.49) // 1.31 → 1.5
    expect(alignedWait(-1, 0.1)).toBeCloseTo(0.25)
    for (let t = 0; t < 3; t += 0.0173) {
      for (const w of [0.001, 0.07, 0.25, 0.6, 1.25]) {
        const a = alignedWait(t, w)
        // Never before the change, never more than one grid step after it, on the grid.
        expect(a).toBeGreaterThanOrEqual(w - 1e-9)
        expect(a - w).toBeLessThan(WAKE_GRID_S + 1e-9)
        const at = (t + a) / WAKE_GRID_S
        expect(Math.abs(at - Math.round(at))).toBeLessThan(1e-6)
      }
    }
  })

  it('wakeAfter: a cue change just before a sprite draw waits for it; otherwise the earlier wins', () => {
    expect(wakeAfter(250, 100)).toBe(250) // age label rides on the pulse frame
    expect(wakeAfter(100, 400)).toBe(100)
    expect(wakeAfter(600, 100)).toBe(100) // too far: its own wake
    expect(wakeAfter(Infinity, 900)).toBe(900)
    expect(wakeAfter(Infinity, Infinity)).toBe(Infinity)
    expect(wakeAfter(0, 50)).toBe(0)
    expect(wakeAfter(200, -30)).toBe(200) // overdue cue: drawn with the next sprite change
  })
})

describe('loop scheduling: a waiting idle office sleeps between draws', () => {
  class Host implements LoopHost {
    time = 0
    private id = 1
    frames = new Map<number, () => void>()
    timers = new Map<number, { cb: () => void; at: number }>()
    rafs = 0
    now = (): number => this.time
    requestFrame = (cb: () => void): number => {
      this.rafs++
      const id = this.id++
      this.frames.set(id, cb)
      return id
    }
    cancelFrame = (id: number): void => void this.frames.delete(id)
    setTimer = (cb: () => void, ms: number): number => {
      const id = this.id++
      this.timers.set(id, { cb, at: this.time + ms })
      return id
    }
    clearTimer = (id: number): void => void this.timers.delete(id)
    vsync(): void {
      this.time += 1000 / 60
      for (const [id, t] of [...this.timers]) {
        if (t.at <= this.time) {
          this.timers.delete(id)
          t.cb()
        }
      }
      const pending = [...this.frames]
      this.frames.clear()
      for (const [, cb] of pending) cb()
    }
  }

  /** OfficeView's loop wiring on a fake clock: sim + cues (wall clock = T0 + host time). */
  function run(
    focused: boolean,
    waitingToo: boolean
  ): { draws: number; rafs: number; flips: number; labels: string[] } {
    const world = createWorld()
    // 20 seated characters: 5 sessions × (main + 3 subagents); one more session waits.
    const sessions = [0, 1, 2, 3, 4].map((i) => session(`s${i}`, 3))
    if (waitingToo) sessions.push(waiting('w', 0, ['main'], T0))
    const state = office(...sessions)
    apply(world, state, T0)
    settle(world)
    const host = new Host()
    let draws = 0
    let dueAt = Infinity
    const refresh = (now: number): boolean => {
      const cues = sessionCues(state, now)
      dueAt = now + cues.msUntilChange
      return setSessionAttention(world, cues.quiet, cues.waits)
    }
    refresh(T0)
    const wall = (): number => T0 + host.time
    const loop = createLoop(
      {
        step: (dt) => {
          const cues = wall() >= dueAt && refresh(wall())
          return step(world, dt) || cues
        },
        msUntilChange: () =>
          wakeAfter(alignedWait(world.time, timeUntilChange(world)) * 1000, dueAt - wall()),
        draw: () => void draws++
      },
      host
    )
    loop.setFocused(focused)
    loop.start()
    for (let i = 0; i < 60; i++) host.vsync() // warm up 1 s
    const d0 = draws
    const r0 = host.rafs
    const marker = world.characters.get('w/main')
    let flips = 0
    let last = marker?.marker
    const labels = new Set<string>()
    for (let i = 0; i < 600; i++) {
      host.vsync() // 10 s
      if (marker && marker.marker !== last) {
        flips++
        last = marker.marker
      }
      const wait = world.nameplates.find((p) => p.sessionId === 'w')?.wait
      if (wait) labels.add(wait)
    }
    return { draws: (draws - d0) / 10, rafs: (host.rafs - r0) / 10, flips, labels: [...labels] }
  }

  it('20 seated + 1 waiting: ≤ 4 draws/s focused and unfocused, pulse at 2 Hz, age every second', () => {
    for (const focused of [true, false]) {
      const r = run(focused, true)
      expect(r.draws, `focused=${focused}`).toBeLessThanOrEqual(4.2)
      expect(r.rafs, `focused=${focused}`).toBeLessThanOrEqual(9)
      // 10 s × 4 flips/s.
      expect(r.flips).toBeGreaterThanOrEqual(38)
      expect(r.flips).toBeLessThanOrEqual(42)
      // 0:01 … 0:11: each second shown (the age rides on pulse draws).
      expect(r.labels.length).toBeGreaterThanOrEqual(10)
      expect(r.labels.every((l) => /^0:\d\d$/.test(l))).toBe(true)
    }
  })

  it('without a wait the idle office is batched the same way (≤ 4 draws/s)', () => {
    const r = run(true, false)
    expect(r.draws).toBeLessThanOrEqual(4.2)
    expect(r.draws).toBeGreaterThan(0)
  })
})

describe('bubbles above the marker', () => {
  it('bubbleRequests lifts the tip of a marked character only; the signature follows', () => {
    const base = {
      x: 100,
      y: 100,
      pose: 'sitUp' as const,
      isMain: true,
      bubble: { kind: 'approval' as const, text: '? approve Bash' }
    }
    const reqs = bubbleRequests([
      { ...base, key: 'a', attention: 'waiting' },
      { ...base, key: 'b', attention: null },
      { ...base, key: 'c', attention: 'quiet' }
    ])
    expect(reqs.map((r) => [r.key, r.lift])).toEqual([
      ['a', MARKER_BUBBLE_LIFT],
      ['b', undefined],
      ['c', undefined]
    ])
    const [lifted] = reqs
    expect(bubbleSignature([lifted!])).not.toBe(bubbleSignature([{ ...lifted!, lift: 0 }]))
  })

  it('layoutBubbles moves the tip up by the lift (world px × scale)', () => {
    const v: OverlayView = { scale: 3, dpr: 1, left: 0, top: 0, width: 1440, height: 816 }
    const r: BubbleRequest = {
      key: 'a',
      kind: 'approval',
      text: '? approve Bash',
      x: 160,
      y: 128,
      pose: 'standDown',
      isMain: true
    }
    const m = mono(bubbleFontSize(v) * 0.62)
    const [plain] = layoutBubbles([r], [], v, m)
    const [lifted] = layoutBubbles([{ ...r, lift: MARKER_BUBBLE_LIFT }], [], v, m)
    expect(plain!.tipY - lifted!.tipY).toBe(MARKER_BUBBLE_LIFT * 3)
    expect(lifted!.y + lifted!.h).toBeLessThanOrEqual(lifted!.tipY)
    // A garbage lift is ignored.
    const [bad] = layoutBubbles([{ ...r, lift: Number.NaN }], [], v, m)
    expect(bad!.tipY).toBe(plain!.tipY)
  })
})

// ---------------------------------------------------------------------------------------------
// Overlay: the wait age keeps the office-renderer QA layout guarantees (US-004 m15/m18, US-005
// m19/m20): nameplates never overlap or grow past their width cap, bubbles avoid them and the
// drawer toggle, the approval bubble is never dropped — at every DPR × size.

/** Monospace stand-in: every grapheme is `w` px wide. */
const mono =
  (w: number) =>
  (text: string): number =>
    graphemes(text).length * w

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (b: Box, v: OverlayView): boolean =>
  b.x >= 0 && b.y >= 0 && b.x + b.w <= v.width && b.y + b.h <= v.height

const view = (scale: number, dpr: number): OverlayView => ({
  scale,
  dpr,
  left: 0,
  top: 0,
  width: Math.round((480 * scale) / dpr) * dpr,
  height: Math.round((272 * scale) / dpr) * dpr
})

const COMBOS: [number, number][] = [
  [1, 1],
  [2, 1],
  [3, 1],
  [4, 1],
  [1, 1.5],
  [2, 1.5],
  [2, 2],
  [3, 2],
  [4, 2]
]

const WAITS = ['0:07', '9m', '10m stale?', '1h 59m stale?']

const waitingPlates = (wait: string, project = 'W'.repeat(64)): Nameplate[] =>
  CLUSTERS.map((c) => ({
    cluster: c.index,
    sessionId: `s${c.index}`,
    text: project,
    x: c.nameplatePx.x,
    y: c.nameplatePx.y,
    wait
  }))

/** Every seat busy; one approval per cluster on seat 1, lifted above its marker. */
function waitingOffice(): BubbleRequest[] {
  return CLUSTERS.flatMap((c) =>
    c.seats.map((s) => {
      const p = seatPosition(c.index, { kind: 'seat', index: s.index })
      const approval = s.index === 1
      return {
        key: `${c.index}/${s.index}`,
        kind: approval ? ('approval' as const) : ('tool' as const),
        text: approval ? '? approve Bash' : 'Edit some-file-name.ts',
        x: p.x,
        y: p.y,
        pose: p.pose,
        isMain: s.index === 0,
        ...(approval && { lift: MARKER_BUBBLE_LIFT })
      }
    })
  )
}

describe('overlay: wait age after the nameplate', () => {
  it('suffix forms, longest first', () => {
    expect(waitSuffixes('0:42')).toEqual(['· 0:42', '0:42'])
    expect(waitSuffixes('12m stale?')).toEqual(['· 12m stale?', '12m stale?', 'stale?', '12m'])
  })

  it('project then age; the age is kept whole and the project truncated first', () => {
    const v = view(3, 1)
    const m = mono(fontSize(v) * 0.62)
    const [label] = layoutLabels(waitingPlates('12m stale?', 'checkout-service'), 0, v, m)
    expect(label!.wait).toBe('· 12m stale?')
    expect(label!.text.length).toBeGreaterThan(0)
    expect(label!.waitX).toBeGreaterThan(label!.textX)
    expect(label!.waitX! + m(label!.wait!)).toBeLessThanOrEqual(label!.x + label!.w)
    const long = layoutLabels(waitingPlates('12m stale?'), 0, v, m)[0]!
    expect(long.text.endsWith('…')).toBe(true)
    expect(long.wait).toBe('· 12m stale?')
  })

  it('a narrow label falls back to shorter forms; no wait → unchanged label', () => {
    const v = view(1, 1)
    const m = mono(fontSize(v) * 0.62)
    for (const wait of WAITS) {
      const [label] = layoutLabels(waitingPlates(wait), 0, v, m)
      expect(label!.wait, wait).toBeTruthy()
      expect(waitSuffixes(wait)).toContain(label!.wait)
    }
    const plain = layoutLabels(
      [{ cluster: 0, sessionId: 'a', text: 'pixel', x: 64, y: 136 }],
      0,
      v,
      m
    )[0]!
    expect(plain.wait).toBeUndefined()
    expect(plain.waitX).toBeUndefined()
  })

  for (const [scale, dpr] of COMBOS) {
    it(`scale ${scale} dpr ${dpr}: waiting nameplates stay within the cap, never overlap; bubbles avoid them; approvals always shown`, () => {
      const v = view(scale, dpr)
      const m = mono(fontSize(v) * 0.62)
      for (const wait of WAITS) {
        const labels = layoutLabels(waitingPlates(wait), 3, v, m)
        for (const l of labels) {
          expect(inside(l, v)).toBe(true)
          if (l.kind === 'nameplate') {
            expect(l.w, `${wait} ${l.sessionId}`).toBeLessThanOrEqual(
              Math.ceil(NAMEPLATE_MAX_WORLD_WIDTH * scale) + 2
            )
            expect(l.wait).toBeTruthy()
          }
          for (const o of labels) if (o !== l) expect(intersects(l, o)).toBe(false)
        }
        const reqs = waitingOffice()
        const out = layoutBubbles(reqs, labels, v, mono(bubbleFontSize(v) * 0.62))
        const approvals = out.filter((b) => b.kind === 'approval')
        expect(approvals).toHaveLength(8)
        for (const b of out) {
          expect(inside(b, v), b.key).toBe(true)
          if (b.kind === 'approval') continue
          for (const l of labels)
            expect(intersects(b, l), `${b.key} over ${l.sessionId}`).toBe(false)
        }
      }
    })
  }

  it('the drawer toggle still keeps tool bubbles off; waiting nameplates never reach it', () => {
    for (const dpr of [1, 1.5, 2]) {
      for (const [cssW, cssH] of [
        [496, 320],
        [640, 420],
        [1000, 640]
      ]) {
        const fit = fitViewport(cssW, cssH, dpr)
        const v: OverlayView = {
          scale: fit.scale,
          dpr,
          left: fit.left,
          top: fit.top,
          width: Math.round(cssW * dpr),
          height: Math.round(cssH * dpr)
        }
        const toggle = domObstacle(
          { left: cssW - 40, top: 8, right: cssW - 8, bottom: 40 },
          { left: 0, top: 0, right: 0, bottom: 0 },
          v
        )!
        for (const wait of WAITS) {
          const labels = layoutLabels(waitingPlates(wait), 1, v, mono(fontSize(v) * 0.62))
          for (const l of labels) expect(intersects(l, toggle)).toBe(false)
          const out = layoutBubbles(
            waitingOffice(),
            [...labels, toggle],
            v,
            mono(bubbleFontSize(v) * 0.62)
          )
          expect(out.filter((b) => b.kind === 'approval')).toHaveLength(8)
          for (const b of out) if (b.kind === 'tool') expect(intersects(b, toggle)).toBe(false)
        }
      }
    }
  })

  it('drawOverlay draws the age in the highlight colour after the project', () => {
    const drawn: { text: string; colour: unknown; x: number }[] = []
    const measure = (text: string): number => text.length * 8
    const ctx = {
      canvas: { width: 960, height: 544 },
      font: '',
      fillStyle: '' as string | CanvasGradient | CanvasPattern,
      textBaseline: 'alphabetic' as CanvasTextBaseline,
      globalAlpha: 1,
      clearRect: () => undefined,
      fillRect: () => undefined,
      fillText: (text: string, x: number) => void drawn.push({ text, colour: ctx.fillStyle, x }),
      measureText: (text: string) => ({ width: measure(text) }) as TextMetrics
    } satisfies OverlayContext
    const labels = drawOverlay(
      ctx,
      [{ cluster: 0, sessionId: 'a', text: 'pixel', x: 64, y: 136, wait: '0:42' }],
      0,
      { scale: 2, left: 0, top: 0, dpr: 1, width: 960, height: 544 }
    )
    expect(drawn.map((d) => d.text)).toEqual(['pixel', '· 0:42'])
    expect(drawn[1]!.colour).toBe(HIGHLIGHT)
    expect(drawn[1]!.x).toBe(labels[0]!.waitX)
    expect(drawn[0]!.colour).not.toBe(HIGHLIGHT)
  })
})

describe('floor tint', () => {
  it('rects: one per cluster, never touching a neighbour or the nameplate anchors', () => {
    const rects = CLUSTERS.map((c) => clusterTintRect(c.index)!)
    expect(clusterTintRect(99)).toBeUndefined()
    for (const [i, a] of rects.entries()) {
      for (const [j, b] of rects.entries()) if (i !== j) expect(intersects(a, b)).toBe(false)
      for (const c of CLUSTERS) {
        const p = c.nameplatePx
        expect(p.y >= a.y && p.y < a.y + a.h && p.x >= a.x && p.x < a.x + a.w).toBe(false)
      }
      // Covers its seats.
      for (const seat of CLUSTERS[i]!.seats) {
        const x = seat.tile.x * TILE
        const y = seat.tile.y * TILE
        expect(x >= a.x && x + TILE <= a.x + a.w && y >= a.y && y + TILE <= a.y + a.h).toBe(true)
      }
    }
  })

  it('tints only bare floor (furniture untouched), with a solid highlight frame', () => {
    const room = paintRoom()
    const floor = paintFloorOnly()
    const rect = clusterTintRect(0)!
    const tint = paintClusterTint(room, floor, rect)
    const [hr, hg, hb] = hexToRgb(HIGHLIGHT)
    let tinted = 0
    let skipped = 0
    let edge = 0
    for (let y = 0; y < rect.h; y++) {
      for (let x = 0; x < rect.w; x++) {
        const o = (y * rect.w + x) * 4
        const i = ((rect.y + y) * room.width + rect.x + x) * 4
        const bare = [0, 1, 2].every((k) => room.data[i + k] === floor.data[i + k])
        if (!bare) {
          expect(tint.data[o + 3]).toBe(0)
          skipped++
          continue
        }
        expect(tint.data[o + 3]).toBe(255)
        const border = x === 0 || y === 0 || x === rect.w - 1 || y === rect.h - 1
        if (border) {
          expect([tint.data[o], tint.data[o + 1], tint.data[o + 2]]).toEqual([hr, hg, hb])
          edge++
        } else {
          const want = Math.round(room.data[i]! * (1 - TINT_MIX) + hr * TINT_MIX)
          expect(tint.data[o]).toBe(want)
        }
        tinted++
      }
    }
    expect(tinted).toBeGreaterThan(rect.w * rect.h * 0.3)
    expect(skipped).toBeGreaterThan(rect.w * rect.h * 0.2) // desks and chairs
    expect(edge).toBeGreaterThan(2 * rect.w)
  })
})

describe('status bar chip', () => {
  it('`N waiting` from the attention model; nothing with none', () => {
    expect(waitingChipText(undefined)).toBe('')
    expect(waitingChipText(office())).toBe('')
    expect(waitingChipText(office(session('a', 0), session('b', 1)))).toBe('')
    expect(waitingChipText(office(waiting('a', 0, ['main']), session('b', 0)))).toBe('1 waiting')
    expect(
      waitingChipText(office(waiting('a', 0, ['main']), waiting('b', 1, ['sub-1'], T0, false)))
    ).toBe('2 waiting')
    // An `input` wait is not an approval.
    expect(waitingChipText(office(session('c', 0, { waiting: 'input' })))).toBe('')
  })
})
