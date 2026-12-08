// QA office-life US-003: a character seated on the sofa during a break, in the built app at
// world scale 1 with device pixel ratio 1.5 and 2 (US-002 QA F1: at scale 1 / dpr >= 1.5 the lower
// clusters' nameplate box reached the sofa sitter's head). Ten idle sessions with long project
// names (widest nameplates) fill every cluster; routine timers ×10 (gated probe) until someone
// walks to the sofa, then ×1 so it lingers. Asserts that no nameplate box / tick drawn on the
// overlay overlaps the sitter's sprite frame (device px), that the sitter is drawn sunk
// (sitUp, y = tile + SOFA_SIT_DY), and captures a screenshot of the lounge with the sitter to
// .10x/evidence/office-life/.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import { CHARACTER_HEIGHT, CHARACTER_WIDTH, POSE_OFFSET } from '../src/renderer/engine/characters'
import { LOUNGE_SPOTS, SOFA_SIT_DY, TILE } from '../src/renderer/engine/layout'
import { nameplateTick } from '../src/renderer/engine/render/overlay'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-life')

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function launchAtDpr(dpr: number): Promise<LaunchedApp> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [projectRoot, `--force-device-scale-factor=${dpr}`],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  let disposed = false
  return {
    app,
    userDataDir,
    port,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await app.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function setSpeed(window: Page, speed: number): Promise<void> {
  await canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(value)
  }, speed)
}

// At the minimum content size (496 × 320) dpr 1.5 gives world scale 1 and dpr 2 gives scale 2
// (scale 1 at dpr 2 is below the window's minimum size; the unit test covers it).
for (const [dpr, expectedScale] of [
  [1.5, 1],
  [2, 2]
] as const) {
  test(`QA US-003 F1: sofa sitter at the smallest window (dpr ${dpr}, scale ${expectedScale}) is clear of every nameplate`, async () => {
    test.setTimeout(150_000)
    launched = await launchAtDpr(dpr)
    const { app } = launched
    const window = await app.firstWindow()
    await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    expect(await window.evaluate(() => globalThis.devicePixelRatio)).toBe(dpr)
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setContentSize(496, 320)
    )
    await expect(canvas(window)).toHaveAttribute('data-scale', String(expectedScale))
    const token = readToken(launched.userDataDir)
    for (let i = 0; i < 10; i++) {
      const base = {
        session_id: `qa-sofa-${i}`,
        cwd: `/Users/dev/work/${'a-very-long-project-name-'.repeat(3)}${i}`
      }
      for (const name of ['SessionStart', 'Stop']) {
        const res = await postEvent(launched.port, token, { ...base, hook_event_name: name })
        expect(res.status).toBe(202)
      }
    }
    // Everyone in: no one still walking in from the door (the extra sessions wait outside).
    await expect
      .poll(
        async () => {
          const cs = (await scene(window)).characters
          return cs.length >= 8 && cs.every((c) => c.state === 'seated')
        },
        { timeout: 40_000 }
      )
      .toBe(true)
    console.log(
      '[QA US-003] states',
      JSON.stringify((await scene(window)).characters.map((c) => [c.key, c.state, c.cluster]))
    )
    await setSpeed(window, 10)
    // Someone heads for the sofa → normal speed, so it lingers 4–10 s.
    await expect
      .poll(async () => (await scene(window)).characters.some((c) => c.routine === 'sofa'), {
        timeout: 90_000,
        intervals: [50]
      })
      .toBe(true)
    await setSpeed(window, 1)
    let s = await scene(window)
    await expect
      .poll(
        async () => {
          s = await scene(window)
          return s.characters.some((c) => c.routine === 'sofa' && c.state === 'atPlace')
        },
        { timeout: 20_000, intervals: [50] }
      )
      .toBe(true)
    const view = s.view!
    expect(view.scale).toBe(expectedScale)
    expect(view.dpr).toBe(dpr)
    const plates = s.labels.filter((l) => l.kind === 'nameplate')
    expect(plates.length).toBeGreaterThanOrEqual(8)
    const originX = Math.round(view.left * view.dpr)
    const originY = Math.round(view.top * view.dpr)
    const sitters = s.characters.filter((c) => c.routine === 'sofa' && c.state === 'atPlace')
    const hits: string[] = []
    for (const c of sitters) {
      expect(c.pose).toBe('sitUp')
      const spot = LOUNGE_SPOTS.find((p) => p.use === 'sofa' && p.tile.x * TILE === c.x)
      expect(spot, `${c.key} at ${c.x},${c.y}`).toBeDefined()
      expect(c.y).toBe(spot!.tile.y * TILE + SOFA_SIT_DY)
      const off = POSE_OFFSET.sitUp
      const box = {
        x: originX + (c.x + off.x) * view.scale,
        y: originY + (c.y + off.y) * view.scale,
        w: CHARACTER_WIDTH * view.scale,
        h: CHARACTER_HEIGHT * view.scale
      }
      for (const label of s.labels) {
        for (const b of label.kind === 'nameplate' ? [label, nameplateTick(label)] : [label]) {
          if (b.x < box.x + box.w && box.x < b.x + b.w && b.y < box.y + box.h && box.y < b.y + b.h)
            hits.push(`${label.kind} ${label.text} over ${c.key}`)
        }
      }
    }
    expect(hits).toEqual([])
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await window.screenshot({
      path: join(EVIDENCE_DIR, `US-003-qa-sofa-sitter-scale${expectedScale}-dpr${dpr}.png`)
    })
    const rect = await canvas(window).boundingBox()
    // Lounge region (world x 224–480, y 192–272), CSS px.
    const k = rect!.width / 480
    await window.screenshot({
      path: join(EVIDENCE_DIR, `US-003-qa-sofa-sitter-scale${expectedScale}-dpr${dpr}-lounge.png`),
      clip: { x: rect!.x + 224 * k, y: rect!.y + 192 * k, width: 256 * k, height: 80 * k }
    })
  })
}
