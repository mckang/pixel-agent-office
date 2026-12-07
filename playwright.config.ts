import { defineConfig } from '@playwright/test'

// Electron smoke/E2E tests. They launch the built app (`npm run test:e2e` builds first).
//
// Two phases (maintenance US-003):
// - `parallel`: every test not tagged `@perf`, spec files spread over PW_WORKERS workers
//   (default 4). Tests inside one file still run in order on one worker. Each launch is isolated
//   by `e2e/helpers.ts` (own temp userData, so own token, socket and logs; own port per worker).
// - `perf`: tests tagged `@perf` (CPU, fps, draws/s, frame time, latency bounds, real
//   focus/hide/minimise) on a single worker after `parallel` has finished, so no other Electron
//   instance competes for the CPU while they measure.
// `npm run test:e2e` runs both (perf is skipped if parallel fails, and the run fails);
// `npm run test:e2e:fast` runs `--project=parallel` only.

function workersFromEnv(): number {
  const raw = process.env['PW_WORKERS']
  if (raw === undefined || raw.trim() === '') return 4
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`PW_WORKERS must be a positive integer: ${raw}`)
  return n
}

const PERF = /@perf/

export default defineConfig({
  testDir: './e2e',
  // Packaged-app specs need dist/ and run via `npm run test:package`.
  testIgnore: 'packaged/**',
  timeout: 60_000,
  // office-renderer US-004: characters walk in / out / to the rack and back, so office state
  // changes take a few seconds to show; polls wait longer by default.
  expect: { timeout: 15_000 },
  // Parallel by file: one spec file's tests share a worker (several keep one app across tests).
  fullyParallel: false,
  workers: workersFromEnv(),
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
  use: {
    trace: 'retain-on-failure'
  },
  projects: [
    { name: 'parallel', grepInvert: PERF },
    { name: 'perf', grep: PERF, workers: 1, dependencies: ['parallel'] }
  ]
})
