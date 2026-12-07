// office-renderer US-002 AC3/AC5: per-session palettes and code-drawn character sprites.
import { describe, expect, it } from 'vitest'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  IDLE_FRAMES,
  POSES,
  characterColours,
  characterRows,
  darken,
  renderCharacter,
  templateProblems
} from '../../src/renderer/engine/characters'
import { PALETTES, assignPalettes, fnv1a, paletteIndexFor } from '../../src/renderer/engine/palette'

describe('palette', () => {
  it('hashes with 32-bit FNV-1a', () => {
    // Reference values of FNV-1a 32.
    expect(fnv1a('')).toBe(0x811c9dc5)
    expect(fnv1a('a')).toBe(0xe40c292c)
    expect(fnv1a('foobar')).toBe(0xbf9cf968)
  })

  it('has a distinct shirt colour per table entry, and enough for 8 desks', () => {
    expect(PALETTES.length).toBeGreaterThanOrEqual(8)
    expect(new Set(PALETTES.map((p) => p.shirt)).size).toBe(PALETTES.length)
    for (const p of PALETTES) {
      for (const colour of [p.skin, p.hair, p.shirt, p.pants])
        expect(colour).toMatch(/^#[0-9a-f]{6}$/)
    }
  })

  it('is deterministic: the same session id always prefers the same entry', () => {
    const ids = ['8f2c1a7e-3b4d', 'session-2', 'a', '한글세션', '']
    for (const id of ids) {
      expect(paletteIndexFor(id)).toBe(paletteIndexFor(id))
      expect(paletteIndexFor(id)).toBeGreaterThanOrEqual(0)
      expect(paletteIndexFor(id)).toBeLessThan(PALETTES.length)
    }
    const first = assignPalettes(new Map(), ids)
    const again = assignPalettes(new Map(), ids)
    expect([...again]).toEqual([...first])
  })

  it('keeps an assigned palette across snapshots, also when others come and go', () => {
    let map = assignPalettes(new Map(), ['s1', 's2', 's3'])
    const s2 = map.get('s2')
    map = assignPalettes(map, ['s3', 's2', 'new-1', 's1'])
    expect(map.get('s2')).toBe(s2)
    map = assignPalettes(map, ['s2', 'new-2'])
    expect(map.get('s2')).toBe(s2)
    expect(map.has('s1')).toBe(false)
  })

  it('gives concurrent sessions distinct palettes (collisions move to the next free entry)', () => {
    // Find ids that hash to the same entry.
    const target = paletteIndexFor('x0')
    const colliding = ['x0']
    for (let i = 1; colliding.length < 4; i++) {
      if (paletteIndexFor(`x${i}`) === target) colliding.push(`x${i}`)
    }
    const map = assignPalettes(new Map(), colliding)
    expect(new Set(map.values()).size).toBe(colliding.length)
    expect(map.get('x0')).toBe(target)
    expect(map.get(colliding[1])).toBe((target + 1) % PALETTES.length)

    const many = Array.from({ length: PALETTES.length }, (_, i) => `session-${i}`)
    expect(new Set(assignPalettes(new Map(), many).values()).size).toBe(PALETTES.length)
  })

  it('shares colours only beyond the table size, never throws', () => {
    const many = Array.from({ length: PALETTES.length + 5 }, (_, i) => `s${i}`)
    const map = assignPalettes(new Map(), many)
    expect(map.size).toBe(many.length)
    for (const index of map.values()) expect(index).toBeLessThan(PALETTES.length)
  })
})

describe('character sprites', () => {
  it('has valid 16 × 24 templates for every pose', () => {
    expect(templateProblems()).toEqual([])
  })

  it('draws head, body and legs (AC5)', () => {
    for (const pose of POSES) {
      const rows = characterRows(pose, 0).join('')
      expect(rows).toMatch(/[hH]/) // hair / head
      expect(rows).toMatch(/[tT]/) // shirt / body
      expect(rows).toMatch(/[pP]/) // pants / legs
    }
    expect(characterRows('sitDown', 0).join('')).toMatch(/e/) // faces the viewer
    expect(characterRows('sitUp', 0).join('')).not.toMatch(/e/) // back to the viewer
  })

  it('has at least two different idle frames per pose', () => {
    expect(IDLE_FRAMES).toBeGreaterThanOrEqual(2)
    for (const pose of POSES) {
      const a = characterRows(pose, 0)
      const b = characterRows(pose, 1)
      expect(b).toHaveLength(CHARACTER_HEIGHT)
      for (const row of b) expect(row).toHaveLength(CHARACTER_WIDTH)
      expect(b).not.toEqual(a)
      expect(characterRows(pose, 2)).toEqual(a)
    }
  })

  it('renders a palette into RGBA with transparent surroundings', () => {
    const palette = PALETTES[1]
    const buffer = renderCharacter(palette, 'standDown', 0)
    expect([buffer.width, buffer.height]).toEqual([CHARACTER_WIDTH, CHARACTER_HEIGHT])
    expect(buffer.data[3]).toBe(0) // top-left transparent
    const colours = new Set<string>()
    let opaque = 0
    for (let i = 0; i < buffer.data.length; i += 4) {
      if (buffer.data[i + 3] === 0) continue
      opaque++
      const hex = [0, 1, 2].map((c) => buffer.data[i + c].toString(16).padStart(2, '0')).join('')
      colours.add(`#${hex}`)
    }
    expect(opaque).toBeGreaterThan(80)
    expect(colours.has(palette.shirt)).toBe(true)
    expect(colours.has(palette.hair)).toBe(true)
    expect(colours.has(palette.skin)).toBe(true)
    expect(colours.has(palette.pants)).toBe(true)
  })

  it('derives shades', () => {
    expect(darken('#ffffff', 0.5)).toBe('#808080')
    expect(darken('#000000')).toBe('#000000')
    const colours = characterColours(PALETTES[0])
    expect(colours.T).not.toBe(colours.t)
  })
})
