import type { ReactNode } from 'react'

export const DRAWER_ID = 'panels-drawer'

/**
 * Side drawer over the office (office-renderer US-001 AC3). Its children stay mounted while it
 * is closed (only hidden), so panel state survives toggling.
 */
export function Drawer({
  open,
  children
}: {
  open: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <aside id={DRAWER_ID} className="drawer" aria-label="Panels" hidden={!open}>
      <header className="drawer-header">
        <h1>Pixel Office</h1>
        <p className="version">v{window.pixelOffice.version}</p>
      </header>
      {children}
    </aside>
  )
}
