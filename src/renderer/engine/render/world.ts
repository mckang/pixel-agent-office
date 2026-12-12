// Canvas side of the world (ADR-003 §1): the static room is painted once into an offscreen
// canvas; each frame composes the world buffer (room + y-sorted characters and the props that
// overlap them) and blits it at an integer scale with nearest-neighbour sampling.
// glanceability US-001: the floor around a waiting session's cluster is tinted (under the
// characters) and each blocked character gets its pulsing `!` marker (over everything).
// glanceability US-005: the selected (or keyboard-focused) character gets a 1 px outline, drawn
// in its place in the draw order so props in front of it still cover it.
// office-life US-001: partial redraws. Each draw lists every image it composes (`DrawItem`s with
// world-px boxes, render/damage.ts); only the rects where items changed are recomposed (clipped,
// same compose order) and uploaded to the visible canvas, with a full redraw as the fallback and
// at least every 2 s while anything animates.
// office-life US-005: day/night lighting. The room layer is replaced by its lit copy (multiply
// tint + lamp / window light pools, engine/lighting.ts), and characters and props are drawn from
// tinted copies of their cached images, one set per lighting level. The attention cues — the
// waiting cluster's floor tint, the selection outline and the `!` markers — are drawn from the
// untinted images, so they keep their day colours at night (the overlay canvas is separate).
// office-life US-006: a PC that is on gets a soft glow on its table (under the monitors and the
// characters; stronger the darker it is), and typing sparks are drawn right after their
// character. Both are light: drawn untinted. Both are damage items like everything else.
// tenx-board US-001: the whiteboard with its phase chips (item `board`, lit like the wall) is
// drawn first, over the blank board of the room and under everything else; its sprite only
// changes with the row kinds, so an idle board is never redrawn.
// tenx-board US-004: a subagent with a 10x role gets its tag pill (item `r<key>`, roles.ts) right
// after its character (and its sparks), same sort key, so whatever is in front of the character
// covers the tag too; untinted (identity), dimmed with a quiet character; the markers stay last.
// Where the tag goes is decided for the whole frame first (roles.ts placeTags): in crowded spots
// a tag moves (or is left out) rather than cover a raised arm, a marker or another tag.
import { PALETTES, SELECTION } from '../palette'
import { POSE_OFFSET, renderCharacter, type CharacterAnim, type Pose } from '../characters'
import { WHITEBOARD_RECT, WORLD_HEIGHT, WORLD_WIDTH, type Rect } from '../layout'
import {
  blit,
  createBuffer,
  outlineBuffer,
  paintFloorOnly,
  paintRoom,
  type PixelBuffer
} from '../room'
import { drawOrder } from '../scene'
import { MARKER_FRAMES, SPARK_FRAMES, type Sprite } from '../sprites'
import { clusterTintRect, markerPosition, paintClusterTint } from '../cues'
import type { Character } from '../sim'
import { ROLE_TAGS, roleTagSprite } from '../roles'
import { shownTagSpots } from '../roleTagGuard'
import { QUIET_ALPHA } from './overlay'
import {
  DAY_LIGHTING,
  GLOW_LIGHT,
  glowAlpha,
  litRoom,
  monitorGlowPool,
  multiplied,
  poolImage,
  type Lighting
} from '../lighting'
import type { DrawnParticle } from '../particles'
import {
  SafetyNet,
  diffItems,
  intersects,
  planDamage,
  type DamagePlan,
  type DrawItem
} from './damage'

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
const NO_PARTICLES: readonly DrawnParticle[] = []

type Item = DrawItem<HTMLCanvasElement>

/** What the renderer's draws redrew (office-life US-001 AC1: redrawn area / frame area). */
export interface DrawStats {
  draws: number
  /** Draws that recomposed and uploaded the whole frame. */
  fullDraws: number
  /** Sum of every draw's redrawn ratio (mean = ratioSum / draws). */
  ratioSum: number
  /** The most recent draw: full or not, rects redrawn, redrawn px / frame px (0 = nothing). */
  last: { full: boolean; rects: number; redrawnRatio: number } | undefined
}

/** Effects in the last draw (office-life US-006; E2E scene summary). */
export interface EffectCounts {
  /** Typing sparks drawn. */
  particles: number
  /** Monitor glows drawn. */
  glows: number
}

/** A role tag drawn in the last draw (tenx-board US-004; E2E scene summary). */
export interface DrawnTag extends Rect {
  /** Tag text (`SDE`, `QA`, …). */
  text: string
}

export interface WorldRendererOptions {
  /** Clock for the safety net (ms); `performance.now` by default. */
  now?: () => number
}

interface TintLayer {
  image: HTMLCanvasElement
  x: number
  y: number
}

export class WorldRenderer {
  private readonly roomPixels: PixelBuffer
  private readonly room: HTMLCanvasElement
  /** The room under the current lighting (`room` itself by day). */
  private litRoomLayer: HTMLCanvasElement
  private light: Lighting = DAY_LIGHTING
  /** Tinted character frames / sprites for the current lighting (cleared when it changes). */
  private readonly litCharacterCache = new Map<string, HTMLCanvasElement>()
  private readonly litSpriteCache = new Map<Sprite, HTMLCanvasElement>()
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
  /** Monitor glow per seat (`cluster:seat`), painted on first use; never tinted. */
  private readonly glowCache = new Map<string, TintLayer | null>()
  private effects: EffectCounts = { particles: 0, glows: 0 }
  /** Role tags of the last draw by character key (US-004). */
  private tags: ReadonlyMap<string, DrawnTag> = new Map()
  private tintSources: { room: PixelBuffer; floor: PixelBuffer } | undefined
  private readonly now: () => number
  /** The items of the last draw, by id (damage diff). */
  private items: ReadonlyMap<string, Item> = new Map()
  /** Explicit damage for the next draw (`addDamage`). */
  private pending: Rect[] = []
  private forceFull = true
  private readonly safetyNet = new SafetyNet()
  private target: CanvasRenderingContext2D | undefined
  private targetWidth = 0
  private targetHeight = 0
  private readonly stats: DrawStats = { draws: 0, fullDraws: 0, ratioSum: 0, last: undefined }

  constructor(factory: CanvasFactory = createCanvas, options: WorldRendererOptions = {}) {
    this.factory = factory
    this.now = options.now ?? (() => performance.now())
    this.roomPixels = paintRoom()
    this.room = bufferToCanvas(this.roomPixels, factory)
    this.litRoomLayer = this.room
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
    // The selection outline is a cue: never tinted.
    const lit = !outline && this.light.level > 0
    const cache = outline ? this.outlineCache : lit ? this.litCharacterCache : this.characterCache
    let image = cache.get(key)
    if (!image) {
      const pixels = renderCharacter(PALETTES[index], pose, frame, anim, flip)
      const shown = outline
        ? outlineBuffer(pixels, SELECTION)
        : lit
          ? multiplied(pixels, this.light.tint)
          : pixels
      image = bufferToCanvas(shown, this.factory)
      cache.set(key, image)
    }
    return image
  }

  /** `sprite` as an image; `lit`: under the current lighting (props), else as is (markers). */
  private spriteImage(sprite: Sprite, lit = true): HTMLCanvasElement {
    const tinted = lit && this.light.level > 0
    const cache = tinted ? this.litSpriteCache : this.spriteCache
    let image = cache.get(sprite)
    if (!image) {
      const pixels = createBuffer(sprite.w, sprite.h)
      blit(pixels, sprite, 0, 0)
      image = bufferToCanvas(tinted ? multiplied(pixels, this.light.tint) : pixels, this.factory)
      cache.set(sprite, image)
    }
    return image
  }

  /**
   * Sets the day/night lighting (office-life US-005). A change of what is drawn (`key`) rebuilds
   * the lit room, drops the tinted images and redraws the whole frame on the next draw; true
   * then.
   */
  setLighting(light: Lighting): boolean {
    const changed = light.key !== this.light.key
    this.light = light
    if (!changed) return false
    this.litCharacterCache.clear()
    this.litSpriteCache.clear()
    this.litRoomLayer =
      light.level === 0 ? this.room : bufferToCanvas(litRoom(this.roomPixels, light), this.factory)
    this.forceFull = true
    return true
  }

  /** The lighting set last (`DAY_LIGHTING` until `setLighting`). */
  lighting(): Lighting {
    return this.light
  }

  private tint(cluster: number): TintLayer | null {
    let layer = this.tintCache.get(cluster)
    if (layer === undefined) {
      const rect = clusterTintRect(cluster)
      if (rect) {
        this.tintSources ??= { room: this.roomPixels, floor: paintFloorOnly() }
        const pixels = paintClusterTint(this.tintSources.room, this.tintSources.floor, rect)
        layer = { image: bufferToCanvas(pixels, this.factory), x: rect.x, y: rect.y }
      } else {
        layer = null
      }
      this.tintCache.set(cluster, layer)
    }
    return layer
  }

  private glow(cluster: number, seat: number): TintLayer | null {
    const key = `${cluster}:${seat}`
    let layer = this.glowCache.get(key)
    if (layer === undefined) {
      const pool = monitorGlowPool(cluster, seat)
      layer =
        pool && pool.w > 0 && pool.h > 0
          ? {
              image: bufferToCanvas(poolImage(pool, GLOW_LIGHT), this.factory),
              x: pool.x,
              y: pool.y
            }
          : null
      this.glowCache.set(key, layer)
    }
    return layer
  }

  /** Typing sparks and monitor glows of the last draw (US-006). */
  effectCounts(): EffectCounts {
    return { ...this.effects }
  }

  /** Role tags drawn in the last draw, by character key (tenx-board US-004). */
  drawnTags(): ReadonlyMap<string, DrawnTag> {
    return this.tags
  }

  /** Redraw the whole frame on the next draw (e.g. the visible canvas was resized or cleared). */
  fullRedraw(): void {
    this.forceFull = true
  }

  /**
   * Redraw `rect` (world px) on the next draw, for changes the drawn items don't show (none
   * today; later ambient layers register theirs here).
   */
  addDamage(rect: Rect): void {
    this.pending.push({ ...rect })
  }

  /** What the draws so far redrew (perf probe, US-001 AC1/AC5). */
  drawStats(): DrawStats {
    return { ...this.stats, last: this.stats.last && { ...this.stats.last } }
  }

  /** Every image of this frame in compose order; `cues` is where the markers start. */
  private collect(
    characters: Iterable<Character>,
    tinted: Iterable<number>,
    outlined: ReadonlySet<string>,
    particles: readonly DrawnParticle[],
    board: Sprite | undefined
  ): { items: Item[]; cues: number } {
    const items: Item[] = []
    const add = (
      id: string,
      image: HTMLCanvasElement,
      x: number,
      y: number,
      alpha = 1,
      z = 0
    ): void => {
      items.push({ id, image, x, y, w: image.width, h: image.height, alpha, z })
    }
    if (board) add('board', this.spriteImage(board), WHITEBOARD_RECT.x, WHITEBOARD_RECT.y)
    for (const cluster of tinted) {
      const layer = this.tint(cluster)
      if (layer) add(`t${cluster}`, layer.image, layer.x, layer.y)
    }
    const list = [...characters]
    // Monitor glow (US-006): on the table, under the monitors and everyone; a state indicator,
    // so not gated by ambient life / Reduce motion. Its strength follows the lighting level.
    const glowing = new Set<string>()
    const alpha = glowAlpha(this.light)
    for (const c of list) {
      if (!c.screenOn || c.seat.kind !== 'seat') continue
      const id = `g${c.cluster}:${c.seat.index}`
      if (glowing.has(id)) continue
      const layer = this.glow(c.cluster, c.seat.index)
      if (!layer) continue
      glowing.add(id)
      add(id, layer.image, layer.x, layer.y, alpha)
    }
    const sparks = new Map<string, DrawnParticle[]>()
    for (const p of particles) {
      const own = sparks.get(p.owner)
      if (own) own.push(p)
      else sparks.set(p.owner, [p])
    }
    let sparkCount = 0
    const tags = new Map<string, DrawnTag>()
    let cues = items.length
    if (list.length > 0) {
      // Guarded (TX-SRE-3): a throw turns the tags off for the run; the frame draws on.
      const tagSpots = shownTagSpots(list)
      for (const item of drawOrder(list)) {
        if (item.kind === 'character') {
          const { key, palette, pose, anim, frame, flip, x, y, attention, sortY } = item.character
          const offset = POSE_OFFSET[pose]
          if (outlined.has(key)) {
            const ring = this.characterImage(palette, pose, anim, frame, flip, true)
            add(`o${key}`, ring, x + offset.x - 1, y + offset.y - 1, 1, sortY)
          }
          const image = this.characterImage(palette, pose, anim, frame, flip)
          // Quiet sessions (glanceability US-002) are drawn see-through over the room.
          const quiet = attention === 'quiet' ? QUIET_ALPHA : 1
          add(`c${key}`, image, x + offset.x, y + offset.y, quiet, sortY)
          // Typing sparks right after their character (US-006): over its torso / above its
          // head, under whatever is in front of it. Light: untinted.
          for (const p of sparks.get(key) ?? NO_PARTICLES) {
            add(`f${p.id}`, this.spriteImage(SPARK_FRAMES[p.stage], false), p.x, p.y, 1, sortY)
            sparkCount++
          }
          const role = item.character.role
          const box = role && tagSpots.get(key)
          if (role && box) {
            add(`r${key}`, this.spriteImage(roleTagSprite(role), false), box.x, box.y, quiet, sortY)
            tags.set(key, { ...box, text: ROLE_TAGS[role] })
          }
        } else {
          const { sprite, x, y, sortY } = item.prop
          add(`p${x},${y},${sortY}`, this.spriteImage(sprite), x, y, 1, sortY)
        }
      }
      cues = items.length
      // Markers last: never hidden behind a monitor, a chair or another character.
      for (const c of list) {
        if (c.attention !== 'waiting' || c.marker < 0) continue
        const at = markerPosition(c, c.marker)
        add(`m${c.key}`, this.spriteImage(MARKER_FRAMES[c.marker === 1 ? 1 : 0], false), at.x, at.y)
      }
    }
    this.effects = { particles: sparkCount, glows: glowing.size }
    this.tags = tags
    return { items, cues }
  }

  /** Composes `items` into the frame, inside `clip` (world px) or everywhere. */
  private compose(items: readonly Item[], cues: number, clip?: Rect): void {
    const ctx = this.frameCtx
    if (clip) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(clip.x, clip.y, clip.w, clip.h)
      ctx.clip()
      const room = this.litRoomLayer
      ctx.drawImage(room, clip.x, clip.y, clip.w, clip.h, clip.x, clip.y, clip.w, clip.h)
    } else {
      ctx.drawImage(this.litRoomLayer, 0, 0)
    }
    const paint = (from: number, to: number): void => {
      for (let i = from; i < to; i++) {
        const item = items[i]
        if (clip && !intersects(item, clip)) continue
        ctx.globalAlpha = item.alpha
        ctx.drawImage(item.image, item.x, item.y)
      }
      ctx.globalAlpha = 1
    }
    // Room tints, characters and props. Lighting (office-life US-005, ADR-005 §5) is already in
    // their images: the lit room layer and the tinted character / prop images; the waiting
    // cluster tints and selection outlines among them are untinted, and so are the monitor
    // glows and typing sparks (light, US-006).
    paint(0, cues)
    // Attention markers: untinted, over everything.
    paint(cues, items.length)
    if (clip) ctx.restore()
  }

  /**
   * Composes the world buffer and blits it to `target` (sized world × scale). `tinted`: clusters
   * of sessions waiting for an approval; `outlined`: keys of the characters drawn with the
   * selection outline; `particles`: the typing sparks (US-006); `board`: the whiteboard sprite with
   * its phase chips (tenx-board), none → the room's blank board. Only the rects whose items
   * changed since the last draw are recomposed and uploaded (office-life US-001); the whole frame
   * on the first draw, after `fullRedraw()`, on a target size change, when the damage is too
   * large and at least every `SAFETY_NET_MS`.
   */
  draw(
    target: CanvasRenderingContext2D,
    characters: Iterable<Character> = [],
    tinted: Iterable<number> = [],
    outlined: ReadonlySet<string> = NO_KEYS,
    particles: readonly DrawnParticle[] = NO_PARTICLES,
    board?: Sprite
  ): void {
    const now = this.now()
    const { items, cues } = this.collect(characters, tinted, outlined, particles, board)
    const damage = this.pending
    this.pending = []
    this.items = diffItems(this.items, items, damage)

    const { width, height } = target.canvas
    const resized =
      target !== this.target || width !== this.targetWidth || height !== this.targetHeight
    this.target = target
    this.targetWidth = width
    this.targetHeight = height

    let plan: DamagePlan = { full: true, rects: [], ratio: 1 }
    if (!this.forceFull && !resized && !this.safetyNet.due(now)) {
      plan = planDamage(damage, WORLD_WIDTH, WORLD_HEIGHT)
    }
    this.forceFull = false
    target.imageSmoothingEnabled = false
    if (plan.full) {
      this.safetyNet.reset(now)
      this.compose(items, cues)
      target.drawImage(this.frame, 0, 0, width, height)
    } else if (plan.rects.length > 0) {
      for (const rect of plan.rects) this.compose(items, cues, rect)
      const scale = width / WORLD_WIDTH
      if (Number.isInteger(scale) && scale >= 1 && height === WORLD_HEIGHT * scale) {
        for (const { x, y, w, h } of plan.rects) {
          target.drawImage(this.frame, x, y, w, h, x * scale, y * scale, w * scale, h * scale)
        }
      } else {
        // Not an exact integer scale (never from fitViewport): upload the whole frame.
        target.drawImage(this.frame, 0, 0, width, height)
      }
    }
    this.stats.draws++
    if (plan.full) this.stats.fullDraws++
    this.stats.ratioSum += plan.ratio
    this.stats.last = { full: plan.full, rects: plan.rects.length, redrawnRatio: plan.ratio }
  }
}
