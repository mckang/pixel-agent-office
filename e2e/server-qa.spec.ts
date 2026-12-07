// QA (US-002): risk paths of the event server inside the built app that the story's own
// specs leave to unit tests — loopback-only binding (AC3), the remaining AC6 error codes,
// and quitting promptly while clients hold connections open.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { connect, type Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'

import {
  appEnv,
  freePort,
  listeningStatus,
  localFetch,
  socketPathOf,
  type LocalResponse
} from './helpers'

const projectRoot = resolve(import.meta.dirname, '..')

let electronApp: ElectronApplication | undefined
let userDataDir: string | undefined
let port = 0

/** Resolves 'connected' or the socket error code. */
function tryConnect(host: string, target: number): Promise<string> {
  return new Promise((done) => {
    const socket = connect(target, host)
    socket.setTimeout(2_000, () => {
      socket.destroy()
      done('timeout')
    })
    socket.on('connect', () => {
      socket.destroy()
      done('connected')
    })
    socket.on('error', (error: NodeJS.ErrnoException) => done(error.code ?? error.message))
  })
}

test.beforeEach(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'pixel-office-e2e-'))
  port = await freePort()
  const env = appEnv(userDataDir, port)
  electronApp = await electron.launch({ args: [projectRoot], cwd: projectRoot, env })
  const window = await electronApp.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(port, socketPathOf(userDataDir))
  )
})

test.afterEach(async () => {
  await electronApp?.close()
  electronApp = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = undefined
})

test('AC3: the server is reachable on 127.0.0.1 only', async () => {
  expect(await tryConnect('127.0.0.1', port)).toBe('connected')
  expect(await tryConnect('::1', port)).not.toBe('connected')
  const external = Object.values(networkInterfaces())
    .flat()
    .filter((info) => info !== undefined && !info.internal && info.family === 'IPv4')
    .map((info) => info!.address)
  for (const address of external) {
    expect(await tryConnect(address, port), address).not.toBe('connected')
  }
})

test('AC6: 413 / 405 / 400-on-array in the running app, and it keeps serving', async () => {
  const token = readFileSync(join(userDataDir!, 'token'), 'utf8').trim()
  const post = (body: string): Promise<LocalResponse> =>
    localFetch(`http://127.0.0.1:${port}/events`, {
      method: 'POST',
      headers: { 'X-Pixel-Office-Token': token },
      body
    })
  expect((await post(`{"pad":"${'x'.repeat(300 * 1024)}"}`)).status).toBe(413)
  expect((await post('[1,2]')).status).toBe(400)
  expect((await localFetch(`http://127.0.0.1:${port}/events`)).status).toBe(405)
  expect((await localFetch(`http://127.0.0.1:${port}/health`, { method: 'DELETE' })).status).toBe(
    405
  )
  const missing = await localFetch(`http://127.0.0.1:${port}/events`, {
    method: 'POST',
    body: '{}'
  })
  expect(missing.status).toBe(401)
  expect((await post('{"hook_event_name":"Stop","session_id":"still-alive"}')).status).toBe(202)
})

test('quits promptly and frees the port with idle keep-alive and half-sent requests open @perf', async () => {
  const app = electronApp!
  const agent = new Agent({ keepAlive: true })
  await new Promise<void>((done, fail) =>
    get({ host: '127.0.0.1', port, path: '/health', agent }, (res) => {
      res.resume()
      res.on('end', done)
    }).on('error', fail)
  )
  // A client that sent headers but only part of the declared body.
  const half: Socket = connect(port, '127.0.0.1')
  half.on('error', () => {})
  await new Promise<void>((done) => half.on('connect', done))
  half.write(
    `POST /events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\n\r\n{"a":`
  )

  const started = Date.now()
  const exited = new Promise<void>((done) => app.process().once('exit', () => done()))
  await app.evaluate(({ app: electronMain }) => electronMain.quit())
  await exited
  expect(Date.now() - started).toBeLessThan(3_000)
  electronApp = undefined

  agent.destroy()
  half.destroy()
  expect(await tryConnect('127.0.0.1', port)).toBe('ECONNREFUSED')
})
