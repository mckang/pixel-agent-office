// QA (tenx-board Phase 6, TX-SRE-3 re-verify): edges the SDE tests leave open.
// - the same renderer (incremental damage path) erases a tag it drew before the throw;
// - the log line is `Name: message` only (no stack, first line only; non-Error → `thrown <type>`);
// - the guard swallows the throw, so the loop's `render frame failed` line is never reached.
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

const control = vi.hoisted(() => ({ fail: false as false | (() => unknown) }))

vi.mock('../../src/renderer/engine/roles', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/engine/roles')>()
  return {
    ...real,
    placeTags: (...args: Parameters<typeof real.placeTags>) => {
      if (control.fail) throw control.fail()
      return real.placeTags(...args)
    }
  }
})

import type { Pose } from '../../src/renderer/engine/characters'
import { CLUSTERS, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import { headObstacles } from '../../src/renderer/engine/bubbles'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import { resetRoleTagGuard, shownTagSpots } from '../../src/renderer/engine/roleTagGuard'
import type { Character } from '../../src/renderer/engine/sim'
import { fakeCanvasFactory, fakeTarget, installImageData } from './fakeCanvas'

beforeAll(() => installImageData())

const MESSAGE = '[pixel-office] ambient roles disabled after error'
let errors: MockInstance<typeof console.error>

beforeEach(() => {
  resetRoleTagGuard()
  control.fail = false
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  errors.mockRestore()
  resetRoleTagGuard()
})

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
    sortY: y + 8,
    attention: null,
    marker: -1,
    screenOn: false,
    cluster,
    seat: { kind: 'seat', index: seat },
    ...over
  } as Character
}

describe('TX-SRE-3 QA edges', () => {
  it('same renderer: a tag drawn before the throw is erased on the next (incremental) frame', () => {
    const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    const tagged = [seated('s/a', 1, 1, { role: 'sde' }), seated('s/main', 1, 0)]
    r.draw(target, tagged)
    expect(r.drawnTags().size).toBe(1)
    const withTag = Buffer.from(ctx.data)

    control.fail = () => new TypeError('boom')
    r.draw(target, tagged)
    expect(r.drawnTags().size).toBe(0)

    const plainR = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const plain = fakeTarget(WORLD_WIDTH, WORLD_HEIGHT)
    plainR.draw(plain.target, [seated('s/a', 1, 1), seated('s/main', 1, 0)])
    expect(Buffer.from(ctx.data).equals(Buffer.from(plain.ctx.data))).toBe(true)
    expect(Buffer.from(ctx.data).equals(withTag)).toBe(false)
    expect(errors.mock.calls.filter((c) => c[0] === MESSAGE)).toHaveLength(1)
  })

  it('log detail is `Name: message`, first line only, no stack / file path', () => {
    control.fail = () => {
      const e = new RangeError('bad spot\n    at placeTags (/Users/x/app/roles.ts:10:3)')
      return e
    }
    expect(shownTagSpots([seated('s/a', 1, 1, { role: 'sde' })]).size).toBe(0)
    expect(errors).toHaveBeenCalledTimes(1)
    const call = errors.mock.calls[0]
    expect(call).toEqual([MESSAGE, 'RangeError: bad spot'])
    expect(String(call[1])).not.toMatch(/\/|\bat\b/)
  })

  it('a non-Error throw logs `thrown <type>` (no value leaked)', () => {
    control.fail = () => '/Users/secret/path'
    shownTagSpots([seated('s/a', 1, 1, { role: 'sde' })])
    expect(errors.mock.calls).toEqual([[MESSAGE, 'thrown string']])
  })

  it('obstacles-first throw: headObstacles never throws and world never logs a 2nd line or a frame failure', () => {
    control.fail = () => new Error('x')
    expect(() =>
      headObstacles([{ ...seated('s/a', 1, 1, { role: 'sde' }), present: true } as Character])
    ).not.toThrow()
    const r = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    expect(() =>
      r.draw(fakeTarget(WORLD_WIDTH, WORLD_HEIGHT).target, [seated('s/a', 1, 1, { role: 'sde' })])
    ).not.toThrow()
    expect(errors).toHaveBeenCalledTimes(1)
    expect(errors.mock.calls.some((c) => String(c[0]).includes('render frame failed'))).toBe(false)
  })
})
