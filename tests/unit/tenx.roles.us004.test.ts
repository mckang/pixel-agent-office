// tenx-board US-004: 10x role tags on subagents — role mapping (exact, case-sensitive, plugin
// prefix), tag sprites (3 × 5 font, distinct hues legible with white text, far from the
// attention colour), Character.role in the sim (unknown → typed within one reconcile), the tag's
// box (right of the head, clear of the marker and raised arm, inside the world, follows the
// character), the world renderer (item after the character, untinted at night, markers win,
// partial ≡ full while a tagged character walks, small damage when a type arrives) and the
// bubble obstacle (soft, never a cue).
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from '../../src/renderer/engine/characters'
import { markerPosition, MARKER_HEIGHT, MARKER_WIDTH } from '../../src/renderer/engine/cues'
import { CLUSTERS, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { DAY_LIGHTING, lightingAt, type Lighting } from '../../src/renderer/engine/lighting'
import { HIGHLIGHT } from '../../src/renderer/engine/palette'
import { hexToRgb } from '../../src/renderer/engine/room'
import {
  ROLE_COLOUR_KEYS,
  ROLE_KEYS,
  ROLE_TAGS,
  TAG_ROW,
  roleOf,
  roleTagSprite,
  tagBox,
  type RoleKey
} from '../../src/renderer/engine/roles'
import { PALETTE, TAG_GLYPHS, TAG_GLYPH_H, TAG_GLYPH_W } from '../../src/renderer/engine/sprites'
import { headObstacles, layoutBubbles } from '../../src/renderer/engine/bubbles'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import { createWorld, reconcile, step, type Character } from '../../src/renderer/engine/sim'
import {
  fakeCanvasFactory,
  fakeTarget,
  firstDifference,
  installImageData,
  type FakeContext
} from './fakeCanvas'

beforeAll(() => installImageData())

const T0 = 1_764_806_400_000
const DT = 1 / 60
const NIGHT = lightingAt(23 * 60)

// --- Mapping -------------------------------------------------------------------------------------

describe('roleOf (AC1/AC2)', () => {
  it('maps the six 10x roles to their tags', () => {
    expect(ROLE_TAGS).toEqual({
      sde: 'SDE',
      dba: 'DBA',
      'qa-engineer': 'QA',
      'e2e-tester': 'E2E',
      'security-engineer': 'SEC',
      sre: 'SRE'
    })
    for (const role of ROLE_KEYS) expect(roleOf(role)).toBe(role)
  })

  it('accepts a plugin prefix `<prefix>:<role>`', () => {
    expect(roleOf('10x-team:sde')).toBe('sde')
    expect(roleOf('plugin:qa-engineer')).toBe('qa-engineer')
    expect(roleOf('a:b:sre')).toBe('sre')
  })

  it('is exact and case-sensitive; everything else has no role', () => {
    for (const type of [
      'SDE',
      'Sde',
      ' sde',
      'sde ',
      'sde:',
      ':sde',
      'x:SDE',
      'sde:x',
      'qa',
      'security',
      'e2e',
      'main',
      'unknown',
      'Explore',
      'general-purpose',
      'staff-engineer',
      '',
      'toString',
      'constructor',
      '__proto__',
      `${'x'.repeat(200)}:sde`
    ]) {
      expect(roleOf(type), type).toBeUndefined()
    }
    for (const value of [undefined, null, 3, {}, ['sde']]) expect(roleOf(value)).toBeUndefined()
  })
})

// --- Sprites -------------------------------------------------------------------------------------

const luminance = (hex: string): number => {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrastWithWhite = (hex: string): number => 1.05 / (luminance(hex) + 0.05)

function hue(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => c / 255)
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  if (d === 0) return 0
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return (h * 60 + 360) % 360
}

describe('tag sprites (AC1/AC4)', () => {
  it('a pill 7 px tall, 4 px per letter + 1, transparent corners, white glyphs on the role colour', () => {
    for (const role of ROLE_KEYS) {
      const pill = roleTagSprite(role)
      const text = ROLE_TAGS[role]
      expect(pill.h).toBe(TAG_GLYPH_H + 2)
      expect(pill.w).toBe(text.length * (TAG_GLYPH_W + 1) + 1)
      expect(roleTagSprite(role)).toBe(pill)
      const fill = ROLE_COLOUR_KEYS[role]
      for (const [x, y] of [
        [0, 0],
        [pill.w - 1, 0],
        [0, pill.h - 1],
        [pill.w - 1, pill.h - 1]
      ]) {
        expect(pill.rows[y][x]).toBe('.')
      }
      ;[...text].forEach((ch, i) => {
        const glyph = TAG_GLYPHS[ch]
        expect(glyph, ch).toBeDefined()
        for (let gy = 0; gy < TAG_GLYPH_H; gy++) {
          for (let gx = 0; gx < TAG_GLYPH_W; gx++) {
            const key = pill.rows[1 + gy][1 + i * (TAG_GLYPH_W + 1) + gx]
            expect(key).toBe(glyph[gy][gx] === '#' ? '0' : fill)
          }
        }
      })
      // Everything else is the fill (margin and letter gaps).
      const keys = new Set(pill.rows.join(''))
      expect([...keys].sort()).toEqual(['.', '0', fill].sort())
    }
  })

  it('every glyph is 3 × 5 and the glyphs differ', () => {
    const seen = new Set<string>()
    for (const [ch, glyph] of Object.entries(TAG_GLYPHS)) {
      expect(glyph.length, ch).toBe(TAG_GLYPH_H)
      for (const row of glyph) expect(row).toMatch(/^[#.]{3}$/)
      seen.add(glyph.join('|'))
    }
    expect(seen.size).toBe(Object.keys(TAG_GLYPHS).length)
  })

  it('colours: distinct hues (≥ 30° apart), white text ≥ 4.5:1, far from the attention colour', () => {
    expect(PALETTE['0']).toBe('#ffffff')
    const colours = ROLE_KEYS.map((role) => PALETTE[ROLE_COLOUR_KEYS[role]])
    expect(new Set(colours).size).toBe(ROLE_KEYS.length)
    for (const colour of colours) {
      expect(contrastWithWhite(colour), colour).toBeGreaterThanOrEqual(4.5)
      const [ar, ag, ab] = hexToRgb(HIGHLIGHT)
      const [r, g, b] = hexToRgb(colour)
      expect(Math.hypot(ar - r, ag - g, ab - b), colour).toBeGreaterThanOrEqual(48)
    }
    for (let i = 0; i < colours.length; i++) {
      for (let j = i + 1; j < colours.length; j++) {
        const d = Math.abs(hue(colours[i]) - hue(colours[j]))
        expect(Math.min(d, 360 - d), `${colours[i]} vs ${colours[j]}`).toBeGreaterThanOrEqual(30)
      }
    }
    // The tag texts differ too: the colour is never the only cue (AC4).
    expect(new Set(Object.values(ROLE_TAGS)).size).toBe(ROLE_KEYS.length)
  })
})

// --- Sim -----------------------------------------------------------------------------------------

function agent(id: string, type: string): AgentState {
  return { id, type, isMain: id === 'main', startedAt: T0 }
}

function session(id: string, types: Record<string, string>): SessionState {
  return {
    id,
    project: `proj-${id}`,
    status: 'working',
    agents: Object.fromEntries(
      Object.entries({ main: 'main', ...types }).map(([aid, type]) => [aid, agent(aid, type)])
    ),
    lastEventAt: T0
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: T0
})

describe('sim: Character.role (AC1/AC2/AC3)', () => {
  it('role subagents carry their role; main and other types none', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('s', {
          a: 'sde',
          b: 'qa-engineer',
          c: 'Explore',
          d: '10x-team:security-engineer'
        })
      )
    )
    const role = (key: string): RoleKey | undefined => world.characters.get(key)?.role
    expect(role('s/main')).toBeUndefined()
    expect(role('s/a')).toBe('sde')
    expect(role('s/b')).toBe('qa-engineer')
    expect(role('s/c')).toBeUndefined()
    expect(role('s/d')).toBe('security-engineer')
  })

  it('a main agent never gets a tag, whatever its type says', () => {
    const world = createWorld()
    const s = session('s', {})
    s.agents['main'] = { ...s.agents['main'], type: 'sde' }
    reconcile(world, office(s))
    expect(world.characters.get('s/main')?.role).toBeUndefined()
  })

  it('a type arriving after spawn sets the role on that reconcile (version bumped)', () => {
    const world = createWorld()
    reconcile(world, office(session('s', {})))
    reconcile(world, office(session('s', { late: 'unknown' })))
    expect(world.characters.get('s/late')?.role).toBeUndefined()
    const before = world.version
    reconcile(world, office(session('s', { late: 'dba' })))
    expect(world.characters.get('s/late')?.role).toBe('dba')
    expect(world.version).toBeGreaterThan(before)
  })

  it('keeps the role while walking out after the agent is gone', () => {
    const world = createWorld()
    reconcile(world, office(session('s', { a: 'sre' })))
    reconcile(world, office(session('s', {})))
    const c = world.characters.get('s/a')!
    expect(c.present).toBe(false)
    expect(c.role).toBe('sre')
  })
})

// --- Tag box -------------------------------------------------------------------------------------

describe('tagBox (AC1/AC4)', () => {
  it('right of the frame beside the face, clear of the marker and the raised arm, for every seat', () => {
    for (const cluster of CLUSTERS) {
      for (const seat of cluster.seats) {
        const pose: Pose = seat.facing === 'down' ? 'sitDown' : 'sitUp'
        const c = { x: seat.tile.x * TILE, y: seat.tile.y * TILE, pose }
        for (const role of ROLE_KEYS) {
          const box = tagBox(c, role)
          const frameX = c.x + POSE_OFFSET[pose].x
          const frameY = c.y + POSE_OFFSET[pose].y
          expect(box.x).toBe(frameX + CHARACTER_WIDTH)
          expect(box.y).toBe(frameY + TAG_ROW)
          expect(box.x + box.w).toBeLessThanOrEqual(WORLD_WIDTH)
          expect(box.y).toBeGreaterThanOrEqual(0)
          expect(box.y + box.h).toBeLessThanOrEqual(WORLD_HEIGHT)
          // Never over the character's own frame (raised arm: columns 12–15 of the frame).
          expect(box.x).toBeGreaterThanOrEqual(frameX + CHARACTER_WIDTH)
          // Never over the `!` marker in either pulse frame.
          for (const frame of [0, 1]) {
            const m = markerPosition(c, frame)
            const overlap =
              m.x < box.x + box.w &&
              box.x < m.x + MARKER_WIDTH &&
              m.y < box.y + box.h &&
              box.y < m.y + MARKER_HEIGHT
            expect(overlap).toBe(false)
          }
        }
      }
    }
  })

  it('moves to the left of the frame at the right edge of the world', () => {
    const c = { x: WORLD_WIDTH - CHARACTER_WIDTH, y: 100, pose: 'standDown' as Pose }
    const box = tagBox(c, 'sde')
    expect(box.x).toBe(c.x - box.w)
    expect(box.x).toBeGreaterThanOrEqual(0)
  })

  it('follows the character (fixed offset from the sprite box, walking or sitting)', () => {
    const a = tagBox({ x: 100, y: 80, pose: 'standSide' }, 'qa-engineer')
    const b = tagBox({ x: 117, y: 93, pose: 'standSide' }, 'qa-engineer')
    expect([b.x - a.x, b.y - a.y]).toEqual([17, 13])
    const seatedBox = tagBox({ x: 100, y: 80, pose: 'sitUp' }, 'qa-engineer')
    expect(seatedBox.y - a.y).toBe(POSE_OFFSET.sitUp.y - POSE_OFFSET.standSide.y)
  })
})

// --- Renderer ------------------------------------------------------------------------------------

const sortYFor = (pose: Pose, y: number): number =>
  pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15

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
    anim: 'idle',
    frame: 0,
    flip: false,
    x,
    y,
    sortY: sortYFor(pose, y),
    attention: null,
    marker: -1,
    screenOn: false,
    cluster,
    seat: { kind: 'seat', index: seat },
    ...over
  } as Character
}

function render(light: Lighting, chars: Character[]): { ctx: FakeContext; r: WorldRenderer } {
  const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  r.setLighting(light)
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  r.draw(target, chars)
  return { ctx, r }
}

const rgbaAt = (ctx: FakeContext, x: number, y: number): number[] => {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(ctx.data.subarray(i, i + 4))
}

describe('WorldRenderer: role tags (AC1/AC2/AC4)', () => {
  it('draws the pill pixels right of a role character; none for other characters', () => {
    const tagged = seated('s/a', 1, 1, { role: 'sde' })
    const { ctx, r } = render(DAY_LIGHTING, [tagged, seated('s/main', 1, 0)])
    const tags = r.drawnTags()
    expect([...tags.keys()]).toEqual(['s/a'])
    const box = tagBox(tagged, 'sde')
    expect(tags.get('s/a')).toEqual({ ...box, text: 'SDE' })
    const pill = roleTagSprite('sde')
    for (let y = 0; y < pill.h; y++) {
      for (let x = 0; x < pill.w; x++) {
        const key = pill.rows[y][x]
        if (key === '.') continue
        expect(rgbaAt(ctx, box.x + x, box.y + y)).toEqual([...hexToRgb(PALETTE[key]), 255])
      }
    }
    // Without the role the same spot shows the room (no tag).
    const plain = render(DAY_LIGHTING, [seated('s/a', 1, 1), seated('s/main', 1, 0)])
    expect(plain.r.drawnTags().size).toBe(0)
    expect(rgbaAt(plain.ctx, box.x + 2, box.y + 1)).not.toEqual(rgbaAt(ctx, box.x + 2, box.y + 1))
  })

  it('is untinted at night (identity colours, like the cues)', () => {
    const tagged = seated('s/a', 5, 3, { role: 'e2e-tester' })
    const day = render(DAY_LIGHTING, [tagged])
    const night = render(NIGHT, [tagged])
    expect(NIGHT.level).toBeGreaterThan(0)
    const box = tagBox(tagged, 'e2e-tester')
    const pill = roleTagSprite('e2e-tester')
    for (let y = 0; y < pill.h; y++) {
      for (let x = 0; x < pill.w; x++) {
        if (pill.rows[y][x] === '.') continue
        expect(rgbaAt(night.ctx, box.x + x, box.y + y)).toEqual(
          rgbaAt(day.ctx, box.x + x, box.y + y)
        )
      }
    }
  })

  it('approval markers win: a waiting character’s marker pixels are the same with a tag', () => {
    for (const marker of [0, 1]) {
      const base = {
        attention: 'waiting' as const,
        marker,
        raisedHand: true,
        anim: 'raise' as const
      }
      const plain = render(DAY_LIGHTING, [seated('s/a', 2, 1, base)])
      const tagged = render(DAY_LIGHTING, [seated('s/a', 2, 1, { ...base, role: 'sre' })])
      const c = seated('s/a', 2, 1, base)
      const m = markerPosition(c, marker)
      for (let y = m.y; y < m.y + MARKER_HEIGHT; y++) {
        for (let x = m.x; x < m.x + MARKER_WIDTH; x++) {
          expect(rgbaAt(tagged.ctx, x, y)).toEqual(rgbaAt(plain.ctx, x, y))
        }
      }
      // The character (incl. its raised arm) is untouched by its own tag.
      const frameX = c.x + POSE_OFFSET[c.pose].x
      const frameY = c.y + POSE_OFFSET[c.pose].y
      for (let y = frameY; y < frameY + 24; y++) {
        for (let x = frameX; x < frameX + CHARACTER_WIDTH; x++) {
          expect(rgbaAt(tagged.ctx, x, y)).toEqual(rgbaAt(plain.ctx, x, y))
        }
      }
    }
  })

  it('a quiet character’s tag is dimmed with it', () => {
    const quiet = render(DAY_LIGHTING, [seated('s/a', 1, 1, { role: 'dba', attention: 'quiet' })])
    const full = render(DAY_LIGHTING, [seated('s/a', 1, 1, { role: 'dba' })])
    const box = tagBox(seated('s/a', 1, 1), 'dba')
    expect(rgbaAt(quiet.ctx, box.x + 1, box.y)).not.toEqual(rgbaAt(full.ctx, box.x + 1, box.y))
  })
})

describe('damage: tags move with their character (AC1/AC3/AC5)', () => {
  function twins(light: Lighting = DAY_LIGHTING): {
    draw(chars: Character[]): void
    partial: WorldRenderer
  } {
    const partial = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const full = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    partial.setLighting(light)
    full.setLighting(light)
    const a = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const b = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    let n = 0
    return {
      partial,
      draw(chars) {
        n++
        partial.draw(a.target, chars)
        full.fullRedraw()
        full.draw(b.target, chars)
        const at = firstDifference(a.ctx, b.ctx)
        if (at >= 0) {
          expect.fail(
            `draw ${n}: partial differs at (${at % WORLD_WIDTH}, ${Math.floor(at / WORLD_WIDTH)})`
          )
        }
      }
    }
  }

  it('a type arriving damages only the tag (partial draw, small rect)', () => {
    const pair = twins()
    pair.draw([seated('s/a', 1, 1)])
    pair.draw([seated('s/a', 1, 1, { role: 'sde' })])
    const last = pair.partial.drawStats().last!
    expect(last.full).toBe(false)
    expect(last.rects).toBe(1)
    expect(last.redrawnRatio).toBeLessThan(0.002)
  })

  it('partial ≡ full while tagged characters walk through the office (day and night)', () => {
    for (const light of [DAY_LIGHTING, NIGHT]) {
      const world = createWorld()
      reconcile(world, office(session('s', {})))
      const pair = twins(light)
      // New subagents enter through the door and walk to their seats.
      reconcile(world, office(session('s', { a: 'sde', b: 'qa-engineer', c: 'Explore' })))
      let walking = 0
      for (let i = 0; i < 360; i++) {
        step(world, DT)
        if (i % 6 !== 0) continue
        const chars = [...world.characters.values()]
        if (chars.some((c) => c.state === 'entering')) walking++
        pair.draw(chars)
      }
      expect(walking).toBeGreaterThan(3)
      expect([...pair.partial.drawnTags().keys()].sort()).toEqual(['s/a', 's/b'])
    }
  })
})

// --- Bubbles -------------------------------------------------------------------------------------

describe('bubbles: the tag is a soft obstacle (AC4)', () => {
  const still = (over: Partial<Character> & { key: string }): Character =>
    ({
      x: 100,
      y: 100,
      pose: 'sitDown',
      state: 'seated',
      present: true,
      raisedHand: false,
      attention: null,
      ...over
    }) as Character

  it('lists the tag box of a still role character under its own key, not as a cue', () => {
    const heads = headObstacles([still({ key: 'a', role: 'sde' }), still({ key: 'b', x: 200 })])
    const own = heads.filter((h) => h.key === 'a')
    expect(own).toHaveLength(2)
    const tag = own[1]
    expect({ x: tag.x, y: tag.y, w: tag.w, h: tag.h }).toEqual(
      tagBox({ x: 100, y: 100, pose: 'sitDown' }, 'sde')
    )
    expect(tag.cue).toBeUndefined()
    expect(tag.moving).toBeUndefined()
    expect(heads.filter((h) => h.key === 'b')).toHaveLength(1)
    // Scene-probe shaped input (role as a plain string, or null) works the same.
    const probe = headObstacles([{ ...still({ key: 'a' }), role: 'sde' as string }])
    expect(probe).toHaveLength(2)
    expect(headObstacles([{ ...still({ key: 'a' }), role: null }])).toHaveLength(1)
    expect(headObstacles([{ ...still({ key: 'a' }), role: 'SDE' }])).toHaveLength(1)
  })

  it('walkers without a cue list nothing (tag included); a waiting character keeps its cue box', () => {
    expect(headObstacles([still({ key: 'a', role: 'sde', state: 'entering' })])).toEqual([])
    const waiting = headObstacles([
      still({ key: 'a', role: 'sde', attention: 'waiting', raisedHand: true })
    ])
    expect(waiting.map((h) => h.cue === true)).toEqual([true, false])
  })

  it('a neighbour’s bubble avoids the tag when a free spot exists', () => {
    // The tagged character sits up-left of the speaker: its head is left of the speaker's
    // centred bubble (slot 0) but its tag pokes into it. With the tag as an obstacle the bubble
    // takes the next clear slot; without it, slot 0.
    const view = { left: 0, top: 0, scale: 2, dpr: 1, width: 960, height: 544 }
    const tagged = still({ key: 'b', x: 134, y: 117, role: 'security-engineer' })
    const speaker = still({ key: 'a', x: 160, y: 130 })
    const place = (heads: ReturnType<typeof headObstacles>): ReturnType<typeof layoutBubbles> =>
      layoutBubbles(
        [
          {
            key: 'a',
            kind: 'tool',
            text: 'Edit app.ts',
            x: speaker.x,
            y: speaker.y,
            pose: 'sitDown',
            isMain: true
          }
        ],
        [],
        view,
        (t) => t.length * 6,
        new Map(),
        heads
      )
    const box = tagBox(tagged, 'security-engineer')
    const d = { x: box.x * 2, y: box.y * 2, w: box.w * 2, h: box.h * 2 }
    const covers = (b: { x: number; y: number; w: number; h: number }): boolean =>
      b.x < d.x + d.w && d.x < b.x + b.w && b.y < d.y + d.h && d.y < b.y + b.h
    const without = place(headObstacles([{ ...tagged, role: undefined }, speaker]))
    expect(without[0].slot).toBe(0)
    expect(covers(without[0])).toBe(true)
    const avoided = place(headObstacles([tagged, speaker]))
    expect(avoided).toHaveLength(1)
    expect(avoided[0].slot).not.toBe(0)
    expect(covers(avoided[0])).toBe(false)
  })
})
