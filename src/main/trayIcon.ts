// Menu bar icons drawn in code (glanceability US-003, ADR-004 §3): a 16 × 16 pixel-art office
// worker at a desk, plus an `!` in the attention variant. Black + alpha only, so macOS can use
// them as template images (tinted for light / dark menu bars). Electron-free: produces PNG bytes
// that `nativeImage` decodes (@1x = 16 px, @2x = 32 px, nearest-neighbour).
import { deflateSync } from 'node:zlib'

export type TrayIconVariant = 'normal' | 'attention'

/** Logical icon size in points (the @1x bitmap). */
export const TRAY_ICON_SIZE = 16

// '#' = opaque. The face has two transparent eyes.
const WORKER = [
  '................',
  '...####.........',
  '..######........',
  '..#.##.#........',
  '..######........',
  '...####.........',
  '.########.......',
  '##########......',
  '##########......',
  '##########......',
  '................',
  '################',
  '.##..........##.',
  '.##..........##.',
  '.##..........##.',
  '................'
]

/** The `!` of the attention variant, right of the worker's head. */
const BANG: ReadonlyArray<readonly [number, number]> = [1, 2, 3, 4, 5, 6, 8].flatMap((row) => [
  [12, row] as const,
  [13, row] as const
])

/** The 16 × 16 mask of `variant`, one string per row ('#' opaque, '.' transparent). */
export function iconMask(variant: TrayIconVariant): string[] {
  const rows = WORKER.map((row) => row.split(''))
  if (variant === 'attention') for (const [x, y] of BANG) rows[y]![x] = '#'
  return rows.map((row) => row.join(''))
}

/** RGBA bytes (black, alpha 0 or 255) of `variant` at `scale` × 16 px per side. */
export function iconRgba(variant: TrayIconVariant, scale: number): Buffer {
  const mask = iconMask(variant)
  const size = TRAY_ICON_SIZE * scale
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    const row = mask[Math.floor(y / scale)]!
    for (let x = 0; x < size; x++) {
      if (row[Math.floor(x / scale)] === '#') out[(y * size + x) * 4 + 3] = 255
    }
  }
  return out
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A minimal 8-bit RGBA PNG (no filtering) of `rgba` (width × height × 4 bytes). */
export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  if (rgba.length !== width * height * 4) throw new RangeError('rgba size mismatch')
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // colour type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    // Filter byte 0 (none) then the row.
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** PNG bytes of `variant` at `scale` (1 → 16 px, 2 → 32 px). */
export function iconPng(variant: TrayIconVariant, scale: 1 | 2): Buffer {
  const size = TRAY_ICON_SIZE * scale
  return encodePng(size, size, iconRgba(variant, scale))
}
