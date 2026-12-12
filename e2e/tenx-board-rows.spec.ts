// tenx-board US-002: several 10x projects on the whiteboard (built app, isolated userData, real
// hook events over TCP whose `cwd` is a temp 10x project).
// - AC1: three projects → three rows in first-seen order (scene probe `board`).
// - AC3: a project whose state has `paused` → its row shows `maint ⏸ <epic>`.
// - AC4: two more sessions in the same project (its root and a subfolder) → still one row.
// - AC2: five projects → two rows + `+3`.
// - AC5: legible at every scale (row cap per view: never below 8 CSS px; scale 1 shows one row
//   + `+N`), day and night, dpr 1 and 2; screenshots → .10x/evidence/tenx-board/US-002-*.png
//   (window and board close-up).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  hookEvent,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken
} from './helpers'

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'tenx-board')
/** First-seen order of the sessions below; beta runs a maintenance story over a paused epic. */
const PROJECTS = ['alpha', 'beta-paused', 'gamma-with-a-rather-long-project-name', 'delta', 'eps']

interface Running {
  app: Awaited<ReturnType<typeof electron.launch>>
  window: Page
  port: number
  token: string
  userDataDir: string
  errors: string[]
}

let root = ''
const running: Running[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')

function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

type Board = NonNullable<SceneSummary['board']>

async function boardOf(page: Page): Promise<Board | null> {
  return (await scene(page)).board
}

function writeStates(): void {
  for (const name of PROJECTS) {
    const dir = join(root, name)
    mkdirSync(join(dir, '.10x'), { recursive: true })
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
    const state =
      name === 'beta-paused'
        ? {
            active_epic: 'maintenance',
            phase: '4',
            active_story: 'M-007',
            paused: { epic: 'tenx-board', phase: '5', story: 'US-002' }
          }
        : { active_epic: `${name}-epic`, phase: '4', active_story: 'US-002', paused: null }
    writeFileSync(join(dir, '.10x', 'state.json'), JSON.stringify(state))
  }
}

async function start(dpr?: number): Promise<Running> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [...(dpr ? [`--force-device-scale-factor=${dpr}`] : []), projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  const errors: string[] = []
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  const r = { app, window, port, token: readToken(userDataDir), userDataDir, errors }
  running.push(r)
  return r
}

async function send(r: Running, body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(r.port, r.token, body)).status).toBe(202)
}

async function setContentSize(r: Running, w: number, h: number, scale: number): Promise<void> {
  await r.app.evaluate(
    ({ BrowserWindow }, [cw, ch]) => BrowserWindow.getAllWindows()[0]!.setContentSize(cw!, ch!),
    [w, h]
  )
  await expect.poll(async () => (await scene(r.window)).view?.scale).toBe(scale)
}

async function setLocalTime(r: Running, minutes: number): Promise<void> {
  await canvas(r.window).evaluate((el, m) => {
    ;(el as unknown as { pixelOfficeSetLocalTime: (m: number) => void }).pixelOfficeSetLocalTime(m)
  }, minutes)
}

/** Sessions for the first `count` projects, in order (session `s<i>` in project i). */
async function openProjects(r: Running, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await send(r, hookEvent('SessionStart', { session_id: `s${i}`, cwd: join(root, PROJECTS[i]!) }))
  }
}

/** The board's box in CSS px of the window (for a close-up), from the probe's view. */
async function boardClip(
  r: Running
): Promise<{ x: number; y: number; width: number; height: number }> {
  const view = (await scene(r.window)).view!
  const k = view.scale / view.dpr
  const box = await canvas(r.window).boundingBox()
  return {
    x: Math.floor((box?.x ?? 0) + 172 * k),
    y: Math.floor(box?.y ?? 0),
    width: Math.ceil(136 * k),
    height: Math.ceil(36 * k)
  }
}

/** Day and night screenshots (window + board close-up) at each `[w, h, scale]`. */
async function evidence(
  r: Running,
  tag: string,
  sizes: readonly (readonly [number, number, number])[],
  check: (board: Board, scale: number, dpr: number) => void
): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  for (const [w, h, scale] of sizes) {
    await setContentSize(r, w, h, scale)
    const dpr = (await scene(r.window)).view!.dpr
    for (const [name, minutes] of [
      ['day', 12 * 60],
      ['night', 22 * 60]
    ] as const) {
      await setLocalTime(r, minutes)
      await expect.poll(async () => (await scene(r.window)).lighting.phase).toBe(name)
      await expect
        .poll(async () => (await boardOf(r.window))?.labels.length ?? 0)
        .toBeGreaterThan(0)
      check((await boardOf(r.window))!, scale, dpr)
      await r.window.waitForTimeout(300)
      const file = `US-002-${tag}-${name}-scale${scale}${dpr === 1 ? '' : `-dpr${dpr}`}`
      await r.window.screenshot({ path: join(EVIDENCE_DIR, `${file}.png`) })
      await r.window.screenshot({
        path: join(EVIDENCE_DIR, `${file}-board.png`),
        clip: await boardClip(r)
      })
    }
  }
  await setLocalTime(r, 12 * 60)
}

/** AC5: every written row is at least 8 CSS px, with the phase / maintenance mark visible. */
function legible(board: Board, scale: number, dpr: number): void {
  for (const l of board.labels) expect(l.size).toBeGreaterThanOrEqual(8 * dpr)
  const cap = (dpr === 1 && scale === 1) || (dpr === 2 && scale === 2) ? 2 : 3
  expect(board.labels.length).toBeLessThanOrEqual(cap)
  for (const l of board.labels) {
    if (l.text.startsWith('+')) continue
    expect(l.text).toMatch(/P4 build|maint ⏸/)
  }
}

/** Scale 3 at dpr 1 needs a 1440 × 816 office: only when the screen is big enough. */
async function fitsScale3(r: Running): Promise<boolean> {
  const area = await r.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize)
  return area.width >= 1500 && area.height >= 900
}

test.beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-rows-e2e-')))
  writeStates()
})

test.afterAll(async () => {
  const errors: string[] = []
  for (const r of running.splice(0)) {
    errors.push(...r.errors)
    await r.app.close().catch(() => undefined)
    rmSync(r.userDataDir, { recursive: true, force: true })
  }
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
})

test('AC1 / AC3 / AC4 / AC2 / AC5: rows in first-seen order, paused marker, one row per project, +N, legible (dpr 1)', async () => {
  const r = await start()
  await setContentSize(r, 1000, 640, 2)

  // AC1 + AC3: three projects → three rows, first-seen order; beta shows maint ⏸ <epic>.
  await openProjects(r, 3)
  await expect
    .poll(async () => (await boardOf(r.window))?.rows.map((x) => x.project), { timeout: 8_000 })
    .toEqual(PROJECTS.slice(0, 3))
  let board = (await boardOf(r.window))!
  expect(board.more).toBe(0)
  expect(board.rows[1]).toEqual({
    project: 'beta-paused',
    phaseLabel: 'P4 build',
    epic: 'maintenance',
    story: 'M-007',
    status: 'ok',
    paused: 'tenx-board'
  })
  expect(board.rows[0]!.paused).toBeUndefined()
  await expect
    .poll(async () => (await boardOf(r.window))?.labels.map((l) => l.text))
    .toEqual([
      'alpha · alpha-epic · P4 build · US-002',
      'beta-paused · maint ⏸ tenx-board · P4 build',
      expect.stringMatching(/^gamma-with-a-rather-long-project-name/)
    ])

  // AC4: two more sessions in alpha (its root and a subfolder) → still one alpha row, same order.
  await send(r, hookEvent('SessionStart', { session_id: 'a2', cwd: join(root, 'alpha') }))
  await send(
    r,
    hookEvent('SessionStart', { session_id: 'a3', cwd: join(root, 'alpha', 'src', 'deep') })
  )
  await expect
    .poll(async () => (await scene(r.window)).characters.map((c) => c.sessionId))
    .toEqual(expect.arrayContaining(['a2', 'a3']))
  await r.window.waitForTimeout(1_800)
  board = (await boardOf(r.window))!
  expect(board.rows.map((x) => x.project)).toEqual(PROJECTS.slice(0, 3))
  // No full path ever reaches the renderer.
  expect(JSON.stringify(await scene(r.window))).not.toContain(root)

  // AC5 evidence: three projects, scales 1 / 2 (/ 3 when the screen allows), day and night.
  const sizes: [number, number, number][] = [
    [600, 400, 1],
    [1000, 640, 2]
  ]
  if (await fitsScale3(r)) sizes.push([1500, 900, 3])
  await evidence(r, 'three', sizes, (b, scale, dpr) => {
    legible(b, scale, dpr)
    // Scale 1: one row + "+2" (fewer rows rather than unreadable ones).
    if (scale === 1) expect(b.labels.map((l) => l.text)).toEqual(['alpha P4 build', '+2'])
    else expect(b.labels).toHaveLength(3)
  })

  // AC2: five projects → two rows + "+3".
  await setContentSize(r, 1000, 640, 2)
  await openProjects(r, 5)
  await expect.poll(async () => (await boardOf(r.window))?.more, { timeout: 8_000 }).toBe(3)
  board = (await boardOf(r.window))!
  expect(board.rows.map((x) => x.project)).toEqual(PROJECTS.slice(0, 2))
  await expect
    .poll(async () => (await boardOf(r.window))?.labels.map((l) => l.text).at(-1))
    .toBe('+3')
  await evidence(r, 'five', sizes, (b, scale, dpr) => {
    legible(b, scale, dpr)
    expect(b.labels.at(-1)!.text).toBe(scale === 1 ? '+4' : '+3')
  })
})

test('AC3 / AC5 at dpr 2: paused row and +N legible at scale 2 and 3, day and night', async () => {
  const r = await start(2)
  await setContentSize(r, 500, 330, 2)
  await openProjects(r, 2)
  await expect
    .poll(async () => (await boardOf(r.window))?.rows.map((x) => x.project), { timeout: 8_000 })
    .toEqual(PROJECTS.slice(0, 2))
  await evidence(
    r,
    'paused',
    [
      [500, 330, 2],
      [750, 450, 3]
    ],
    (b, scale, dpr) => {
      expect(dpr).toBe(2)
      legible(b, scale, dpr)
      expect(b.labels).toHaveLength(2)
      expect(b.labels[1]!.text).toContain('maint ⏸')
    }
  )
  await openProjects(r, 5)
  await expect.poll(async () => (await boardOf(r.window))?.more, { timeout: 8_000 }).toBe(3)
  await evidence(r, 'five', [[750, 450, 3]], (b, scale, dpr) => {
    legible(b, scale, dpr)
    expect(b.labels.map((l) => l.text).at(-1)).toBe('+3')
  })
})
