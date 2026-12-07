// QA (glanceability US-001): independent checks of the approval marker's visibility in the built
// app at DPR 1, 1.5 and 2 (the SDE spec covers DPR 1 and 2 only). A crowded office: 8 sessions,
// each with main at the rack (Bash) and a reading subagent; 4 get a permission_prompt without
// agent_id, so both agents of those sessions are scoped (8 markers). At a small and a medium
// window, every marker is painted in the reserved highlight colour where `markerPosition` says,
// no nameplate covers it, and the character's own approval bubble sits above it (box bottom at or
// above the marker top, tail tip on the marker top). Other characters' bubbles over a marker are
// recorded only (glanceability US-008 AC1, m21). Screenshots: US-001-qa-markers-*.png.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { _electron as electron, expect, test, type Page } from '@playwright/test'
import type { Pose } from '../src/renderer/engine/characters'
import { MARKER_HEIGHT, MARKER_WIDTH, markerPosition } from '../src/renderer/engine/cues'
import { HIGHLIGHT, HIGHLIGHT_LIGHT } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  waitSettled
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')

type Box = { x: number; y: number; w: number; h: number }
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

/** Colour of world pixel (wx, wy) on the world canvas. */
function worldPixel(window: Page, wx: number, wy: number): Promise<string> {
  return window.getByTestId('office-canvas').evaluate(
    (el, [x, y]) => {
      const c = el as HTMLCanvasElement
      const s = Number(c.dataset['scale'])
      const d = c
        .getContext('2d')!
        .getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
      return `#${[d[0], d[1], d[2]].map((v) => v!.toString(16).padStart(2, '0')).join('')}`
    },
    [wx, wy] as const
  )
}

for (const dpr of ['1', '1.5', '2']) {
  test(`QA dpr ${dpr}: markers visible, never under a nameplate; own approval bubble above the marker`, async () => {
    test.setTimeout(120_000)
    const errors: string[] = []
    const userDataDir = makeUserDataDir()
    const port = await freePort()
    const app = await electron.launch({
      args: [`--force-device-scale-factor=${dpr}`, projectRoot],
      cwd: projectRoot,
      env: appEnv(userDataDir, port)
    })
    try {
      const window = await app.firstWindow()
      window.on('pageerror', (e) => errors.push(String(e)))
      window.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text())
      })
      await expect(window.getByRole('status')).toContainText('listening on')
      const token = readToken(userDataDir)
      const send = async (body: Record<string, unknown>): Promise<void> => {
        expect((await postEvent(port, token, body)).status).toBe(202)
      }
      for (let i = 0; i < 8; i++) {
        const sid = `qa-${i}`
        const base = {
          session_id: sid,
          cwd: `/Users/dev/work/${'long-project-name-'.repeat(2)}${i}`,
          permission_mode: 'default'
        }
        await send({ ...base, hook_event_name: 'SessionStart' })
        await send({
          ...base,
          hook_event_name: 'SubagentStart',
          agent_id: `${sid}-s`,
          agent_type: 'helper'
        })
        await send({
          ...base,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_use_id: `${sid}-b`,
          tool_input: { command: 'make' }
        })
        await send({
          ...base,
          hook_event_name: 'PreToolUse',
          tool_name: 'Read',
          tool_use_id: `${sid}-r`,
          tool_input: { file_path: '/x/README.md' },
          agent_id: `${sid}-s`,
          agent_type: 'helper'
        })
        if (i % 2 === 1) {
          await send({
            ...base,
            hook_event_name: 'Notification',
            notification_type: 'permission_prompt',
            message: 'Claude needs your permission to use Bash'
          })
        }
      }
      await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '16', {
        timeout: 20_000
      })
      await waitSettled(window, 60_000)
      await expect(window.getByTestId('waiting-chip')).toHaveText('4 waiting')

      const problems: string[] = []
      // Other characters' bubbles over a marker: a known crowd limitation owned by glanceability
      // US-008 AC1 (m21, other heads as soft obstacles). Recorded, not asserted, here.
      const covered: string[] = []
      for (const [cw, ch] of [
        [496, 320],
        [1000, 640]
      ] as const) {
        await app.evaluate(
          ({ BrowserWindow }, size) =>
            BrowserWindow.getAllWindows()[0]!.setContentSize(size[0], size[1]),
          [cw, ch]
        )
        await sleep(500)
        const s = await scene(window)
        const v = s.view!
        const where = `${cw}x${ch}@${v.dpr}`
        mkdirSync(EVIDENCE_DIR, { recursive: true })
        await window.getByTestId('office-view').screenshot({
          path: join(EVIDENCE_DIR, `US-001-qa-markers-dpr${dpr}-${cw}x${ch}.png`)
        })
        const waiting = s.characters.filter((c) => c.attention === 'waiting')
        if (waiting.length !== 8) problems.push(`${where}: ${waiting.length} marked`)
        for (const c of waiting) {
          const pose = c.pose as Pose
          // Union of both pulse frames (frame 1 bobs 1 px up), world px → overlay device px.
          const top = markerPosition({ x: c.x, y: c.y, pose }, 1)
          const bottom = markerPosition({ x: c.x, y: c.y, pose }, 0)
          const box: Box = {
            x: Math.round(v.left * v.dpr) + top.x * v.scale,
            y: Math.round(v.top * v.dpr) + top.y * v.scale,
            w: MARKER_WIDTH * v.scale,
            h: (bottom.y + MARKER_HEIGHT - top.y) * v.scale
          }
          const colour = await worldPixel(window, bottom.x + 2, bottom.y + 2)
          if (![HIGHLIGHT, HIGHLIGHT_LIGHT].includes(colour)) {
            problems.push(`${where}: ${c.key} marker pixel ${colour}`)
          }
          for (const l of s.labels) {
            if (intersects(box, l))
              problems.push(`${where}: label ${l.sessionId} covers ${c.key} marker`)
          }
          for (const b of s.bubbles) {
            if (b.key === c.key) continue
            if (intersects(box, b))
              covered.push(`${where}: ${b.kind} bubble ${b.key} covers ${c.key} marker`)
          }
          const own = s.bubbles.find((b) => b.key === c.key && b.kind === 'approval')
          if (!own) {
            problems.push(`${where}: ${c.key} has no approval bubble`)
            continue
          }
          if (own.y + own.h > box.y + 1) {
            problems.push(
              `${where}: own bubble of ${c.key} overlaps its marker (bottom ${own.y + own.h} > ${box.y})`
            )
          }
          if (Math.abs(own.tipY - box.y) > Math.max(2, v.scale)) {
            problems.push(`${where}: tip of ${c.key} at y ${own.tipY}, marker top ${box.y}`)
          }
        }
      }
      if (covered.length > 0) {
        console.log(`[US-001 QA dpr ${dpr}] markers under other bubbles (US-008):`, covered)
        test.info().annotations.push({ type: 'US-008 m21', description: covered.join('; ') })
      }
      expect(problems).toEqual([])
      expect(errors).toEqual([])
    } finally {
      await app.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })
}
