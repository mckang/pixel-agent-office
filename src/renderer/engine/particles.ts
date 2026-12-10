// Typing particles (office-life US-006, design §8). Pure: no DOM, no clock of its own.
// A character typing at its desk emits a small spark from the keyboard about every 300 ms; each
// spark lives two steps (appears, rises a few px, disappears) and at most `MAX_PARTICLES` are
// alive per character (a fixed pool: a spawn with a full pool is skipped). Spawn times run on the
// sim clock from a per-character phase and the horizontal jitter comes from the character key and
// the spawn count, so two worlds stepped alike show the same sparks. When the character stops
// typing no new spark spawns, the ones not yet risen go, and the last risen one is gone at most
// `PARTICLE_STEP_S` later; leaving the seat, ambient life off (preference or Reduce motion) or a
// quiet session clear them at once.
// Sparks are light (like the screen glow): the world renderer draws them untinted, so they stay
// visible at night. They are always drawn over the typing character's own torso (north seats) or
// above its head over the monitor stand (south seats): never over a face or a cue.
import { fnv1a } from './palette'
import type { Pose } from './characters'

/** A new spark about this often while typing (seconds of sim time). */
export const PARTICLE_SPAWN_S = 0.3
/** Each spark shows its first look this long, then its second (risen) one. */
export const PARTICLE_STEP_S = 0.35
/** Life of a spark: two steps. */
export const PARTICLE_LIFE_S = 2 * PARTICLE_STEP_S
/** Pool size per character: never more sparks alive at once. */
export const MAX_PARTICLES = 3
/** How far a spark rises from its first to its second step (world px). */
export const PARTICLE_RISE = 3
/** Horizontal spread of the spawn point over the keyboard (world px, 0..n−1). */
export const PARTICLE_SPREAD = 6

export interface Particle {
  /** Spawn number of this spark (per character; identity for the damage diff). */
  n: number
  /** Sim time it spawned. */
  born: number
  /** World px of its first step (top-left). */
  x: number
  y: number
  /** 0 just spawned, 1 risen (second half of its life). */
  stage: 0 | 1
}

export interface Emitter {
  /** From the character key: spawn phase and jitter. */
  seed: number
  /** Sim time of the next spawn while typing; undefined while not. */
  next: number | undefined
  /** Sparks spawned so far (also counts skipped spawns: keeps the jitter sequence fixed). */
  count: number
  live: Particle[]
}

export function createEmitter(key: string): Emitter {
  return { seed: fnv1a(`particles:${key}`), next: undefined, count: 0, live: [] }
}

/**
 * Where a spark first appears for a character seated at `x`, `y` (its seat tile px) in `pose`:
 * north seats (`sitDown`, facing the viewer) over the lower torso just above the monitor back —
 * frame rows 18–19, the face ends at row 12; south seats (`sitUp`, back to the viewer) just
 * above the keyboard, above the head, over the monitor stand. Undefined for other poses.
 */
export function keyboardOrigin(
  pose: Pose,
  x: number,
  y: number
): { x: number; y: number } | undefined {
  if (pose === 'sitDown') return { x: x + 5, y: y + 13 }
  if (pose === 'sitUp') return { x: x + 4, y: y - 12 }
  return undefined
}

/** Top-left of `p` as drawn (risen by `PARTICLE_RISE` in its second step). */
export function particlePosition(p: Particle): { x: number; y: number } {
  return p.stage === 0 ? { x: p.x, y: p.y } : { x: p.x + 1, y: p.y - PARTICLE_RISE }
}

/** 0..PARTICLE_SPREAD−1 for spawn `n` of an emitter seeded `seed`. */
function jitter(seed: number, n: number): number {
  return fnv1a(`${seed}:${n}`) % PARTICLE_SPREAD
}

/** Removes every spark; true when there were any. */
export function clearEmitter(e: Emitter): boolean {
  e.next = undefined
  if (e.live.length === 0) return false
  e.live = []
  return true
}

/**
 * Advances `e` to sim time `time`. `origin`: the keyboard spawn point while the character types
 * at its desk (sparks spawn), undefined otherwise (no new sparks; the risen ones finish their
 * life, the others go at once). True when what is drawn changed (a spark appeared, rose or
 * disappeared).
 */
export function updateEmitter(
  e: Emitter,
  time: number,
  origin: { x: number; y: number } | undefined
): boolean {
  let changed = false
  if (origin) {
    // First spark after a per-character phase, so typists don't spark in lockstep.
    e.next ??= time + ((e.seed % 1000) / 1000) * PARTICLE_SPAWN_S
    while (e.next <= time + 1e-9) {
      const n = e.count++
      // Fixed pool: with every slot busy this spawn is skipped.
      if (e.live.length < MAX_PARTICLES && time < e.next + PARTICLE_LIFE_S) {
        e.live.push({ n, born: e.next, x: origin.x + jitter(e.seed, n), y: origin.y, stage: 0 })
        changed = true
      }
      e.next += PARTICLE_SPAWN_S
    }
  } else if (e.next !== undefined) {
    // Typing ended: no new spark, and the ones that have not risen yet go at once, so the last
    // one is gone within one step (≤ PARTICLE_STEP_S) — well inside the 1 s of AC1 even on the
    // loop's 250 ms draw grid.
    e.next = undefined
    const risen = e.live.filter((p) => p.stage === 1)
    if (risen.length !== e.live.length) changed = true
    e.live = risen
  }
  if (e.live.length > 0) {
    const kept: Particle[] = []
    for (const p of e.live) {
      if (time >= p.born + PARTICLE_LIFE_S - 1e-9) {
        changed = true
        continue
      }
      const stage = time >= p.born + PARTICLE_STEP_S - 1e-9 ? 1 : 0
      if (stage !== p.stage) {
        p.stage = stage
        changed = true
      }
      kept.push(p)
    }
    e.live = kept
  }
  return changed
}

/** Seconds of sim time until `e` next changes what is drawn (Infinity: never on its own). */
export function emitterWait(e: Emitter, time: number): number {
  let next = Infinity
  if (e.next !== undefined) next = Math.max(0, e.next - time)
  for (const p of e.live) {
    const step = p.born + PARTICLE_STEP_S - time
    if (p.stage === 0 && step > 0) next = Math.min(next, step)
    next = Math.min(next, Math.max(0, p.born + PARTICLE_LIFE_S - time))
  }
  return next
}

/** A spark as the world renderer draws it, keyed by its owner (drawn right after it). */
export interface DrawnParticle {
  /** Owner character key. */
  owner: string
  /** Stable identity across draws. */
  id: string
  x: number
  y: number
  stage: 0 | 1
}

/** Every live spark of `emitters` (owner key → emitter), in a stable order. */
export function drawnParticles(emitters: Iterable<readonly [string, Emitter]>): DrawnParticle[] {
  const out: DrawnParticle[] = []
  for (const [owner, e] of emitters) {
    for (const p of e.live) {
      const at = particlePosition(p)
      out.push({ owner, id: `${owner}#${p.n}`, x: at.x, y: at.y, stage: p.stage })
    }
  }
  return out
}
