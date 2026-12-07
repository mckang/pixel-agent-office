// Runs before every unit test file (vitest `setupFiles`). Tests must never read or write the
// real ~/.claude/settings.json (event-ingest US-004 AC6):
// - the installer guard is switched on, so any use of the real path throws;
// - the env override points at a temp path, and the run fails loudly if it still resolves to
//   the real file.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertNotRealSettings,
  REAL_SETTINGS_GUARD_ENV,
  resolveClaudeSettingsPath,
  SETTINGS_PATH_ENV
} from '../../src/main/hooks/installer'

process.env[REAL_SETTINGS_GUARD_ENV] = '1'
if (!process.env[SETTINGS_PATH_ENV]?.trim()) {
  // A path that is never created: no test relies on the env default.
  process.env[SETTINGS_PATH_ENV] = join(
    tmpdir(),
    `pixel-office-unit-${process.pid}`,
    'settings.json'
  )
}
assertNotRealSettings(resolveClaudeSettingsPath(process.env))
