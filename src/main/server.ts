// Local event endpoint on node:http (ADR-001, ADR-002). Electron-free; dependencies injected.
// One request handler serves two listeners: TCP 127.0.0.1 (manual/debug) and a Unix socket
// in a private dir (hooks).
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, type AddressInfo, type ListenOptions } from 'node:net'
import type {
  IngestEvent,
  ServerStatus,
  SocketEndpointStatus,
  TcpEndpointStatus
} from '../shared/types'
import type { ResponseInfo, Transport } from './counters'
import { parseEventBody } from './ingest/parse'
import { toIngestEvent } from './ingest/schema'
import { extractCwd } from './tenx/cwd'
import { silentLogger, type Logger } from './logger'
import type { PendingHandle, PermissionDecision } from './runs/approvals'
import { PERMISSION_PATH, RUN_HEADER, RUN_SECRET_HEADER } from './runs/settings'

export const MAX_BODY_BYTES = 256 * 1024
/** Budget for discarding the rest of an oversized body before answering 413 (see rejectTooLarge). */
const LINGER_MS = 1_000
const LINGER_MAX_BYTES = 8 * 1024 * 1024
export const TOKEN_HEADER = 'x-pixel-office-token'
/** Body cap of `/runs/permission` (command-center US-003). */
export const MAX_PERMISSION_BODY_BYTES = 64 * 1024
const RUN_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const RUN_SECRET_PATTERN = /^[0-9a-f]{64}$/
const APP_NAME = 'pixel-office'
const SOCKET_MODE = 0o600
/** How long to wait for an existing socket to accept a connection before calling it live. */
const PROBE_TIMEOUT_MS = 500
/**
 * Open connections allowed on the TCP (manual/debug) listener, so another local user cannot
 * exhaust the main process's file descriptors (EI-US001-L1). The socket listener, reachable
 * by our uid only and used by bursts of hook `curl`s, keeps Node's default (unlimited).
 */
export const TCP_MAX_CONNECTIONS = 32

export interface EventServerOptions {
  /** Bind address; loopback only. Defaults to 127.0.0.1. */
  host?: string
  /** 0 picks an ephemeral port (tests); the actual port is reported by start(). */
  port: number
  /**
   * Also listen on this Unix socket path. Its dir must already be private (0700, see
   * socketPath.ts). A stale socket file there is replaced; a live one is left alone.
   */
  socketPath?: string
  token: string
  version: string
  /** Called once per accepted (validated) event, after the 202 response is sent. */
  onEvent: (event: IngestEvent) => void
  /**
   * Called just before `onEvent` with the payload's validated, normalised cwd (`extractCwd`)
   * when it has one, for the main-only 10x registry (tenx-board, ADR-008). The cwd is never
   * part of the event.
   */
  onCwd?: (event: IngestEvent, cwd: string) => void
  /** Called once per finished response (ingest counters, US-007 AC2). */
  onResponse?: (info: ResponseInfo) => void
  /**
   * App-started runs' approvals (command-center US-003, ADR-010 decision 4). When set, the socket
   * listener serves `POST /runs/permission`: token, then a live run id, then that run's secret
   * (all 403 when wrong), a body of at most MAX_PERMISSION_BODY_BYTES (413), and the response is
   * held until `submit`'s `respond` is called. A client that goes away first is `cancel`led.
   */
  runPermissions?: {
    authorize: (runId: string, secret: string) => boolean
    submit: (
      runId: string,
      payload: Record<string, unknown>,
      respond: (decision: PermissionDecision) => void
    ) => PendingHandle
    /**
     * Called once per refused request with its status (403 / 400 / 413), never with the body
     * (SRE CC-SRE-3: the refusals are otherwise only in the debug-level request lines).
     */
    onRefused?: (status: number) => void
  }
  /** Clock for `IngestEvent.receivedAt`; defaults to Date.now. */
  now?: () => number
  logger?: Logger
}

export interface EventServer {
  /** Never rejects: listen failures (e.g. EADDRINUSE) resolve to an error status. */
  start(): Promise<ServerStatus>
  /** Closes both listeners and removes the socket file this server created. */
  stop(): Promise<void>
}

type Route = {
  method: 'GET' | 'POST'
  handle: (req: IncomingMessage, res: ServerResponse) => void
  /** Served on the Unix socket only (404 on TCP). */
  socketOnly?: boolean
}

export function createEventServer(options: EventServerOptions): EventServer {
  const host = options.host ?? '127.0.0.1'
  const logger = options.logger ?? silentLogger
  const tokenDigest = digest(options.token)
  let boundPort: number | undefined

  const routes: Record<string, Route> = {
    '/health': {
      method: 'GET',
      handle: (_req, res) =>
        sendJson(res, 200, { ok: true, app: APP_NAME, version: options.version })
    },
    '/events': { method: 'POST', handle: handleEvents },
    ...(options.runPermissions && {
      [PERMISSION_PATH]: { method: 'POST', handle: handlePermission, socketOnly: true } as Route
    })
  }

  const now = options.now ?? Date.now
  const tcpServer = createHttpServer('tcp')
  tcpServer.maxConnections = TCP_MAX_CONNECTIONS
  const socketServer = options.socketPath ? createHttpServer('socket') : undefined
  /** The socket file this server created (identity checked before unlinking it on stop). */
  let ownSocket: { path: string; dev: number; ino: number } | undefined

  function createHttpServer(transport: Transport): Server {
    const server = createServer((req, res) => handleRequest(req, res, transport))
    // Bound slow clients; nothing legitimate needs long-lived requests.
    server.headersTimeout = 5_000
    server.requestTimeout = 10_000
    server.keepAliveTimeout = 5_000
    return server
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse, transport: Transport): void {
    req.on('error', (error) => logger.debug('request stream error', { message: error.message }))
    res.on('finish', () => {
      logger.debug('request', {
        transport,
        method: req.method,
        path: pathOf(req),
        status: res.statusCode
      })
      try {
        options.onResponse?.({ transport, path: pathOf(req), status: res.statusCode })
      } catch (error) {
        logger.error('response listener failed', { message: errorMessage(error) })
      }
    })
    try {
      if (transport === 'tcp') {
        // DNS-rebinding defence: only our own loopback authority is acceptable. (A Unix socket
        // has no DNS name, so its Host header carries no meaning.)
        if (!isAllowedHost(req.headers.host)) return sendError(res, 403, 'forbidden host')
        // Browsers send Sec-Fetch-* on every request, including no-cors GETs without Origin
        // (`<img src=http://127.0.0.1:…/health>`); curl and hooks never do (EPIC-L1).
        if (
          req.headers['sec-fetch-site'] !== undefined ||
          req.headers['sec-fetch-mode'] !== undefined
        ) {
          return sendError(res, 403, 'forbidden')
        }
      }
      // Clients (hooks, curl) are not browsers and send no Origin. Any Origin (including the
      // opaque "null" of sandboxed frames / file pages) means a browser page is calling; refuse
      // it on every route so a website can't even probe /health to see if the app runs.
      if (req.headers.origin !== undefined) return sendError(res, 403, 'forbidden origin')
      const path = pathOf(req)
      const route = Object.hasOwn(routes, path) ? routes[path] : undefined
      if (!route || (route.socketOnly && transport !== 'socket')) {
        return sendError(res, 404, 'not found')
      }
      if (req.method !== route.method) {
        res.setHeader('Allow', route.method)
        return sendError(res, 405, 'method not allowed')
      }
      route.handle(req, res)
    } catch (error) {
      failSafely(res, error)
    }
  }

  function handleEvents(req: IncomingMessage, res: ServerResponse): void {
    if (!isValidToken(req.headers[TOKEN_HEADER])) return sendError(res, 401, 'unauthorized')

    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return rejectTooLarge(req, res, declared)
    }

    const chunks: Buffer[] = []
    let received = 0
    let rejected = false
    req.on('data', (chunk: Buffer) => {
      if (rejected) return
      received += chunk.length
      if (received > MAX_BODY_BYTES) {
        rejected = true
        chunks.length = 0
        rejectTooLarge(req, res, 0)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (rejected) return
      try {
        // Untrusted input: bounded-depth parse, then allowlist. Only the IngestEvent is kept;
        // the raw body goes out of scope here.
        const parsed = parseEventBody(Buffer.concat(chunks).toString('utf8'))
        if (!parsed.ok) {
          return sendError(
            res,
            400,
            parsed.error === 'too deep' ? 'body nested too deeply' : 'body must be a JSON object'
          )
        }
        const result = toIngestEvent(parsed.value, now())
        if (!result.ok) return sendError(res, 400, result.error)
        const event = result.event
        const cwd = extractCwd(parsed.value)
        sendJson(res, 202, { accepted: true })
        // The 10x registry must never stand between an event and the bus (ADR-008 decision 6).
        try {
          if (cwd !== undefined) options.onCwd?.(event, cwd)
        } catch (error) {
          logger.error('cwd handler failed', { message: errorMessage(error) })
        }
        try {
          options.onEvent(event)
        } catch (error) {
          logger.error('event handler failed', { message: errorMessage(error) })
        }
      } catch (error) {
        failSafely(res, error)
      }
    })
  }

  /**
   * `POST /runs/permission` (command-center US-003): a PermissionRequest hook of an app-started
   * run. Every refusal is a plain status the hook command turns into "no output" (the CLI denies);
   * the request is never shown unless all three checks pass. The body is never logged.
   */
  function handlePermission(req: IncomingMessage, res: ServerResponse): void {
    const permissions = options.runPermissions!
    const noteRefused = (status: number): void => {
      try {
        permissions.onRefused?.(status)
      } catch (error) {
        logger.error('refusal listener failed', { message: errorMessage(error) })
      }
    }
    const refuse = (status: number, error: string): void => {
      noteRefused(status)
      sendError(res, status, error)
    }
    const runId = req.headers[RUN_HEADER]
    const secret = req.headers[RUN_SECRET_HEADER]
    const authorized = (): boolean =>
      typeof runId === 'string' &&
      RUN_ID_PATTERN.test(runId) &&
      typeof secret === 'string' &&
      RUN_SECRET_PATTERN.test(secret) &&
      permissions.authorize(runId, secret)
    // Token first, then the run id and its secret (constant time in `authorize`).
    if (!isValidToken(req.headers[TOKEN_HEADER]) || !authorized()) {
      return refuse(403, 'forbidden')
    }
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_PERMISSION_BODY_BYTES) {
      noteRefused(413)
      return rejectTooLarge(req, res, declared)
    }
    const chunks: Buffer[] = []
    let received = 0
    let rejected = false
    req.on('data', (chunk: Buffer) => {
      if (rejected) return
      received += chunk.length
      if (received > MAX_PERMISSION_BODY_BYTES) {
        rejected = true
        chunks.length = 0
        noteRefused(413)
        rejectTooLarge(req, res, 0)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (rejected) return
      try {
        const parsed = parseEventBody(Buffer.concat(chunks).toString('utf8'))
        chunks.length = 0
        if (!parsed.ok) return refuse(400, 'body must be a JSON object')
        const payload = parsed.value
        const event = Object.hasOwn(payload, 'hook_event_name')
          ? payload.hook_event_name
          : undefined
        const tool = Object.hasOwn(payload, 'tool_name') ? payload.tool_name : undefined
        if (event !== 'PermissionRequest' || typeof tool !== 'string' || tool === '') {
          return refuse(400, 'not a permission request')
        }
        // The run may have ended (or been stopped) while the body was arriving.
        if (!authorized()) return refuse(403, 'forbidden')
        // Held until decided; no request timeout applies once the body has arrived.
        let answered = false
        const handle = permissions.submit(runId as string, payload, (decision) => {
          if (answered) return
          answered = true
          if (res.writableEnded || res.destroyed) return
          sendJson(res, 200, decision)
        })
        // Client gone before the answer (curl killed with its run, or gave up): clean up.
        res.on('close', () => {
          if (answered) return
          answered = true
          handle.cancel()
        })
      } catch (error) {
        failSafely(res, error)
      }
    })
  }

  /**
   * Reject an oversized body with 413 without buffering any more of it. Closing a socket
   * that still has unread input makes the kernel send a reset, which can wipe the 413
   * before the client reads it; so the rest is discarded (never stored) up to a small
   * budget and the 413 is sent once the body has ended. Past the budget (bytes or time)
   * the server answers and drops the connection at once.
   */
  function rejectTooLarge(req: IncomingMessage, res: ServerResponse, declared: number): void {
    let discarded = 0
    let done = false
    const finish = (abort: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      res.setHeader('Connection', 'close')
      if (abort) {
        req.pause()
        res.once('finish', () => req.socket.destroy())
      }
      sendError(res, 413, 'payload too large')
    }
    const timer = setTimeout(() => finish(true), LINGER_MS)
    timer.unref()
    if (declared > LINGER_MAX_BYTES) return finish(true)
    req.on('data', (chunk: Buffer) => {
      discarded += chunk.length
      if (discarded > LINGER_MAX_BYTES) finish(true)
    })
    req.on('end', () => finish(false))
    // Client gone mid-body: nothing left to answer.
    req.on('close', () => {
      done = true
      clearTimeout(timer)
    })
    req.resume()
  }

  function isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || boundPort === undefined) return false
    const value = hostHeader.toLowerCase()
    return value === `127.0.0.1:${boundPort}` || value === `localhost:${boundPort}`
  }

  function isValidToken(value: string | string[] | undefined): boolean {
    if (typeof value !== 'string' || value.length === 0) return false
    // Hashing first makes the comparison length-independent and constant-time.
    return timingSafeEqual(digest(value), tokenDigest)
  }

  function failSafely(res: ServerResponse, error: unknown): void {
    logger.error('request handling failed', { message: errorMessage(error) })
    if (!res.headersSent) sendError(res, 500, 'internal error')
    else res.destroy()
  }

  async function start(): Promise<ServerStatus> {
    const [tcp, socket] = await Promise.all([
      startTcp(),
      options.socketPath ? startSocket(options.socketPath) : undefined
    ])
    return combineStatus(tcp, socket)
  }

  async function startTcp(): Promise<TcpEndpointStatus> {
    const error = await listen(tcpServer, { host, port: options.port, exclusive: true })
    if (error) {
      const code = error.code ?? 'UNKNOWN'
      const message =
        code === 'EADDRINUSE' ? `port ${options.port} in use` : `cannot listen: ${error.message}`
      logger.error('event server failed to start', { code, port: options.port, message })
      return { state: 'error', code, port: options.port, message }
    }
    boundPort = (tcpServer.address() as AddressInfo).port
    logger.info('event server listening', { host, port: boundPort })
    return { state: 'listening', host, port: boundPort }
  }

  /** Never rejects; any failure becomes a socket error status. */
  async function startSocket(path: string): Promise<SocketEndpointStatus> {
    const fail = (code: string, message: string): SocketEndpointStatus => {
      logger.error('event socket failed to start', { code, path, message })
      return { state: 'error', code, path, message }
    }
    try {
      const blocked = await clearStaleSocket(path)
      if (blocked) return fail(blocked.code, blocked.message)
      const error = await listen(socketServer!, { path })
      if (error) return fail(error.code ?? 'UNKNOWN', `cannot listen on socket: ${error.message}`)
      try {
        chmodSync(path, SOCKET_MODE)
        const stat = lstatSync(path)
        ownSocket = { path, dev: stat.dev, ino: stat.ino }
      } catch (chmodError) {
        await close(socketServer!)
        return fail('SOCKET_MODE', `cannot secure socket: ${errorMessage(chmodError)}`)
      }
      logger.info('event socket listening', { path })
      return { state: 'listening', path }
    } catch (error) {
      return fail((error as NodeJS.ErrnoException).code ?? 'UNKNOWN', errorMessage(error))
    }
  }

  /**
   * Leaves `path` free to listen on: nothing there → ok; a dead socket (crashed run) → removed;
   * a live listener or a non-socket file → left alone and reported.
   */
  async function clearStaleSocket(
    path: string
  ): Promise<{ code: string; message: string } | undefined> {
    let isSocket: boolean
    try {
      isSocket = lstatSync(path).isSocket()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (!isSocket) return { code: 'EEXIST', message: `${path} exists and is not a socket` }
    const probe = await probeSocket(path)
    if (probe !== 'stale') {
      return {
        code: 'SOCKET_IN_USE',
        message: `socket ${path} in use by another process${probe === 'live' ? '' : ` (${probe})`}`
      }
    }
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    logger.warn('removed stale socket', { path })
    return undefined
  }

  async function stop(): Promise<void> {
    boundPort = undefined
    await Promise.all([close(tcpServer), socketServer ? close(socketServer) : undefined])
    removeOwnSocket()
  }

  /** Unlinks the socket file only if it is still the one this server created. */
  function removeOwnSocket(): void {
    if (!ownSocket) return
    const { path, dev, ino } = ownSocket
    ownSocket = undefined
    try {
      const stat = lstatSync(path)
      if (stat.dev === dev && stat.ino === ino) unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('cannot remove socket file', { path, message: errorMessage(error) })
      }
    }
  }

  function listen(
    server: Server,
    listenOptions: ListenOptions
  ): Promise<NodeJS.ErrnoException | undefined> {
    return new Promise((resolve) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off('listening', onListening)
        resolve(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        server.on('error', (error) =>
          logger.error('event server error', { message: error.message })
        )
        resolve(undefined)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(listenOptions)
      } catch (error) {
        // Synchronous failures, e.g. ERR_SOCKET_BAD_PORT.
        server.off('listening', onListening)
        server.off('error', onError)
        resolve(error as NodeJS.ErrnoException)
      }
    })
  }

  return { start, stop }
}

/** Overall status: 'listening' only when every configured endpoint listens. */
export function combineStatus(tcp: TcpEndpointStatus, socket?: SocketEndpointStatus): ServerStatus {
  const state =
    tcp.state === 'listening' && (socket === undefined || socket.state === 'listening')
      ? 'listening'
      : 'error'
  return socket === undefined ? { state, tcp } : { state, tcp, socket }
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

/**
 * 'stale' when nothing accepts on `path` (crashed run), 'live' when something does; any
 * other outcome is returned as its error code and treated like a live owner.
 */
function probeSocket(path: string): Promise<'stale' | 'live' | string> {
  return new Promise((resolve) => {
    const client = connect({ path })
    const finish = (result: string): void => {
      clearTimeout(timer)
      client.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => finish('ETIMEDOUT'), PROBE_TIMEOUT_MS)
    client.once('connect', () => finish('live'))
    client.once('error', (error: NodeJS.ErrnoException) =>
      finish(
        error.code === 'ECONNREFUSED' || error.code === 'ENOENT'
          ? 'stale'
          : (error.code ?? 'UNKNOWN')
      )
    )
  })
}

function pathOf(req: IncomingMessage): string {
  const url = req.url ?? '/'
  const queryAt = url.search(/[?#]/)
  return queryAt === -1 ? url : url.slice(0, queryAt)
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(payload))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(payload)
}

function sendError(res: ServerResponse, status: number, error: string): void {
  sendJson(res, status, { error })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
