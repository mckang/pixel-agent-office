// QA (command-center US-001, independent of the SDE tests): hostile task text through a real
// spawn (shell metacharacters, leading `-`, newlines, 8 000 chars), CLI discovery edge cases
// (non-executable, dangling symlink, directory, hanging `--version`), spawn failure without a
// path in the log, over-long stream lines, the ▶ cue width bound at every scale, and process-group
// leaks when the CLI leader exits but a descendant does not (finding F1 of the QA report
// 2026-12-13-command-center-US-001-qa-story.md; the it.fails were flipped when T3 fixed them).
// Real processes run the fake CLI (tests/fixtures/fake-claude.mjs); no model is ever called.
import { spawn as nodeSpawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger, type LogSink } from '../../src/main/logger'
import { checkCli, type CliCheck } from '../../src/main/runs/cli'
import {
  buildRunArgs,
  createRunManager,
  handleStartRequest,
  RUN_MESSAGES,
  type RunManager,
  type RunManagerOptions
} from '../../src/main/runs/manager'
import {
  layoutLabels,
  NAMEPLATE_MAX_WORLD_WIDTH,
  fontSize,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import type { Nameplate } from '../../src/renderer/engine/sim'
import { runGate } from '../../src/renderer/ui/commandModel'
import { RUN_TASK_MAX_CHARS, type RunView } from '../../src/shared/types'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function logCapture(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = []
  const sink: LogSink = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  return {
    lines,
    logger: createLogger({
      scope: 'runs',
      sink,
      file: { write: (line) => lines.push(line), path: '/dev/null', enabled: true, close: () => {} }
    })
  }
}

function waitEnded(manager: RunManager, id: string, ms = 6_000): Promise<RunView> {
  return vi.waitFor(
    () => {
      const run = manager.list().find((r) => r.id === id)
      if (!run || run.status === 'starting' || run.status === 'running') throw new Error('live')
      return run
    },
    { timeout: ms, interval: 20 }
  )
}

async function readRecord(file: string): Promise<Record<string, unknown>> {
  return vi.waitFor(() => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>, {
    timeout: 5_000,
    interval: 20
  })
}

describe('QA US-001: hostile task text reaches the CLI as one argv element (real spawn)', () => {
  let dir: string
  let record: string
  let managers: RunManager[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-qa-run-'))
    record = join(dir, 'record.json')
    managers = []
  })
  afterEach(async () => {
    for (const m of managers) {
      m.killAllNow()
      await m.stopAll()
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const make = (extra: Partial<RunManagerOptions> = {}): RunManager => {
    const cli = {
      resolve: async (): Promise<CliCheck> => ({ ok: true, path: FAKE_CLAUDE, version: '2.1.339' }),
      invalidate: () => {}
    }
    const m = createRunManager({
      cli,
      env: { ...process.env, FAKE_CLAUDE_SCENARIO: 'success', FAKE_CLAUDE_RECORD: record },
      ...extra
    })
    managers.push(m)
    return m
  }

  const HOSTILE: Array<[string, string]> = [
    ['command substitution', 'fix it $(touch PWNED_SUBST) now'],
    ['backticks', 'fix `touch PWNED_TICK` now'],
    ['separators and redirects', 'a; touch PWNED_SEMI && touch PWNED_AND | cat > PWNED_REDIR'],
    ['quotes and globs', `'"*?[]{}~!#\\ $HOME $PATH`],
    ['leading single dash', '-p --output-format text'],
    ['leading flag', '--dangerously-skip-permissions'],
    ['a bare `--`', '-- --permission-mode bypassPermissions'],
    ['--settings JSON', '--settings {"permissions":{"allow":["Bash(*)"]}}'],
    ['multi-line', 'line one\nline two\n\ttabbed\r\nCRLF line'],
    ['unicode, bidi, emoji', 'naïve 漢字 ‮evil‬ 👩‍💻']
  ]

  it.each(HOSTILE)('%s: prompt intact, nothing executed by a shell', async (_name, task) => {
    const m = make()
    const result = await m.start({ cwd: dir, task })
    expect(result.ok).toBe(true)
    const run = await waitEnded(m, (result as { runId: string }).runId)
    expect(run.status).toBe('done')
    const seen = await readRecord(record)
    expect(seen.argv).toEqual(buildRunArgs(task.trim()))
    expect(seen.prompt).toBe(task.trim())
    // No shell ran: none of the injected `touch` targets exists in the run folder.
    expect(readdirSync(dir).filter((f) => f.startsWith('PWNED'))).toEqual([])
  })

  it('exactly 8 000 chars (incl. astral chars) is accepted and passed whole; 8 001 is refused', async () => {
    const m = make()
    const task = `${'😀'.repeat(1000)}${'x'.repeat(RUN_TASK_MAX_CHARS - 2000)}`
    expect(task.length).toBe(RUN_TASK_MAX_CHARS)
    const result = await m.start({ cwd: dir, task })
    expect(result.ok).toBe(true)
    await waitEnded(m, (result as { runId: string }).runId)
    expect((await readRecord(record)).prompt).toBe(task)
    expect(await m.start({ cwd: dir, task: `${task}y` })).toMatchObject({ error: 'task-too-long' })
    // The renderer gate agrees on the same unit (UTF-16 code units, trimmed).
    const projects = [{ key: 'f1', name: '~/p' }]
    expect(runGate({ task, projectKey: 'f1', projects, runs: [] }).enabled).toBe(true)
    expect(runGate({ task: `${task}y`, projectKey: 'f1', projects, runs: [] })).toMatchObject({
      enabled: false
    })
    expect(runGate({ task: `  ${task}  `, projectKey: 'f1', projects, runs: [] }).enabled).toBe(
      true
    )
  })

  it('NUL and non-string tasks are refused in main (IPC shape) without touching the project', async () => {
    const resolve = vi.fn(async () => ({
      ok: true as const,
      path: dir,
      trusted: true,
      recheck: () => true
    }))
    const start = vi.fn()
    for (const task of ['a\0b', 42, null, { toString: () => 'x' }, ['x']]) {
      const r = await handleStartRequest(
        { projectKey: 'f1', task },
        { projects: { resolve }, manager: { start } }
      )
      // F2 (fixed): NUL gets its own message.
      expect(r).toMatchObject({ ok: false, error: task === 'a\0b' ? 'task-nul' : 'invalid-task' })
    }
    for (const projectKey of [undefined, '', 'k'.repeat(65), 7, { a: 1 }]) {
      const r = await handleStartRequest(
        { projectKey, task: 't' },
        { projects: { resolve }, manager: { start } }
      )
      expect(r).toMatchObject({ ok: false, error: 'invalid-project' })
    }
    for (const raw of [undefined, null, 'string', 1, []]) {
      expect(
        await handleStartRequest(raw, { projects: { resolve }, manager: { start } })
      ).toMatchObject({ ok: false })
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('a project folder deleted after resolve → failed with a fixed message; the log names no path', async () => {
    const { logger, lines } = logCapture()
    const m = make({ logger })
    const gone = join(dir, 'secret-project-folder')
    const result = await m.start({ cwd: gone, task: 'my secret task' })
    expect(result.ok).toBe(true)
    const run = await waitEnded(m, (result as { runId: string }).runId)
    expect(run).toMatchObject({ status: 'failed', summary: RUN_MESSAGES['spawn-failed'] })
    const log = lines.join('\n')
    expect(log).toContain('run spawn failed')
    expect(log).not.toContain('secret')
    expect(log).not.toContain(dir)
    expect(log).not.toContain(FAKE_CLAUDE)
  })

  it('a 5 MiB stream line is skipped and counted; init and result after it still work', async () => {
    const { logger, lines } = logCapture()
    const m = make({
      logger,
      env: {
        ...process.env,
        FAKE_CLAUDE_SCENARIO: 'noisy',
        FAKE_CLAUDE_RECORD: record,
        FAKE_CLAUDE_LONG_LINE: String(5 * 1024 * 1024),
        FAKE_CLAUDE_RESULT: 'after the flood'
      }
    })
    const result = await m.start({ cwd: dir, task: 't' })
    const run = await waitEnded(m, (result as { runId: string }).runId, 15_000)
    expect(run).toMatchObject({ status: 'done', summary: 'after the flood' })
    expect(m.isAppRun('11111111-2222-4333-8444-555555555555')).toBe(true)
    expect(lines.join('\n')).toMatch(/run stream lines skipped.*"skipped":2/)
  }, 20_000)
})

describe('QA US-001: CLI discovery edge cases (AC4)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-qa-cli-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const check = (
    override: string,
    logger = logCapture().logger
  ): Promise<{ ok: boolean; reason?: string }> => checkCli({ home: dir, override, logger })

  it('a non-executable file, a dangling symlink and a directory are "not found"', async () => {
    const plain = join(dir, 'claude-plain')
    writeFileSync(plain, '#!/bin/sh\necho 9.9.9\n')
    chmodSync(plain, 0o644)
    const dangling = join(dir, 'claude-dangling')
    symlinkSync(join(dir, 'nowhere'), dangling)
    const folder = join(dir, 'claude-dir')
    mkdirSync(folder)
    for (const path of [plain, dangling, folder]) {
      expect(await check(path)).toMatchObject({ ok: false, reason: 'not-found' })
    }
  })

  it('a symlink to an executable is followed; an old version behind it is "unsupported"', async () => {
    const real = join(dir, 'claude-real')
    writeFileSync(real, '#!/bin/sh\necho "2.1.301 (Claude Code)"\n')
    chmodSync(real, 0o755)
    const link = join(dir, 'claude-link')
    symlinkSync(real, link)
    expect(await check(link)).toMatchObject({ ok: false, reason: 'unsupported' })
  })

  it('a `--version` that hangs or exits non-zero is "unsupported", not a hang; log has no path', async () => {
    const hang = join(dir, 'claude-hang')
    writeFileSync(hang, '#!/bin/sh\nexec sleep 30\n')
    chmodSync(hang, 0o755)
    const bad = join(dir, 'claude-bad')
    writeFileSync(bad, '#!/bin/sh\necho "2.1.339"\nexit 3\n')
    chmodSync(bad, 0o755)
    const { logger, lines } = logCapture()
    const started = Date.now()
    expect(await check(hang, logger)).toMatchObject({ ok: false, reason: 'unsupported' })
    expect(Date.now() - started).toBeLessThan(7_000)
    expect(await check(bad, logger)).toMatchObject({ ok: false, reason: 'unsupported' })
    expect(lines.join('\n')).not.toContain(dir)
  }, 15_000)
})

describe('QA US-001: ▶ cue keeps the nameplate within its width at every scale/dpr (AC2)', () => {
  const plate = (extra: Partial<Nameplate> = {}): Nameplate => ({
    cluster: 0,
    sessionId: 's',
    text: 'a-rather-long-project-name',
    x: 200,
    y: 120,
    appRun: true,
    ...extra
  })
  const cases: Array<[number, number]> = []
  for (const scale of [1, 2, 3, 4]) for (const dpr of [1, 1.25, 1.5, 2, 3]) cases.push([scale, dpr])

  it.each(cases)('scale %d dpr %d', (scale, dpr) => {
    const view: OverlayView = { scale, dpr, left: 0, top: 0, width: 4000, height: 3000 }
    const size = fontSize(view)
    const measure = (text: string): number => text.length * size * 0.6
    for (const extra of [
      {},
      { wait: '12m stale?' },
      { wait: '0:42' },
      { text: 'x' },
      { text: '' }
    ]) {
      const [label] = layoutLabels([plate(extra)], 0, view, measure)
      expect(label).toBeDefined()
      expect(label!.cue).toBeDefined()
      // F3 (fixed): no slack, wait age or not.
      expect(label!.w).toBeLessThanOrEqual(NAMEPLATE_MAX_WORLD_WIDTH * scale)
      const cue = label!.cue!
      expect(cue.x).toBeGreaterThanOrEqual(label!.x)
      expect(cue.x + cue.w).toBeLessThanOrEqual(label!.textX)
      if (label!.wait) expect(label!.waitX!).toBeGreaterThanOrEqual(cue.x + cue.w)
    }
  })
})

describe('QA US-001: F3 cue + wait age overrun (MINOR)', () => {
  // F3 (fixed in T3): cueGap/gap used Math.ceil(space) but the room left for the project used the
  // fractional space, so cue + project + wait could end 1 device px past NAMEPLATE_MAX_WORLD_WIDTH.
  it('scale 2 dpr 2, wait 0:42: the cued label stays within the nameplate width', () => {
    const view: OverlayView = { scale: 2, dpr: 2, left: 0, top: 0, width: 4000, height: 3000 }
    const size = fontSize(view)
    const measure = (text: string): number => text.length * size * 0.6
    const [label] = layoutLabels(
      [
        {
          cluster: 0,
          sessionId: 's',
          text: 'a-rather-long-project-name',
          x: 200,
          y: 120,
          appRun: true,
          wait: '0:42'
        }
      ],
      0,
      view,
      measure
    )
    expect(label!.w).toBeLessThanOrEqual(NAMEPLATE_MAX_WORLD_WIDTH * 2)
  })
})

/**
 * A stand-in CLI whose leader exits on SIGTERM but leaves a descendant in its process group:
 * `term-proof` traps TERM (a tool that ignores it), `background` is a plain background job that
 * outlives a successful run. stdio of the descendant is detached from the run's pipes, so the run
 * ends promptly when the leader exits.
 */
function writeLeader(dir: string, mode: 'term-proof' | 'background'): string {
  const file = join(dir, `leader-${mode}.mjs`)
  const child =
    mode === 'term-proof'
      ? "process.on('SIGTERM',()=>{});require('fs').writeFileSync(process.argv[1],'');setInterval(()=>{},1000)"
      : "require('fs').writeFileSync(process.argv[1],'');setInterval(()=>{},1000)"
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
const ready = process.env.QA_RECORD + '.ready'
const c = spawn(process.execPath, ['-e', ${JSON.stringify(child)}, ready], { stdio: 'ignore' })
while (!existsSync(ready)) await new Promise((r) => setTimeout(r, 10))
writeFileSync(process.env.QA_RECORD, JSON.stringify({ pid: process.pid, childPid: c.pid }))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'qa-leak' }) + '\\n')
${mode === 'background' ? "process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }) + '\\n'); setTimeout(() => process.exit(0), 50)" : 'setInterval(() => {}, 60000)'}
`
  )
  chmodSync(file, 0o755)
  return file
}

describe('QA US-001: no descendant outlives a stopped run or the app (F1, US-004 scope)', () => {
  let dir: string
  let record: string
  let managers: RunManager[]
  let pids: number[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-qa-leak-'))
    record = join(dir, 'record.json')
    managers = []
    pids = []
  })
  afterEach(async () => {
    for (const m of managers) {
      m.killAllNow()
      await m.stopAll()
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const make = (path: string): RunManager => {
    const m = createRunManager({
      cli: { resolve: async () => ({ ok: true, path, version: '2.1.339' }), invalidate: () => {} },
      env: { ...process.env, QA_RECORD: record },
      killGraceMs: 300
    })
    managers.push(m)
    return m
  }

  it('sanity: the stand-in leader really leaves its child behind when spawned plainly', async () => {
    const leader = writeLeader(dir, 'term-proof')
    const p = nodeSpawn(leader, [], {
      env: { ...process.env, QA_RECORD: record },
      stdio: 'ignore',
      detached: true
    })
    const seen = (await readRecord(record)) as { pid: number; childPid: number }
    pids.push(seen.childPid)
    process.kill(-p.pid!, 'SIGTERM')
    await vi.waitFor(() => expect(alive(seen.pid)).toBe(false), { timeout: 2_000 })
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(seen.childPid)).toBe(true)
  })

  // F1 (fixed in T3): `stop` skipped the SIGKILL once the leader had exited, so a TERM-proof
  // descendant in the run's process group survived Stop and app quit.
  it('stop: a TERM-proof descendant is killed after the grace period', async () => {
    const m = make(writeLeader(dir, 'term-proof'))
    const result = await m.start({ cwd: dir, task: 't' })
    const seen = (await readRecord(record)) as { pid: number; childPid: number }
    pids.push(seen.childPid)
    await vi.waitFor(() => expect(m.list()[0]?.status).toBe('running'))
    await m.stopAll()
    await waitEnded(m, (result as { runId: string }).runId)
    await new Promise((r) => setTimeout(r, 800))
    expect(alive(seen.pid)).toBe(false)
    expect(alive(seen.childPid)).toBe(false)
  })

  // F1 (b, fixed in T3): a run that ended normally was no longer "live", so neither stopAll nor
  // killAllNow (app quit) reached a background job it left in its process group.
  it('quit: a background job left by a finished run is killed', async () => {
    const m = make(writeLeader(dir, 'background'))
    const result = await m.start({ cwd: dir, task: 't' })
    const seen = (await readRecord(record)) as { pid: number; childPid: number }
    pids.push(seen.childPid)
    const run = await waitEnded(m, (result as { runId: string }).runId)
    expect(run.status).toBe('done')
    await m.stopAll()
    m.killAllNow()
    await new Promise((r) => setTimeout(r, 300))
    expect(alive(seen.childPid)).toBe(false)
  })

  it('control: the existing hang-child scenario (TERM-able child) leaves nothing on stopAll', async () => {
    const fakeRecord = join(dir, 'fake.json')
    const m = createRunManager({
      cli: {
        resolve: async () => ({ ok: true, path: FAKE_CLAUDE, version: '2.1.339' }),
        invalidate: () => {}
      },
      env: { ...process.env, FAKE_CLAUDE_SCENARIO: 'hang-child', FAKE_CLAUDE_RECORD: fakeRecord }
    })
    managers.push(m)
    await m.start({ cwd: dir, task: 't' })
    const seen = (await readRecord(fakeRecord)) as { pid: number; childPid: number }
    pids.push(seen.childPid)
    await m.stopAll()
    await vi.waitFor(() => expect(alive(seen.childPid) || alive(seen.pid)).toBe(false), {
      timeout: 2_000
    })
    expect(existsSync(fakeRecord)).toBe(true)
  })
})
