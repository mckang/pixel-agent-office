// event-ingest EI-US001-I3: the stale-socket probe treats a timeout or an unexpected error as
// "in use" and never unlinks. node:net's connect is replaced so the probe outcome is controlled;
// the socket file itself is real (left by a SIGKILLed child process).
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerStatus } from '../../src/shared/types'

type Behaviour = 'hang' | { error: string }
const probe = vi.hoisted(() => ({ behaviour: 'hang' as Behaviour, calls: 0 }))

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  /** A fake client socket: hangs forever, or fails with the configured errno. */
  const connect = (): EventEmitter & { destroy: () => void } => {
    probe.calls++
    const socket = Object.assign(new EventEmitter(), { destroy: () => undefined })
    const behaviour = probe.behaviour
    if (behaviour !== 'hang') {
      setImmediate(() =>
        socket.emit('error', Object.assign(new Error(behaviour.error), { code: behaviour.error }))
      )
    }
    return socket
  }
  return { ...actual, connect, default: { ...actual, connect } }
})

const { createEventServer } = await import('../../src/main/server')

const dirs: string[] = []
const stops: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  probe.calls = 0
})

async function leftoverSocket(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'po-probe-'))
  dirs.push(dir)
  const path = join(dir, 'pixel.sock')
  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('ok'))`
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  await new Promise<void>((done) => child.stdout.once('data', () => done()))
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  child.kill('SIGKILL')
  await exited
  return path
}

async function startOn(path: string): Promise<ServerStatus> {
  const server = createEventServer({
    port: 0,
    socketPath: path,
    token: 'e5'.repeat(32),
    version: '0',
    onEvent: () => {}
  })
  stops.push(() => server.stop())
  return server.start()
}

describe('stale-socket probe outcomes that must never unlink', () => {
  it('a probe that times out (500 ms) → SOCKET_IN_USE (ETIMEDOUT), file kept', async () => {
    probe.behaviour = 'hang'
    const path = await leftoverSocket()
    const inode = lstatSync(path).ino
    const started = Date.now()
    const status = await startOn(path)
    expect(Date.now() - started).toBeGreaterThanOrEqual(450)
    expect(probe.calls).toBe(1)
    expect(status.socket).toMatchObject({ state: 'error', code: 'SOCKET_IN_USE', path })
    if (status.socket?.state === 'error') expect(status.socket.message).toContain('ETIMEDOUT')
    expect(lstatSync(path).ino).toBe(inode)
    expect(status.tcp.state).toBe('listening')
  })

  it.each(['EACCES', 'EPERM', 'EAGAIN', 'ENOTSOCK'])(
    'a probe failing with %s → SOCKET_IN_USE, file kept',
    async (code) => {
      probe.behaviour = { error: code }
      const path = await leftoverSocket()
      const inode = lstatSync(path).ino
      const status = await startOn(path)
      expect(status.socket).toMatchObject({ state: 'error', code: 'SOCKET_IN_USE', path })
      if (status.socket?.state === 'error') expect(status.socket.message).toContain(code)
      expect(lstatSync(path).ino).toBe(inode)
    }
  )

  it.each(['ECONNREFUSED', 'ENOENT'])('a probe failing with %s → stale, replaced', async (code) => {
    probe.behaviour = { error: code }
    const path = await leftoverSocket()
    const inode = lstatSync(path).ino
    const status = await startOn(path)
    expect(status.socket).toEqual({ state: 'listening', path })
    expect(lstatSync(path).ino).not.toBe(inode)
  })
})
