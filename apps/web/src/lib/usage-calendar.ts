import type { UsageChartPoint } from "./api/usage"
import { formatCost, formatCount } from "./format"

/**
 * Pure geometry for the Usage page's daily heatmaps: weeks as columns, Monday to Sunday as rows.
 *
 * **Days are UTC days.** The summary's day buckets start at UTC midnight (the server truncates its
 * axis in UTC), and a day bucket cannot be split back into the viewer's local day. So every date
 * here is read with the `getUTC*` accessors and the card says "UTC": formatting a bucket in the
 * viewer's zone would put Thursday's traffic on Wednesday for everyone west of Greenwich.
 *
 * The rate-limit grid is UTC for the same reason: the server buckets `quota_exhausted` by UTC
 * weekday and hour.
 *
 * No clock and no locale: a function of the series alone, so a test pins every cell.
 */

/** One day of one measure, exactly as the series carries it. */
export interface CalendarPoint {
  /** The bucket start, ISO-8601, at UTC midnight. */
  readonly at: string
  readonly value: number
}

/** `null` is a day outside the window: an empty cell, never step 0, which would claim a quiet day. */
export type HeatLevel = 0 | 1 | 2 | 3 | 4 | null

export interface CalendarCell {
  /** `YYYY-MM-DD`, UTC. */
  readonly date: string
  readonly value: number | null
  readonly level: HeatLevel
  /** Date and value in words: the cell's accessible name and its hover/focus readout. */
  readonly label: string
}

export interface CalendarWeek {
  /** The Monday that opens the column, `YYYY-MM-DD`. */
  readonly start: string
  /** Always seven, Monday first. */
  readonly cells: readonly CalendarCell[]
}

export interface Calendar {
  readonly weeks: readonly CalendarWeek[]
  /** The sum of the days drawn. */
  readonly total: number
}

/** What a value counts, as it reads after the number: "390 requests", "30 failed". */
export type CalendarUnit = "requests" | "errors"

const DAY_MS = 24 * 60 * 60 * 1_000
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const

/**
 * What the calendar slot draws. `heatmaps` needs one-day buckets with days in them; `coarse` is
 * any other grain (hourly, or a lifetime window wide enough to widen its buckets) and draws the
 * line chart; `empty` is a daily window the summary returned no buckets for. One predicate, read
 * by both the slot and the fold under it, so the chart is never drawn twice.
 */
export type CalendarView = "heatmaps" | "coarse" | "empty"

export function calendarView(
  bucket: "hour" | "day",
  bucketWidth: number,
  buckets: number,
): CalendarView {
  if (bucket !== "day" || bucketWidth !== 1) return "coarse"
  return buckets > 0 ? "heatmaps" : "empty"
}

type Level = Exclude<HeatLevel, null>

/**
 * The step a value takes among the window's non-zero days: its empirical quartile, so the busiest
 * day is always step 4, equal days share a step, and one outlier cannot flatten every other day
 * into step 1 the way a max-relative scale would. Zero is step 0, a day the window covered.
 *
 * Sorts once and ranks each value by binary search, so a 168-cell grid or a year of days is
 * O(n log n), not a rescan of the series per cell.
 */
export function heatScale(values: readonly number[]): (value: number) => Level {
  const positive = values.filter((one) => one > 0).sort((a, b) => a - b)
  return (value) => {
    if (value <= 0) return 0
    if (positive.length === 0) return 4
    const atOrBelow = upperBound(positive, value)
    return Math.min(4, Math.max(1, Math.ceil((4 * atOrBelow) / positive.length))) as Level
  }
}

export function heatLevel(value: number, values: readonly number[]): Level {
  return heatScale(values)(value)
}

export function heatLevels(values: readonly number[]): readonly Level[] {
  const scale = heatScale(values)
  return values.map(scale)
}

/** How many entries of an ascending list are ≤ value. */
function upperBound(sorted: readonly number[], value: number): number {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((sorted[mid] ?? Number.POSITIVE_INFINITY) <= value) low = mid + 1
    else high = mid
  }
  return low
}

/** `Thu Sep 10`, read in UTC: the day the server bucketed, whatever the viewer's zone. */
export function dayLabel(iso: string): string {
  const date = new Date(iso)
  return `${WEEKDAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`
}

/** The day with the highest value, the earliest on a tie; none when the window was silent. */
export function calendarPeak(points: readonly CalendarPoint[]): CalendarPoint | undefined {
  let peak: CalendarPoint | undefined
  for (const point of points) {
    if (point.value > 0 && (peak === undefined || point.value > peak.value)) peak = point
  }
  return peak
}

/** "390 requests", "30 failed": what a count cell says after its date. */
export function describeCount(unit: CalendarUnit): (point: CalendarPoint) => string {
  const word = unit === "requests" ? "requests" : "failed"
  return (point) => `${formatCount(point.value)} ${word}`
}

/**
 * The window's days laid out Monday-first by week. `describe` words one day's value — and, for a
 * spend day, the notional figure beside the metered one; the level is always read from `value`.
 */
export function buildCalendar<P extends CalendarPoint>(
  points: readonly P[],
  describe: (point: P) => string,
): Calendar {
  const first = points[0]
  const last = points.at(-1)
  if (first === undefined || last === undefined) return { weeks: [], total: 0 }

  const byDate = new Map(points.map((point) => [isoDate(Date.parse(point.at)), point]))
  const values = points.map((point) => point.value)
  const level = heatScale(values)
  const start = mondayOf(Date.parse(first.at))
  const end = Date.parse(last.at)

  const weeks: CalendarWeek[] = []
  for (let monday = start; monday <= end; monday += 7 * DAY_MS) {
    const cells: CalendarCell[] = []
    for (let offset = 0; offset < 7; offset++) {
      const at = monday + offset * DAY_MS
      const date = isoDate(at)
      const point = byDate.get(date)
      const name = dayLabel(new Date(at).toISOString())
      cells.push(
        point === undefined
          ? { date, value: null, level: null, label: `${name} · outside the window` }
          : {
              date,
              value: point.value,
              level: level(point.value),
              label: `${name} · ${describe(point)}`,
            },
      )
    }
    weeks.push({ start: isoDate(monday), cells })
  }

  return { weeks, total: values.reduce((sum, value) => sum + value, 0) }
}

/** A spend day: metered is the value the ramp reads; notional rides beside it, never added. */
export interface SpendPoint extends CalendarPoint {
  readonly notional: number
}

/**
 * Metered spend per day, notional carried beside it. Undefined when any bucket lacks either cost:
 * a missing spend is "not served", and a calendar of zeros would claim a free week.
 */
export function spendDays(series: readonly UsageChartPoint[]): readonly SpendPoint[] | undefined {
  const days: SpendPoint[] = []
  for (const point of series) {
    if (point.costMetered === undefined || point.costNotional === undefined) return undefined
    days.push({ at: point.at, value: point.costMetered, notional: point.costNotional })
  }
  return days
}

/** "$2.60 metered · $14.00 notional": the two figures side by side, never one. */
export function describeSpend(point: SpendPoint): string {
  return `${formatCost(point.value)} metered · ${formatCost(point.notional)} notional`
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10)
}

/** UTC midnight of the Monday on or before the instant. */
function mondayOf(epochMs: number): number {
  const midnight = epochMs - (epochMs % DAY_MS)
  const sinceMonday = (new Date(midnight).getUTCDay() + 6) % 7
  return midnight - sinceMonday * DAY_MS
}
