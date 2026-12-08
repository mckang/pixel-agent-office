// office-life US-002: lounge corner (coffee counter, water cooler, sofa) drawn inside the
// unchanged 480 × 272 room; named LOUNGE spots exposed through the gated layout probe.
// Built app, isolated userData.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, projectRoot, type LaunchedApp } from './helpers'
import {
  LOUNGE_FURNITURE,
  LOUNGE_SPOTS,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH
} from '../src/renderer/engine/layout'
import { paintRoom } from '../src/renderer/engine/room'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-life')

interface LayoutProbe {
  lounge: { use: string; x: number; y: number; facing: string }[]
}

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(env?: Record<string, string>): Promise<Page> {
  launched = await launchApp(env ? { env } : {})
  const window = await launched.app.firstWindow()
  // The first frame has been drawn once the loop went to sleep.
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', 'idle', {
    timeout: 15_000
  })
  return window
}

test('AC1/AC3: the lounge is drawn in the unchanged room and its LOUNGE spots are exposed', async () => {
  const window = await start()
  const canvas = window.getByTestId('office-canvas')

  // AC3: named spots through the gated layout probe, the same as the engine's layout.
  const layout = await canvas.evaluate(
    (el) => (el as unknown as { pixelOfficeLayout: LayoutProbe }).pixelOfficeLayout
  )
  expect(layout.lounge).toEqual(
    LOUNGE_SPOTS.map((s) => ({ use: s.use, x: s.tile.x, y: s.tile.y, facing: s.facing }))
  )
  const count = (use: string): number => layout.lounge.filter((s) => s.use === use).length
  expect(count('coffee')).toBeGreaterThanOrEqual(2)
  expect(count('cooler')).toBeGreaterThanOrEqual(1)
  expect(count('sofa')).toBeGreaterThanOrEqual(2)

  // AC1: same world size; every world px of the lounge (furniture tiles plus the tile above,
  // where the machines rise) on screen equals the code-painted room.
  const scale = Number(await canvas.getAttribute('data-scale'))
  expect(Number.isInteger(scale) && scale >= 1).toBe(true)
  const size = await canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement
    return [c.width, c.height]
  })
  expect(size).toEqual([WORLD_WIDTH * scale, WORLD_HEIGHT * scale])
  const x0 = Math.min(...LOUNGE_FURNITURE.map((f) => f.x)) * TILE
  const x1 = Math.max(...LOUNGE_FURNITURE.map((f) => f.x + f.w)) * TILE
  const y0 = (Math.min(...LOUNGE_FURNITURE.map((f) => f.y)) - 1) * TILE
  const y1 = Math.max(...LOUNGE_FURNITURE.map((f) => f.y + f.h)) * TILE
  const shown = await canvas.evaluate(
    (el, r) => {
      const c = el as HTMLCanvasElement
      const ctx = c.getContext('2d')!
      const data = ctx.getImageData(
        r.x0 * r.s,
        r.y0 * r.s,
        (r.x1 - r.x0) * r.s,
        (r.y1 - r.y0) * r.s
      )
      const out: number[] = []
      for (let wy = 0; wy < r.y1 - r.y0; wy++) {
        for (let wx = 0; wx < r.x1 - r.x0; wx++) {
          const i = (wy * r.s * data.width + wx * r.s) * 4
          out.push(data.data[i], data.data[i + 1], data.data[i + 2])
        }
      }
      return out
    },
    { x0, x1, y0, y1, s: scale }
  )
  const room = paintRoom()
  const expected: number[] = []
  for (let wy = y0; wy < y1; wy++) {
    for (let wx = x0; wx < x1; wx++) {
      const i = (wy * WORLD_WIDTH + wx) * 4
      expected.push(room.data[i], room.data[i + 1], room.data[i + 2])
    }
  }
  expect(shown.length).toBe(expected.length)
  let mismatches = 0
  for (let i = 0; i < expected.length; i++) if (shown[i] !== expected[i]) mismatches++
  expect(mismatches).toBe(0)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-002-lounge.png') })
})

test('the layout probe is absent with the scene probe off', async () => {
  const window = await start({ PIXEL_OFFICE_SCENE_PROBE: '' })
  const canvas = window.getByTestId('office-canvas')
  expect(await canvas.evaluate((el) => 'pixelOfficeLayout' in el)).toBe(false)
})
