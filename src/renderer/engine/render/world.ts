// Canvas side of the world (ADR-003 §1): the static room is painted once into an offscreen
// canvas; each frame composes the world buffer (room + y-sorted characters and the props that
// overlap them) and blits it at an integer scale with nearest-neighbour sampling.
// glanceability US-001: the floor around a waiting session's cluster is tinted (under the
// characters) and each blocked character gets its pulsing `!` marker (over everything).
// glanceability US-005: the selected (or keyboard-focused) character gets a 1 px outline, drawn
// in its place in the draw order so props in front of it still cover it.
import { PALETTES, SELECTION } from '../palette'
import { POSE_OFFSET, renderCharacter, type CharacterAnim, type Pose } from '../characters'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../layout'
import {
  blit,
  createBuffer,
  outlineBuffer,
  paintFloorOnly,
  paintRoom,
  type PixelBuffer
} from '../room'
import { drawOrder } from '../scene'
import { MARKER_FRAMES, type Sprite } from '../sprites'
import { clusterTintRect, markerPosition, paintClusterTint } from '../cues'
import type { Character } from '../sim'
import { QUIET_ALPHA } from './overlay'

export type CanvasFactory = (width: number, height: number) => HTMLCanvasElement

const createCanvas: CanvasFactory = (width, height) => {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

/**
 * Offscreen buffers (room, sprites, the 480 × 272 frame) stay in software canvases
 * (`willReadFrequently`): composing ~90 small images there is cheap CPU work, and each draw then
 * costs one upload to the visible canvas instead of a GPU command per sprite (glanceability
 * US-001: idle CPU budget with 20 characters + the pulse).
 */
function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D canvas context unavailable')
  return ctx
}

function bufferToCanvas(pixels: PixelBuffer, factory: CanvasFactory): HTMLCanvasElement {
  const canvas = factory(pixels.width, pixels.height)
  context2d(canvas).putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0)
  return canvas
}

/** The static room as a 480 × 272 canvas, painted once. */
export function createRoomLayer(factory: CanvasFactory = createCanvas): HTMLCanvasElement {
  return bufferToCanvas(paintRoom(), factory)
}

const NO_KEYS: ReadonlySet<string> = new Set()

interface TintLayer {
  image: HTMLCanvasElement
  x: number
  y: number
}

export class WorldRenderer {
  private readonly room: HTMLCanvasElement
  /** Low-res back buffer: room + characters + foreground props. */
  private readonly frame: HTMLCanvasElement
  private readonly frameCtx: CanvasRenderingContext2D
  private readonly factory: CanvasFactory
  /** Pre-rendered character frames by palette + pose + animation + frame + mirror (design §7). */
  private readonly characterCache = new Map<string, HTMLCanvasElement>()
  /** Selection outlines of those frames, same keys, painted on first use. */
  private readonly outlineCache = new Map<string, HTMLCanvasElement>()
  private readonly spriteCache = new Map<Sprite, HTMLCanvasElement>()
  /** Floor tint per cluster, painted on first use. */
  private readonly tintCache = new Map<number, TintLayer | null>()
  private tintSources: { room: PixelBuffer; floor: PixelBuffer } | undefined

  constructor(factory: CanvasFactory = createCanvas) {
    this.factory = factory
    this.room = createRoomLayer(factory)
    this.frame = factory(WORLD_WIDTH, WORLD_HEIGHT)
    this.frameCtx = context2d(this.frame)
  }

  private characterImage(
    palette: number,
    pose: Pose,
    anim: CharacterAnim,
    frame: number,
    flip: boolean,
    outline = false
  ): HTMLCanvasElement {
    const index = ((palette % PALETTES.length) + PALETTES.length) % PALETTES.length
    const key = `${index}:${pose}:${anim}:${frame}:${flip ? 1 : 0}`
    const cache = outline ? this.outlineCache : this.characterCache
    let image = cache.get(key)
    if (!image) {
      const pixels = renderCharacter(PALETTES[index], pose, frame, anim, flip)
      image = bufferToCanvas(outline ? outlineBuffer(pixels, SELECTION) : pixels, this.factory)
      cache.set(key, image)
    }
    return image
  }

  private spriteImage(sprite: Sprite): HTMLCanvasElement {
    let image = this.spriteCache.get(sprite)
    if (!image) {
      const pixels = createBuffer(sprite.w, sprite.h)
      blit(pixels, sprite, 0, 0)
      image = bufferToCanvas(pixels, this.factory)
      this.spriteCache.set(sprite, image)
    }
    return image
  }

  private tint(cluster: number): TintLayer | null {
    let layer = this.tintCache.get(cluster)
    if (layer === undefined) {
      const rect = clusterTintRect(cluster)
      if (rect) {
        this.tintSources ??= { room: paintRoom(), floor: paintFloorOnly() }
        const pixels = paintClusterTint(this.tintSources.room, this.tintSources.floor, rect)
        layer = { image: bufferToCanvas(pixels, this.factory), x: rect.x, y: rect.y }
      } else {
        layer = null
      }
      this.tintCache.set(cluster, layer)
    }
    return layer
  }

  /**
   * Composes the world buffer and blits it to `target` (sized world × scale). `tinted`: clusters
   * of sessions waiting for an approval; `outlined`: keys of the characters drawn with the
   * selection outline.
   */
  draw(
    target: CanvasRenderingContext2D,
    characters: Iterable<Character> = [],
    tinted: Iterable<number> = [],
    outlined: ReadonlySet<string> = NO_KEYS
  ): void {
    const ctx = this.frameCtx
    ctx.drawImage(this.room, 0, 0)
    for (const cluster of tinted) {
      const layer = this.tint(cluster)
      if (layer) ctx.drawImage(layer.image, layer.x, layer.y)
    }
    const list = [...characters]
    if (list.length > 0) {
      for (const item of drawOrder(list)) {
        if (item.kind === 'character') {
          const { key, palette, pose, anim, frame, flip, x, y, attention } = item.character
          const offset = POSE_OFFSET[pose]
          if (outlined.has(key)) {
            const ring = this.characterImage(palette, pose, anim, frame, flip, true)
            ctx.drawImage(ring, x + offset.x - 1, y + offset.y - 1)
          }
          const image = this.characterImage(palette, pose, anim, frame, flip)
          // Quiet sessions (glanceability US-002) are drawn see-through over the room.
          ctx.globalAlpha = attention === 'quiet' ? QUIET_ALPHA : 1
          ctx.drawImage(image, x + offset.x, y + offset.y)
          ctx.globalAlpha = 1
        } else {
          ctx.drawImage(this.spriteImage(item.prop.sprite), item.prop.x, item.prop.y)
        }
      }
      // Markers last: never hidden behind a monitor, a chair or another character.
      for (const c of list) {
        if (c.attention !== 'waiting' || c.marker < 0) continue
        const at = markerPosition(c, c.marker)
        ctx.drawImage(this.spriteImage(MARKER_FRAMES[c.marker === 1 ? 1 : 0]), at.x, at.y)
      }
    }
    target.imageSmoothingEnabled = false
    target.drawImage(this.frame, 0, 0, target.canvas.width, target.canvas.height)
  }
}
