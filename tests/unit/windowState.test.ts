// glanceability US-007: window geometry (clamp, compact size / scale / anchor, restore), the
// window-state controller (always on top, compact enter / leave, debounced bounds save), the app
// menu template and the compact detail panel side.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appMenuTemplate, COMPACT_ACCELERATOR, MENU_IDS } from '../../src/main/appMenu'
import { createPrefsStore, type Prefs, type PrefsStore } from '../../src/main/prefs'
import {
  anchorTopRight,
  chooseCompactScale,
  clampToWorkArea,
  compactContentSize,
  createWindowState,
  DEFAULT_WINDOW_SIZE,
  frameOf,
  restoredBounds,
  STATUS_BAR_HEIGHT,
  WORLD_SIZE,
  type DisplayInfo,
  type ManagedWindow,
  type Rect,
  type WindowStateTimers
} from '../../src/main/windowState'
import { MIN_CONTENT_SIZE } from '../../src/main/windowSize'
import { fitViewport } from '../../src/renderer/engine/viewport'
import { createPanelSideStore, panelSideFor } from '../../src/renderer/ui/panelSide'

const MAIN: DisplayInfo = { workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2 }
/** A second display to the left of the main one (negative coordinates). */
const LEFT: DisplayInfo = {
  workArea: { x: -1920, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1
}

describe('clampToWorkArea', () => {
  it('leaves a window that is fully visible alone', () => {
    const b = { x: 100, y: 100, width: 800, height: 600 }
    expect(clampToWorkArea(b, MAIN.workArea)).toEqual(b)
  })

  it('pulls a window back from off the right / bottom edge', () => {
    expect(clampToWorkArea({ x: 1300, y: 800, width: 800, height: 600 }, MAIN.workArea)).toEqual({
      x: 640,
      y: 300,
      width: 800,
      height: 600
    })
  })

  it('negative coordinates: kept on a display left of the main one, pulled in otherwise', () => {
    const onLeft = { x: -1500, y: 100, width: 800, height: 600 }
    expect(clampToWorkArea(onLeft, LEFT.workArea)).toEqual(onLeft)
    expect(clampToWorkArea({ x: -50, y: -30, width: 800, height: 600 }, MAIN.workArea)).toEqual({
      x: 0,
      y: 25,
      width: 800,
      height: 600
    })
  })

  it('display removed: a rect on the old display lands inside the remaining one', () => {
    // Saved on the left display; only MAIN is left, so getDisplayMatching returns it.
    const saved = { x: -1500, y: 100, width: 800, height: 600 }
    const placed = clampToWorkArea(saved, MAIN.workArea)
    expect(placed).toEqual({ x: 0, y: 100, width: 800, height: 600 })
    const wa = MAIN.workArea
    expect(placed.x + placed.width).toBeLessThanOrEqual(wa.x + wa.width)
    expect(placed.y + placed.height).toBeLessThanOrEqual(wa.y + wa.height)
  })

  it('oversized: shrunk to the work area and placed at its origin', () => {
    expect(clampToWorkArea({ x: -10, y: 0, width: 5000, height: 3000 }, MAIN.workArea)).toEqual(
      MAIN.workArea
    )
  })

  it('rounds fractions and survives nonsense numbers', () => {
    expect(
      clampToWorkArea({ x: 10.4, y: 30.6, width: 500.5, height: 300.2 }, MAIN.workArea)
    ).toEqual({ x: 10, y: 31, width: 501, height: 300 })
    const odd = clampToWorkArea(
      { x: Number.NaN, y: Infinity, width: Number.NaN, height: -5 },
      MAIN.workArea
    )
    expect(odd).toEqual({ x: 0, y: 25, width: 1, height: 1 })
    // A degenerate work area leaves the size alone.
    expect(
      clampToWorkArea({ x: 5, y: 6, width: 700, height: 500 }, { x: 0, y: 0, width: 0, height: 0 })
    ).toEqual({ x: 5, y: 6, width: 700, height: 500 })
  })
})

describe('compact size', () => {
  it('is the world at scale 1 / 2 plus the status bar at DPR 1 and 2', () => {
    for (const dpr of [1, 2]) {
      expect(compactContentSize(1, dpr)).toEqual({
        width: WORLD_SIZE.width,
        height: WORLD_SIZE.height + STATUS_BAR_HEIGHT
      })
      expect(compactContentSize(2, dpr)).toEqual({
        width: WORLD_SIZE.width * 2,
        height: WORLD_SIZE.height * 2 + STATUS_BAR_HEIGHT
      })
    }
  })

  it('scale is limited to 1–2', () => {
    expect(compactContentSize(0)).toEqual(compactContentSize(1))
    expect(compactContentSize(7)).toEqual(compactContentSize(2))
    expect(compactContentSize(Number.NaN)).toEqual(compactContentSize(1))
  })

  it('the office area is filled exactly by the renderer at that scale (no letterbox)', () => {
    for (const dpr of [1, 1.25, 1.5, 2, 3]) {
      for (const scale of [1, 2]) {
        const size = compactContentSize(scale, dpr)
        const fit = fitViewport(size.width, size.height - STATUS_BAR_HEIGHT, dpr)
        expect(fit.scale, `dpr ${dpr} scale ${scale}`).toBeGreaterThanOrEqual(
          Math.ceil(scale * dpr - 1e-9)
        )
        // Less than one CSS px of slack on either axis.
        expect(size.width - fit.cssWidth).toBeLessThan(1)
        expect(size.height - STATUS_BAR_HEIGHT - fit.cssHeight).toBeLessThan(1)
        // Never smaller than the world at CSS scale 1 (readable at DPR 1.5 too).
        expect(size.width).toBeGreaterThanOrEqual(WORLD_SIZE.width * scale)
      }
    }
  })

  it('chooses 2 only when it fits the current content and the screen; never grows the window', () => {
    const frame = { width: 0, height: 28 }
    expect(chooseCompactScale({ width: 1100, height: 692 }, frame, MAIN)).toBe(2)
    expect(chooseCompactScale({ width: 959, height: 692 }, frame, MAIN)).toBe(1)
    expect(chooseCompactScale({ width: 1100, height: 573 }, frame, MAIN)).toBe(1)
    // A small screen: scale 2 (960 × 574 + frame) does not fit its 900 px-wide work area.
    const small: DisplayInfo = { workArea: { x: 0, y: 0, width: 900, height: 700 }, scaleFactor: 1 }
    expect(chooseCompactScale({ width: 2000, height: 2000 }, frame, small)).toBe(1)
  })

  it('anchors at the top-right corner', () => {
    expect(
      anchorTopRight({ x: 100, y: 50, width: 1100, height: 720 }, { width: 480, height: 302 })
    ).toEqual({ x: 720, y: 50, width: 480, height: 302 })
  })

  it('frameOf: outer minus content, never negative', () => {
    expect(
      frameOf({ x: 0, y: 0, width: 1100, height: 748 }, { x: 0, y: 28, width: 1100, height: 720 })
    ).toEqual({ width: 0, height: 28 })
    expect(
      frameOf({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 20, height: 20 })
    ).toEqual({ width: 0, height: 0 })
  })
})

describe('restoredBounds', () => {
  it('nothing saved → undefined (default placement)', () => {
    expect(restoredBounds({}, () => MAIN)).toBeUndefined()
  })

  it('a saved rect is clamped to the display it matches', () => {
    const seen: Rect[] = []
    const out = restoredBounds({ bounds: { x: 3000, y: 2000, width: 800, height: 600 } }, (r) => {
      seen.push(r)
      return MAIN
    })
    expect(seen).toEqual([{ x: 3000, y: 2000, width: 800, height: 600 }])
    expect(out).toEqual({ x: 640, y: 300, width: 800, height: 600 })
  })

  it('an invalid saved rect is ignored', () => {
    expect(
      restoredBounds({ bounds: { x: 1, y: 2, width: 0, height: 5 } as Rect }, () => MAIN)
    ).toBeUndefined()
  })
})

/** A BrowserWindow stand-in with a 28 px title bar and the min-size / resizable rules. */
class FakeWindow implements ManagedWindow {
  bounds: Rect
  readonly frame = 28
  minimum = { width: 0, height: 0 }
  resizable = true
  alwaysOnTop: [boolean, string] | undefined
  fullScreen = false
  maximized = false
  minimized = false
  destroyed = false
  calls: string[] = []
  private boundsListeners: (() => void)[] = []
  private closedListeners: (() => void)[] = []
  private leaveFullScreen: (() => void)[] = []

  constructor(bounds: Rect) {
    this.bounds = { ...bounds }
  }
  isDestroyed = (): boolean => this.destroyed
  getBounds = (): Rect => ({ ...this.bounds })
  setBounds = (b: Rect): void => {
    this.calls.push('setBounds')
    this.bounds = { ...b }
    this.emitBounds()
  }
  getContentBounds = (): Rect => ({
    x: this.bounds.x,
    y: this.bounds.y + this.frame,
    width: this.bounds.width,
    height: this.bounds.height - this.frame
  })
  setContentBounds = (c: Rect): void => {
    this.calls.push('setContentBounds')
    this.bounds = { x: c.x, y: c.y - this.frame, width: c.width, height: c.height + this.frame }
    this.emitBounds()
  }
  setMinimumSize = (width: number, height: number): void => {
    this.minimum = { width, height }
  }
  setResizable = (r: boolean): void => {
    this.resizable = r
  }
  setAlwaysOnTop = (flag: boolean, level: string): void => {
    this.alwaysOnTop = [flag, level]
  }
  isFullScreen = (): boolean => this.fullScreen
  setFullScreen = (flag: boolean): void => {
    this.calls.push(`setFullScreen:${flag}`)
  }
  isMaximized = (): boolean => this.maximized
  unmaximize = (): void => {
    this.maximized = false
    this.calls.push('unmaximize')
  }
  isMinimized = (): boolean => this.minimized
  onBoundsChanged = (listener: () => void): void => {
    this.boundsListeners.push(listener)
  }
  onClosed = (listener: () => void): void => {
    this.closedListeners.push(listener)
  }
  onceLeftFullScreen = (listener: () => void): void => {
    this.leaveFullScreen.push(listener)
  }
  emitBounds(): void {
    for (const l of this.boundsListeners) l()
  }
  finishLeavingFullScreen(): void {
    this.fullScreen = false
    for (const l of this.leaveFullScreen.splice(0)) l()
  }
  close(): void {
    this.destroyed = true
    for (const l of this.closedListeners) l()
  }
  content(): Rect {
    return this.getContentBounds()
  }
}

class FakeTimers implements WindowStateTimers {
  private next = 1
  pending = new Map<number, { fn: () => void; ms: number }>()
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++
    this.pending.set(id, { fn, ms })
    return id
  }
  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number)
  }
  runAll(): void {
    for (const [id, t] of [...this.pending]) {
      this.pending.delete(id)
      t.fn()
    }
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Setup {
  prefs: PrefsStore
  timers: FakeTimers
  state: ReturnType<typeof createWindowState>
  file: () => Record<string, unknown>
  displays: Rect[]
}

function setup(initial: Partial<Prefs> = {}, display: DisplayInfo = MAIN): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-window-'))
  dirs.push(dir)
  const prefs: PrefsStore = createPrefsStore({ dir })
  for (const [key, value] of Object.entries(initial)) {
    prefs.set(key as keyof Prefs, value as Prefs[keyof Prefs])
  }
  const timers = new FakeTimers()
  const displays: Rect[] = []
  const state = createWindowState({
    prefs,
    timers,
    displayFor: (r) => {
      displays.push(r)
      return display
    }
  })
  const file = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')) as Record<string, unknown>
  return { prefs, timers, state, file, displays }
}

const NORMAL_MIN = { width: MIN_CONTENT_SIZE.width, height: MIN_CONTENT_SIZE.height + 28 }

describe('window state controller', () => {
  it('always on top: applied at attach and on change, level floating', () => {
    const { prefs, state } = setup({ alwaysOnTop: true })
    const win = new FakeWindow({ x: 100, y: 100, width: 1100, height: 748 })
    state.attach(win, NORMAL_MIN)
    expect(win.alwaysOnTop).toEqual([true, 'floating'])
    prefs.set('alwaysOnTop', false)
    expect(win.alwaysOnTop).toEqual([false, 'floating'])
    prefs.set('alwaysOnTop', true)
    expect(win.alwaysOnTop).toEqual([true, 'floating'])
  })

  it('compact on: office-only content (scale 2 when it fits), top-right kept, fixed size, normal bounds remembered', () => {
    const { prefs, state, file } = setup()
    const normal = { x: 100, y: 100, width: 1100, height: 748 }
    const win = new FakeWindow(normal)
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    expect(state.isCompact()).toBe(true)
    const c = win.content()
    expect(c.width).toBe(960)
    expect(c.height).toBe(544 + STATUS_BAR_HEIGHT)
    expect(c.x + c.width).toBe(normal.x + normal.width)
    expect(win.bounds.y).toBe(normal.y)
    expect(win.resizable).toBe(false)
    expect(win.minimum).toEqual({ width: 960, height: 544 + STATUS_BAR_HEIGHT + 28 })
    expect(prefs.get().normalBounds).toEqual(normal)
    expect(file()['normalBounds']).toEqual(normal)
  })

  it('compact from a small window uses scale 1; compact off restores the previous bounds exactly', () => {
    const { prefs, state, timers } = setup()
    const normal = { x: 300, y: 200, width: 700, height: 500 }
    const win = new FakeWindow(normal)
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    expect(win.content()).toEqual({
      x: 300 + 700 - 480,
      y: 228,
      width: 480,
      height: 272 + STATUS_BAR_HEIGHT
    })
    // The user drags the compact window somewhere else; leaving still restores the old bounds.
    win.setBounds({ ...win.bounds, x: 50, y: 60 })
    timers.runAll()
    expect(prefs.get().bounds).toMatchObject({ x: 50, y: 60, width: 480 })
    prefs.set('compact', false)
    expect(state.isCompact()).toBe(false)
    expect(win.bounds).toEqual(normal)
    expect(win.resizable).toBe(true)
    expect(win.minimum).toEqual(NORMAL_MIN)
    expect(prefs.get().normalBounds).toBeUndefined()
    timers.runAll()
    expect(prefs.get().bounds).toEqual(normal)
  })

  it('compact anchored near the left screen edge is pulled back on screen', () => {
    const { prefs, state } = setup()
    // Content 500 wide at x = -20 (partly off the left edge): compact keeps the right edge,
    // then the clamp keeps the whole window inside the work area.
    const win = new FakeWindow({ x: -20, y: 25, width: 500, height: 400 })
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    expect(win.bounds.x).toBe(0)
    expect(win.content().width).toBe(480)
  })

  it('leaving compact without remembered bounds: default size at the same top-right, clamped', () => {
    const { prefs, state } = setup({
      compact: true,
      bounds: { x: 900, y: 40, width: 480, height: 330 }
    })
    const win = new FakeWindow({ x: 900, y: 40, width: 480, height: 330 })
    state.attach(win, NORMAL_MIN)
    expect(state.isCompact()).toBe(true)
    expect(prefs.get().normalBounds).toBeUndefined()
    prefs.set('compact', false)
    expect(win.bounds).toEqual({
      x: 900 + 480 - DEFAULT_WINDOW_SIZE.width,
      y: 40,
      width: DEFAULT_WINDOW_SIZE.width,
      height: DEFAULT_WINDOW_SIZE.height
    })
  })

  it('restart in compact: compact re-applied at the saved rect; normal bounds kept for leaving', () => {
    const normal = { x: 100, y: 100, width: 1100, height: 748 }
    const compactRect = { x: 720, y: 100, width: 480, height: 330 }
    const { prefs, state } = setup({ compact: true, bounds: compactRect, normalBounds: normal })
    expect(state.initialBounds()).toEqual(compactRect)
    const win = new FakeWindow(state.initialBounds()!)
    state.attach(win, NORMAL_MIN)
    expect(state.isCompact()).toBe(true)
    expect(win.content()).toMatchObject({ width: 480, height: 272 + STATUS_BAR_HEIGHT })
    expect(win.bounds.x + win.bounds.width).toBe(compactRect.x + compactRect.width)
    expect(prefs.get().normalBounds).toEqual(normal)
    prefs.set('compact', false)
    expect(win.bounds).toEqual(normal)
  })

  it('initial bounds: saved bounds clamped (display removed → onto the remaining display)', () => {
    const { state } = setup({ bounds: { x: -1500, y: 100, width: 800, height: 600 } })
    expect(state.initialBounds()).toEqual({ x: 0, y: 100, width: 800, height: 600 })
    expect(setup().state.initialBounds()).toBeUndefined()
  })

  it('bounds: saved once after moves settle, not when unchanged, flushed on quit', () => {
    const { prefs, state, timers, file } = setup()
    const win = new FakeWindow({ x: 100, y: 100, width: 1100, height: 748 })
    state.attach(win, NORMAL_MIN)
    // Startup events with the opening rect are not written.
    win.emitBounds()
    timers.runAll()
    expect(prefs.get().bounds).toBeUndefined()
    win.bounds = { x: 110, y: 100, width: 1100, height: 748 }
    win.emitBounds()
    win.bounds = { x: 120, y: 100, width: 1100, height: 748 }
    win.emitBounds()
    expect(timers.pending.size).toBe(1)
    expect([...timers.pending.values()][0]!.ms).toBe(500)
    timers.runAll()
    expect(file()['bounds']).toEqual({ x: 120, y: 100, width: 1100, height: 748 })
    // A pending save is written by flush (before quit); nothing pending → no-op.
    win.bounds = { x: 130, y: 90, width: 900, height: 600 }
    win.emitBounds()
    state.flush()
    expect(timers.pending.size).toBe(0)
    expect(file()['bounds']).toEqual({ x: 130, y: 90, width: 900, height: 600 })
    state.flush()
  })

  it('bounds of a fullscreen or minimized window are not saved', () => {
    const { prefs, state, timers } = setup()
    const win = new FakeWindow({ x: 100, y: 100, width: 1100, height: 748 })
    state.attach(win, NORMAL_MIN)
    win.fullScreen = true
    win.bounds = { x: 0, y: 0, width: 1440, height: 900 }
    win.emitBounds()
    timers.runAll()
    win.fullScreen = false
    win.minimized = true
    win.bounds = { x: 5, y: 5, width: 1000, height: 700 }
    win.emitBounds()
    timers.runAll()
    expect(prefs.get().bounds).toBeUndefined()
  })

  it('compact from fullscreen waits for fullscreen to end; a maximized window is unmaximized', () => {
    const { prefs, state } = setup()
    const win = new FakeWindow({ x: 0, y: 25, width: 1440, height: 875 })
    win.fullScreen = true
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    expect(win.calls).toContain('setFullScreen:false')
    expect(state.isCompact()).toBe(false)
    win.finishLeavingFullScreen()
    expect(state.isCompact()).toBe(true)
    expect(win.content().width).toBe(960)

    const other = setup()
    const max = new FakeWindow({ x: 0, y: 25, width: 1440, height: 875 })
    max.maximized = true
    other.state.attach(max, NORMAL_MIN)
    other.prefs.set('compact', true)
    expect(max.calls[0]).toBe('unmaximize')
    expect(other.state.isCompact()).toBe(true)
  })

  it('a closed window is let go: pending save dropped, preference changes ignored', () => {
    const { prefs, state, timers } = setup()
    const win = new FakeWindow({ x: 100, y: 100, width: 1100, height: 748 })
    state.attach(win, NORMAL_MIN)
    win.bounds = { ...win.bounds, x: 300 }
    win.emitBounds()
    win.close()
    expect(timers.pending.size).toBe(0)
    prefs.set('compact', true)
    prefs.set('alwaysOnTop', true)
    expect(win.calls).toEqual([])
    expect(win.alwaysOnTop).toBeUndefined()
    // A new window is attached afresh.
    const next = new FakeWindow({ x: 10, y: 30, width: 1100, height: 748 })
    state.attach(next, NORMAL_MIN)
    expect(next.alwaysOnTop).toEqual([true, 'floating'])
    expect(state.isCompact()).toBe(true)
  })

  it('compact on while no window exists: the last saved rect is remembered for leaving (QA US-007 m1)', () => {
    const { prefs, state, timers } = setup()
    const win = new FakeWindow({ x: 100, y: 100, width: 1100, height: 748 })
    state.attach(win, NORMAL_MIN)
    win.bounds = { ...win.bounds, x: 300, width: 1000 }
    win.emitBounds()
    timers.runAll()
    const moved = { x: 300, y: 100, width: 1000, height: 748 }
    expect(prefs.get().bounds).toEqual(moved)
    win.close()
    prefs.set('compact', true)
    expect(prefs.get().normalBounds).toEqual(moved)
    const next = new FakeWindow(state.initialBounds() ?? moved)
    state.attach(next, NORMAL_MIN)
    expect(state.isCompact()).toBe(true)
    expect(prefs.get().normalBounds).toEqual(moved)
    prefs.set('compact', false)
    expect(next.bounds).toEqual(moved)
    expect(prefs.get().normalBounds).toBeUndefined()
  })

  it('compact on with no window keeps an existing normalBounds; off with no window reopens at it', () => {
    const normal = { x: 100, y: 100, width: 1100, height: 748 }
    const { prefs, state } = setup()
    const win = new FakeWindow(normal)
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    const compactRect = win.getBounds()
    prefs.set('bounds', compactRect)
    win.close()
    // Already compact: off then on again while closed.
    prefs.set('compact', false)
    expect(prefs.get().normalBounds).toBeUndefined()
    expect(prefs.get().bounds).toEqual(normal)
    expect(state.initialBounds()).toEqual(normal)
    prefs.set('compact', true)
    expect(prefs.get().normalBounds).toEqual(normal)
    // A hand-made normalBounds is not overwritten by a later toggle.
    prefs.set('compact', false)
    prefs.set('normalBounds', { x: 5, y: 30, width: 900, height: 700 })
    prefs.set('compact', true)
    expect(prefs.get().normalBounds).toEqual({ x: 5, y: 30, width: 900, height: 700 })
  })

  it('compact toggled on twice is applied once (normal bounds not overwritten by the compact rect)', () => {
    const { prefs, state } = setup()
    const normal = { x: 100, y: 100, width: 1100, height: 748 }
    const win = new FakeWindow(normal)
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    const calls = win.calls.length
    prefs.set('compact', true) // same value: no change event
    expect(win.calls.length).toBe(calls)
    expect(prefs.get().normalBounds).toEqual(normal)
  })

  it('the display of the window decides the compact DPR (DPR 1.5 → device scale 2)', () => {
    const { prefs, state } = setup({}, { workArea: MAIN.workArea, scaleFactor: 1.5 })
    const win = new FakeWindow({ x: 100, y: 100, width: 700, height: 500 })
    state.attach(win, NORMAL_MIN)
    prefs.set('compact', true)
    expect(win.content()).toMatchObject({ width: 640, height: 363 + STATUS_BAR_HEIGHT })
  })
})

describe('app menu template', () => {
  type Item = Exclude<ReturnType<typeof appMenuTemplate>[number], undefined>
  const submenu = (item: Item): Item[] => item.submenu as Item[]

  it('keeps the default roles and adds View › Compact Window (Cmd+Shift+C) and Always on Top', () => {
    const toggled: string[] = []
    const template = appMenuTemplate({
      compact: true,
      alwaysOnTop: false,
      ambientLife: true,
      dayNight: true,
      sound: false,
      recordSessions: true,
      onToggle: (key) => toggled.push(key)
    })
    expect(template.map((i) => i.role ?? i.label)).toEqual([
      'appMenu',
      'fileMenu',
      'editMenu',
      'View',
      'windowMenu'
    ])
    const view = submenu(template[3]!)
    const compact = view.find((i) => i.id === MENU_IDS.compact)!
    const onTop = view.find((i) => i.id === MENU_IDS.alwaysOnTop)!
    expect(compact).toMatchObject({
      type: 'checkbox',
      checked: true,
      accelerator: COMPACT_ACCELERATOR
    })
    expect(COMPACT_ACCELERATOR).toBe('CommandOrControl+Shift+C')
    expect(onTop).toMatchObject({ type: 'checkbox', checked: false })
    expect(onTop.accelerator).toBeUndefined()
    ;(compact.click as () => void)()
    ;(onTop.click as () => void)()
    expect(toggled).toEqual(['compact', 'alwaysOnTop'])
    // The default View items stay.
    expect(view.map((i) => i.role).filter(Boolean)).toEqual([
      'reload',
      'forceReload',
      'toggleDevTools',
      'resetZoom',
      'zoomIn',
      'zoomOut',
      'togglefullscreen'
    ])
    // Nothing else claims the compact shortcut.
    const accelerators = view.map((i) => i.accelerator).filter(Boolean)
    expect(accelerators).toEqual([COMPACT_ACCELERATOR])
  })
})

describe('compact detail panel side', () => {
  it('docks away from the selected character', () => {
    expect(panelSideFor(10)).toBe('right')
    expect(panelSideFor(231)).toBe('right')
    expect(panelSideFor(232)).toBe('left')
    expect(panelSideFor(460)).toBe('left')
    expect(panelSideFor(Number.NaN)).toBe('right')
  })

  it('store notifies on change only', () => {
    const store = createPanelSideStore()
    let calls = 0
    const off = store.subscribe(() => calls++)
    expect(store.get()).toBe('right')
    store.set('right')
    store.set('left')
    store.set('left')
    expect(store.get()).toBe('left')
    expect(calls).toBe(1)
    off()
    store.set('right')
    expect(calls).toBe(1)
  })
})
