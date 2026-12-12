// QA (office-renderer US-002): gaps beyond e2e/characters.spec.ts — rapid churn of sessions and
// subagents over socket + TCP, pixel-exact layering of characters vs monitors/backrests in both
// cluster rows against an independent reference, nameplate sanitizing through the real ingest
// path, the read-only `pixelOfficeScene` getter, and the US-001 carry-overs m1 (minimum size at
// DPR 1 / 1.5 / 2) and m2 (Escape order and focus). Built app, isolated userData.
import { rmSync } from 'node:fs'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  renderCharacter
} from '../src/renderer/engine/characters'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../src/renderer/engine/layout'
import { PALETTES } from '../src/renderer/engine/palette'
import { blit, paintRoom, type PixelBuffer } from '../src/renderer/engine/room'
import { FOREGROUND_PROPS, type SceneSummary } from '../src/renderer/engine/scene'
import type { OfficeState } from '../src/shared/types'
import {
  appEnv,
  curlSocketPost,
  freePort,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled
} from './helpers'

interface Launched {
  app: ElectronApplication
  window: Page
  userDataDir: string
  port: number
  token: string
  errors: string[]
}

let current: Launched | undefined

test.afterEach(async () => {
  if (!current) return
  await current.app.close()
  rmSync(current.userDataDir, { recursive: true, force: true })
  current = undefined
})

async function start(extraArgs: string[] = []): Promise<Page> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [...extraArgs, projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  const errors: string[] = []
  window.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  window.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
  current = { app, window, userDataDir, port, token: readToken(userDataDir), errors }
  return window
}

let viaSocket = false
async function send(body: Record<string, unknown>): Promise<void> {
  viaSocket = !viaSocket
  const c = current!
  if (viaSocket) {
    expect(await curlSocketPost(socketPathOf(c.userDataDir), c.token, JSON.stringify(body))).toBe(
      202
    )
  } else {
    expect((await postEvent(c.port, c.token, body)).status).toBe(202)
  }
}

const ev = (
  name: string,
  session: string,
  extra: Record<string, unknown> = {},
  cwd = `/Users/dev/work/${session}`
): Record<string, unknown> => ({ hook_event_name: name, session_id: session, cwd, ...extra })

function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(
    () =>
      (
        document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
          pixelOfficeScene: SceneSummary
        }
      ).pixelOfficeScene
  )
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

// ---------------------------------------------------------------------------------------------

test('QA churn: rapid concurrent add/remove of sessions and subagents ends consistent with the store', async () => {
  test.setTimeout(90_000)
  const window = await start()
  let seed = 12345
  const rand = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return seed / 2 ** 32
  }
  const live = new Map<string, string[]>()
  let nextSession = 0
  let nextAgent = 0
  for (let round = 0; round < 30; round++) {
    const batch: Record<string, unknown>[] = []
    // Each session is touched at most once per batch: events of one batch race each other
    // (e.g. a SubagentStart overtaking a SessionEnd would legitimately re-create the session).
    const touched = new Set<string>()
    for (let i = 0; i < 6; i++) {
      const ids = [...live.keys()].filter((id) => !touched.has(id))
      const r = rand()
      if (r < 0.3 || ids.length < 2) {
        const id = `churn-${nextSession++}`
        live.set(id, [])
        touched.add(id)
        batch.push(ev('SessionStart', id))
      } else if (r < 0.45) {
        const id = ids[Math.floor(rand() * ids.length)]
        touched.add(id)
        live.delete(id)
        batch.push(ev('SessionEnd', id))
      } else if (r < 0.8) {
        const id = ids[Math.floor(rand() * ids.length)]
        touched.add(id)
        const agent = `ag-${nextAgent++}`
        live.get(id)!.push(agent)
        batch.push(ev('SubagentStart', id, { agent_id: agent, agent_type: 'helper' }))
      } else {
        const id = ids[Math.floor(rand() * ids.length)]
        touched.add(id)
        const agents = live.get(id)!
        if (agents.length > 0) {
          batch.push(ev('SubagentStop', id, { agent_id: agents.shift() }))
        }
      }
    }
    // Concurrent within a batch (socket and TCP interleaved), batches back to back.
    await Promise.all(batch.map((body) => send(body)))
  }

  // Settle: the scene matches the store's snapshot (done subagents leave after the grace period).
  const check = async (): Promise<string> => {
    const [state, summary] = await window.evaluate(async () => {
      const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
        pixelOfficeScene: SceneSummary
      }
      const s = (await (
        globalThis as unknown as { pixelOffice: { getState(): Promise<unknown> } }
      ).pixelOffice.getState()) as OfficeState
      return [s, el.pixelOfficeScene] as const
    })
    const total = Object.keys(state.sessions).length
    const seated = new Set(summary.characters.map((c) => c.sessionId))
    if (seated.size !== Math.min(8, total)) return `seated ${seated.size} of ${total}`
    if (summary.overflow !== total - seated.size) return `overflow ${summary.overflow}`
    for (const id of seated) {
      if (!state.sessions[id]) return `ghost session ${id}`
      const want = Object.keys(state.sessions[id].agents).sort()
      const have = summary.characters
        .filter((c) => c.sessionId === id)
        .map((c) => c.agentId)
        .sort()
      if (JSON.stringify(want) !== JSON.stringify(have)) return `agents of ${id} differ`
      const clusters = new Set(
        summary.characters.filter((c) => c.sessionId === id).map((c) => c.cluster)
      )
      if (clusters.size !== 1) return `${id} spread over clusters`
    }
    const plates = summary.labels.filter((l) => l.kind === 'nameplate').length
    if (plates !== seated.size) return `nameplates ${plates}`
    const more = summary.labels.find((l) => l.kind === 'overflow')?.text ?? ''
    if (more !== (total > seated.size ? `+${total - seated.size}` : '')) return `+N ${more}`
    return 'ok'
  }
  // US-004: removed characters walk out (their clusters are reused once they are gone).
  await expect.poll(check, { timeout: 30_000 }).toBe('ok')
  await waitSettled(window)
  // The store holds exactly the sessions we did not end.
  const state = (await window.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<unknown> } }
    ).pixelOffice.getState()
  )) as OfficeState
  expect(Object.keys(state.sessions).sort()).toEqual([...live.keys()].sort())

  const summary = await scene(window)
  // Distinct palettes among seated sessions; no two characters on one spot.
  const palettes = new Map(summary.characters.map((c) => [c.sessionId, c.palette]))
  expect(new Set(palettes.values()).size).toBe(palettes.size)
  const spots = summary.characters.map((c) => `${c.x},${c.y}`)
  expect(new Set(spots).size).toBe(spots.length)
  await expect(canvas(window)).toHaveAttribute('data-characters', String(summary.characters.length))
  expect(current!.errors).toEqual([])
})

// ---------------------------------------------------------------------------------------------

function composeReference(summary: SceneSummary, frame: number): PixelBuffer {
  const out = paintRoom()
  for (const c of summary.characters) {
    const pose = c.pose as keyof typeof POSE_OFFSET
    const img = renderCharacter(PALETTES[c.palette], pose, frame)
    const ox = c.x + POSE_OFFSET[pose].x
    const oy = c.y + POSE_OFFSET[pose].y
    for (let y = 0; y < CHARACTER_HEIGHT; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const wx = ox + x
        const wy = oy + y
        if (wx < 0 || wy < 0 || wx >= WORLD_WIDTH || wy >= WORLD_HEIGHT) continue
        out.data.set(img.data.subarray(s, s + 4), (wy * WORLD_WIDTH + wx) * 4)
      }
    }
  }
  // Foreground props in front of every character (monitor backs, south-chair backrests).
  for (const prop of FOREGROUND_PROPS) blit(out, prop.sprite, prop.x, prop.y)
  return out
}

test('QA layering: the drawn world equals room + characters + monitors/backrests in front, in both rows', async () => {
  test.setTimeout(60_000)
  const window = await start()
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  for (let s = 0; s < 8; s++) {
    const id = `layer-${s}`
    await send(ev('SessionStart', id))
    for (let a = 1; a <= 5; a++) {
      await send(ev('SubagentStart', id, { agent_id: `${id}-a${a}`, agent_type: 'helper' }))
    }
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', String(8 * 6))
  await expect.poll(async () => (await scene(window)).labels.length).toBe(8)
  await waitSettled(window) // US-004: everyone walks in from the door first
  const summary = await scene(window)
  // Both rows and all poses present.
  expect(new Set(summary.characters.map((c) => c.pose))).toEqual(
    new Set(['sitDown', 'sitUp', 'standDown'])
  )
  const pixels = await window.evaluate(
    ({ w, h }) => {
      const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
      const s = Number(el.dataset['scale'])
      const data = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data
      const out: number[] = new Array(w * h * 4)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const src = ((y * s + (s >> 1)) * el.width + (x * s + (s >> 1))) * 4
          const dst = (y * w + x) * 4
          out[dst] = data[src]
          out[dst + 1] = data[src + 1]
          out[dst + 2] = data[src + 2]
          out[dst + 3] = data[src + 3]
        }
      }
      return out
    },
    { w: WORLD_WIDTH, h: WORLD_HEIGHT }
  )
  const exp0 = composeReference(summary, 0)
  const exp1 = composeReference(summary, 1)
  const bad: string[] = []
  for (let i = 0; i < WORLD_WIDTH * WORLD_HEIGHT; i++) {
    const o = i * 4
    const same = (e: PixelBuffer): boolean =>
      e.data[o] === pixels[o] && e.data[o + 1] === pixels[o + 1] && e.data[o + 2] === pixels[o + 2]
    if (!same(exp0) && !same(exp1)) bad.push(`${i % WORLD_WIDTH},${Math.floor(i / WORLD_WIDTH)}`)
  }
  expect(bad.slice(0, 20), `${bad.length} mismatching world pixels`).toEqual([])
  expect(current!.errors).toEqual([])
})

// ---------------------------------------------------------------------------------------------

test('QA nameplates: hostile project names are sanitized through ingest + renderer and drawn only on the overlay', async () => {
  const window = await start()
  const cases: { id: string; cwd: string; want: (text: string) => boolean; note: string }[] = [
    { id: 'n-bidi', cwd: '/w/evil\u202Egpj.exe', want: (t) => t === 'evilgpj.exe', note: 'bidi' },
    { id: 'n-zw', cwd: '/w/a\u200Bb\u200Cc\u2060d\uFEFFe', want: (t) => t === 'abcde', note: 'zw' },
    {
      id: 'n-filler-only',
      cwd: '/w/\u3164\u115F\u1160\uFFA0',
      want: (t) => t === 'session n-filler',
      note: 'hangul filler only → id fallback'
    },
    {
      id: 'n-markup',
      cwd: '/w/<img src=x onerror=alert(1)>',
      want: (t) => t.startsWith('<img src=x') && t.length <= 64,
      note: 'markup'
    },
    {
      id: 'n-long',
      cwd: `/w/${'verylongname'.repeat(20)}`,
      want: (t) => t.endsWith('…') && 'verylongname'.repeat(20).startsWith(t.slice(0, -1)),
      note: 'very long'
    },
    {
      id: 'n-emoji',
      cwd: '/w/\u{1F9D1}\u200D\u{1F4BB}\u{1F1F0}\u{1F1F7} pixel',
      want: (t) =>
        t.includes('🇰🇷') && t.includes('pixel') && !/[\u200B-\u200F\u202A-\u202E]/.test(t),
      note: 'emoji'
    }
  ]
  for (const c of cases) await send(ev('SessionStart', c.id, {}, c.cwd))
  await expect.poll(async () => (await scene(window)).labels.length).toBe(cases.length)
  const summary = await scene(window)
  for (const c of cases) {
    const label = summary.labels.find((l) => l.sessionId === c.id)
    expect(label, c.note).toBeDefined()
    expect(c.want(label!.text), `${c.note}: ${JSON.stringify(label!.text)}`).toBe(true)
    expect(label!.text).not.toMatch(/[\p{Cc}\p{Cf}\p{Bidi_Control}\u3164\u115F\u1160\uFFA0]/u)
  }
  // Text only via canvas: no DOM text, no new elements, nothing executed. glanceability US-005
  // adds one exception, the off-canvas character list (keyboard selection): plain buttons whose
  // accessible names are sanitized the same way; it is the only DOM text in the office.
  const dom = await window.getByTestId('office-view').evaluate((el) => {
    const list = el.querySelector('ul.office-characters')
    return {
      outside: Array.from(el.querySelectorAll('*'))
        .filter((node) => !list?.contains(node))
        .map((node) => node.tagName),
      text: (el.textContent ?? '').replace(list?.textContent ?? '', ''),
      listTags: [...new Set(Array.from(list?.querySelectorAll('*') ?? []).map((n) => n.tagName))],
      names: Array.from(list?.querySelectorAll('button') ?? []).map(
        (b) => b.getAttribute('aria-label') ?? ''
      )
    }
  })
  expect(dom.text).toBe('')
  expect(dom.outside).toEqual(['CANVAS', 'CANVAS'])
  expect(dom.listTags.sort()).toEqual(['BUTTON', 'LI'])
  expect(dom.names).toHaveLength(cases.length)
  for (const name of dom.names) {
    expect(name).not.toMatch(/[\p{Cc}\p{Cf}\p{Bidi_Control}\u3164\u115F\u1160\uFFA0]/u)
  }
  expect(await window.locator('img').count()).toBe(0)
  expect(current!.errors).toEqual([])
})

// ---------------------------------------------------------------------------------------------

test('QA pixelOfficeScene: read-only, returns copies, exposes nothing beyond the snapshot', async () => {
  const window = await start()
  await send(
    ev('SessionStart', 'scene-1', { transcript_path: '/secret/transcript.jsonl', prompt: 'SECRET' })
  )
  await send(
    ev('PreToolUse', 'scene-1', {
      tool_name: 'Bash',
      tool_use_id: 'x1',
      tool_input: { command: 'echo TOPSECRET && ls' }
    })
  )
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  await expect.poll(async () => (await scene(window)).labels.length).toBe(1)
  const result = await window.evaluate(() => {
    'use strict'
    const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
      pixelOfficeScene: SceneSummary
    }
    const desc = Object.getOwnPropertyDescriptor(el, 'pixelOfficeScene')!
    const a = el.pixelOfficeScene
    a.characters[0].x = -999
    a.characters.push({ ...a.characters[0], key: 'fake' })
    a.labels[0].text = 'mutated'
    a.overflow = 42
    let assignThrew = false
    try {
      ;(el as unknown as Record<string, unknown>)['pixelOfficeScene'] = { hacked: true }
    } catch {
      assignThrew = true
    }
    const b = el.pixelOfficeScene
    return {
      hasGetter: typeof desc.get === 'function',
      hasSetter: desc.set !== undefined,
      writable: 'writable' in desc,
      assignThrew,
      onWindow: 'pixelOfficeScene' in globalThis,
      fresh: a !== b,
      b,
      keys: Object.keys(b).sort(),
      charKeys: Object.keys(b.characters[0]).sort(),
      json: JSON.stringify(b)
    }
  })
  expect(result.hasGetter).toBe(true)
  expect(result.hasSetter).toBe(false)
  expect(result.writable).toBe(false)
  expect(result.assignThrew).toBe(true)
  expect(result.onWindow).toBe(false)
  expect(result.fresh).toBe(true)
  expect(result.b.characters).toHaveLength(1)
  expect(result.b.characters[0].x).not.toBe(-999)
  expect(result.b.labels[0].text).toBe('scene-1')
  expect(result.b.overflow).toBe(0)
  expect(result.b.board).toBeNull()
  // US-005 added `bubbles` (boxes and kinds only, never the bubble text); glanceability US-002
  // the attention clock offset (E2E only); office-life US-007 the ambient settings (booleans),
  // US-005 the lighting phase / level (enum and numbers), US-006 the effect counts (numbers);
  // tenx-board US-001 the whiteboard rows (display strings only; null here: no 10x project).
  expect(result.keys).toEqual([
    'ambient',
    'board',
    'bubbles',
    'characters',
    'clockOffsetMs',
    'effects',
    'labels',
    'lighting',
    'overflow',
    'view'
  ])
  // US-003 added the per-character action fields (action names, never tool names or targets);
  // US-004 the walking state and facing; glanceability US-002 the attention cue; office-life
  // US-003 the idle routine kind (an enum); tenx-board US-004 the 10x role (an enum) and its tag.
  expect(result.charKeys).toEqual(
    [
      'action',
      'agentId',
      'anim',
      'attention',
      'cluster',
      'facing',
      'key',
      'palette',
      'pose',
      'raisedHand',
      'role',
      'routine',
      'screenOn',
      'seat',
      'sessionId',
      'state',
      'tag',
      'x',
      'y'
    ].sort()
  )
  for (const secret of ['SECRET', 'TOPSECRET', 'transcript', '/Users/dev', 'echo', 'Bash']) {
    expect(result.json).not.toContain(secret)
  }
})

// ---------------------------------------------------------------------------------------------

for (const dpr of [1, 1.5, 2]) {
  test(`QA m1: at DPR ${dpr} the window cannot shrink below the room; the whole room stays visible`, async () => {
    const window = await start([`--force-device-scale-factor=${dpr}`])
    expect(await window.evaluate(() => devicePixelRatio)).toBe(dpr)
    for (const [w, h] of [
      [100, 100],
      [300, 600],
      [900, 150]
    ]) {
      await current!.app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setContentSize(size.w, size.h),
        { w, h }
      )
      await window.waitForTimeout(250)
      const content = await current!.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getContentSize()
      )
      expect(content[0], `${w}x${h}`).toBeGreaterThanOrEqual(496)
      expect(content[1], `${w}x${h}`).toBeGreaterThanOrEqual(320)
      const geo = await window.evaluate(() => {
        const c = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
        const r = c.getBoundingClientRect()
        const v = document.querySelector<HTMLElement>('[data-testid="office-view"]')!
        const vr = v.getBoundingClientRect()
        const s = document.querySelector<HTMLElement>('.status-bar')!.getBoundingClientRect()
        return {
          scale: Number(c.dataset['scale']),
          backing: [c.width, c.height],
          rect: [r.left, r.top, r.right, r.bottom],
          view: [vr.left, vr.top, vr.right, vr.bottom],
          statusTop: s.top,
          statusH: s.height,
          statusBottom: s.bottom,
          inner: [innerWidth, innerHeight]
        }
      })
      expect(geo.scale).toBeGreaterThanOrEqual(1)
      expect(geo.backing).toEqual([480 * geo.scale, 272 * geo.scale])
      // Entirely inside the office view, above the status bar (not clipped).
      expect(geo.rect[0]).toBeGreaterThanOrEqual(geo.view[0] - 0.01)
      expect(geo.rect[1]).toBeGreaterThanOrEqual(geo.view[1] - 0.01)
      expect(geo.rect[2]).toBeLessThanOrEqual(geo.view[2] + 0.01)
      expect(geo.rect[3]).toBeLessThanOrEqual(geo.statusTop + 0.01)
      // Status bar stays one line at the bottom.
      expect(geo.statusH).toBeLessThan(40)
      expect(Math.abs(geo.statusBottom - geo.inner[1])).toBeLessThanOrEqual(1)
    }
  })
}

// ---------------------------------------------------------------------------------------------

test('QA m2: Escape with a preview kept in a closed drawer does nothing; Cancel returns focus; Escape order holds', async () => {
  const window = await start()
  await openDrawer(window)
  const drawer = window.getByRole('complementary', { name: 'Panels' })
  const toggle = window.getByRole('button', { name: 'Toggle panels' })
  const install = drawer.getByRole('button', { name: 'Install hooks', exact: true })
  await install.click()
  const preview = drawer.getByRole('dialog')
  await expect(preview).toBeVisible()

  // Close the drawer with the preview open; Escape on the closed drawer must not cancel it.
  await toggle.click()
  await expect(drawer).toBeHidden()
  await window.keyboard.press('Escape')
  await toggle.click()
  await expect(drawer).toBeVisible()
  await expect(preview).toBeVisible()

  // Escape with focus on Confirm cancels (does not confirm), focus back on Install.
  await preview.getByRole('button', { name: 'Confirm' }).focus()
  await window.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expect(install).toBeFocused()
  await expect(drawer.getByTestId('hooks-status')).toHaveText('Not installed')
  await expect(drawer).toBeVisible()

  // The Cancel button also returns focus to Install.
  await install.click()
  await expect(preview).toBeVisible()
  await preview.getByRole('button', { name: 'Cancel' }).click()
  await expect(preview).toBeHidden()
  await expect(install).toBeFocused()

  // Modified Escape (e.g. Cmd+Escape) does not cancel the preview.
  await install.click()
  await expect(preview).toBeVisible()
  await window.keyboard.press('Meta+Escape')
  await expect(preview).toBeVisible()

  // Escape: preview first, then the drawer, focus on the toggle; nothing written.
  await window.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expect(drawer).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(toggle).toBeFocused()
  await toggle.click()
  await expect(drawer.getByTestId('hooks-status')).toHaveText('Not installed')
  expect(current!.errors).toEqual([])
})
