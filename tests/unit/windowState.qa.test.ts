// QA (glanceability US-007): window-state controller edges beyond the story's unit tests —
// compact toggled while no window exists, fullscreen toggled back before it ends, a rect the
// validator refuses, compact on/off across two windows.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createPrefsStore, type Prefs, type PrefsStore } from '../../src/main/prefs'
import {
  createWindowState,
  type DisplayInfo,
  type ManagedWindow,
  type Rect,
  type WindowStateTimers
} from '../../src/main/windowState'

const DISPLAY: DisplayInfo = {
  workArea: { x: 0, y: 25, width: 1440, height: 875 },
  scaleFactor: 1
}
const FRAME = 28
const MIN = { width: 496, height: 330 }

class Win implements ManagedWindow {
  bounds: Rect
  resizable = true
  fullScreen = false
  destroyed = false
  private moved: (() => void)[] = []
  private closed: (() => void)[] = []
  private leftFs: (() => void)[] = []
  constructor(b: Rect) {
    this.bounds = { ...b }
  }
  isDestroyed = (): boolean => this.destroyed
  getBounds = (): Rect => ({ ...this.bounds })
  setBounds = (b: Rect): void => {
    this.bounds = { ...b }
    for (const l of this.moved) l()
  }
  getContentBounds = (): Rect => ({
    x: this.bounds.x,
    y: this.bounds.y + FRAME,
    width: this.bounds.width,
    height: this.bounds.height - FRAME
  })
  setContentBounds = (c: Rect): void =>
    this.setBounds({ x: c.x, y: c.y - FRAME, width: c.width, height: c.height + FRAME })
  setMinimumSize = (): void => undefined
  setResizable = (r: boolean): void => {
    this.resizable = r
  }
  setAlwaysOnTop = (): void => undefined
  isFullScreen = (): boolean => this.fullScreen
  setFullScreen = (): void => undefined
  isMaximized = (): boolean => false
  unmaximize = (): void => undefined
  isMinimized = (): boolean => false
  onBoundsChanged = (l: () => void): void => {
    this.moved.push(l)
  }
  onClosed = (l: () => void): void => {
    this.closed.push(l)
  }
  onceLeftFullScreen = (l: () => void): void => {
    this.leftFs.push(l)
  }
  close(): void {
    this.destroyed = true
    for (const l of this.closed) l()
  }
  leaveFullScreen(): void {
    this.fullScreen = false
    for (const l of this.leftFs.splice(0)) l()
  }
}

const timers: WindowStateTimers = { setTimeout: () => 0, clearTimeout: () => undefined }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(initial: Partial<Prefs> = {}): {
  prefs: PrefsStore
  state: ReturnType<typeof createWindowState>
  warnings: string[]
} {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-window-qa-'))
  dirs.push(dir)
  const prefs = createPrefsStore({ dir })
  for (const [k, v] of Object.entries(initial)) prefs.set(k as keyof Prefs, v as never)
  const warnings: string[] = []
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (m: string) => {
      warnings.push(m)
    },
    error: () => undefined
  }
  const state = createWindowState({ prefs, timers, logger, displayFor: () => DISPLAY })
  return { prefs, state, warnings }
}

describe('QA US-007 window state edges', () => {
  // QA-US007-m1: compact turned on (tray) while the window is destroyed (renderer-initiated
  // close) → the re-created window enters compact; leaving compact must restore the previous
  // bounds (fixed in US-008: the last saved rect is remembered as normalBounds).
  it('compact toggled while no window exists: leaving restores the previous bounds', () => {
    const { prefs, state } = setup()
    const normal = { x: 100, y: 100, width: 1000, height: 708 }
    const first = new Win(normal)
    state.attach(first, MIN)
    first.setBounds(normal)
    state.flush()
    first.close()
    prefs.set('compact', true) // tray click with no window
    const second = new Win(state.initialBounds() ?? normal)
    state.attach(second, MIN)
    expect(second.resizable).toBe(false)
    prefs.set('compact', false)
    expect(second.bounds).toEqual(normal)
  })

  it('compact on in fullscreen, then off before fullscreen ends: nothing applied', () => {
    const { prefs, state } = setup()
    const win = new Win({ x: 0, y: 25, width: 1440, height: 875 })
    win.fullScreen = true
    state.attach(win, MIN)
    prefs.set('compact', true)
    prefs.set('compact', false)
    win.leaveFullScreen()
    expect(state.isCompact()).toBe(false)
    expect(win.resizable).toBe(true)
    expect(prefs.get().normalBounds).toBeUndefined()
  })

  it('a window rect the validator refuses is not saved and does not throw', () => {
    const { prefs, state, warnings } = setup()
    const win = new Win({ x: 100, y: 100, width: 1000, height: 708 })
    state.attach(win, MIN)
    win.bounds = { x: 100.5, y: 100, width: 1000, height: 708 } // non-integer
    expect(() => state.flush()).not.toThrow()
    win.setBounds({ x: 200_000, y: 0, width: 1000, height: 708 })
    expect(() => state.flush()).not.toThrow()
    expect(prefs.get().bounds).toBeUndefined()
    // Refused before the store (validBounds), so silently skipped: the last good rect stays.
    expect(warnings).toEqual([])
  })

  it('moving the compact window, then leaving compact: the exact pre-compact rect', () => {
    const { prefs, state } = setup()
    const normal = { x: 300, y: 120, width: 1000, height: 708 }
    const win = new Win(normal)
    state.attach(win, MIN)
    prefs.set('compact', true)
    expect(prefs.get().normalBounds).toEqual(normal)
    win.setBounds({ ...win.bounds, x: 10, y: 400 })
    state.flush()
    expect(prefs.get().bounds).toMatchObject({ x: 10, y: 400 })
    prefs.set('compact', false)
    expect(win.bounds).toEqual(normal)
    expect(prefs.get().normalBounds).toBeUndefined()
  })
})
