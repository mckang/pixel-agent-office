import { defineConfig } from 'vitest/config'

// Unit tests cover Electron-free modules only, so they run in plain Node.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    // Guards the real ~/.claude/settings.json (event-ingest US-004 AC6).
    setupFiles: ['tests/setup/settingsGuard.ts']
  }
})
