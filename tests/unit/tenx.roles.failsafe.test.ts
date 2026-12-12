// tenx-board Phase 6 (TX-SRE-3): fail-safe for the role tags. A throw from `placeTags` (world
// renderer or bubble obstacles, whichever comes first) turns the tags off for the run: no tags
// drawn, no tag obstacles, the rest of the frame draws, bubbles are still placed, and exactly one
// `[pixel-office] ambient roles disabled after error` line is logged.
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance
} from 'vitest'

const control = vi.hoisted(() => ({ fail: false, calls: 0 }))

vi.mock('../../src/renderer/engine/roles', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/engine/roles')>()
  return {
    ...real,
    placeTags: (...args: Parameters<typeof real.placeTags>) => {
      control.calls++
      if (control.fail) throw new TypeError('tag boom')
      return real.placeTags(...args)
    }
  }
})

import { ambientDisabledMessage } from '../../src/renderer/engine/ambientFailure'
import { type Pose } from '../../src/renderer/engine/characters'
import { CLUSTERS, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { headObstacles, layoutBubbles } from '../../src/renderer/engine/bubbles'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import {
  resetRoleTagGuard,
  roleTagsOff,
  shownTagSpots
} from '../../src/renderer/engine/roleTagGuard'
import type { Character } from '../../src/renderer/engine/sim'
import { fakeCanvasFactory, fakeTarget, installImageData, type FakeContext } from './fakeCanvas'

beforeAll(() => installImageData())

const MESSAGE = '[pixel-office] ambient roles disabled after error'
let errors: MockInstance<typeof console.error>

beforeEach(() => {
  resetRoleTagGuard()
  control.fail = false
  control.calls = 0
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  errors.mockRestore()
  resetRoleTagGuard()
})

const rolesLines = (): unknown[][] => errors.mock.calls.filter((c) => c[0] === MESSAGE)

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
    sortY: pose === 'sitDown' || pose === 'sitUp' ? y + 8 : y + 15,
    attention: null,
    marker: -1,
    screenOn: false,
    cluster,
    seat: { kind: 'seat', index: seat },
    ...over
  } as Character
}

function draw(chars: Character[]): { ctx: FakeContext; r: WorldRenderer } {
  const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
  const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
  r.draw(target, chars)
  return { ctx, r }
}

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

describe('role tag fail-safe (TX-SRE-3)', () => {
  it('the message names the feature (runbook grep string)', () => {
    expect(ambientDisabledMessage('roles')).toBe(MESSAGE)
  })

  it('world: a throwing placeTags draws no tag, the rest of the frame is the same as untagged', () => {
    const chars = [seated('s/a', 1, 1, { role: 'sde' }), seated('s/main', 1, 0)]
    const ok = draw(chars)
    expect(ok.r.drawnTags().size).toBe(1)

    control.fail = true
    const failed = draw(chars)
    expect(failed.r.drawnTags().size).toBe(0)
    expect(roleTagsOff()).toBe(true)
    // Same pixels as a frame where nobody has a role: characters, room and all drawn.
    const plain = draw([seated('s/a', 1, 1), seated('s/main', 1, 0)])
    expect(Buffer.from(failed.ctx.data).equals(Buffer.from(plain.ctx.data))).toBe(true)
    expect(Buffer.from(failed.ctx.data).equals(Buffer.from(ok.ctx.data))).toBe(false)
    expect(rolesLines()).toHaveLength(1)
    expect(rolesLines()[0][1]).toBe('TypeError: tag boom')
  })

  it('stays off for the run: later frames neither call placeTags nor log again', () => {
    const chars = [seated('s/a', 1, 1, { role: 'qa-engineer' })]
    control.fail = true
    draw(chars)
    const calls = control.calls
    control.fail = false // even if it would work now
    for (let i = 0; i < 3; i++) expect(draw(chars).r.drawnTags().size).toBe(0)
    expect(headObstacles([still({ key: 'a', role: 'sde' })])).toHaveLength(1)
    expect(control.calls).toBe(calls)
    expect(rolesLines()).toHaveLength(1)
  })

  it('bubbles: a throw from headObstacles drops only the tag obstacles; bubbles are still placed', () => {
    const view = { left: 0, top: 0, scale: 2, dpr: 1, width: 960, height: 544 }
    const tagged = still({ key: 'b', x: 134, y: 117, role: 'security-engineer' })
    const speaker = still({ key: 'a', x: 160, y: 130 })
    expect(headObstacles([tagged, speaker])).toHaveLength(3)

    control.fail = true
    const heads = headObstacles([tagged, speaker])
    // Heads only (one per character), no tag box.
    expect(heads.map((h) => h.key)).toEqual(['a', 'b'])
    const bubbles = layoutBubbles(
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
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0].slot).toBe(0)
    expect(rolesLines()).toHaveLength(1)
    // The world renderer after it: no tags, no second line.
    expect(draw([seated('s/a', 1, 1, { role: 'sde' })]).r.drawnTags().size).toBe(0)
    expect(rolesLines()).toHaveLength(1)
  })

  it('nobody with a role: placeTags is not called and nothing is logged', () => {
    control.fail = true
    expect(shownTagSpots([still({ key: 'a' })]).size).toBe(0)
    draw([seated('s/main', 1, 0)])
    expect(control.calls).toBe(0)
    expect(roleTagsOff()).toBe(false)
    expect(errors).not.toHaveBeenCalled()
  })
})
