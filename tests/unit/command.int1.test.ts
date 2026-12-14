// command-center INT-1: per-card arming by the card's own on-screen rect (sec CC-US003-L3/L4),
// and the folder-choice fixes carried from US-002 QA (F1 unsupported names, F2 list/choose race,
// F3 stale entries pruned before the cap).
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createCardArm,
  createLayoutPokes,
  sameRect,
  type CardRect
} from '../../src/renderer/ui/approvalArming'
import { APPROVAL_ARM_DELAY_MS } from '../../src/renderer/ui/approvalModel'
import { REMEMBERED_FOLDERS_MAX, storablePath, type RememberedFolder } from '../../src/main/prefs'
import { CHOOSE_MESSAGES, createProjectList } from '../../src/main/projects'

const rect = (left: number, top: number, width = 288, height = 110): CardRect => ({
  left,
  top,
  width,
  height
})

describe('sec L3/L4: a card arms by its own rect', () => {
  it('sameRect ignores sub-pixel noise, not a move or a resize', () => {
    expect(sameRect(rect(10, 20), rect(10.2, 19.8))).toBe(true)
    expect(sameRect(rect(10, 20), rect(10, 21))).toBe(false)
    expect(sameRect(rect(10, 20), rect(10, 20, 288, 130))).toBe(false)
    expect(sameRect(undefined, rect(0, 0))).toBe(false)
  })

  it('arms the delay after mount; never before mount', () => {
    let clock = 1_000
    const arm = createCardArm(() => clock)
    expect(arm.armsAt()).toBe(Number.POSITIVE_INFINITY)
    expect(arm.mayAnswer(rect(0, 0))).toBe(false)
    arm.mount(rect(10, 20))
    expect(arm.armsAt()).toBe(1_000 + APPROVAL_ARM_DELAY_MS)
    clock += APPROVAL_ARM_DELAY_MS - 1
    expect(arm.mayAnswer(rect(10, 20))).toBe(false)
    clock += 1
    expect(arm.mayAnswer(rect(10, 20))).toBe(true)
  })

  it('L3: its own move (a row growing above it) re-arms it from the move', () => {
    let clock = 0
    const arm = createCardArm(() => clock)
    arm.mount(rect(10, 200))
    clock = 5_000
    expect(arm.observe(rect(10, 200))).toBe(false)
    expect(arm.mayAnswer(rect(10, 200))).toBe(true)
    clock = 6_000
    expect(arm.observe(rect(10, 260))).toBe(true)
    expect(arm.armsAt()).toBe(6_000 + APPROVAL_ARM_DELAY_MS)
    expect(arm.mayAnswer(rect(10, 260))).toBe(false)
    clock = 6_000 + APPROVAL_ARM_DELAY_MS
    expect(arm.mayAnswer(rect(10, 260))).toBe(true)
  })

  it('decide with a live rect no observer reported yet: refuses and re-arms from now', () => {
    let clock = 0
    const arm = createCardArm(() => clock)
    arm.mount(rect(10, 200))
    clock = 5_000
    // The card slid up into the answered card's spot; no poke ran before the click.
    expect(arm.mayAnswer(rect(10, 90))).toBe(false)
    expect(arm.armsAt()).toBe(5_000 + APPROVAL_ARM_DELAY_MS)
    clock = 5_200
    expect(arm.mayAnswer(rect(10, 90))).toBe(false)
    clock = 5_000 + APPROVAL_ARM_DELAY_MS
    expect(arm.mayAnswer(rect(10, 90))).toBe(true)
  })

  it('L4: another run churning cards (mount / remove every 300 ms) never disarms a card that stays put', () => {
    let clock = 0
    const pokes = createLayoutPokes((run) => run())
    const still = createCardArm(() => clock)
    const stillRect = rect(40, 300)
    still.mount(stillRect)
    pokes.subscribe(() => still.observe(stillRect))
    let denied = 0
    for (clock = 1_000; clock < 30_000; clock += 300) {
      // A churned card mounts (its own arm), then goes away: each pokes every card.
      const churned = createCardArm(() => clock)
      churned.mount(rect(500, 120))
      pokes.poke()
      clock += 150
      pokes.poke()
      if (!still.mayAnswer(stillRect)) denied++
    }
    expect(denied).toBe(0)
    expect(still.armsAt()).toBe(APPROVAL_ARM_DELAY_MS)
  })

  it('a walking card stays unarmed until the delay after its last move', () => {
    let clock = 0
    const arm = createCardArm(() => clock)
    arm.mount(rect(0, 0))
    let x = 0
    for (clock = 100; clock <= 6_100; clock += 16) arm.observe(rect(++x, 0))
    expect(arm.mayAnswer(rect(x, 0))).toBe(false)
    clock = 6_100 + APPROVAL_ARM_DELAY_MS
    expect(arm.mayAnswer(rect(x, 0))).toBe(true)
  })

  it('layout pokes: coalesced per flush, no work without a card', () => {
    const queued: Array<() => void> = []
    const pokes = createLayoutPokes((run) => queued.push(run))
    pokes.poke()
    expect(queued).toHaveLength(0)
    let heard = 0
    const off = pokes.subscribe(() => heard++)
    pokes.poke()
    pokes.poke()
    expect(queued).toHaveLength(1)
    queued.shift()!()
    expect(heard).toBe(1)
    pokes.poke()
    expect(queued).toHaveLength(1)
    off()
    queued.shift()!()
    expect(heard).toBe(1)
  })
})

describe('US-002 QA fixes', () => {
  let base: string
  let home: string
  let stored: RememberedFolder[] | undefined
  const uid = process.getuid!()
  const pickOf = (path: string) => async (): Promise<string> => path

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-int1-')))
    home = join(base, 'home')
    mkdirSync(join(home, 'work', 'app'), { recursive: true })
    mkdirSync(join(home, 'work', 'other'), { recursive: true })
    stored = undefined
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('storablePath: absolute, no control characters, ≤ 1024 units and bytes', () => {
    expect(storablePath('/Users/me/app')).toBe(true)
    expect(storablePath('relative')).toBe(false)
    expect(storablePath('/a\nb')).toBe(false)
    expect(storablePath('/a\tb')).toBe(false)
    expect(storablePath('/a\u007fb')).toBe(false)
    expect(storablePath(`/${'a'.repeat(1023)}`)).toBe(true)
    expect(storablePath(`/${'é'.repeat(512)}`)).toBe(false)
    expect(storablePath(42)).toBe(false)
  })

  it('F1: a chosen folder with a tab or newline in its name is refused as unsupported (in-memory storage too)', async () => {
    const projects = createProjectList({ home, uid })
    for (const name of ['tab\there', 'line\nbreak']) {
      const odd = join(home, 'work', name)
      mkdirSync(odd)
      expect(await projects.choose(pickOf(odd))).toEqual({
        ok: false,
        reason: 'unsupported',
        message: CHOOSE_MESSAGES.unsupported
      })
    }
    expect(CHOOSE_MESSAGES.unsupported).toBe('Folder name not supported.')
    expect(await projects.list()).toEqual([])
    // A normal folder next to it is still chosen.
    expect(await projects.choose(pickOf(join(home, 'work', 'app')))).toMatchObject({ ok: true })
  })

  it('F2: listings finishing out of order never overwrite a newer listing’s keys', async () => {
    const gates: Array<() => void> = []
    let holdOther = 0
    const projects = createProjectList({
      home,
      uid,
      remembered: { load: () => stored, save: (entries) => (stored = entries) },
      fs: {
        realpath: async (path) => {
          if (holdOther > 0 && path === join(home, 'work', 'other')) {
            holdOther--
            await new Promise<void>((resolve) => gates.push(resolve))
          }
          return fsRealpath(path)
        },
        stat: fsStat
      }
    })
    projects.noteSessionCwd(join(home, 'work', 'other'))
    const [other] = await projects.list()
    // Two listings both held while choose lists and publishes; they then finish newest first.
    holdOther = 2
    const older = projects.list()
    const newer = projects.list()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const result = await projects.choose(pickOf(join(home, 'work', 'app')))
    expect(result).toMatchObject({ ok: true })
    gates[1]!()
    await newer
    gates[0]!()
    await older
    if (!result.ok) return
    expect(await projects.resolve(result.key)).toMatchObject({ ok: true })
    expect(await projects.resolve(other!.key)).toMatchObject({ ok: true })
    const again = await projects.list()
    expect(again.map((entry) => entry.key)).toEqual([result.key, other!.key])
  })

  it('F3: stale entries are pruned before the cap, so every valid pick keeps its slot', async () => {
    const projects = createProjectList({
      home,
      uid,
      remembered: { load: () => stored, save: (entries) => (stored = entries) }
    })
    for (let i = 0; i < REMEMBERED_FOLDERS_MAX; i++) {
      mkdirSync(join(home, 'p', `p${i}`), { recursive: true })
      expect(await projects.choose(pickOf(join(home, 'p', `p${i}`)))).toMatchObject({ ok: true })
    }
    rmSync(join(home, 'p', 'p3'), { recursive: true })
    rmSync(join(home, 'p', 'p7'), { recursive: true })
    expect(await projects.choose(pickOf(join(home, 'work', 'app')))).toMatchObject({ ok: true })
    expect(await projects.choose(pickOf(join(home, 'work', 'other')))).toMatchObject({ ok: true })
    expect(stored).toHaveLength(REMEMBERED_FOLDERS_MAX)
    const names = (await projects.list()).map((entry) => entry.name)
    expect(names).toHaveLength(REMEMBERED_FOLDERS_MAX)
    expect(names.slice(0, 2)).toEqual(['~/…/other', '~/…/app'])
    expect(names).toContain('~/…/p0')
    expect(names).not.toContain('~/…/p3')
  })
})
