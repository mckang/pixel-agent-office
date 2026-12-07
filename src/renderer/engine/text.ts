// Text shown on the overlay canvas (nameplates now, bubbles later). Pure: no DOM.
// Main already sanitizes every event string (ADR-002 §4); the renderer strips again before
// drawing so nothing invisible or direction-changing reaches fillText.

/** Controls, format chars (ZWJ, BOM, …), bidi controls, lone surrogates, blank-rendering letters. */
const REMOVED = /[\p{Cc}\p{Cf}\p{Bidi_Control}\p{Cs}ᅟᅠㅤﾠ⠀]/gu
/** Line breaks and tabs are controls too, but separate words: they become a space first (like main). */
const SEPARATORS = /[\t\n\v\f\r\x85]/gu
const WHITESPACE = /\s+/gu

/** Longest label considered before measuring (code points); longer input is cut first. */
export const MAX_LABEL_CHARS = 64

export const ELLIPSIS = '…'

/**
 * Display-safe one-line copy of `text`: removed chars stripped, whitespace collapsed, trimmed,
 * at most `maxChars` code points.
 */
export function sanitizeLabel(text: unknown, maxChars = MAX_LABEL_CHARS): string {
  if (typeof text !== 'string') return ''
  const cut = Array.from(text.slice(0, maxChars * 4))
    .slice(0, maxChars * 2)
    .join('')
  return Array.from(
    cut.replace(SEPARATORS, ' ').replace(REMOVED, '').replace(WHITESPACE, ' ').trim()
  )
    .slice(0, maxChars)
    .join('')
}

/** User-perceived characters (grapheme clusters), so a cut never splits an emoji or a syllable. */
export function graphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    return Array.from(segmenter.segment(text), (part) => part.segment)
  }
  return Array.from(text)
}

/**
 * `text` if it fits in `maxWidth` (as measured by `measure`), else the longest grapheme prefix
 * that fits followed by "…" (just "…" if nothing else fits, '' if not even that does).
 */
export function truncateToWidth(
  text: string,
  maxWidth: number,
  measure: (text: string) => number
): string {
  if (measure(text) <= maxWidth) return text
  if (measure(ELLIPSIS) > maxWidth) return ''
  const parts = graphemes(text)
  // Binary search the longest prefix that fits with the ellipsis.
  let low = 0
  let high = parts.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(parts.slice(0, mid).join('').trimEnd() + ELLIPSIS) <= maxWidth) low = mid
    else high = mid - 1
  }
  return parts.slice(0, low).join('').trimEnd() + ELLIPSIS
}

/** Nameplate text of a session: its project, else a short form of its id. */
export function nameplateText(project: unknown, sessionId: unknown): string {
  const name = sanitizeLabel(project)
  if (name) return name
  const id = sanitizeLabel(sessionId)
  return id ? `session ${Array.from(id).slice(0, 8).join('')}` : 'session'
}
