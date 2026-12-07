// QA probes for US-004 (packaged artifacts). Runs with `npm run test:package` after packaging.
// Checks what electron-builder put on disk: the .app and .dmg for the host arch, and that the
// asar ships only the built bundles + package.json (no sources, tests, maps, or harness files).
// Note: @electron/asar is a direct devDependency (US-005), deduped with electron-builder's copy.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { listPackage } from '@electron/asar'
import { expect, test } from '@playwright/test'
import { projectRoot } from '../helpers'

const dist = join(projectRoot, 'dist')
const archDir = process.arch === 'arm64' ? 'mac-arm64' : 'mac'
const appPath = join(dist, archDir, 'Pixel Office.app')
const asarPath = join(appPath, 'Contents', 'Resources', 'app.asar')
const { version } = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
  version: string
}

test('AC1: an unsigned .app and a .dmg for the host arch are produced under dist/', () => {
  expect(existsSync(join(appPath, 'Contents', 'MacOS', 'Pixel Office'))).toBe(true)
  const dmgName = `Pixel Office-${version}${process.arch === 'arm64' ? '-arm64' : ''}.dmg`
  const dmg = join(dist, dmgName)
  expect(readdirSync(dist)).toContain(dmgName)
  // A real disk image, not an empty placeholder.
  expect(statSync(dmg).size).toBeGreaterThan(10 * 1024 * 1024)
})

test('asar ships only out/** (no source maps) and package.json', () => {
  const entries = listPackage(asarPath, { isPack: false }).map((entry) => entry.replace(/\\/g, '/'))
  const files = entries.filter((entry) => !statLike(entries, entry))
  expect(files).toContain('/out/main/index.js')
  expect(files).toContain('/out/preload/index.cjs')
  expect(files).toContain('/out/renderer/index.html')
  expect(files).toContain('/package.json')
  for (const file of files) {
    expect(file === '/package.json' || file.startsWith('/out/'), file).toBe(true)
    expect(file.endsWith('.map'), file).toBe(false)
  }
  for (const forbidden of ['/src', '/tests', '/e2e', '/.10x', '/.claude', '/node_modules']) {
    expect(entries.some((entry) => entry === forbidden || entry.startsWith(`${forbidden}/`))).toBe(
      false
    )
  }
})

/** True if `entry` is a directory, i.e. some other entry lives below it. */
function statLike(entries: string[], entry: string): boolean {
  return entries.some((other) => other.startsWith(`${entry}/`))
}
