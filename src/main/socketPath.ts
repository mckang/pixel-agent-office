// Where the Unix-socket endpoint lives (ADR-002 §3). Electron-free: dirs and uid injected.
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const SOCKET_FILE_NAME = 'pixel.sock'
/** macOS `sun_path` is 104 bytes including the terminating NUL. */
export const MAX_SOCKET_PATH_BYTES = 103
const PRIVATE_DIR_MODE = 0o700

export interface SocketPathOptions {
  /** Base for the fallback dir, normally `os.tmpdir()` ($TMPDIR). */
  tmpDir: string
  /** Current user id; names the fallback dir. */
  uid: number
}

export interface SocketPathResolution {
  /** Full socket path. */
  path: string
  /** Dir that holds the socket; must be private (0700) before listening. */
  dir: string
  /** True when `<userData>/pixel.sock` was too long and the $TMPDIR fallback is used. */
  fallback: boolean
}

/**
 * `<userData>/pixel.sock` when it fits the socket path limit, else
 * `<tmpDir>/pixel-office-<uid>/pixel.sock`. Pure: touches no files.
 */
export function resolveSocketPath(
  userDataDir: string,
  { tmpDir, uid }: SocketPathOptions
): SocketPathResolution {
  const primary = join(userDataDir, SOCKET_FILE_NAME)
  if (Buffer.byteLength(primary) <= MAX_SOCKET_PATH_BYTES) {
    return { path: primary, dir: userDataDir, fallback: false }
  }
  const dir = join(tmpDir, `pixel-office-${uid}`)
  return { path: join(dir, SOCKET_FILE_NAME), dir, fallback: true }
}

/**
 * Creates `dir` (mode 0700) or tightens an existing one to 0700. Throws if it is a symlink,
 * not a directory, or not owned by `uid`, so the socket never lands where another user can
 * reach or swap it.
 */
export function ensurePrivateDir(dir: string, uid: number = currentUid()): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink()) throw new Error(`refusing symlinked directory ${dir}`)
  if (!stat.isDirectory()) throw new Error(`not a directory: ${dir}`)
  if (stat.uid !== uid) throw new Error(`directory not owned by the current user: ${dir}`)
  // mkdir's mode is filtered by umask and does not apply to an existing dir.
  if ((stat.mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(dir, PRIVATE_DIR_MODE)
}

/**
 * Throws unless `dir` (the fallback's parent, normally $TMPDIR) is a real dir owned by `uid`
 * that nobody else can write to. A shared, world-writable $TMPDIR would let another user
 * pre-create `pixel-office-<uid>` for hooks to connect to (EI-US001-L2). macOS's per-user
 * $TMPDIR (/var/folders/…/T, 0700) passes.
 */
export function assertPrivateParent(dir: string, uid: number): void {
  // A trailing slash would make lstat follow a symlink.
  const stat = lstatSync(dir.replace(/(.)\/+$/, '$1'))
  if (stat.isSymbolicLink()) throw new Error(`refusing symlinked temp directory ${dir}`)
  if (!stat.isDirectory()) throw new Error(`temp path is not a directory: ${dir}`)
  if (stat.uid !== uid) throw new Error(`temp directory not owned by the current user: ${dir}`)
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`temp directory is writable by other users: ${dir}`)
  }
}

/**
 * Resolves the socket path and makes its dir private: the userData dir is always made 0700
 * (it also holds the token); for the fallback, its parent (tmpDir) must be private to us and
 * the fallback dir is made 0700. Never throws: a refused or failed dir is returned as `error`
 * (the socket endpoint then reports it, TCP still starts).
 */
export function prepareSocketPath(
  userDataDir: string,
  options: SocketPathOptions
): SocketPathResolution & { error?: string } {
  const resolution = resolveSocketPath(userDataDir, options)
  try {
    ensurePrivateDir(userDataDir, options.uid)
    if (resolution.fallback) {
      assertPrivateParent(options.tmpDir, options.uid)
      ensurePrivateDir(resolution.dir, options.uid)
    }
    return resolution
  } catch (error) {
    return { ...resolution, error: error instanceof Error ? error.message : String(error) }
  }
}

function currentUid(): number {
  return process.getuid?.() ?? -1
}
