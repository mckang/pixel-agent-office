import { defineConfig } from '@playwright/test'

// Packaged-app smoke (`npm run test:package`): runs against dist/, so packaging comes first.
// Kept apart from `test:e2e` because packaging takes much longer than `electron-vite build`.
export default defineConfig({
  testDir: './e2e/packaged',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
  use: {
    trace: 'retain-on-failure'
  }
})
