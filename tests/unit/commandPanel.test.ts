// command-center US-001 T2: the command panel model (Run gate AC5, run rows AC3 with sanitised
// summaries), the app-started nameplate cue (AC2), and the test-only fake-CLI gate (AC4 E2E).
import { describe, expect, it } from 'vitest'
import { TEST_CLAUDE_ENV, testClaudePathFor } from '../../src/main/demo/gate'
import { discoverCli, type CliDeps } from '../../src/main/runs/cli'
import {
  appRunCueHeight,
  appRunCueWidth,
  drawOverlay,
  layoutLabels,
  NAMEPLATE_MAX_WORLD_WIDTH,
  overlaySignature,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { createWorld, reconcile, type Nameplate } from '../../src/renderer/engine/sim'
import {
  durationText,
  liveRunCount,
  projectLabel,
  runGate,
  runRows,
  summaryText,
  TASK_NUL_MESSAGE
} from '../../src/renderer/ui/commandModel'
import { RUN_MESSAGES } from '../../src/main/runs/manager'
import {
  MAX_CONCURRENT_RUNS,
  RUN_SUMMARY_MAX_CHARS,
  RUN_TASK_MAX_CHARS,
  type OfficeState,
  type RunView,
  type SessionState
} from '../../src/shared/types'

const PROJECTS = [
  { key: 'f1', name: '~/…/alpha' },
  { key: 'f2', name: '~/beta' }
]

const run = (id: string, status: RunView['status'], extra: Partial<RunView> = {}): RunView => ({
  id,
  projectName: 'alpha',
  status,
  startedAt: 1_000,
  ...extra
})

describe('runGate (AC5)', () => {
  const base = { task: 'fix the bug', projectKey: 'f1', projects: PROJECTS, runs: [] }

  it('enabled with a task and a listed project', () => {
    expect(runGate(base)).toEqual({ enabled: true })
  })
  it('disabled without a message for an empty or blank task', () => {
    expect(runGate({ ...base, task: '' })).toEqual({ enabled: false })
    expect(runGate({ ...base, task: '  \n\t ' })).toEqual({ enabled: false })
  })
  it('disabled without a project, or with a key that is not listed', () => {
    expect(runGate({ ...base, projectKey: '' })).toEqual({ enabled: false })
    expect(runGate({ ...base, projectKey: 'f9' })).toEqual({ enabled: false })
    expect(runGate({ ...base, projects: [] })).toEqual({ enabled: false })
  })
  it('over-length task: disabled with a message (trimmed length counts)', () => {
    const atCap = 'x'.repeat(RUN_TASK_MAX_CHARS)
    expect(runGate({ ...base, task: `  ${atCap}  ` }).enabled).toBe(true)
    const gate = runGate({ ...base, task: `${atCap}y` })
    expect(gate.enabled).toBe(false)
    expect(gate.message).toContain(String(RUN_TASK_MAX_CHARS))
    expect(gate.message).toContain('too long')
  })
  it(`${MAX_CONCURRENT_RUNS} live runs: disabled with a message; ended runs do not count`, () => {
    const live = [run('a', 'running'), run('b', 'starting')]
    const gate = runGate({ ...base, runs: live })
    expect(gate.enabled).toBe(false)
    expect(gate.message).toMatch(/runs at most/)
    expect(runGate({ ...base, runs: [run('a', 'running'), run('b', 'done')] }).enabled).toBe(true)
    expect(liveRunCount([run('a', 'failed'), run('b', 'stopped'), run('c', 'running')])).toBe(1)
  })
  it('disabled while a start is in flight', () => {
    expect(runGate({ ...base, starting: true }).enabled).toBe(false)
  })
  it('QA F2: a task with NUL is blocked before Run, with the same message main uses', () => {
    for (const task of ['a\0b', '\0', '  \0  ']) {
      expect(runGate({ ...base, task })).toEqual({ enabled: false, message: TASK_NUL_MESSAGE })
    }
    expect(TASK_NUL_MESSAGE).toBe(RUN_MESSAGES['task-nul'])
  })
})

describe('runRows (AC3)', () => {
  it('newest first, status text with the exit code for failures, duration once ended', () => {
    const rows = runRows([
      run('r1', 'done', { endedAt: 63_000, summary: 'All good' }),
      run('r2', 'failed', {
        endedAt: 3_500,
        exitCode: 1,
        summary: 'Claude Code exited with code 1.'
      }),
      run('r3', 'running')
    ])
    expect(rows.map((r) => r.id)).toEqual(['r3', 'r2', 'r1'])
    expect(rows[0]).toEqual({
      id: 'r3',
      project: 'alpha',
      status: 'running',
      statusText: 'running',
      summary: '',
      canStop: true
    })
    expect(rows[1]!.statusText).toBe('failed (exit 1)')
    expect(rows[1]!.duration).toBe('0:02')
    expect(rows[2]!.statusText).toBe('done')
    expect(rows[2]!.duration).toBe('1:02')
    expect(rows[2]!.summary).toBe('All good')
  })
  it('a failure without an exit code (signal / spawn error) shows plain "failed"', () => {
    expect(runRows([run('r', 'failed')])[0]!.statusText).toBe('failed')
  })
  it('hostile names are sanitised; an unknown status reads as failed', () => {
    const [row] = runRows([
      { ...run('r‮1', 'running'), projectName: 'a\u0000b‮c', status: 'weird' as never }
    ])
    expect(row!.project).toBe('abc')
    expect(row!.id).toBe('r1')
    expect(row!.status).toBe('failed')
  })
  it('no runs → no rows', () => {
    expect(runRows(undefined)).toEqual([])
  })
})

describe('summaryText', () => {
  it('keeps line breaks, strips other controls, bidi and zero-width characters', () => {
    expect(summaryText('line 1\r\nline‮ 2​\n\u0007line 3\t')).toBe('line 1\nline 2\nline 3')
  })
  it(`is capped at ${RUN_SUMMARY_MAX_CHARS} with an ellipsis`, () => {
    const out = summaryText('a'.repeat(RUN_SUMMARY_MAX_CHARS * 3))
    expect(out.length).toBe(RUN_SUMMARY_MAX_CHARS)
    expect(out.endsWith('…')).toBe(true)
    expect(summaryText('a'.repeat(RUN_SUMMARY_MAX_CHARS))).toHaveLength(RUN_SUMMARY_MAX_CHARS)
  })
  it('never cuts a surrogate pair; non-strings → empty', () => {
    const out = summaryText(`${'a'.repeat(RUN_SUMMARY_MAX_CHARS - 2)}😀😀😀`)
    expect(out.endsWith('…')).toBe(true)
    expect(/[\uD800-\uDBFF]…$/.test(out)).toBe(false)
    expect(summaryText(42)).toBe('')
    expect(summaryText(undefined)).toBe('')
  })
})

describe('projectLabel / durationText', () => {
  it('sanitises display names', () => {
    expect(projectLabel({ key: 'f1', name: '~/…/al‮pha' })).toBe('~/…/alpha')
    expect(projectLabel({ key: 'f1', name: '' })).toBe('—')
  })
  it('formats durations', () => {
    expect(durationText(0)).toBe('0:00')
    expect(durationText(65_999)).toBe('1:05')
    expect(durationText(3_723_000)).toBe('1:02:03')
    expect(durationText(-1)).toBeUndefined()
    expect(durationText(Number.NaN)).toBeUndefined()
  })
})

describe('app-started nameplate cue (AC2)', () => {
  const session = (id: string, extra: Partial<SessionState> = {}): SessionState => ({
    id,
    project: `proj-${id}`,
    status: 'working',
    agents: { main: { id: 'main', type: 'main', isMain: true, startedAt: 0 } },
    lastEventAt: 0,
    ...extra
  })
  const office = (...sessions: SessionState[]): OfficeState => ({
    sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
    updatedAt: 0
  })

  it('reconcile marks the nameplates of appRun sessions only, and follows later snapshots', () => {
    const world = createWorld()
    reconcile(world, office(session('a'), session('b', { appRun: true })))
    const flag = (id: string): boolean | undefined =>
      world.nameplates.find((p) => p.sessionId === id)?.appRun
    expect(flag('a')).toBeUndefined()
    expect(flag('b')).toBe(true)
    reconcile(world, office(session('a', { appRun: true }), session('b', { appRun: true })))
    expect(flag('a')).toBe(true)
  })

  const v: OverlayView = { scale: 2, dpr: 1, left: 0, top: 0, width: 960, height: 544 }
  const measure = (text: string): number => text.length * 7
  const plate = (extra: Partial<Nameplate> = {}): Nameplate => ({
    cluster: 0,
    sessionId: 's',
    text: 'my-project',
    x: 100,
    y: 100,
    ...extra
  })

  it('the plaque sits at the label start, the text after it; plain labels are unchanged', () => {
    const [plain] = layoutLabels([plate()], 0, v, measure)
    const [cued] = layoutLabels([plate({ appRun: true })], 0, v, measure)
    expect(plain!.appRun).toBeUndefined()
    expect(plain!.cue).toBeUndefined()
    expect(cued!.appRun).toBe(true)
    const cue = cued!.cue!
    expect(cue.x).toBe(cued!.x + (plain!.textX - plain!.x))
    expect(cue.h % 2).toBe(1)
    expect(cue.w).toBe(appRunCueWidth(cue.h))
    expect(cue.y).toBeGreaterThanOrEqual(cued!.y)
    expect(cue.y + cue.h).toBeLessThanOrEqual(cued!.y + cued!.h)
    expect(cued!.textX).toBeGreaterThanOrEqual(cue.x + cue.w)
    expect(cued!.w).toBeGreaterThan(plain!.w)
    expect(cued!.text).toBe(plain!.text)
  })

  it('never grows the label past the nameplate width (long names truncate more)', () => {
    const long = 'a-very-long-project-name-that-will-not-fit'
    const [cued] = layoutLabels([plate({ text: long, appRun: true })], 0, v, measure)
    expect(cued!.w).toBeLessThanOrEqual(NAMEPLATE_MAX_WORLD_WIDTH * v.scale)
    expect(cued!.text.endsWith('…')).toBe(true)
  })

  it('works with a wait age (plaque, project, age in order)', () => {
    const [cued] = layoutLabels([plate({ appRun: true, wait: '0:42' })], 0, v, measure)
    expect(cued!.wait).toBeDefined()
    expect(cued!.waitX!).toBeGreaterThan(cued!.textX)
    expect(cued!.cue!.x + cued!.cue!.w).toBeLessThanOrEqual(cued!.textX)
  })

  it('is part of the overlay signature (redrawn when it appears)', () => {
    expect(overlaySignature([plate()], 0)).not.toBe(overlaySignature([plate({ appRun: true })], 0))
  })

  it('drawn as a stepped triangle inside its box, in one colour', () => {
    const rects: [string, number, number, number, number][] = []
    let fill = ''
    const ctx = {
      canvas: { width: 960, height: 544 },
      clearRect: () => {},
      fillRect: (x: number, y: number, w: number, h: number) => rects.push([fill, x, y, w, h]),
      fillText: () => {},
      measureText: (text: string) => ({ width: measure(text) }) as TextMetrics,
      font: '',
      textBaseline: 'alphabetic',
      get fillStyle() {
        return fill
      },
      set fillStyle(value: string) {
        fill = value
      }
    } as unknown as OverlayContext
    const [label] = drawOverlay(ctx, [plate({ appRun: true })], 0, v)
    const cue = label!.cue!
    const cueRects = rects.filter(([colour]) => colour === '#8fd694')
    expect(cueRects).toHaveLength(cue.h)
    for (const [, x, y, w, h] of cueRects) {
      expect(x).toBe(cue.x)
      expect(h).toBe(1)
      expect(w).toBeLessThanOrEqual(cue.w)
      expect(y).toBeGreaterThanOrEqual(cue.y)
      expect(y).toBeLessThan(cue.y + cue.h)
    }
    expect(Math.max(...cueRects.map(([, , , w]) => w))).toBe(cue.w)
    expect(appRunCueHeight(4)).toBe(5)
  })
})

describe('test-only fake CLI gate', () => {
  const env = { [TEST_CLAUDE_ENV]: '/abs/fake-claude.mjs' }
  const scene = { scene: true }

  it('applies only unpackaged with the scene probe, and only for an absolute path', () => {
    expect(testClaudePathFor(env, false, scene)).toBe('/abs/fake-claude.mjs')
    expect(testClaudePathFor(env, false, { scene: false })).toBeUndefined()
    expect(testClaudePathFor({ [TEST_CLAUDE_ENV]: 'fake.mjs' }, false, scene)).toBeUndefined()
    expect(testClaudePathFor({}, false, scene)).toBeUndefined()
  })
  it('never in a packaged app, even with isolated userData', () => {
    expect(
      testClaudePathFor({ ...env, PIXEL_OFFICE_USER_DATA: '/tmp/x' }, true, scene)
    ).toBeUndefined()
  })

  const fsDeps = (files: string[]): Partial<CliDeps> => ({
    stat: async (path) => {
      if (files.includes(path)) return { isFile: () => true }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    access: async (path) => {
      if (!files.includes(path)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
  })

  it('an override is the only candidate: shell lookup and known dirs are skipped', async () => {
    const capture = async (): Promise<string> => {
      throw new Error('must not run')
    }
    const known = '/Users/someone/.local/bin/claude'
    expect(
      await discoverCli({
        shell: '/bin/zsh',
        home: '/Users/someone',
        capture,
        override: '/abs/fake',
        ...fsDeps(['/abs/fake', known])
      })
    ).toBe('/abs/fake')
    expect(
      await discoverCli({
        shell: '/bin/zsh',
        home: '/Users/someone',
        capture,
        override: '/abs/missing',
        ...fsDeps([known])
      })
    ).toBeUndefined()
  })
})
