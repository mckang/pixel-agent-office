import { setPref, usePrefs } from './prefs'

/**
 * Settings in the drawer (glanceability US-007 AC1/AC2, US-008 AC2): Always on top, Compact
 * window and Hide targets. All are main-process preferences (persisted); the tray (and the app
 * menu for the window options) show the same state.
 */
export function WindowSettings(): React.JSX.Element {
  const prefs = usePrefs()
  return (
    <section className="window-settings" aria-labelledby="window-settings-title">
      <h2 id="window-settings-title">Settings</h2>
      <label className="window-setting">
        <input
          type="checkbox"
          data-testid="setting-always-on-top"
          checked={prefs?.alwaysOnTop ?? false}
          disabled={!prefs}
          onChange={(event) => setPref('alwaysOnTop', event.currentTarget.checked)}
        />
        Always on top
      </label>
      <label className="window-setting">
        <input
          type="checkbox"
          data-testid="setting-compact"
          checked={prefs?.compact ?? false}
          disabled={!prefs}
          onChange={(event) => setPref('compact', event.currentTarget.checked)}
        />
        Compact window <span className="window-setting-key">⌘⇧C</span>
      </label>
      <label className="window-setting" title="Show tool names only (for screen sharing)">
        <input
          type="checkbox"
          data-testid="setting-hide-targets"
          checked={prefs?.hideTargets ?? false}
          disabled={!prefs}
          onChange={(event) => setPref('hideTargets', event.currentTarget.checked)}
        />
        Hide targets
      </label>
    </section>
  )
}
