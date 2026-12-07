import { useEffect, useState } from 'react'
import type { UiPrefKey, UiPrefs } from '../../shared/types'

/**
 * The UI preferences from main (glanceability US-003/US-007): undefined until the first answer,
 * then every `pixel:prefs` push. A push is newer than whatever the initial request returns.
 */
export function usePrefs(): UiPrefs | undefined {
  const [prefs, setPrefs] = useState<UiPrefs | undefined>(undefined)
  useEffect(() => {
    let pushed = false
    const unsubscribe = window.pixelOffice.onPrefs((next) => {
      pushed = true
      setPrefs(next)
    })
    window.pixelOffice
      .getPrefs()
      .then((current) => {
        if (!pushed) setPrefs(current)
      })
      .catch((error: unknown) => console.error('[pixel-office] getPrefs failed', error))
    return unsubscribe
  }, [])
  return prefs
}

/** Sets one preference in main; main pushes the result back (`usePrefs` follows it). */
export function setPref(key: UiPrefKey, value: boolean): void {
  window.pixelOffice
    .setPref(key, value)
    .catch((error: unknown) => console.error('[pixel-office] setPref failed', error))
}
