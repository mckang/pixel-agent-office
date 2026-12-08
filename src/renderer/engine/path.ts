// Grid pathfinding (ADR-003 §2, design §3 `path.ts`): 4-neighbour A* on the room's walkability
// grid. Pure and deterministic: the same (from, to) always yields the same path. Paths prefer
// fewer turns (a tiny cost per turn) and avoid crossing other chairs (a cost for stepping onto a
// chair tile that is not the destination), so walkers follow aisles instead of zig-zagging
// through seats. Results are cached per (from, to).
import { COLS, FURNITURE, ROWS, SEATING_KINDS, isWalkable, type Tile } from './layout'

/** Cost of one step (integer costs keep the search exact). */
const STEP_COST = 100
/** Extra cost of changing direction: never longer paths, just fewer turns among equals. */
const TURN_COST = 1
/**
 * Extra cost of walking over a chair (or sofa) tile that is not the destination (≈ a 3-tile
 * detour).
 */
const CHAIR_COST = 300
/** Neighbour order (fixed for determinism): up, down, left, right. */
const DIRS: readonly (readonly [number, number])[] = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0]
]
const CACHE_LIMIT = 4096

const CHAIRS: ReadonlySet<number> = new Set(
  FURNITURE.filter((f) => SEATING_KINDS.has(f.kind)).flatMap((f) => {
    const tiles: number[] = []
    for (let x = f.x; x < f.x + f.w; x++) tiles.push(f.y * COLS + x)
    return tiles
  })
)

const cache = new Map<string, readonly Tile[] | null>()

/** Min-heap of search states ordered by (f, h, insertion order). */
class Heap {
  private readonly items: { f: number; h: number; n: number; state: number }[] = []
  private counter = 0

  get size(): number {
    return this.items.length
  }

  push(f: number, h: number, state: number): void {
    const items = this.items
    items.push({ f, h, n: this.counter++, state })
    let i = items.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!this.less(i, parent)) break
      ;[items[i], items[parent]] = [items[parent], items[i]]
      i = parent
    }
  }

  pop(): number {
    const items = this.items
    const top = items[0].state
    const last = items.pop()!
    if (items.length > 0) {
      items[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let m = i
        if (l < items.length && this.less(l, m)) m = l
        if (r < items.length && this.less(r, m)) m = r
        if (m === i) break
        ;[items[i], items[m]] = [items[m], items[i]]
        i = m
      }
    }
    return top
  }

  private less(a: number, b: number): boolean {
    const x = this.items[a]
    const y = this.items[b]
    return (x.f - y.f || x.h - y.h || x.n - y.n) < 0
  }
}

function search(from: Tile, to: Tile): Tile[] | null {
  if (!isWalkable(from.x, from.y) || !isWalkable(to.x, to.y)) return null
  if (from.x === to.x && from.y === to.y) return [{ x: from.x, y: from.y }]
  const goal = to.y * COLS + to.x
  const tiles = COLS * ROWS
  // State = tile * 5 + arrival direction (4 = none, the start).
  const g = new Float64Array(tiles * 5).fill(Infinity)
  const parent = new Int32Array(tiles * 5).fill(-1)
  const closed = new Uint8Array(tiles * 5)
  const heuristic = (t: number): number =>
    (Math.abs((t % COLS) - to.x) + Math.abs(Math.floor(t / COLS) - to.y)) * STEP_COST
  const startTile = from.y * COLS + from.x
  const start = startTile * 5 + 4
  g[start] = 0
  const open = new Heap()
  open.push(heuristic(startTile), heuristic(startTile), start)
  while (open.size > 0) {
    const state = open.pop()
    if (closed[state]) continue
    closed[state] = 1
    const tile = Math.floor(state / 5)
    if (tile === goal) {
      const path: Tile[] = []
      for (let s = state; s !== -1; s = parent[s]) {
        const t = Math.floor(s / 5)
        path.push({ x: t % COLS, y: Math.floor(t / COLS) })
      }
      return path.reverse()
    }
    const dir = state % 5
    const x = tile % COLS
    const y = Math.floor(tile / COLS)
    for (let d = 0; d < DIRS.length; d++) {
      const nx = x + DIRS[d][0]
      const ny = y + DIRS[d][1]
      if (!isWalkable(nx, ny)) continue
      const next = ny * COLS + nx
      const nextState = next * 5 + d
      if (closed[nextState]) continue
      let cost = g[state] + STEP_COST
      if (dir !== 4 && dir !== d) cost += TURN_COST
      if (next !== goal && CHAIRS.has(next)) cost += CHAIR_COST
      if (cost >= g[nextState]) continue
      g[nextState] = cost
      parent[nextState] = state
      const h = heuristic(next)
      open.push(cost + h, h, nextState)
    }
  }
  return null
}

/**
 * Shortest 4-neighbour path from `from` to `to` (both included), or null when either end is not
 * walkable or no path exists. Deterministic; cached (callers must not mutate the result).
 */
export function findPath(from: Tile, to: Tile): readonly Tile[] | null {
  const key = `${from.x},${from.y}>${to.x},${to.y}`
  if (cache.has(key)) return cache.get(key)!
  const path = search(from, to)
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(key, path ? Object.freeze(path) : null)
  return cache.get(key)!
}

/** Drops all cached paths (tests). */
export function clearPathCache(): void {
  cache.clear()
}
