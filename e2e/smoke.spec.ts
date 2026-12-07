import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import { launchApp, projectRoot, type LaunchedApp } from './helpers'

const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
  version: string
}

let launched: LaunchedApp | undefined
let electronApp: ElectronApplication | undefined
let userDataDir: string | undefined

test.beforeEach(async () => {
  // Never touch the real ~/Library/Application Support or port 47821: temp userData, free port.
  launched = await launchApp()
  electronApp = launched.app
  userDataDir = launched.userDataDir
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  electronApp = undefined
  userDataDir = undefined
})

test('launches a window titled "Pixel Office" exposing the typed preload API', async () => {
  const app = electronApp!
  const window = await app.firstWindow()

  await expect(window).toHaveTitle('Pixel Office')
  const nativeTitle = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.getTitle()
  )
  expect(nativeTitle).toBe('Pixel Office')

  const version = await window.evaluate(
    () => (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.version
  )
  expect(version).toBe(pkg.version)

  // Main denies every web permission request.
  const notification = await window.evaluate(() => Notification.requestPermission())
  expect(notification).toBe('denied')

  const userData = await app.evaluate(({ app: electronMain }) => electronMain.getPath('userData'))
  expect(userData).toBe(userDataDir)
})
