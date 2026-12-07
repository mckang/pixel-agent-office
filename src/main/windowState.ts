// Window options (glanceability US-007, ADR-004 §5, design §4): always on top (level `floating`),
// compact mode (office-only content size, integer scale 1–2 of the 480 × 272 world + the status
// bar, anchored at the window's top-right; leaving restores `normalBounds`), and window bounds
// saved (debounced) / restored and clamped to a visible display.
//
// Electron-free: the window and the display lookup are injected (src/main/index.ts passes the
// BrowserWindow and `screen.getDisplayMatching`), so the geometry and the controller are
// unit-testable.
import { silentLogger, type Logger } from './logger'
import { validBounds, type Bounds, type Prefs, type PrefsStore } from './prefs'
import { MIN_CONTENT_SIZE } from './windowSize'

export type Rect = Bounds

export interface Size {
  width: number
  height: number
}

/** The world buffer (renderer engine/layout.ts) in world pixels. */
export const WORLD_SIZE: Readonly<Size> = Object.freeze({ width: 480, height: 272 })
/** Fixed height of the status bar in CSS px (styles.css `--status-bar-height`). */
export const STATUS_BAR_HEIGHT = 30
/** Compact scales offered (CSS px per world px). */
export const COMPACT_MAX_SCALE = 2
/** Bounds are written this long after the last move / resize. */
export const BOUNDS_SAVE_DELAY_MS = 500
/** Window size used when there is nothing to restore (matches the BrowserWindow default). */
export const DEFAULT_WINDOW_SIZE: Readonly<Size> = Object.freeze({ width: 1100, height: 720 })
/** Always-on-top level (ADR-004 §5): above normal windows, below the menu bar and alerts. */
export const ALWAYS_ON_TOP_LEVEL = 'floating'

export interface DisplayInfo {
  /** Usable area (screen minus menu bar and Dock), in screen coordinates. */
  workArea: Rect
  /** Device pixels per CSS pixel on that display. */
  scaleFactor: number
}

const finiteOr = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback

/**
 * `bounds` moved (and shrunk if needed) to lie inside `workArea`: an oversized window gets the
 * work area's size, a window off any edge (negative coordinates, a display that is gone) is
 * pulled back in. Integers out. A degenerate work area leaves the size alone.
 */
export function clampToWorkArea(bounds: Rect, workArea: Rect): Rect {
  const wa = {
    x: Math.round(finiteOr(workArea.x, 0)),
    y: Math.round(finiteOr(workArea.y, 0)),
    width: Math.round(finiteOr(workArea.width, 0)),
    height: Math.round(finiteOr(workArea.height, 0))
  }
  const fit = (size: number, room: number): number => {
    const own = Math.max(1, Math.round(finiteOr(size, 1)))
    return room > 0 ? Math.min(own, room) : own
  }
  const width = fit(bounds.width, wa.width)
  const height = fit(bounds.height, wa.height)
  const place = (pos: number, size: number, start: number, room: number): number => {
    const p = Math.round(finiteOr(pos, start))
    if (room <= 0) return p
    return Math.min(Math.max(p, start), start + room - size)
  }
  return {
    x: place(bounds.x, width, wa.x, wa.width),
    y: place(bounds.y, height, wa.y, wa.height),
    width,
    height
  }
}

/**
 * Compact content size for `scale` (CSS px per world px) on a display with `dpr`: the world
 * covers the office area exactly at a whole number of device pixels per world pixel (the
 * renderer's `fitViewport` then picks that scale, with no letterbox), plus the status bar.
 */
export function compactContentSize(scale: number, dpr = 1): Size {
  const s = Math.min(COMPACT_MAX_SCALE, Math.max(1, Math.round(finiteOr(scale, 1))))
  const ratio = finiteOr(dpr, 1) > 0 ? finiteOr(dpr, 1) : 1
  // Device px per world px: at least the CSS scale (DPR 1.5 → 2 device px for scale 1).
  const device = Math.max(1, Math.ceil(s * ratio - 1e-9))
  const css = (world: number): number => Math.ceil((world * device) / ratio - 1e-9)
  return {
    width: css(WORLD_SIZE.width),
    height: css(WORLD_SIZE.height) + STATUS_BAR_HEIGHT
  }
}

/**
 * Largest compact scale (1–2) that is not larger than the current content (compact never grows
 * the window) and fits the work area with the window frame; 1 if none does.
 */
export function chooseCompactScale(content: Size, frame: Size, display: DisplayInfo): number {
  for (let scale = COMPACT_MAX_SCALE; scale > 1; scale--) {
    const size = compactContentSize(scale, display.scaleFactor)
    const fitsContent = size.width <= content.width && size.height <= content.height
    const fitsScreen =
      size.width + frame.width <= display.workArea.width &&
      size.height + frame.height <= display.workArea.height
    if (fitsContent && fitsScreen) return scale
  }
  return 1
}

/** `size` placed so its top-right corner stays where `from`'s top-right is. */
export function anchorTopRight(from: Rect, size: Size): Rect {
  return {
    x: Math.round(from.x + from.width - size.width),
    y: Math.round(from.y),
    width: size.width,
    height: size.height
  }
}

/** The window frame (title bar) around the content, never negative. */
export function frameOf(outer: Rect, content: Rect): Size {
  return {
    width: Math.max(0, Math.round(finiteOr(outer.width - content.width, 0))),
    height: Math.max(0, Math.round(finiteOr(outer.height - content.height, 0)))
  }
}

/**
 * Bounds to open the window with: the saved rect (the compact rect while compact) clamped to the
 * display it matches best; undefined when nothing valid is saved (Electron's default placement).
 */
export function restoredBounds(
  prefs: Pick<Prefs, 'bounds'>,
  displayFor: (rect: Rect) => DisplayInfo
): Rect | undefined {
  const saved = validBounds(prefs.bounds)
  if (!saved) return undefined
  return clampToWorkArea(saved, displayFor(saved).workArea)
}

const sameRect = (a: Rect | undefined, b: Rect | undefined): boolean =>
  !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/** The BrowserWindow surface the controller uses (a structural subset). */
export interface ManagedWindow {
  isDestroyed: () => boolean
  getBounds: () => Rect
  setBounds: (bounds: Rect) => void
  getContentBounds: () => Rect
  setContentBounds: (bounds: Rect) => void
  setMinimumSize: (width: number, height: number) => void
  setResizable: (resizable: boolean) => void
  setAlwaysOnTop: (flag: boolean, level: typeof ALWAYS_ON_TOP_LEVEL) => void
  isFullScreen: () => boolean
  setFullScreen: (flag: boolean) => void
  isMaximized: () => boolean
  unmaximize: () => void
  isMinimized: () => boolean
  /** Moves and resizes (user or programmatic). */
  onBoundsChanged: (listener: () => void) => void
  onClosed: (listener: () => void) => void
  onceLeftFullScreen: (listener: () => void) => void
}

export interface WindowStateTimers {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const realTimers: WindowStateTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export interface WindowStateOptions {
  prefs: Pick<PrefsStore, 'get' | 'set' | 'onChange'>
  /** The display a rect is on (or nearest to): `screen.getDisplayMatching` in the app. */
  displayFor: (rect: Rect) => DisplayInfo
  logger?: Logger
  timers?: WindowStateTimers
  saveDelayMs?: number
}

export interface WindowStateController {
  /** Bounds for a new window (saved + clamped), or undefined for the default placement. */
  initialBounds: () => Rect | undefined
  /**
   * Takes over a newly created window: applies always on top and compact from the preferences
   * and saves its bounds after moves / resizes. `minimumSize` is the normal (non-compact)
   * outer minimum.
   */
  attach: (win: ManagedWindow, minimumSize: Size) => void
  /** Writes a pending bounds save now (before quit). */
  flush: () => void
  /** True while compact is applied to the current window. */
  isCompact: () => boolean
}

export function createWindowState(options: WindowStateOptions): WindowStateController {
  const { prefs, displayFor } = options
  const logger = options.logger ?? silentLogger
  const timers = options.timers ?? realTimers
  const saveDelayMs = options.saveDelayMs ?? BOUNDS_SAVE_DELAY_MS
  let win: ManagedWindow | undefined
  let normalMinimum: Size = { ...MIN_CONTENT_SIZE }
  let compactApplied = false
  let pendingSave: unknown
  /** The rect last written (or the window's opening rect): equal bounds are not written. */
  let lastSaved: Rect | undefined

  const live = (): ManagedWindow | undefined => (win && !win.isDestroyed() ? win : undefined)

  const setPref = (key: 'bounds' | 'normalBounds', value: Rect | undefined): void => {
    try {
      prefs.set(key, value)
    } catch (error) {
      // A rect the validator refuses (e.g. > 100000 px): keep running without saving it.
      logger.warn('window bounds not saved', {
        key,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const saveNow = (): void => {
    if (pendingSave !== undefined) timers.clearTimeout(pendingSave)
    pendingSave = undefined
    const w = live()
    // A fullscreen / minimized window's rect is not one to reopen with.
    if (!w || w.isFullScreen() || w.isMinimized()) return
    const bounds = validBounds(w.getBounds())
    if (!bounds || sameRect(bounds, lastSaved)) return
    lastSaved = bounds
    setPref('bounds', bounds)
  }

  const scheduleSave = (): void => {
    if (pendingSave !== undefined) timers.clearTimeout(pendingSave)
    pendingSave = timers.setTimeout(saveNow, saveDelayMs)
  }

  const applyAlwaysOnTop = (w: ManagedWindow, on: boolean): void => {
    w.setAlwaysOnTop(on, ALWAYS_ON_TOP_LEVEL)
  }

  /** Puts `rect` (outer bounds) on screen: clamped to the display it matches. */
  const placeOuter = (w: ManagedWindow, rect: Rect): void => {
    const clamped = clampToWorkArea(rect, displayFor(rect).workArea)
    w.setBounds(clamped)
  }

  const enterCompact = (w: ManagedWindow, remember: boolean): void => {
    if (w.isFullScreen()) {
      // The size can only change once the fullscreen transition is over.
      w.onceLeftFullScreen(() => {
        const again = live()
        if (again && prefs.get().compact && !compactApplied) enterCompact(again, remember)
      })
      w.setFullScreen(false)
      return
    }
    if (w.isMaximized()) w.unmaximize()
    const outer = w.getBounds()
    const content = w.getContentBounds()
    if (remember) setPref('normalBounds', validBounds(outer))
    const frame = frameOf(outer, content)
    const display = displayFor(outer)
    const scale = chooseCompactScale(content, frame, display)
    const size = compactContentSize(scale, display.scaleFactor)
    compactApplied = true
    w.setMinimumSize(size.width + frame.width, size.height + frame.height)
    w.setResizable(false)
    w.setContentBounds(anchorTopRight(content, size))
    // Anchoring can push the window off the left edge: pull it back onto the display.
    const placed = w.getBounds()
    const clamped = clampToWorkArea(placed, displayFor(placed).workArea)
    if (!sameRect(placed, clamped)) w.setBounds(clamped)
    logger.info('compact mode on', { scale })
  }

  const leaveCompact = (w: ManagedWindow): void => {
    compactApplied = false
    w.setResizable(true)
    w.setMinimumSize(normalMinimum.width, normalMinimum.height)
    const current = w.getBounds()
    const saved = validBounds(prefs.get().normalBounds)
    // Nothing remembered (e.g. a hand-edited file): default size, same top-right corner.
    placeOuter(w, saved ?? anchorTopRight(current, DEFAULT_WINDOW_SIZE))
    setPref('normalBounds', undefined)
    logger.info('compact mode off')
  }

  /**
   * Compact toggled (tray) while no window exists (QA US-007 m1): on → the last saved normal rect
   * (the window's last written or opening bounds) becomes `normalBounds`, so leaving compact in
   * the re-created window restores it; off → the remembered rect becomes the rect to reopen with.
   * Either way `normalBounds` exists only while compact.
   */
  const toggledWithoutWindow = (compact: boolean): void => {
    const stored = prefs.get()
    if (compact) {
      if (validBounds(stored.normalBounds)) return
      const normal = lastSaved ?? validBounds(stored.bounds)
      if (normal) setPref('normalBounds', normal)
      return
    }
    const normal = validBounds(stored.normalBounds)
    if (!normal) return
    setPref('bounds', normal)
    lastSaved = normal
    setPref('normalBounds', undefined)
  }

  prefs.onChange((current, changed) => {
    const w = live()
    if (!w) {
      if (changed === 'compact') toggledWithoutWindow(current.compact)
      return
    }
    if (changed === 'alwaysOnTop') applyAlwaysOnTop(w, current.alwaysOnTop)
    else if (changed === 'compact') {
      if (current.compact && !compactApplied) enterCompact(w, true)
      else if (!current.compact && compactApplied) leaveCompact(w)
    }
  })

  return {
    initialBounds: () => restoredBounds(prefs.get(), displayFor),
    attach: (next, minimumSize) => {
      win = next
      normalMinimum = { ...minimumSize }
      compactApplied = false
      lastSaved = validBounds(next.getBounds())
      const current = prefs.get()
      if (current.alwaysOnTop) applyAlwaysOnTop(next, true)
      // Restarting in compact: the window opened at the saved compact rect; re-apply the compact
      // size for this display. The remembered normal bounds stay (never the compact rect).
      if (current.compact) enterCompact(next, false)
      next.onBoundsChanged(scheduleSave)
      next.onClosed(() => {
        if (win !== next) return
        if (pendingSave !== undefined) timers.clearTimeout(pendingSave)
        pendingSave = undefined
        win = undefined
        compactApplied = false
      })
    },
    flush: () => {
      if (pendingSave !== undefined) saveNow()
    },
    isCompact: () => compactApplied
  }
}
