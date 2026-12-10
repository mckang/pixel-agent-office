// Test helper (office-life US-001): a tiny software 2D canvas for the world renderer in plain
// Node — putImageData, drawImage (3 / 5 / 9 arguments, nearest-neighbour scaling), source-over
// with globalAlpha, save / restore and one rectangular clip. Deterministic and per-pixel local,
// so a partial recompose can be compared pixel for pixel with a full one. Not a browser model.
import type { CanvasFactory } from '../../src/renderer/engine/render/world'

interface Clip {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** `ImageData` is a DOM global; the renderer builds its cached images with it. */
export function installImageData(): void {
  const g = globalThis as { ImageData?: unknown }
  if (g.ImageData) return
  g.ImageData = class {
    constructor(
      readonly data: Uint8ClampedArray,
      readonly width: number,
      readonly height: number
    ) {}
  }
}

export class FakeContext {
  readonly data: Uint8ClampedArray
  globalAlpha = 1
  imageSmoothingEnabled = true
  /** drawImage calls made on this context (upload accounting). */
  drawCalls: number[][] = []
  private clipRect: Clip | undefined
  private path: Clip | undefined
  private readonly stack: { alpha: number; clip: Clip | undefined }[] = []

  constructor(readonly canvas: FakeCanvas) {
    this.data = new Uint8ClampedArray(canvas.width * canvas.height * 4)
  }

  save(): void {
    this.stack.push({ alpha: this.globalAlpha, clip: this.clipRect })
  }

  restore(): void {
    const top = this.stack.pop()
    if (!top) return
    this.globalAlpha = top.alpha
    this.clipRect = top.clip
  }

  beginPath(): void {
    this.path = undefined
  }

  rect(x: number, y: number, w: number, h: number): void {
    if (this.path) throw new Error('fake canvas: one rect per path')
    this.path = { x0: x, y0: y, x1: x + w, y1: y + h }
  }

  clip(): void {
    const p = this.path ?? { x0: 0, y0: 0, x1: 0, y1: 0 }
    const c = this.clipRect
    this.clipRect = c
      ? {
          x0: Math.max(c.x0, p.x0),
          y0: Math.max(c.y0, p.y0),
          x1: Math.min(c.x1, p.x1),
          y1: Math.min(c.y1, p.y1)
        }
      : p
  }

  putImageData(
    image: { data: Uint8ClampedArray; width: number; height: number },
    dx: number,
    dy: number
  ): void {
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const tx = dx + x
        const ty = dy + y
        if (tx < 0 || ty < 0 || tx >= this.canvas.width || ty >= this.canvas.height) continue
        const s = (y * image.width + x) * 4
        const d = (ty * this.canvas.width + tx) * 4
        for (let k = 0; k < 4; k++) this.data[d + k] = image.data[s + k]
      }
    }
  }

  drawImage(source: FakeCanvas, ...args: number[]): void {
    this.drawCalls.push(args)
    const sw0 = source.width
    const sh0 = source.height
    const [sx, sy, sw, sh, dx, dy, dw, dh] =
      args.length === 2
        ? [0, 0, sw0, sh0, args[0], args[1], sw0, sh0]
        : args.length === 4
          ? [0, 0, sw0, sh0, ...args]
          : args.length === 8
            ? args
            : []
    if (dh === undefined)
      throw new Error(`fake canvas: drawImage with ${args.length + 1} arguments`)
    const src = source.context().data
    const width = this.canvas.width
    const height = this.canvas.height
    const clip = this.clipRect
    const x0 = Math.max(0, dx, clip ? clip.x0 : 0)
    const y0 = Math.max(0, dy, clip ? clip.y0 : 0)
    const x1 = Math.min(width, dx + dw, clip ? clip.x1 : width)
    const y1 = Math.min(height, dy + dh, clip ? clip.y1 : height)
    const alpha = this.globalAlpha
    for (let ty = y0; ty < y1; ty++) {
      const py = sy + Math.floor(((ty - dy) * sh) / dh)
      if (py < 0 || py >= sh0) continue
      for (let tx = x0; tx < x1; tx++) {
        const px = sx + Math.floor(((tx - dx) * sw) / dw)
        if (px < 0 || px >= sw0) continue
        const s = (py * sw0 + px) * 4
        const d = (ty * width + tx) * 4
        const a = (src[s + 3] / 255) * alpha
        if (a <= 0) continue
        if (a >= 1) {
          this.data[d] = src[s]
          this.data[d + 1] = src[s + 1]
          this.data[d + 2] = src[s + 2]
          this.data[d + 3] = 255
          continue
        }
        const da = this.data[d + 3] / 255
        const oa = a + da * (1 - a)
        for (let k = 0; k < 3; k++) {
          this.data[d + k] = Math.round(
            (src[s + k] * a + this.data[d + k] * da * (1 - a)) / Math.max(oa, 1e-9)
          )
        }
        this.data[d + 3] = Math.round(oa * 255)
      }
    }
  }
}

export class FakeCanvas {
  private ctx: FakeContext | undefined

  constructor(
    readonly width: number,
    readonly height: number
  ) {}

  context(): FakeContext {
    this.ctx ??= new FakeContext(this)
    return this.ctx
  }

  getContext(): FakeContext {
    return this.context()
  }
}

export const fakeCanvasFactory: CanvasFactory = (width, height) =>
  new FakeCanvas(width, height) as unknown as HTMLCanvasElement

/** A fake target canvas context of `width × height`, typed as the renderer expects. */
export function fakeTarget(
  width: number,
  height: number
): {
  canvas: FakeCanvas
  ctx: FakeContext
  target: CanvasRenderingContext2D
} {
  const canvas = new FakeCanvas(width, height)
  const ctx = canvas.context()
  return { canvas, ctx, target: ctx as unknown as CanvasRenderingContext2D }
}

/** Index of the first differing pixel of two equal-size contexts, or -1. */
export function firstDifference(a: FakeContext, b: FakeContext): number {
  if (a.data.length !== b.data.length) return 0
  for (let i = 0; i < a.data.length; i++) {
    if (a.data[i] !== b.data[i]) return Math.floor(i / 4)
  }
  return -1
}
