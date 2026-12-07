// office-renderer US-004 — QA re-verification (qa-engineer) of fix round 1 (F1 churn, m15 labels).
// Built app, isolated userData, real hook events over TCP:
// - F1: the demo sampled on every rAF for 90 s — no jump except onto a seat; snaps counted;
// - m15: a full office (9 sessions × 4 agents, "+1", rack and bookshelf users) at real window
//   sizes and device-pixel ratios: no label box covers a standing / seated character; per label,
//   the gap to its own cluster's characters vs the gap to the next cluster row (glanceability);
//   lower-row labels vs the bottom plants; "+N" vs the cluster 4 label. Screenshots per case.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  type Pose
} from '../src/renderer/engine/characters'
import { CLUSTERS, PLANTS, TILE } from '../src/renderer/engine/layout'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { seatPosition } from '../src/renderer/engine/seating'
import { WALK_SPEED_TILES } from '../src/renderer/engine/sim'
import {
  appEnv,
  freePort,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  waitSettled
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const SPEED_PX_PER_MS = (WALK_SPEED_TILES * TILE) / 1000

let app: ElectronApplication | undefined
let userDataDir = ''

test.afterEach(async () => {
  await app?.close()
  app = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = ''
})

async function launch(
  extraArgs: string[],
  env: Record<string, string> = {}
): Promise<{ window: Page; port: number; token: string }> {
  userDataDir = makeUserDataDir()
  const port = await freePort()
  app = await electron.launch({
    args: [...extraArgs, projectRoot],
    cwd: projectRoot,
    env: { ...appEnv(userDataDir, port), ...env }
  })
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening on')
  return { window, port, token: readToken(userDataDir) }
}

const scene = (window: Page): Promise<SceneSummary> =>
  window.evaluate(
    () =>
      (
        document.querySelector('[data-testid="office-canvas"]') as unknown as {
          pixelOfficeScene: SceneSummary
        }
      ).pixelOfficeScene
  )

interface Sample {
  t: number
  chars: { key: string; x: number; y: number; state: string }[]
}

test('QA re-verify F1: demo for 90 s — no jump except onto a seat (snaps counted) @perf', async () => {
  test.setTimeout(180_000)
  const { window } = await launch([], { PIXEL_OFFICE_DEMO: '1' })
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '20', {
    timeout: 30_000
  })
  await window.evaluate(() => {
    const w = window as unknown as { __qaS: unknown[]; __qaOn: boolean }
    w.__qaS = []
    w.__qaOn = true
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const tick = (): void => {
      w.__qaS.push({
        t: performance.now(),
        chars: el.pixelOfficeScene.characters.map((c) => ({
          key: c.key,
          x: c.x,
          y: c.y,
          state: c.state
        }))
      })
      if (w.__qaOn) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await new Promise((r) => setTimeout(r, 90_000))
  const samples = await window.evaluate(() => {
    const w = window as unknown as { __qaS: Sample[]; __qaOn: boolean }
    w.__qaOn = false
    return w.__qaS
  })
  expect(samples.length).toBeGreaterThan(90 * 40)
  const jumps: { key: string; d: number; state: string }[] = []
  let walkingFrames = 0
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]
    const b = samples[i]
    const allowed = SPEED_PX_PER_MS * Math.min(b.t - a.t, 100) + 3
    for (const c of b.chars) {
      if (c.state !== 'seated' && c.state !== 'atPlace') walkingFrames++
      const p = a.chars.find((q) => q.key === c.key)
      if (!p) continue
      const d = Math.hypot(c.x - p.x, c.y - p.y)
      if (d > allowed) jumps.push({ key: c.key, d: Math.round(d), state: c.state })
    }
  }
  const result = {
    seconds: (samples.at(-1)!.t - samples[0].t) / 1000,
    frames: samples.length,
    walkingCharacterFrames: walkingFrames,
    snaps: jumps
  }
  console.log(`[QA US-004 re-verify] demo 90 s: ${JSON.stringify(result)}`)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(
    join(EVIDENCE_DIR, 'US-004-qa-reverify-demo-90s.json'),
    JSON.stringify(result, null, 2)
  )
  expect(walkingFrames).toBeGreaterThan(1000)
  expect(jumps.filter((j) => j.state !== 'seated')).toEqual([])
})

/** World px sprite box of a character drawn at (x, y) in `pose`. */
const spriteBox = (x: number, y: number, pose: Pose): Box => ({
  x: x + POSE_OFFSET[pose].x,
  y: y + POSE_OFFSET[pose].y,
  w: CHARACTER_WIDTH,
  h: CHARACTER_HEIGHT
})

interface Box {
  x: number
  y: number
  w: number
  h: number
}

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

async function fillOffice(window: Page, port: number, token: string): Promise<void> {
  const names = [
    'billing-service-api-gateway',
    'pixel',
    'frontend-dashboard-react-app',
    'infra',
    'data-pipeline-etl-jobs-nightly',
    'docs',
    'mobile-client-ios-swift-ui',
    'ml-training-cluster',
    'waiting-project'
  ]
  const send = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(port, token, body)).status).toBe(202)
  }
  for (let i = 0; i < names.length; i++) {
    const s = `lbl-${i}`
    const base = { session_id: s, cwd: `/Users/dev/work/${names[i]}` }
    await send({ ...base, hook_event_name: 'SessionStart' })
    for (const a of ['a1', 'a2', 'a3']) {
      await send({
        ...base,
        hook_event_name: 'SubagentStart',
        agent_id: `${s}-${a}`,
        agent_type: 'helper'
      })
    }
  }
  // Rack and bookshelf users from clusters 0 and 3 (the old m15 overlap spots).
  const pre = async (s: number, a: string, tool: string): Promise<void> =>
    send({
      session_id: `lbl-${s}`,
      cwd: `/Users/dev/work/${names[s]}`,
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: `${s}-${a}-${tool}`,
      tool_input: { command: 'echo hi', url: 'https://example.invalid/' },
      agent_id: `lbl-${s}-${a}`,
      agent_type: 'helper'
    })
  await pre(0, 'a1', 'WebFetch')
  await pre(0, 'a2', 'WebSearch')
  await pre(3, 'a1', 'Bash')
  await pre(3, 'a2', 'Bash')
  await pre(1, 'a1', 'Bash')
  await pre(2, 'a3', 'WebFetch')
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '32', {
    timeout: 30_000
  })
  await waitSettled(window, 60_000)
}

for (const dprArg of ['', '1', '1.5', '2']) {
  test(`QA re-verify m15: labels at real window sizes, dpr ${dprArg || 'native'} — nothing covered; gaps measured`, async () => {
    test.setTimeout(240_000)
    const { window, port, token } = await launch(
      dprArg ? [`--force-device-scale-factor=${dprArg}`] : []
    )
    await fillOffice(window, port, token)
    const rows: Record<string, unknown>[] = []
    const problems: string[] = []
    for (const [cw, ch] of [
      [496, 320],
      [640, 420],
      [800, 500],
      [1000, 640],
      [1280, 800],
      [1600, 1000]
    ]) {
      await app!.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1]),
        [cw, ch]
      )
      await expect
        .poll(async () => (await scene(window)).view?.width ?? 0, { timeout: 5_000 })
        .toBeGreaterThan(0)
      await window.waitForTimeout(400)
      const summary = await scene(window)
      const view = summary.view!
      const actual = await window.evaluate(() => [globalThis.innerWidth, globalThis.innerHeight])
      const toWorld = (b: Box): Box => ({
        x: (b.x - view.left * view.dpr) / view.scale,
        y: (b.y - view.top * view.dpr) / view.scale,
        w: b.w / view.scale,
        h: b.h / view.scale
      })
      const nameplates = summary.labels.filter((l) => l.kind === 'nameplate')
      const plus = summary.labels.find((l) => l.kind === 'overflow')
      expect(nameplates.length).toBe(8)
      expect(plus?.text).toBe('+1')
      // 1. No label covers a character that is not walking.
      for (const l of summary.labels) {
        const box = toWorld(l)
        for (const c of summary.characters) {
          if (c.state !== 'seated' && c.state !== 'atPlace') continue
          if (intersects(box, spriteBox(c.x, c.y, c.pose as Pose)))
            problems.push(`${cw}x${ch}: ${l.kind} "${l.text}" covers ${c.key} (${c.state})`)
        }
      }
      // 2. Glanceability: gaps (world px) from each label to its own cluster vs the next row.
      const gaps = CLUSTERS.map((cluster) => {
        const l = nameplates.find((n) => {
          const cx = toWorld(n).x + toWorld(n).w / 2
          return (
            Math.abs(cx - cluster.nameplatePx.x) < 2 &&
            Math.abs(toWorld(n).y + toWorld(n).h / 2 - cluster.nameplatePx.y) < 2
          )
        })
        if (!l) return { cluster: cluster.index, missing: true }
        const box = toWorld(l)
        const own = cluster.seats
          .filter((s) => s.index >= 2)
          .map((s) => {
            const p = seatPosition(cluster.index, { kind: 'seat', index: s.index })
            return spriteBox(p.x, p.y, p.pose)
          })
        const ownBottom = Math.max(...own.map((b) => b.y + b.h))
        const ownChairBottom = (cluster.rect.y + cluster.rect.h) * TILE
        const below = CLUSTERS[cluster.index + 4]
        let nextTop: number | undefined
        if (below) {
          nextTop = Math.min(
            ...below.seats
              .filter((s) => s.index < 2)
              .map((s) => {
                const p = seatPosition(below.index, { kind: 'seat', index: s.index })
                return spriteBox(p.x, p.y, p.pose).y
              })
          )
        }
        const plants = PLANTS.map((p) => ({
          x: p.x * TILE,
          y: p.y * TILE - 8,
          w: TILE,
          h: TILE + 8
        }))
        const plantGap = Math.min(
          ...plants
            .filter((p) => p.y > box.y && box.x < p.x + p.w + 4 && p.x < box.x + box.w + 4)
            .map((p) => p.y - (box.y + box.h)),
          Infinity
        )
        return {
          cluster: cluster.index,
          text: l.text,
          labelWorldY: [+box.y.toFixed(1), +(box.y + box.h).toFixed(1)],
          gapToOwnSeated: +(box.y - ownBottom).toFixed(1),
          gapToOwnChairs: +(box.y - ownChairBottom).toFixed(1),
          gapToNextRowHeads: nextTop === undefined ? null : +(nextTop - (box.y + box.h)).toFixed(1),
          gapToPlant: Number.isFinite(plantGap) ? +plantGap.toFixed(1) : null
        }
      })
      let plusVsCluster4: unknown = null
      if (plus) {
        const p = toWorld(plus)
        const c4 = gaps.find((g) => g.cluster === 4) as { labelWorldY?: number[] }
        const l4 = nameplates.find(
          (n) =>
            Math.abs(toWorld(n).x + toWorld(n).w / 2 - CLUSTERS[4].nameplatePx.x) < 2 &&
            Math.abs(toWorld(n).y + toWorld(n).h / 2 - CLUSTERS[4].nameplatePx.y) < 2
        )!
        const b4 = toWorld(l4)
        if (intersects(p, b4)) problems.push(`${cw}x${ch}: "+1" overlaps the cluster 4 label`)
        plusVsCluster4 = {
          plusWorld: [+p.x.toFixed(1), +p.y.toFixed(1), +p.w.toFixed(1), +p.h.toFixed(1)],
          verticalGap: +(p.y - (b4.y + b4.h)).toFixed(1),
          c4: c4.labelWorldY
        }
      }
      rows.push({
        requested: [cw, ch],
        inner: actual,
        dpr: view.dpr,
        scale: view.scale,
        font: Math.max(Math.round(11 * view.dpr), Math.round(6 * view.scale)),
        gaps,
        plusVsCluster4
      })
      await window.getByTestId('office-view').screenshot({
        path: join(
          EVIDENCE_DIR,
          `US-004-qa-reverify-labels-dpr${dprArg || 'native'}-${actual[0]}x${actual[1]}.png`
        )
      })
    }
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    writeFileSync(
      join(EVIDENCE_DIR, `US-004-qa-reverify-labels-dpr${dprArg || 'native'}.json`),
      JSON.stringify(rows, null, 2)
    )
    console.log(`[QA US-004 re-verify] labels dpr ${dprArg || 'native'}: ${JSON.stringify(rows)}`)
    expect(problems).toEqual([])
  })
}
