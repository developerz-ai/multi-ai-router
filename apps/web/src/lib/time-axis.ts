// The console's one time axis, shared by the Overview capacity timeline (#561) and the window
// bars on every account card (#557), so a reset lands at the same place on both screens. Pure:
// an instant and `nowMs` in, a position `0..1` across the track out, so every boundary is
// testable against a fixed clock.
//
// Three shapes:
//   - `zoom` (the default): 2 hours of past, then the next 12 hours drawn five times as wide per
//     hour as the rest of the week, which is compressed behind it. The question the screen answers
//     is "when does capacity come back", and the near answer is the one that needs room.
//   - `even`: the same 2 h + 7 d span, linear.
//   - `day`: the phone layout's shared axis, the next 24 hours, linear, no past.

export type AxisMode = "zoom" | "even" | "day"

export const HOUR_MS = 3_600_000
export const PAST_MS = 2 * HOUR_MS
export const FOCUS_MS = 12 * HOUR_MS
export const WEEK_MS = 7 * 24 * HOUR_MS
export const DAY_AXIS_MS = 24 * HOUR_MS
/** How much wider an hour is inside the past and focus strip than in the compressed week. */
export const ZOOM_FACTOR = 5

export interface AxisSegment {
  /** Offsets from now, in ms. */
  readonly fromMs: number
  readonly toMs: number
  /** Relative width per ms. */
  readonly weight: number
}

export function axisSegments(mode: AxisMode): readonly AxisSegment[] {
  switch (mode) {
    case "zoom":
      return [
        { fromMs: -PAST_MS, toMs: 0, weight: ZOOM_FACTOR },
        { fromMs: 0, toMs: FOCUS_MS, weight: ZOOM_FACTOR },
        { fromMs: FOCUS_MS, toMs: WEEK_MS, weight: 1 },
      ]
    case "even":
      return [{ fromMs: -PAST_MS, toMs: WEEK_MS, weight: 1 }]
    case "day":
      return [{ fromMs: 0, toMs: DAY_AXIS_MS, weight: 1 }]
  }
}

/** The span an axis draws, as absolute instants. */
export interface AxisBounds {
  readonly startMs: number
  readonly endMs: number
}

/** The span the axis draws, as absolute instants. */
export function axisBounds(nowMs: number, mode: AxisMode): AxisBounds {
  const segments = axisSegments(mode)
  const first = segments[0]?.fromMs ?? 0
  const last = segments[segments.length - 1]?.toMs ?? 0
  return { startMs: nowMs + first, endMs: nowMs + last }
}

/**
 * Whether `ms` falls inside the drawn span, edges included. `axisPosition` clamps, so anything
 * placed *at* an instant — a reset tick, its label — asks this first: a reset three days out on
 * the 24-hour axis must not be drawn at its right edge as if it were 24 hours away.
 */
export function axisContains(axis: AxisBounds, ms: number): boolean {
  return ms >= axis.startMs && ms <= axis.endMs
}

/** Where `atMs` sits across the track, `0..1`, clamped to the axis's own span. */
export function axisPosition(atMs: number, nowMs: number, mode: AxisMode): number {
  const segments = axisSegments(mode)
  const total = segments.reduce((sum, s) => sum + (s.toMs - s.fromMs) * s.weight, 0)
  const offset = atMs - nowMs
  let before = 0
  for (const segment of segments) {
    if (offset <= segment.toMs) {
      const inside = Math.max(0, offset - segment.fromMs)
      return clamp((before + inside * segment.weight) / total)
    }
    before += (segment.toMs - segment.fromMs) * segment.weight
  }
  return 1
}

/** The shaded next-12-hours strip, as positions; null where the axis does not zoom. */
export function focusStrip(
  nowMs: number,
  mode: AxisMode,
): { readonly from: number; readonly to: number } | null {
  if (mode !== "zoom") return null
  return {
    from: axisPosition(nowMs, nowMs, mode),
    to: axisPosition(nowMs + FOCUS_MS, nowMs, mode),
  }
}

export interface AxisTick {
  readonly atMs: number
  readonly position: number
}

/**
 * Local midnights inside the axis (the day ticks: Thu … Wed), or every six hours on the 24-hour
 * axis. Local time is read from the instant, never from a clock.
 */
export function axisTicks(nowMs: number, mode: AxisMode): readonly AxisTick[] {
  const { startMs, endMs } = axisBounds(nowMs, mode)
  const step = mode === "day" ? 6 * HOUR_MS : 24 * HOUR_MS
  const ticks: AxisTick[] = []
  for (let atMs = nextBoundary(startMs, step); atMs < endMs; atMs = nextBoundary(atMs + 1, step)) {
    if (atMs > startMs) ticks.push({ atMs, position: axisPosition(atMs, nowMs, mode) })
  }
  return ticks
}

/** The first local midnight (or 00/06/12/18 boundary) at or after `ms`. */
function nextBoundary(ms: number, step: number): number {
  const date = new Date(ms)
  const stepHours = step / HOUR_MS
  const hours = stepHours >= 24 ? 0 : Math.ceil(date.getHours() / stepHours) * stepHours
  const atHour = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours).getTime()
  if (atHour >= ms) return atHour
  return stepHours >= 24
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime()
    : new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours + stepHours).getTime()
}

export interface AxisLabel {
  readonly label: string
  readonly position: number
  /** Where the label sits against its instant. */
  readonly align: "start" | "center" | "end"
}

/**
 * The zoom axis labelled relative to now, so it needs no timezone: now, +12h, then days — the
 * account cards' axis. Only +4d and +7d of the days: a compressed day is ~16px on a third-width
 * card at 1280px, and every-day labels would print over each other. "now" and "+12h" sit ~35px
 * apart there, so both start at their instant rather than centring over it.
 */
export const ZOOM_RELATIVE_LABELS: readonly AxisLabel[] = [
  { label: "now", position: axisPosition(0, 0, "zoom"), align: "start" },
  { label: "+12h", position: axisPosition(FOCUS_MS, 0, "zoom"), align: "start" },
  { label: "+4d", position: axisPosition(4 * 24 * HOUR_MS, 0, "zoom"), align: "center" },
  { label: "+7d", position: 1, align: "end" },
]

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value))
}
