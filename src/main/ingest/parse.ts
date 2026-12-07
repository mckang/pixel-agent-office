// Bounded-depth JSON parsing for untrusted event bodies (ADR-002 §4). Electron-free.

/** Deepest object/array nesting accepted; the top-level object is depth 1. */
export const MAX_JSON_DEPTH = 32

export type ParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: 'too deep' | 'invalid json' | 'not an object' }

/**
 * Parses `text` as a JSON object. The nesting depth is measured first with a single linear
 * scan (brackets inside strings ignored), so a deep body is rejected before JSON.parse ever
 * sees it and nothing here recurses.
 */
export function parseEventBody(text: string, maxDepth: number = MAX_JSON_DEPTH): ParseResult {
  if (nestingDepth(text) > maxDepth) return { ok: false, error: 'too deep' }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, error: 'invalid json' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'not an object' }
  }
  return { ok: true, value: value as Record<string, unknown> }
}

/**
 * Maximum bracket nesting of `text` read as JSON, ignoring brackets inside string literals.
 * Malformed input is fine: the result is only an upper bound for the parse that follows.
 */
export function nestingDepth(text: string): number {
  let depth = 0
  let max = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 0x5c /* \ */) i++
      else if (c === 0x22 /* " */) inString = false
    } else if (c === 0x22) {
      inString = true
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (++depth > max) max = depth
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      depth--
    }
  }
  return max
}
