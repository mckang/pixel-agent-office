// Application menu (glanceability US-007): Electron's default menu plus the window options in
// View — Compact window (Cmd+Shift+C) and Always on top, both checkboxes that follow the
// preferences. Only a type import from Electron, so the template is unit-testable.
import type { MenuItemConstructorOptions } from 'electron'

export const MENU_IDS = {
  compact: 'compact-window',
  alwaysOnTop: 'always-on-top'
} as const

export const COMPACT_ACCELERATOR = 'CommandOrControl+Shift+C'

export const MENU_LABELS = {
  compact: 'Compact Window',
  alwaysOnTop: 'Always on Top'
} as const

export interface AppMenuOptions {
  compact: boolean
  alwaysOnTop: boolean
  onToggle: (key: 'compact' | 'alwaysOnTop') => void
}

/**
 * The default menu's roles (app, File, Edit, Window: Cmd+Q, Cmd+W, copy/paste, ...) with a View
 * menu that starts with the two window options and keeps the default View items.
 */
export function appMenuTemplate(options: AppMenuOptions): MenuItemConstructorOptions[] {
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
