// The clock the README screenshots are taken at, and the helpers every demo module dates from.
// Pinned so a re-run draws the same countdowns, the same calendar and the same pixels.

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** A Wednesday afternoon, UTC: mid-week traffic, and a weekend visible in every 30-day calendar. */
export const NOW = Date.parse("2026-11-18T14:20:00Z")

export const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString()

/** Midnight UTC of the day `NOW` falls in: the last daily bucket starts here. */
export const TODAY = NOW - (NOW % DAY)

/**
 * A deterministic pseudo-random sequence (mulberry32), so the demo traffic looks organic yet every
 * run draws the same numbers. Never used for anything but picture data.
 */
export function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
