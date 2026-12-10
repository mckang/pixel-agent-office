// office-renderer US-001 AC2: the room is drawn in code (pixel maps + palette), deterministically.
import { describe, expect, it } from 'vitest'
import {
  DOOR,
  LOUNGE_COOLER,
  LOUNGE_COUNTER,
  LOUNGE_SOFA,
  TILE,
  WORLD_HEIGHT,
  WORLD_WIDTH
} from '../../src/renderer/engine/layout'
import {
  blit,
  createBuffer,
  hexToRgb,
  loungeSpriteAt,
  paintRoom,
  shade
} from '../../src/renderer/engine/room'
import * as sprites from '../../src/renderer/engine/sprites'

function pixel(data: Uint8ClampedArray, x: number, y: number): number[] {
  const i = (y * WORLD_WIDTH + x) * 4
  return Array.from(data.subarray(i, i + 4))
}

describe('sprites', () => {
  it('rejects ragged rows and unknown palette keys', () => {
    expect(() => sprites.sprite(['kk', 'k'])).toThrow(/width/)
    expect(() => sprites.sprite(['kZ'])).toThrow(/palette/)
  })

  it('defines every palette colour as #rrggbb', () => {
    for (const colour of Object.values(sprites.PALETTE)) expect(colour).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('exposes hand-drawn props of the expected sizes', () => {
    for (const s of [
      sprites.PC_FRONT_OFF,
      sprites.PC_FRONT_ON,
      sprites.PC_BACK,
      sprites.CHAIR_DOWN,
      sprites.CHAIR_UP
    ]) {
      expect([s.w, s.h]).toEqual([16, 16])
    }
    expect([sprites.PLANT.w, sprites.PLANT.h]).toEqual([16, 22])
    expect(sprites.PC_FRONT_ON.rows).not.toEqual(sprites.PC_FRONT_OFF.rows)
  })

  it('generates shelves and racks deterministically from a seed', () => {
    expect(sprites.bookshelf(64, 7).rows).toEqual(sprites.bookshelf(64, 7).rows)
    expect(sprites.bookshelf(64, 7).rows).not.toEqual(sprites.bookshelf(64, 8).rows)
    expect(sprites.rackCabinet(3).rows).toEqual(sprites.rackCabinet(3).rows)
    expect([sprites.rackCabinet(3).w, sprites.rackCabinet(3).h]).toEqual([16, 32])
  })
})

describe('paintRoom', () => {
  const room = paintRoom()

  it('fills the whole 480 × 272 buffer with opaque pixels', () => {
    expect([room.width, room.height]).toEqual([WORLD_WIDTH, WORLD_HEIGHT])
    expect(room.data.length).toBe(WORLD_WIDTH * WORLD_HEIGHT * 4)
    for (let i = 3; i < room.data.length; i += 4) {
      if (room.data[i] !== 255) throw new Error(`transparent pixel at ${(i - 3) / 4}`)
    }
  })

  it('is deterministic', () => {
    expect(Buffer.from(paintRoom().data).equals(Buffer.from(room.data))).toBe(true)
  })

  it('draws the doorway (dark outside) in the bottom wall', () => {
    const doorway = pixel(room.data, DOOR.x * TILE + 12, DOOR.y * TILE + 10)
    expect(doorway.slice(0, 3)).toEqual(hexToRgb(sprites.SURFACE.outside))
    const wallBeside = pixel(room.data, 10 * TILE, DOOR.y * TILE + 10)
    expect(wallBeside.slice(0, 3)).toEqual(hexToRgb(sprites.SURFACE.wall.cap))
  })
})

describe('pixel buffer helpers', () => {
  it('blits only non-transparent pixels and clips at the edges', () => {
    const buffer = createBuffer(2, 2)
    blit(buffer, sprites.sprite(['k.', '.k', 'kk']), 1, 0)
    expect(Array.from(buffer.data)).toEqual([
      0,
      0,
      0,
      0,
      ...hexToRgb(sprites.PALETTE.k),
      255,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0
    ])
  })

  it('shade scales the colour channels and keeps alpha', () => {
    const buffer = createBuffer(1, 1)
    buffer.data.set([200, 100, 50, 255])
    shade(buffer, 0, 0, 1, 1, 0.5)
    expect(Array.from(buffer.data)).toEqual([100, 50, 25, 255])
  })
})

describe('lounge corner (office-life US-002 AC1)', () => {
  const room = paintRoom()

  it('paints the coffee counter, water cooler and sofa on their tiles, standing on the floor', () => {
    for (const [item, image] of [
      [LOUNGE_COUNTER, sprites.COFFEE_COUNTER],
      [LOUNGE_COOLER, sprites.WATER_COOLER],
      [LOUNGE_SOFA, sprites.SOFA]
    ] as const) {
      expect(image.w).toBe(item.w * TILE)
      const at = loungeSpriteAt(item, image)
      expect(at.y + image.h).toBe((item.y + 1) * TILE)
      // Inside the room, above the bottom wall; never higher than one tile above its own.
      expect(at.y).toBeGreaterThanOrEqual((item.y - 1) * TILE)
      let opaque = 0
      for (let y = 0; y < image.h; y++) {
        for (let x = 0; x < image.w; x++) {
          const key = image.rows[y][x]
          if (key === '.') continue
          opaque++
          expect(pixel(room.data, at.x + x, at.y + y).slice(0, 3)).toEqual(
            hexToRgb(sprites.PALETTE[key])
          )
        }
      }
      expect(opaque).toBeGreaterThan(image.w * image.h * 0.5)
    }
  })

  it('SOFA_BACK is the backrest rows of SOFA only', () => {
    sprites.SOFA_BACK.rows.forEach((row, y) =>
      expect(row).toBe(y < sprites.SOFA_BACK_ROW ? '.'.repeat(row.length) : sprites.SOFA.rows[y])
    )
  })
})
