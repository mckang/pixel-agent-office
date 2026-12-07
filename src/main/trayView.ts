// Electron side of the menu bar icon (glanceability US-003): draws a `TrayModel` with Tray,
// Menu and code-drawn template images. The model and its update policy live in ./tray.ts.
import {
  Menu,
  nativeImage,
  Tray,
  type MenuItem,
  type MenuItemConstructorOptions,
  type NativeImage
} from 'electron'
import { TRAY_TOOLTIP, type TrayAction, type TrayItem, type TrayModel, type TrayView } from './tray'
import { iconPng, type TrayIconVariant } from './trayIcon'

/** A template image with @1x (16 px) and @2x (32 px) representations. */
export function trayImage(variant: TrayIconVariant): NativeImage {
  const image = nativeImage.createFromBuffer(iconPng(variant, 1), { scaleFactor: 1 })
  image.addRepresentation({
    scaleFactor: 2,
    dataURL: `data:image/png;base64,${iconPng(variant, 2).toString('base64')}`
  })
  image.setTemplateImage(true)
  return image
}

export interface TrayProbeItem {
  label: string
  enabled: boolean
  checked?: boolean
  /** Items of a submenu (separators left out). */
  submenu?: TrayProbeItem[]
}

/** Builds Electron menu templates from model items (submenus included). */
function menuTemplate(
  items: TrayItem[],
  onAction: (action: TrayAction) => void
): MenuItemConstructorOptions[] {
  return items.map((item) => {
    if (item.type === 'separator') return { type: 'separator' }
    const action = item.action
    return {
      label: item.label,
      enabled: item.enabled,
      ...(item.checked !== undefined && { type: 'checkbox' as const, checked: item.checked }),
      ...(item.submenu && { submenu: menuTemplate(item.submenu, onAction) }),
      ...(action && { click: () => onAction(action) })
    }
  })
}

function probeItems(items: MenuItem[]): TrayProbeItem[] {
  return items
    .filter((item) => item.type !== 'separator')
    .map((item) => ({
      label: item.label,
      enabled: item.enabled,
      ...(item.type === 'checkbox' && { checked: item.checked }),
      ...(item.submenu && { submenu: probeItems(item.submenu.items) })
    }))
}

/** The first enabled item with `label`: top level first, then inside enabled submenus. */
function findItem(items: MenuItem[], label: string): MenuItem | undefined {
  const direct = items.find((item) => item.label === label && item.enabled && !item.submenu)
  if (direct) return direct
  for (const item of items) {
    if (!item.submenu || !item.enabled) continue
    const found = findItem(item.submenu.items, label)
    if (found) return found
  }
  return undefined
}

/** What the E2E test hook reports about the tray (dev/test builds only). */
export interface TrayProbe {
  title: string
  icon: TrayIconVariant
  tooltip: string
  /** Menu labels in order; separators are '---'. */
  labels: string[]
  items: TrayProbeItem[]
  image: { template: boolean; scaleFactors: number[]; size: { width: number; height: number } }
  renders: number
}

export interface ElectronTrayView extends TrayView {
  /** The state as last drawn, for the test hook. */
  probe: (renders: number) => TrayProbe | undefined
  /**
   * Clicks the first enabled menu item with `label`, submenus included (test hook); false if
   * there is none.
   */
  click: (label: string) => boolean
  destroy: () => void
}

export function createElectronTrayView(onAction: (action: TrayAction) => void): ElectronTrayView {
  const images: Record<TrayIconVariant, NativeImage> = {
    normal: trayImage('normal'),
    attention: trayImage('attention')
  }
  const tray = new Tray(images.normal)
  tray.setToolTip(TRAY_TOOLTIP)
  let model: TrayModel | undefined
  let menu: Menu | undefined
  let icon: TrayIconVariant = 'normal'

  return {
    render: (next) => {
      if (tray.isDestroyed()) return
      model = next
      if (next.icon !== icon) {
        icon = next.icon
        tray.setImage(images[icon])
      }
      tray.setTitle(next.title, { fontType: 'monospacedDigit' })
      menu = Menu.buildFromTemplate(menuTemplate(next.items, onAction))
      tray.setContextMenu(menu)
    },
    probe: (renders) => {
      if (!model || !menu) return undefined
      const image = images[icon]
      return {
        title: tray.getTitle(),
        icon,
        tooltip: TRAY_TOOLTIP,
        labels: menu.items.map((item) => (item.type === 'separator' ? '---' : item.label)),
        items: probeItems(menu.items),
        image: {
          template: image.isTemplateImage(),
          scaleFactors: image.getScaleFactors(),
          size: image.getSize()
        },
        renders
      }
    },
    click: (label) => {
      const item = menu ? findItem(menu.items, label) : undefined
      if (!item) return false
      // Same handler a real click runs (Electron passes the event and window; ours ignores them).
      item.click()
      return true
    },
    destroy: () => {
      if (!tray.isDestroyed()) tray.destroy()
    }
  }
}
