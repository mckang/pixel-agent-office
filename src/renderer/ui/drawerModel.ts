/** Keyboard handling for the panel drawer: Cmd+\ (Ctrl+\ elsewhere) toggles, Escape closes. */
export type DrawerKeyAction = 'toggle' | 'close' | undefined

export function drawerKeyAction(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>
): DrawerKeyAction {
  // `code` is layout-independent (e.g. the key prints ₩ on a Korean layout).
  const backslash = event.code === 'Backslash' || event.key === '\\'
  if (backslash && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
    return 'toggle'
  }
  if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey) return 'close'
  return undefined
}
