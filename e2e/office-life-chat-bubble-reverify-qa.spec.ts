// office-life integration QA re-verify (US-004 T3 / integration E2E F1), built app.
// Full office: all 8 clusters occupied (one resting main agent each), two sessions wait
// for an approval from the start and two more start waiting mid-run (their clusters' floor
// highlight appears while chats are going on). A 20 ms in-page sampler checks every chat bubble:
// default slot only (slot 0), never inside a waiting cluster's highlight, never on a label or a
// real bubble; and counts chats and chat-bubble frames. Run at two window sizes, DPR forced to 2.
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import { chatKeepOut } from '../src/renderer/engine/bubbles'
import { CLUSTERS } from '../src/renderer/engine/layout'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { rmSync } from 'node:fs'
import {
  NO_BREAKS,
  appEnv,
  freePort,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  writePrefs
} from './helpers'

let launched: { port: number; dispose: () => Promise<void> } | undefined
let token = ''
/** Routine speed (E2E probe); QA_SPEED overrides the suite's ×10. */
const SPEED = Number(process.env['QA_SPEED'] ?? 10)

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

type Box = { x: number; y: number; w: number; h: number }
const canvas = (window: Page): Locator => window.getByTestId('office-canvas')
const scene = (window: Page): Promise<SceneSummary> =>
  canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
const ev = (
  name: string,
  s: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  hook_event_name: name,
  session_id: s,
  cwd: `/Users/dev/work/${s}`,
  ...extra
})
async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}
async function ask(s: string): Promise<void> {
  await send(
    ev('PreToolUse', s, {
      tool_name: 'Edit',
      tool_use_id: `edit-${s}`,
      tool_input: { file_path: '/Users/dev/work/src/app.ts' }
    })
  )
  await send(
    ev('Notification', s, {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Edit'
    })
  )
}

/** Device px highlight of every cluster at the current view. */
function zonesByCluster(s: SceneSummary): Record<number, Box> {
  const v = s.view!
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  const out: Record<number, Box> = {}
  for (const c of CLUSTERS) {
    const [r] = chatKeepOut([c.index])
    const x = Math.round(ox + r.x * v.scale)
    const y = Math.round(oy + r.y * v.scale)
    out[c.index] = {
      x,
      y,
      w: Math.round(ox + (r.x + r.w) * v.scale) - x,
      h: Math.round(oy + (r.y + r.h) * v.scale) - y
    }
  }
  return out
}

const SAMPLER = `(() => {
  const c = document.querySelector('[data-testid="office-canvas"]')
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  const g = (window.__qa = { samples: 0, chatFrames: 0, lingerFrames: 0, lingerChats: {}, bubbleFrames: 0, starts: 0, chatKeys: {},
    lifted: [], zoneHits: [], labelHits: [], realHits: [], waitingClusters: {}, bubbleChats: {} })
  let inChat = new Set()
  g.timer = setInterval(() => {
    const s = c.pixelOfficeScene
    g.samples++
    const now = new Set(s.characters.filter((x) => x.routine === 'chat').map((x) => x.key))
    for (const k of now) if (!inChat.has(k)) { g.starts++; g.chatKeys[k] = (g.chatKeys[k] || 0) + 1 }
    inChat = now
    if (now.size) g.chatFrames++
    const lingering = s.characters.filter((x) => x.routine === 'chat' && x.state === 'atPlace')
    if (lingering.length) g.lingerFrames++
    for (const x of lingering) g.lingerChats[x.key + '#' + (g.chatKeys[x.key] || 0)] = 1
    const waiting = new Set(s.characters.filter((x) => x.attention === 'waiting').map((x) => x.cluster))
    for (const w of waiting) g.waitingClusters[w] = 1
    const zones = [...waiting].map((w) => window.__qaZones[w])
    const chats = s.bubbles.filter((b) => b.kind === 'chat')
    if (chats.length) g.bubbleFrames++
    for (const b of chats) {
      g.bubbleChats[b.key + '#' + (g.chatKeys[b.key] || 0)] = 1
      if (b.slot !== 0 && g.lifted.length < 20) g.lifted.push(b.key + ' slot ' + b.slot)
      for (const z of zones) if (hit(b, z) && g.zoneHits.length < 20) g.zoneHits.push(b.key + ' in ' + JSON.stringify(z))
      for (const l of s.labels) if (hit(b, l) && g.labelHits.length < 20) g.labelHits.push(b.key + ' on label')
      for (const r of s.bubbles) if (r.kind !== 'chat' && hit(b, r) && g.realHits.length < 20) g.realHits.push(b.key + ' over ' + r.key)
    }
  }, 20)
  return true
})()`
interface Sampled {
  samples: number
  chatFrames: number
  lingerFrames: number
  lingerChats: Record<string, number>
  bubbleFrames: number
  starts: number
  chatKeys: Record<string, number>
  lifted: string[]
  zoneHits: string[]
  labelHits: string[]
  realHits: string[]
  waitingClusters: Record<string, number>
  bubbleChats: Record<string, number>
}

for (const [w, h] of [
  [1440, 900],
  [760, 520]
] as const) {
  test(`QA re-verify F1: full office ${w}x${h}, waits mid-chat — chat bubbles default slot only, never in a waiting highlight`, async () => {
    test.setTimeout(240_000)
    const userDataDir = makeUserDataDir()
    writePrefs(userDataDir, NO_BREAKS)
    const port = await freePort()
    const app = await electron.launch({
      args: ['--force-device-scale-factor=2', projectRoot],
      cwd: projectRoot,
      env: appEnv(userDataDir, port)
    })
    launched = {
      port,
      dispose: async () => {
        await app.close()
        rmSync(userDataDir, { recursive: true, force: true })
      }
    }
    const window = await app.firstWindow()
    token = readToken(userDataDir)
    await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await app.evaluate(
      ({ BrowserWindow }, size) =>
        BrowserWindow.getAllWindows()[0]!.setContentSize(size[0], size[1]),
      [w, h] as const
    )
    const ids = CLUSTERS.map((c) => `qa${c.index}`)
    for (const s of ids) await send(ev('SessionStart', s))
    await ask(ids[0]!)
    await ask(ids[5]!)
    await expect(canvas(window)).toHaveAttribute('data-characters', String(ids.length))
    await expect
      .poll(
        async () => (await scene(window)).characters.filter((c) => c.state !== 'seated').length,
        {
          timeout: 30_000
        }
      )
      .toBe(0)
    const s0 = await scene(window)
    const clusters = new Set(s0.characters.map((c) => c.cluster))
    expect(clusters.size).toBe(CLUSTERS.length)
    expect(s0.overflow).toBe(0)
    const view = s0.view!
    console.log(`[qa] ${w}x${h} view scale ${view.scale} dpr ${view.dpr}`)
    expect(view.dpr).toBe(2)
    await window.evaluate((z) => {
      ;(window as unknown as { __qaZones: Record<number, Box> }).__qaZones = z
    }, zonesByCluster(s0))
    await window.evaluate(SAMPLER)
    await canvas(window).evaluate((el, v) => {
      ;(
        el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
      ).pixelOfficeSetRoutineSpeed(v)
    }, SPEED)
    await window.evaluate(() =>
      (
        window as unknown as {
          pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
        }
      ).pixelOffice.setPref('ambientLife', true)
    )
    // Wait for a chat, then make two more clusters wait mid-chat.
    await expect
      .poll(
        async () => (await scene(window)).characters.filter((c) => c.routine === 'chat').length,
        { timeout: 60_000, intervals: [100] }
      )
      .toBeGreaterThanOrEqual(2)
    await ask(ids[2]!)
    await ask(ids[7]!)
    await window.waitForTimeout(90_000)
    const g = await window.evaluate(() => {
      const q = (window as unknown as { __qa: Sampled & { timer: number } }).__qa
      clearInterval(q.timer)
      return { ...q }
    })
    const chats = Object.values(g.chatKeys).reduce((a, b) => a + b, 0)
    console.log(
      `[qa] ${w}x${h} ${JSON.stringify({
        samples: g.samples,
        chatStarts: g.starts,
        chats,
        chatFrames: g.chatFrames,
        lingerFrames: g.lingerFrames,
        chattersAtSpot: Object.keys(g.lingerChats).length,
        bubbleFrames: g.bubbleFrames,
        chatsWithBubble: Object.keys(g.bubbleChats).length,
        waitingClusters: Object.keys(g.waitingClusters),
        lifted: g.lifted,
        zoneHits: g.zoneHits,
        labelHits: g.labelHits,
        realHits: g.realHits
      })}`
    )
    expect(Object.keys(g.waitingClusters).length).toBe(4)
    expect(g.lifted).toEqual([])
    expect(g.zoneHits).toEqual([])
    expect(g.labelHits).toEqual([])
    expect(g.realHits).toEqual([])
    // Chats still show bubbles with every cluster occupied.
    expect(g.starts).toBeGreaterThan(0)
    expect(g.bubbleFrames).toBeGreaterThan(0)
  })
}
