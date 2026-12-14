// Application menu (glanceability US-007): Electron's default menu plus the window options in
// View — Compact window (Cmd+Shift+C) and Always on top, both checkboxes that follow the
// preferences. office-life US-007 adds the office toggles below them (Ambient Life, Day/Night;
// Sound while `SOUND_TOGGLE_VISIBLE`). replay US-005 adds the recording group after them: a Record
// Sessions checkbox and Delete All Recordings… (main's confirm dialog). Only a type import from
// Electron, so the template is unit-testable.
import type { MenuItemConstructorOptions } from 'electron'
import { SOUND_TOGGLE_VISIBLE } from '../shared/types'

export const MENU_IDS = {
  compact: 'compact-window',
  alwaysOnTop: 'always-on-top',
  ambientLife: 'ambient-life',
  dayNight: 'day-night',
  sound: 'sound',
  recordSessions: 'record-sessions'
} as const

/** View › Delete All Recordings… (replay US-005); an action, not a preference. */
export const DELETE_RECORDINGS_MENU_ID = 'delete-recordings'

/** The preferences shown as checkboxes in the app menu. */
export type AppMenuKey = keyof typeof MENU_IDS

export const COMPACT_ACCELERATOR = 'CommandOrControl+Shift+C'

export const MENU_LABELS = {
  compact: 'Compact Window',
  alwaysOnTop: 'Always on Top',
  ambientLife: 'Ambient Life',
  ambientLifeReducedMotion: 'Ambient Life (paused: Reduce motion)',
  dayNight: 'Day/Night',
  sound: 'Sound',
  recordSessions: 'Record Sessions',
  deleteRecordings: 'Delete All Recordings…'
} as const

export function isAppMenuKey(key: unknown): key is AppMenuKey {
  return typeof key === 'string' && Object.hasOwn(MENU_IDS, key)
}

export interface AppMenuOptions extends Record<AppMenuKey, boolean> {
  /** macOS Reduce motion when the menu is built: Ambient Life says it is paused. */
  reducedMotion?: boolean
  /** Offer the Sound toggle (defaults to `SOUND_TOGGLE_VISIBLE`). */
  soundVisible?: boolean
  onToggle: (key: AppMenuKey) => void
  /** View › Delete All Recordings… was clicked (main asks for confirmation). */
  onDeleteRecordings?: () => void
}

/**
 * The default menu's roles (app, File, Edit, Window: Cmd+Q, Cmd+W, copy/paste, ...) with a View
 * menu that starts with the two window options, then the office toggles, and keeps the default
 * View items.
 */
export function appMenuTemplate(options: AppMenuOptions): MenuItemConstructorOptions[] {
  const toggle = (key: AppMenuKey, label: string): MenuItemConstructorOptions => ({
    id: MENU_IDS[key],
    label,
    type: 'checkbox',
    checked: options[key],
    click: () => options.onToggle(key)
  })
  const office: MenuItemConstructorOptions[] = [
    toggle(
      'ambientLife',
      options.reducedMotion ? MENU_LABELS.ambientLifeReducedMotion : MENU_LABELS.ambientLife
    ),
    toggle('dayNight', MENU_LABELS.dayNight)
  ]
  if (options.soundVisible ?? SOUND_TOGGLE_VISIBLE) office.push(toggle('sound', MENU_LABELS.sound))
  return [
    { role: 'appMenu' },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        {
          id: MENU_IDS.compact,
          label: MENU_LABELS.compact,
          type: 'checkbox',
          checked: options.compact,
          accelerator: COMPACT_ACCELERATOR,
          click: () => options.onToggle('compact')
        },
        {
          id: MENU_IDS.alwaysOnTop,
          label: MENU_LABELS.alwaysOnTop,
          type: 'checkbox',
          checked: options.alwaysOnTop,
          click: () => options.onToggle('alwaysOnTop')
        },
        { type: 'separator' },
        ...office,
        { type: 'separator' },
        toggle('recordSessions', MENU_LABELS.recordSessions),
        {
          id: DELETE_RECORDINGS_MENU_ID,
          label: MENU_LABELS.deleteRecordings,
          click: () => options.onDeleteRecordings?.()
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ]
}
