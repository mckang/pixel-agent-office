// Per-session character colours (ADR-003 §2, design §3). Pure: no DOM.
// A session's palette comes from a stable hash of its id; concurrent sessions that hash to the
// same entry are moved to the next free one, and keep that entry for as long as they exist.

export interface CharacterPalette {
  skin: string
  hair: string
  shirt: string
  pants: string
}

/**
 * Reserved attention colour (glanceability US-001, design §3): the approval marker, the floor
 * tint of a waiting session's cluster, the wait age and the `N waiting` chip. Never used by a
 * session palette (unit-tested: far from every palette colour and its shades), so a highlighted
 * cluster never reads as "a session with an amber shirt".
 */
export const HIGHLIGHT = '#ff9f1c'
/** Lighter partner of `HIGHLIGHT` for the marker's pulse frame. */
export const HIGHLIGHT_LIGHT = '#ffe8a3'

/**
 * Outline of the selected (or keyboard-focused) character (glanceability US-005): plain white,
 * apart from the attention highlight so a selection never reads as an approval wait.
 */
export const SELECTION = '#ffffff'

const SHIRTS = [
  '#d95763', // rose
  '#5b6ee1', // blue
  '#37946e', // green
  '#e8c33a', // mustard
  '#df7126', // orange
  '#9a5fb0', // purple
  '#3fb6b0', // teal
  '#e48bc8', // pink
  '#cbd2ea', // white
  '#99e550', // lime
  '#8f563b', // brown
  '#ac3232' // red
] as const
const HAIR = ['#2a2024', '#5c3427', '#d9a066', '#a5472b', '#8b93b5', '#3d2418'] as const
const SKIN = ['#f2c9a0', '#e0a878', '#b8794e', '#8a5636', '#f5d7c0'] as const
const PANTS = ['#3a3f55', '#2b3a6e', '#45283c', '#5c3427'] as const

/**
 * Fixed palette table. Every entry has its own shirt colour (the most visible part), so up to
 * `PALETTES.length` concurrent sessions are told apart by shirt alone; hair/skin/pants vary too.
 */
export const PALETTES: readonly CharacterPalette[] = SHIRTS.map((shirt, i) => ({
  shirt,
  hair: HAIR[(i * 5) % HAIR.length],
  skin: SKIN[(i * 3) % SKIN.length],
  pants: PANTS[(i * 7) % PANTS.length]
}))

/** 32-bit FNV-1a over the UTF-16 code units of `text`. */
export function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** The preferred palette index of a session (before collisions are resolved). */
export function paletteIndexFor(sessionId: string): number {
  return fnv1a(sessionId) % PALETTES.length
}

/**
 * Palette index per present session. Sessions already in `prev` keep their index; new ones (in
 * the order given) take their hashed index, or the next index no present session uses. With
 * more sessions than palettes, the extra ones fall back to their hashed index (shared colours).
 */
export function assignPalettes(
  prev: ReadonlyMap<string, number>,
  sessionIds: readonly string[]
): Map<string, number> {
  const next = new Map<string, number>()
  const used = new Set<number>()
  for (const id of sessionIds) {
    const index = prev.get(id)
    if (index !== undefined && !next.has(id)) {
      next.set(id, index)
      used.add(index)
    }
  }
  for (const id of sessionIds) {
    if (next.has(id)) continue
    const preferred = paletteIndexFor(id)
    let index = preferred
    for (let probe = 0; probe < PALETTES.length; probe++) {
      const candidate = (preferred + probe) % PALETTES.length
      if (!used.has(candidate)) {
        index = candidate
        break
      }
    }
    next.set(id, index)
    used.add(index)
  }
  return next
}
