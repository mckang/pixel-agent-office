// The built app spawned directly (Chromium's normal backgrounding, real OS focus / hide /
// minimise) and driven over the Node inspector (`--inspect=0`, allowed for the unpackaged dev
// binary only) — the same method as e2e/demo-qa.spec.ts and e2e/office-qa.spec.ts, shared here
// for the office-life @perf specs. Playwright's Electron loader emulates focus and disables
// backgrounding, so it cannot measure these situations.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { appEnv, freePort, localFetch, makeUserDataDir, projectRoot } from './helpers'

export interface Inspected {
  child: ChildProcess
  ws: WebSocket
  userDataDir: string
  port: number
  /** Evaluates an expression in the main process (awaits promises, returns by value). */
  evaluate: <T>(expression: string) => Promise<T>
  /** Kills the app and removes its userData dir. Safe to call twice. */
  dispose: () => Promise<void>
}

/** Spawns the built app with its own userData dir and port; resolves once /health answers. */
export async function spawnInspected(env: Record<string, string> = {}): Promise<Inspected> {
  const electronBin = createRequire(join(projectRoot, 'package.json'))('electron') as string
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const child = spawn(electronBin, ['--inspect=0', projectRoot], {
    cwd: projectRoot,
    env: { ...appEnv(userDataDir, port), ...env },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  let disposed = false
  let ws: WebSocket | undefined
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    ws?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((done) => child.once('exit', () => done()))
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
      await exited
      clearTimeout(timer)
    }
    rmSync(userDataDir, { recursive: true, force: true })
  }
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`no inspector URL: ${buffer}`)), 20_000)
      child.stderr!.on('data', (chunk: Buffer) => {
        buffer += chunk.toString()
        const match = buffer.match(/Debugger listening on (ws:\/\/\S+)/)
        if (match) {
          clearTimeout(timer)
          resolve(match[1]!)
        }
      })
    })
    // Touch main only once it is fully up (an early `require('electron')` can race the start).
    await expect
      .poll(
        async () => (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status,
        { timeout: 20_000 }
      )
      .toBe(200)
    const socket = new WebSocket(wsUrl)
    ws = socket
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve)
      socket.addEventListener('error', reject)
    })
    let nextId = 0
    const pending = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number
        result?: unknown
        error?: unknown
      }
      if (message.id !== undefined) pending.get(message.id)?.(message)
    })
    const evaluate = async <T>(expression: string): Promise<T> => {
      const id = ++nextId
      const reply = new Promise<{ result?: unknown; error?: unknown }>((done) =>
        pending.set(id, done)
      )
      socket.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: {
            expression,
            includeCommandLineAPI: true,
            awaitPromise: true,
            returnByValue: true
          }
        })
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const message = (await Promise.race([
        reply,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`inspector timeout: ${expression.slice(0, 80)}`)),
            8_000
          )
        })
      ]).finally(() => {
        clearTimeout(timer)
        pending.delete(id)
      })) as {
        result?: { result?: { value?: T }; exceptionDetails?: unknown }
        error?: unknown
      }
      if (message.error || message.result?.exceptionDetails) {
        throw new Error(JSON.stringify(message.error ?? message.result?.exceptionDetails))
      }
      return message.result!.result!.value as T
    }
    return { child, ws: socket, userDataDir, port, evaluate, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

/** The office window (not the helper window `blurOffice` opens). */
export const WIN = `require('electron').BrowserWindow.getAllWindows().find((w) => !w.__qaOther)`

/** Runs `code` (an expression, may be a promise) in the office page; null while it loads. */
export function inPage<T>(app: Inspected, code: string): Promise<T> {
  return app.evaluate<T>(`(async () => {
    const w = ${WIN}
    if (!w || w.webContents.isLoading()) return null
    return w.webContents.executeJavaScript(${JSON.stringify(code)})
  })()`)
}

/** Runs `code` (statements) in main with `w` bound to the office window. */
export const onWindow = (code: string): string =>
  `(() => { const w = ${WIN}; ${code}; return true })()`

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** CPU seconds (user+sys) of a process, from ps (centisecond resolution). */
export function cpuSeconds(pid: number): number {
  const out = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  // [[hh:]mm:]ss.cc
  return out
    .split(':')
    .map(Number)
    .reduce((acc, part) => acc * 60 + part, 0)
}

/** CPU % of a process over `ms` (one decimal). */
export async function cpuPercent(pid: number, ms: number): Promise<number> {
  const a = cpuSeconds(pid)
  const t = Date.now()
  await sleep(ms)
  return Math.round(((cpuSeconds(pid) - a) / ((Date.now() - t) / 1000)) * 1000) / 10
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function percentile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!
}

/** The renderer process id of the office window. */
export const rendererPid = (app: Inspected): Promise<number> =>
  app.evaluate<number>(`${WIN}.webContents.getOSProcessId()`)

/** Gives the office window the real (OS) focus; `focused` reads `document.hasFocus()`. */
export async function focusOffice(app: Inspected, focused: () => Promise<boolean>): Promise<void> {
  await app.evaluate(
    `(() => { require('electron').app.focus({ steal: true }); const w = ${WIN}; w.show(); w.moveTop(); w.focus(); return true })()`
  )
  await expect.poll(focused, { timeout: 10_000 }).toBe(true)
}

/** Another (small, off to the side) window of the app takes the real focus; no emulation. */
export async function blurOffice(app: Inspected, focused: () => Promise<boolean>): Promise<void> {
  await app.evaluate(`(() => {
    const { BrowserWindow } = require('electron')
    let o = BrowserWindow.getAllWindows().find((w) => w.__qaOther)
    if (!o) {
      o = new BrowserWindow({ width: 240, height: 160, x: 0, y: 0, show: false })
      o.__qaOther = true
      o.loadURL('data:text/html,<title>other</title>')
    }
    o.show(); o.focus()
    return true
  })()`)
  await expect.poll(focused, { timeout: 10_000 }).toBe(false)
}

/**
 * Real window focus / occlusion needs an unlocked console session: with the screen locked macOS
 * refuses activation and Chromium stops tracking occlusion, so these tests would fail for reasons
 * unrelated to the app.
 */
export function screenLocked(): boolean {
  try {
    const out = execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' })
    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)
  } catch {
    return false
  }
}
