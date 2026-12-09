// office-life US-006: typing particles and monitor glow — particle lifecycle (spawn cadence, pool
// bound, stop ≤ 1 s, determinism, next-change times), the sim's gates (typing at the desk,
// ambient life / Reduce motion, quiet), glow on/off and strength per lighting level, glow and
// sparks never on a cue or a face, damage limited to small rects, and partial ≡ full pixel
// equivalence with particles and glow by day and at night.
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { effectiveAmbient } from '../../src/renderer/engine/ambient'
import {
  ANIM_FRAMES,
  CHARACTER_ANIMS,
  POSE_OFFSET,
  renderCharacter,
  type Pose
} from '../../src/renderer/engine/characters'
import { PALETTES } from '../../src/renderer/engine/palette'
import { sessionCues } from '../../src/renderer/engine/cues'
import { CLUSTERS, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import {
  DAY_LIGHTING,
  GLOW_DAY_ALPHA,
  GLOW_LIGHT,
  GLOW_NIGHT_ALPHA,
  glowAlpha,
  lightingAt,
  monitorGlowPool,
  type Lighting
} from '../../src/renderer/engine/lighting'
import {
  MAX_PARTICLES,
  PARTICLE_LIFE_S,
  PARTICLE_SPAWN_S,
  PARTICLE_STEP_S,
  createEmitter,
  emitterWait,
  keyboardOrigin,
  particlePosition,
  updateEmitter,
  type DrawnParticle,
  type Emitter
} from '../../src/renderer/engine/particles'
import { paintFloorOnly, paintRoom } from '../../src/renderer/engine/room'
import { SPARK_FRAMES } from '../../src/renderer/engine/sprites'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import {
  createWorld,
  reconcile,
  setAmbient,
  setSessionAttention,
  step,
  timeUntilChange,
  waitingClusters,
  worldParticles,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import {
  fakeCanvasFactory,
  fakeTarget,
  firstDifference,
  installImageData,
  type FakeContext
} from './fakeCanvas'

beforeAll(() => installImageData())

const DT = 1 / 60
const hm = (h: number, m = 0): number => h * 60 + m
const NIGHT = lightingAt(hm(23))
const DUSK = lightingAt(hm(18))

// --- Particles (pure) --------------------------------------------------------------------------

/** Steps `e` at 60 Hz for `seconds` (typing while `origin` is set); returns the max live count. */
function run(
  e: Emitter,
  from: number,
  seconds: number,
  origin: { x: number; y: number } | undefined
): { time: number; maxLive: number; spawns: number } {
  let time = from
  let maxLive = e.live.length
  const before = e.count
  const steps = Math.round(seconds / DT)
  for (let i = 0; i < steps; i++) {
    time += DT
    updateEmitter(e, time, origin)
    maxLive = Math.max(maxLive, e.live.length)
  }
  return { time, maxLive, spawns: e.count - before }
}

describe('particles: lifecycle (AC1)', () => {
  const origin = { x: 100, y: 100 }

  it('spawns about every 300 ms while typing, never more than the pool', () => {
    const e = createEmitter('s/main')
    const { maxLive, spawns } = run(e, 0, 6, origin)
    // 6 s at one per 0.3 s, minus the phase before the first one.
    expect(spawns).toBeGreaterThanOrEqual(19)
    expect(spawns).toBeLessThanOrEqual(20)
    expect(maxLive).toBeLessThanOrEqual(MAX_PARTICLES)
    expect(maxLive).toBeGreaterThanOrEqual(2)
  })

  it('every spark lives two steps: appears, rises, disappears', () => {
    const e = createEmitter('s/rise')
    let time = 0
    const seen = new Map<number, Set<string>>()
    for (let i = 0; i < 180; i++) {
      time += DT
      updateEmitter(e, time, origin)
      for (const p of e.live) {
        const at = particlePosition(p)
        const set = seen.get(p.n) ?? new Set()
        set.add(`${p.stage}:${at.x},${at.y}`)
        seen.set(p.n, set)
        expect(time - p.born).toBeLessThan(PARTICLE_LIFE_S)
        // Rises from the spawn point.
        expect(at.y).toBeLessThanOrEqual(origin.y)
      }
    }
    const finished = [...seen.values()].slice(0, -2)
    expect(finished.length).toBeGreaterThan(5)
    for (const looks of finished) expect(looks.size).toBe(2)
  })

  it('stops within 1 s after typing ends (no new spark, the last one is gone)', () => {
    for (const key of ['a/main', 'b/sub-1', 'c/sub-2', 'd/main']) {
      const e = createEmitter(key)
      let { time } = run(e, 0, 2 + (key.length % 3) * 0.1, origin)
      expect(e.live.length).toBeGreaterThan(0)
      const stoppedAt = time
      const before = e.count
      let goneAt: number | undefined
      for (let i = 0; i < 90; i++) {
        time += DT
        updateEmitter(e, time, undefined)
        if (e.live.length === 0 && goneAt === undefined) goneAt = time
      }
      expect(e.count).toBe(before)
      expect(goneAt).toBeDefined()
      // Only risen sparks finish their life: at most one step.
      expect(goneAt! - stoppedAt).toBeLessThanOrEqual(PARTICLE_STEP_S + DT)
      expect(goneAt! - stoppedAt).toBeLessThan(1)
      expect(emitterWait(e, time)).toBe(Infinity)
    }
  })

  it('is deterministic per character key and differs between keys', () => {
    const trace = (key: string): string => {
      const e = createEmitter(key)
      let time = 0
      const out: string[] = []
      for (let i = 0; i < 240; i++) {
        time += DT
        updateEmitter(e, time, origin)
        out.push(e.live.map((p) => `${p.n}:${p.x},${p.y},${p.stage}`).join(' '))
      }
      return out.join('|')
    }
    expect(trace('s1/main')).toBe(trace('s1/main'))
    expect(trace('s1/main')).not.toBe(trace('s2/main'))
  })

  it('a big catch-up step spawns no more than the pool and only live sparks', () => {
    const e = createEmitter('s/catch')
    updateEmitter(e, 0.01, origin)
    updateEmitter(e, 5, origin)
    expect(e.live.length).toBeLessThanOrEqual(MAX_PARTICLES)
    for (const p of e.live) expect(5 - p.born).toBeLessThan(PARTICLE_LIFE_S)
  })

  it('emitterWait never overshoots a change and is Infinity when idle', () => {
    expect(emitterWait(createEmitter('idle'), 3)).toBe(Infinity)
    const e = createEmitter('s/wait')
    let time = 0
    let typing = true
    for (let i = 0; i < 600; i++) {
      if (i === 300) typing = false
      const wait = emitterWait(e, time)
      time += DT
      const changed = updateEmitter(e, time, typing ? origin : undefined)
      // A change in this step must have been announced no later than now (except the stop
      // itself: an input change, the loop is marked dirty for it).
      if (changed && i > 0 && i !== 300) expect(wait).toBeLessThanOrEqual(DT + 1e-6)
    }
  })
})

describe('particles: never over a face (spawn geometry)', () => {
  /** Opaque pixels of every spark look at `origin`, over the whole jitter range. */
  const sparkPixels = (origin: { x: number; y: number }): { x: number; y: number }[] => {
    const out: { x: number; y: number }[] = []
    for (let j = 0; j < 6; j++) {
      for (const stage of [0, 1] as const) {
        const at = particlePosition({ n: 0, born: 0, x: origin.x + j, y: origin.y, stage })
        const s = SPARK_FRAMES[stage]
        for (let y = 0; y < s.h; y++) {
          for (let x = 0; x < s.w; x++)
            if (s.rows[y][x] !== '.') out.push({ x: at.x + x, y: at.y + y })
        }
      }
    }
    return out
  }

  it('north seats: on the torso, below the face (frame rows ≥ 13, inside the body)', () => {
    for (const cluster of CLUSTERS) {
      for (const seat of cluster.seats.filter((s) => s.facing === 'down')) {
        const x = seat.tile.x * TILE
        const y = seat.tile.y * TILE
        const top = y + POSE_OFFSET.sitDown.y
        for (const p of sparkPixels(keyboardOrigin('sitDown', x, y)!)) {
          const row = p.y - top
          const col = p.x - x
          expect(row).toBeGreaterThanOrEqual(13)
          expect(row).toBeLessThanOrEqual(19)
          expect(col).toBeGreaterThanOrEqual(4)
          expect(col).toBeLessThanOrEqual(11)
          // Above the monitor back (which would hide it).
          expect(p.y).toBeLessThan(seat.desk.y * TILE - 3 + 2)
        }
      }
    }
  })

  it('south seats: above the head, over the monitor stand', () => {
    for (const cluster of CLUSTERS) {
      for (const seat of cluster.seats.filter((s) => s.facing === 'up')) {
        const x = seat.tile.x * TILE
        const y = seat.tile.y * TILE
        const head = y + POSE_OFFSET.sitUp.y + 5
        for (const p of sparkPixels(keyboardOrigin('sitUp', x, y)!)) {
          expect(p.y).toBeLessThan(head)
          expect(p.x).toBeGreaterThanOrEqual(x + 3)
          expect(p.x).toBeLessThanOrEqual(x + 12)
        }
      }
    }
  })

  it('no sparks for standing poses', () => {
    for (const pose of ['standDown', 'standUp', 'standSide'] as const) {
      expect(keyboardOrigin(pose, 0, 0)).toBeUndefined()
    }
  })
})

// --- Sim ---------------------------------------------------------------------------------------

const T0 = 1_764_806_400_000

function agents(tools: (string | undefined)[]): Record<string, AgentState> {
  const out: Record<string, AgentState> = {}
  tools.forEach((tool, i) => {
    const id = i === 0 ? 'main' : `sub-${i}`
    out[id] = {
      id,
      type: i === 0 ? 'main' : 'helper',
      isMain: i === 0,
      startedAt: T0 + i,
      ...(tool && { activities: [{ tool, since: T0, toolUseId: `${id}-t` }] })
    }
  })
  return out
}

function session(
  id: string,
  tools: (string | undefined)[],
  extra: Partial<SessionState> = {}
): SessionState {
  return {
    id,
    project: `proj-${id}`,
    status: 'working',
    agents: agents(tools),
    lastEventAt: T0,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

function steps(world: World, seconds: number, each?: () => void): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) {
    step(world, DT)
    each?.()
  }
}

const sparksOf = (world: World, key: string): number =>
  world.characters.get(key)?.particles.live.length ?? 0

describe('sim: who sparks (AC1, AC4)', () => {
  it('a typing agent at its desk sparks; reading / idle agents do not', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit', 'Read', undefined, 'Write'])))
    let maxMain = 0
    let other = 0
    steps(world, 3, () => {
      maxMain = Math.max(maxMain, sparksOf(world, 's/main'))
      other += sparksOf(world, 's/sub-1') + sparksOf(world, 's/sub-2')
    })
    expect(maxMain).toBeGreaterThan(0)
    expect(maxMain).toBeLessThanOrEqual(MAX_PARTICLES)
    expect(sparksOf(world, 's/sub-3') + sparksOf(world, 's/main')).toBeGreaterThan(0)
    expect(other).toBe(0)
    expect(worldParticles(world).every((p) => p.owner === 's/main' || p.owner === 's/sub-3')).toBe(
      true
    )
  })

  it('stops within 1 s after the typing ends, then adds nothing to timeUntilChange', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit'])))
    steps(world, 2)
    expect(sparksOf(world, 's/main')).toBeGreaterThan(0)
    const empty = createWorld()
    reconcile(world, office(session('s', [undefined], { status: 'idle' })))
    reconcile(empty, office(session('s', [undefined], { status: 'idle' })))
    let gone: number | undefined
    for (let i = 0; i < 90; i++) {
      step(world, DT)
      if (gone === undefined && sparksOf(world, 's/main') === 0) gone = (i + 1) * DT
    }
    expect(gone).toBeDefined()
    expect(gone!).toBeLessThanOrEqual(PARTICLE_STEP_S + DT)
    const c = world.characters.get('s/main')!
    expect(emitterWait(c.particles, world.time)).toBe(Infinity)
  })

  it('timeUntilChange announces every spark change (the loop never sleeps through one)', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit', 'Read'])))
    let checked = 0
    for (let i = 0; i < 300; i++) {
      // Typing stops half way: the tail (the last sparks rising and going) must still wake it.
      if (i === 150) reconcile(world, office(session('s', [undefined, 'Read'], { status: 'idle' })))
      const wait = timeUntilChange(world)
      const before = JSON.stringify(worldParticles(world))
      step(world, DT)
      // The step right after the stop is driven by the snapshot (markDirty), not by the wait.
      if (i !== 150 && JSON.stringify(worldParticles(world)) !== before) {
        expect(wait, `step ${i}`).toBeLessThanOrEqual(DT + 1e-6)
        checked++
      }
    }
    expect(checked).toBeGreaterThan(10)
  })

  it('ambient life off clears the sparks at once and none spawn; on again → they come back', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit', 'Edit'])))
    steps(world, 1.5)
    expect(worldParticles(world).length).toBeGreaterThan(0)
    const version = world.version
    setAmbient(world, effectiveAmbient({ ambientLife: false, dayNight: true, sound: false }, false))
    expect(worldParticles(world)).toEqual([])
    expect(world.version).toBeGreaterThan(version)
    let seen = 0
    steps(world, 3, () => (seen += worldParticles(world).length))
    expect(seen).toBe(0)
    setAmbient(world, effectiveAmbient({ ambientLife: true, dayNight: true, sound: false }, false))
    steps(world, 1)
    expect(worldParticles(world).length).toBeGreaterThan(0)
  })

  it('Reduce motion (life off whatever the preference) → no sparks', () => {
    const world = createWorld()
    setAmbient(world, effectiveAmbient({ ambientLife: true, dayNight: true, sound: false }, true))
    reconcile(world, office(session('s', ['Edit', 'Edit', 'Edit'])))
    let seen = 0
    steps(world, 3, () => (seen += worldParticles(world).length))
    expect(seen).toBe(0)
    // The screens are still on (the glow is a state indicator, not motion).
    expect([...world.characters.values()].every((c) => c.screenOn)).toBe(true)
  })

  it('a quiet session does not spark', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit'])))
    setSessionAttention(world, new Set(['s']), new Map())
    let seen = 0
    steps(world, 2, () => (seen += worldParticles(world).length))
    expect(seen).toBe(0)
  })

  it('a typist leaving for the rack takes no sparks along', () => {
    const world = createWorld()
    reconcile(world, office(session('s', ['Edit'])))
    steps(world, 1.5)
    reconcile(world, office(session('s', ['Bash'])))
    step(world, DT)
    expect(sparksOf(world, 's/main')).toBe(0)
  })

  it('an idle office still sleeps: no particle wake-ups without typing', () => {
    const world = createWorld()
    expect(timeUntilChange(world)).toBe(Infinity)
    reconcile(world, office(session('s', ['Read', undefined], { status: 'idle' })))
    steps(world, 2)
    for (const c of world.characters.values()) {
      expect(emitterWait(c.particles, world.time)).toBe(Infinity)
    }
  })

  it('is deterministic: two worlds stepped alike spark alike', () => {
    const trace = (): string => {
      const world = createWorld()
      reconcile(world, office(session('a', ['Edit', 'Write']), session('b', ['Edit'])))
      const out: string[] = []
      steps(world, 4, () => out.push(JSON.stringify(worldParticles(world))))
      return out.join('\n')
    }
    expect(trace()).toBe(trace())
  })
})

// --- Glow (pure) -------------------------------------------------------------------------------

/** Lowest opaque row of any seated-north frame (every animation and frame). */
const SIT_DOWN_BOTTOM = (() => {
  let bottom = 0
  for (const anim of CHARACTER_ANIMS) {
    for (let frame = 0; frame < ANIM_FRAMES[anim]; frame++) {
      const px = renderCharacter(PALETTES[0], 'sitDown', frame, anim, false)
      for (let y = 0; y < px.height; y++) {
        for (let x = 0; x < px.width; x++) {
          if (px.data[(y * px.width + x) * 4 + 3] > 0) bottom = Math.max(bottom, y)
        }
      }
    }
  }
  return bottom
})()

describe('monitor glow: strength and placement (AC2)', () => {
  it('strength follows the lighting: subtle by day, stronger at dusk, strongest at night', () => {
    expect(glowAlpha(DAY_LIGHTING)).toBe(GLOW_DAY_ALPHA)
    expect(glowAlpha(NIGHT)).toBe(GLOW_NIGHT_ALPHA)
    expect(glowAlpha(DUSK)).toBeGreaterThan(GLOW_DAY_ALPHA)
    expect(glowAlpha(DUSK)).toBeLessThan(GLOW_NIGHT_ALPHA)
    let prev = -1
    for (let m = hm(17); m <= hm(19); m++) {
      const a = glowAlpha(lightingAt(m))
      expect(a).toBeGreaterThanOrEqual(prev)
      prev = a
    }
  })

  it('every seat has a glow pool, inside its table, never on bare floor', () => {
    const room = paintRoom()
    const floor = paintFloorOnly()
    for (const cluster of CLUSTERS) {
      for (const seat of cluster.seats) {
        const pool = monitorGlowPool(cluster.index, seat.index)!
        expect(pool.w * pool.h).toBeGreaterThan(100)
        let lit = 0
        for (let y = 0; y < pool.h; y++) {
          for (let x = 0; x < pool.w; x++) {
            if (pool.weights[y * pool.w + x] <= 0) continue
            lit++
            const wx = pool.x + x
            const wy = pool.y + y
            expect(wx).toBeGreaterThan(cluster.rect.x * TILE)
            expect(wx).toBeLessThan((cluster.rect.x + cluster.rect.w) * TILE - 1)
            expect(wy).toBeGreaterThan((cluster.rect.y + 1) * TILE)
            expect(wy).toBeLessThan((cluster.rect.y + 3) * TILE - 1)
            const i = (wy * WORLD_WIDTH + wx) * 4
            const bare =
              room.data[i] === floor.data[i] &&
              room.data[i + 1] === floor.data[i + 1] &&
              room.data[i + 2] === floor.data[i + 2]
            expect(bare, `${cluster.index}:${seat.index} ${wx},${wy}`).toBe(false)
          }
        }
        expect(lit).toBeGreaterThan(100)
        // Never reaches a north character of the cluster (its drawn pixels in every seated
        // animation frame, plus the 1 px selection outline, end above the table).
        for (const north of cluster.seats.filter((s) => s.facing === 'down')) {
          const bottom = north.tile.y * TILE + POSE_OFFSET.sitDown.y + SIT_DOWN_BOTTOM + 1 + 1
          expect(pool.y).toBeGreaterThanOrEqual(bottom)
        }
      }
    }
    expect(monitorGlowPool(99, 0)).toBeUndefined()
  })
})

// --- Renderer ----------------------------------------------------------------------------------

const sortYFor = (pose: Pose, y: number): number =>
  pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15

/** A character with only the fields the renderer reads, seated at `cluster`/`seat`. */
function seated(
  key: string,
  cluster: number,
  seat: number,
  over: Partial<Character> = {}
): Character {
  const s = CLUSTERS[cluster].seats[seat]
  const pose: Pose = s.facing === 'down' ? 'sitDown' : 'sitUp'
  const x = s.tile.x * TILE
  const y = s.tile.y * TILE
  return {
    key,
    palette: seat,
    pose,
    anim: 'type',
    frame: 0,
    flip: false,
    x,
    y,
    sortY: sortYFor(pose, y),
    attention: null,
    marker: -1,
    screenOn: true,
    cluster,
    seat: { kind: 'seat', index: seat },
    ...over
  } as Character
}

function render(
  light: Lighting,
  chars: Character[],
  particles: DrawnParticle[] = [],
  tinted: number[] = [],
  outlined: ReadonlySet<string> = new Set()
): { ctx: FakeContext; renderer: WorldRenderer } {
  const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  renderer.setLighting(light)
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  renderer.draw(target, chars, tinted, outlined, particles)
  return { ctx, renderer }
}

const rgbAt = (ctx: FakeContext, x: number, y: number): number[] => {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(ctx.data.subarray(i, i + 3))
}

function differing(a: FakeContext, b: FakeContext): Set<number> {
  const out = new Set<number>()
  for (let p = 0; p < WORLD_WIDTH * WORLD_HEIGHT; p++) {
    const i = p * 4
    if (
      a.data[i] !== b.data[i] ||
      a.data[i + 1] !== b.data[i + 1] ||
      a.data[i + 2] !== b.data[i + 2]
    ) {
      out.add(p)
    }
  }
  return out
}

describe('WorldRenderer: monitor glow (AC2)', () => {
  for (const [name, light] of [
    ['day', DAY_LIGHTING],
    ['night', NIGHT]
  ] as const) {
    it(`${name}: a working PC glows on its table, an idle one does not`, () => {
      const on = render(light, [seated('a', 2, 2, { screenOn: true })])
      const off = render(light, [seated('a', 2, 2, { screenOn: false, anim: 'idle' })])
      expect(on.renderer.effectCounts().glows).toBe(1)
      expect(off.renderer.effectCounts().glows).toBe(0)
      // A pool pixel left of the monitor (the table; nothing else is drawn there).
      const pool = monitorGlowPool(2, 2)!
      const s = CLUSTERS[2].seats[2]
      const y = s.desk.y * TILE - 4
      const x = s.tile.x * TILE + 1
      expect(pool.weights[(y - pool.y) * pool.w + (x - pool.x)]).toBeGreaterThan(0)
      expect(rgbAt(on.ctx, x, y)).not.toEqual(rgbAt(off.ctx, x, y))
      // Glow pulls the pixel toward the screen-light colour.
      const dist = (p: number[]): number =>
        Math.abs(p[0] - GLOW_LIGHT[0]) +
        Math.abs(p[1] - GLOW_LIGHT[1]) +
        Math.abs(p[2] - GLOW_LIGHT[2])
      expect(dist(rgbAt(on.ctx, x, y))).toBeLessThan(dist(rgbAt(off.ctx, x, y)))
      // An empty office has no glow at all.
      expect(render(light, []).renderer.effectCounts().glows).toBe(0)
    })
  }

  it('the glow is stronger at night than by day (relative to the unlit table)', () => {
    // A visible pool pixel left of a south monitor: the fraction of the way from the unlit table
    // colour to the glow colour is the glow's opacity × the pool weight there.
    const s = CLUSTERS[5].seats[2]
    const pool = monitorGlowPool(5, 2)!
    const x = s.tile.x * TILE + 1
    const y = s.desk.y * TILE - 4
    const weight = pool.weights[(y - pool.y) * pool.w + (x - pool.x)]
    expect(weight).toBeGreaterThan(0)
    const share = (light: Lighting): number => {
      const on = rgbAt(render(light, [seated('a', 5, 2, { screenOn: true })]).ctx, x, y)
      const off = rgbAt(
        render(light, [seated('a', 5, 2, { screenOn: false, anim: 'idle' })]).ctx,
        x,
        y
      )
      // The channel with the largest span (most precise).
      let best = 0
      for (let k = 1; k < 3; k++) {
        if (Math.abs(GLOW_LIGHT[k] - off[k]) > Math.abs(GLOW_LIGHT[best] - off[best])) best = k
      }
      return (on[best] - off[best]) / (GLOW_LIGHT[best] - off[best])
    }
    expect(share(DAY_LIGHTING)).toBeCloseTo(GLOW_DAY_ALPHA * weight, 1)
    expect(share(NIGHT)).toBeCloseTo(GLOW_NIGHT_ALPHA * weight, 1)
    expect(share(NIGHT)).toBeGreaterThan(share(DUSK))
    expect(share(DUSK)).toBeGreaterThan(share(DAY_LIGHTING))
  })

  it('a quiet / overflow character never glows; duplicate seats glow once', () => {
    const overflow = seated('o', 1, 0, { seat: { kind: 'overflow', index: 0 } })
    expect(render(DAY_LIGHTING, [overflow]).renderer.effectCounts().glows).toBe(0)
    const twice = [seated('a', 1, 0), seated('b', 1, 0)]
    expect(render(DAY_LIGHTING, twice).renderer.effectCounts().glows).toBe(1)
  })
})

/**
 * A real office: a waiting session (main's hand up with its marker, cluster tinted, subagents
 * typing), two typing sessions, one selected typist; stepped until sparks are alive.
 */
function cueOffice(): { world: World; tinted: number[]; outlined: Set<string> } {
  const world = createWorld()
  const snapshot = office(
    session('w', ['Edit', 'Edit', 'Write', 'Edit'], {
      waiting: 'approval',
      waitingSince: T0,
      approval: { agentIds: ['main'], tools: [{ agentId: 'main', tool: 'Edit', toolUseId: 't' }] }
    }),
    session('a', ['Edit', 'Edit', 'Edit', 'Edit']),
    session('b', ['Write', undefined, 'Edit'])
  )
  reconcile(world, snapshot)
  const cues = sessionCues(snapshot, T0 + 5_000)
  setSessionAttention(world, cues.quiet, cues.waits)
  steps(world, 1.2)
  return { world, tinted: waitingClusters(world), outlined: new Set(['a/sub-1', 'w/sub-2']) }
}

describe('WorldRenderer: glow and sparks never cover a cue or a face (AC2, AC1)', () => {
  for (const [name, light] of [
    ['day', DAY_LIGHTING],
    ['dusk', DUSK],
    ['night', NIGHT]
  ] as const) {
    it(`${name}: markers, floor tint, outlines and faces are pixel-identical with effects`, () => {
      const { world, tinted, outlined } = cueOffice()
      const chars = [...world.characters.values()]
      const particles = worldParticles(world)
      expect(particles.length).toBeGreaterThan(6)
      expect(chars.some((c) => c.attention === 'waiting' && c.marker >= 0)).toBe(true)
      const plain = chars.map((c) => ({ ...c, screenOn: false }))
      const withFx = render(light, chars, particles, tinted, outlined)
      expect(withFx.renderer.effectCounts()).toEqual({
        particles: particles.length,
        glows: chars.filter((c) => c.screenOn).length
      })
      const without = render(light, plain, [], tinted, outlined).ctx
      const fx = differing(without, withFx.ctx)
      expect(fx.size).toBeGreaterThan(500)
      // Cue pixel sets, each from toggling only that cue.
      const tint = differing(without, render(light, plain, [], [], outlined).ctx)
      const outline = differing(without, render(light, plain, [], tinted, new Set()).ctx)
      const unmarked = plain.map((c) => ({ ...c, attention: null, marker: -1 }))
      const marker = differing(without, render(light, unmarked, [], tinted, outlined).ctx)
      expect(tint.size).toBeGreaterThan(300)
      expect(outline.size).toBeGreaterThan(40)
      expect(marker.size).toBeGreaterThan(10)
      for (const [cue, set] of [
        ['tint', tint],
        ['outline', outline],
        ['marker', marker]
      ] as const) {
        for (const p of set) {
          if (fx.has(p)) {
            expect.fail(`${cue} pixel (${p % WORLD_WIDTH}, ${Math.floor(p / WORLD_WIDTH)}) changed`)
          }
        }
      }
      // Faces of the characters facing the viewer (sitDown rows 9–12, cols 3–12).
      let faces = 0
      for (const c of chars.filter((ch) => ch.pose === 'sitDown')) {
        const top = c.y + POSE_OFFSET.sitDown.y
        for (let row = 9; row <= 12; row++) {
          for (let col = 3; col <= 12; col++) {
            faces++
            expect(fx.has((top + row) * WORLD_WIDTH + c.x + col), `${c.key} face`).toBe(false)
          }
        }
      }
      expect(faces).toBeGreaterThan(100)
    })
  }

  it('sparks are light: the same colours by day and at night (untinted)', () => {
    const { world } = cueOffice()
    const chars = [...world.characters.values()]
    const particles = worldParticles(world).filter((p) => p.stage === 1)
    expect(particles.length).toBeGreaterThan(0)
    const day = render(DAY_LIGHTING, chars, particles).ctx
    const night = render(NIGHT, chars, particles).ctx
    for (const p of particles) expect(rgbAt(night, p.x, p.y)).toEqual(rgbAt(day, p.x, p.y))
  })
})

// --- Damage and pixel equivalence --------------------------------------------------------------

interface Twins {
  draw(
    chars: Character[],
    tinted: number[],
    outlined: ReadonlySet<string>,
    particles: DrawnParticle[]
  ): void
  setLighting(light: Lighting): void
  partial: WorldRenderer
  partialDraws: () => number
}

function twins(scale: number): Twins {
  const partial = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  const full = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  const a = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
  const b = fakeTarget(WORLD_WIDTH * scale, WORLD_HEIGHT * scale)
  let partialDraws = 0
  let draw = 0
  return {
    partial,
    setLighting(light) {
      partial.setLighting(light)
      full.setLighting(light)
    },
    draw(chars, tinted, outlined, particles) {
      draw++
      partial.draw(a.target, chars, tinted, outlined, particles)
      full.fullRedraw()
      full.draw(b.target, chars, tinted, outlined, particles)
      if (!partial.drawStats().last!.full) partialDraws++
      const at = firstDifference(a.ctx, b.ctx)
      if (at < 0) return
      const width = WORLD_WIDTH * scale
      expect.fail(
        `draw ${draw}: partial differs from full at world px (${Math.floor((at % width) / scale)}, ${Math.floor(Math.floor(at / width) / scale)})`
      )
    },
    partialDraws: () => partialDraws
  }
}

describe('damage: sparks and glow are small damage items', () => {
  it('a typing office redraws only small rects while the sparks change', () => {
    const world = createWorld()
    reconcile(world, office(session('a', ['Edit', 'Edit', 'Edit', 'Edit']), session('b', ['Edit'])))
    const pair = twins(1)
    let version = -1
    let partial = 0
    let sparkOnly = 0
    let lastSparks = ''
    for (let i = 0; i < 240; i++) {
      step(world, DT)
      // The loop draws on a 250 ms grid of sim time.
      if (i % 15 !== 0 || world.version === version) continue
      version = world.version
      const particles = worldParticles(world)
      pair.draw([...world.characters.values()], [], new Set(), particles)
      const last = pair.partial.drawStats().last!
      if (!last.full) {
        partial++
        // Typing frames + sparks of 5 typists: a few small rects only.
        expect(last.redrawnRatio).toBeLessThan(0.03)
        const sig = JSON.stringify(particles)
        if (sig !== lastSparks) sparkOnly++
        lastSparks = sig
      }
    }
    expect(partial).toBeGreaterThan(8)
    expect(sparkOnly).toBeGreaterThan(4)
  })

  it('a glow switching on or off damages its pool only (no full redraw)', () => {
    const pair = twins(1)
    const on = [seated('a', 3, 1, { screenOn: true })]
    const off = [seated('a', 3, 1, { screenOn: false, anim: 'idle' })]
    pair.draw(off, [], new Set(), [])
    pair.draw(on, [], new Set(), [])
    const last = pair.partial.drawStats().last!
    expect(last.full).toBe(false)
    expect(last.redrawnRatio).toBeLessThan(0.02)
    pair.draw(off, [], new Set(), [])
    expect(pair.partial.drawStats().last!.full).toBe(false)
  })
})

describe('partial redraw equals a full redraw with sparks and glow (pixel equivalence)', () => {
  for (const [name, light, scale] of [
    ['day', DAY_LIGHTING, 1],
    ['night', NIGHT, 2],
    ['dusk', DUSK, 1]
  ] as const) {
    it(`a simulated office typing on and off, waits, selection, life toggles (${name}, scale ${scale})`, () => {
      const world = createWorld()
      const pair = twins(scale)
      pair.setLighting(light)
      const snapshots: OfficeState[] = [
        office(session('a', ['Edit', 'Edit', 'Read', 'Edit']), session('b', ['Write'])),
        office(
          session('a', [undefined, 'Edit', 'Edit', undefined], { status: 'idle' }),
          session('b', ['Write', 'Edit']),
          session('c', ['Edit', 'Edit', 'Edit'])
        ),
        office(
          session('a', ['Edit', 'Bash', 'Edit', 'Edit'], {
            waiting: 'approval',
            waitingSince: T0,
            approval: {
              agentIds: ['main'],
              tools: [{ agentId: 'main', tool: 'Edit', toolUseId: 't' }]
            }
          }),
          session('c', ['Edit', undefined, 'Edit'])
        ),
        office(session('c', ['Read', 'Edit', 'Edit']))
      ]
      let draws = 0
      snapshots.forEach((snapshot, n) => {
        reconcile(world, snapshot)
        const cues = sessionCues(snapshot, T0 + 5_000)
        setSessionAttention(world, cues.quiet, cues.waits)
        let version = -1
        for (let i = 0; i < 150; i++) {
          if (n === 1 && i === 60) setAmbient(world, { life: false, dayNight: true, sound: false })
          if (n === 2 && i === 30) setAmbient(world, { life: true, dayNight: true, sound: false })
          if (n === 2 && i === 90) pair.setLighting(n % 2 === 0 ? NIGHT : DAY_LIGHTING)
          step(world, DT)
          if (world.version === version || i % 3 !== 0) continue
          version = world.version
          const chars = [...world.characters.values()]
          const outlined = new Set(chars.slice(0, 2).map((c) => c.key))
          pair.draw(chars, waitingClusters(world), outlined, worldParticles(world))
          draws++
        }
      })
      expect(draws).toBeGreaterThan(40)
      expect(pair.partialDraws()).toBeGreaterThan(draws / 3)
    })
  }

  it('random seated scenes with random sparks and screens (seeded)', () => {
    let a = 2024
    const rng = (): number => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const int = (min: number, max: number): number => min + Math.floor(rng() * (max - min + 1))
    for (const scale of [1, 2]) {
      const pair = twins(scale)
      const chars = new Map<string, Character>()
      for (let i = 0; i < 14; i++) {
        const cluster = int(0, CLUSTERS.length - 1)
        const seat = int(0, 3)
        chars.set(`k${i}`, seated(`k${i}`, cluster, seat, { screenOn: rng() < 0.6 }))
      }
      let particles: DrawnParticle[] = []
      let n = 0
      for (let d = 0; d < 50; d++) {
        if (d === 20) pair.setLighting(NIGHT)
        if (d === 35) pair.setLighting(lightingAt(hm(6)))
        for (const [key, c] of chars) {
          if (rng() < 0.15) chars.set(key, { ...c, screenOn: !c.screenOn })
          if (rng() < 0.2) chars.set(key, { ...c, frame: int(0, 1) })
        }
        // Keep some sparks, age some, add new ones at random typists' keyboards.
        particles = particles
          .filter(() => rng() < 0.6)
          .map((p) =>
            rng() < 0.5 && p.stage === 0 ? { ...p, stage: 1, x: p.x + 1, y: p.y - 3 } : p
          )
        for (const c of chars.values()) {
          if (rng() < 0.3) {
            const o = keyboardOrigin(c.pose, c.x, c.y)!
            particles.push({
              owner: c.key,
              id: `${c.key}#${n++}`,
              x: o.x + int(0, 5),
              y: o.y,
              stage: 0
            })
          }
        }
        const list = [...chars.values()]
        pair.draw(list, rng() < 0.3 ? [list[0].cluster] : [], new Set([list[1].key]), particles)
      }
      expect(pair.partialDraws()).toBeGreaterThan(20)
    }
  })
})

describe('spawn cadence constants', () => {
  it('pool and life allow up to 3 live sparks and a stop well under 1 s', () => {
    expect(MAX_PARTICLES).toBe(3)
    expect(PARTICLE_SPAWN_S).toBeCloseTo(0.3)
    expect(PARTICLE_LIFE_S).toBeLessThan(1)
    expect(Math.ceil(PARTICLE_LIFE_S / PARTICLE_SPAWN_S)).toBeLessThanOrEqual(MAX_PARTICLES)
  })
})
