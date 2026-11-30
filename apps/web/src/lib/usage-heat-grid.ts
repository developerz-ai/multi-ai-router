import { formatCount } from "./format"
import { type Calendar, type HeatLevel, heatScale, MONTHS } from "./usage-calendar"

/**
 * The Usage page's heat grids as the table draws them: rows × columns of labelled cells. Two
 * sources — a daily calendar (weekdays × weeks) and the rate-limit hours (UTC weekdays × hours).
 * Pure, like the calendar it reads.
 */

/** One cell of a drawn grid: its step on the ramp and its words. */
export interface HeatGridCell {
  readonly level: HeatLevel
  readonly label: string
}

export interface HeatGridRow {
  /** The row's name for assistive tech, always. */
  readonly name: string
  /** Whether the name is also printed; every other row is, so labels never crowd. */
  readonly printed: boolean
  readonly cells: readonly HeatGridCell[]
}

export interface HeatGridColumn {
  /** Printed over the column, or "" — sparse, so labels never crowd. */
  readonly mark: string
  /** The column's name for assistive tech. */
  readonly name: string
}

/** Rows × columns, as the table draws them. Every row has one cell per column. */
export interface HeatGrid {
  readonly rows: readonly HeatGridRow[]
  readonly columns: readonly HeatGridColumn[]
}

const ISO_WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const
const PRINTED_WEEKDAYS = new Set(["Mon", "Wed", "Fri"])

/** A calendar as a grid: weekdays as rows, weeks as columns, a month's name over its first week. */
export function calendarGrid(calendar: Calendar): HeatGrid {
  const columns = calendar.weeks.map((week, index) => {
    const month = Number(week.start.slice(5, 7)) - 1
    const previous = calendar.weeks[index - 1]
    const starts = previous === undefined || Number(previous.start.slice(5, 7)) - 1 !== month
    return { mark: starts ? (MONTHS[month] ?? "") : "", name: `Week of ${week.start}` }
  })
  const rows = ISO_WEEKDAYS.map((weekday, day) => ({
    name: weekday,
    printed: PRINTED_WEEKDAYS.has(weekday),
    cells: calendar.weeks.map((week) => {
      const cell = week.cells[day]
      return { level: cell?.level ?? null, label: cell?.label ?? "" }
    }),
  }))
  return { rows, columns }
}

/** The summary's UTC bounds, `from` inclusive and `to` exclusive. */
export interface WindowBounds {
  readonly from: string
  readonly to: string
}

/**
 * When rate limits hit: `quota_exhausted` counts by UTC weekday (Monday first) × hour (00:00
 * first), levelled across the cells the window covered. A weekday-hour the window never reached
 * (Monday 09:00 when the window is today, a Friday) is empty and says "not in this window": a 0
 * there would claim a quiet hour nobody measured. Undefined when the shape is not 7 × 24 — a grid
 * drawn from a malformed body would put counts on the wrong hours.
 */
export function rateLimitGrid(
  byHour: readonly (readonly number[])[],
  bounds: WindowBounds,
): HeatGrid | undefined {
  if (byHour.length !== 7 || byHour.some((row) => row.length !== 24)) return undefined
  const covered = coveredHours(bounds)
  const level = heatScale(byHour.flatMap((row, day) => row.filter((_, hour) => covered(day, hour))))
  const columns = Array.from({ length: 24 }, (_, hour) => ({
    mark: hour % 6 === 0 ? pad(hour) : "",
    name: `${pad(hour)}:00 UTC`,
  }))
  const rows = ISO_WEEKDAYS.map((weekday, day) => ({
    name: weekday,
    printed: PRINTED_WEEKDAYS.has(weekday),
    cells: (byHour[day] ?? []).map((count, hour) => {
      const name = `${weekday} ${pad(hour)}:00 UTC`
      return covered(day, hour)
        ? { level: level(count), label: `${name} · ${formatCount(count)} rate limited` }
        : { level: null, label: `${name} · not in this window` }
    }),
  }))
  return { rows, columns }
}

/** The busiest weekday-hour, the earliest on a tie; none when nothing was rate limited. */
export function rateLimitPeak(
  byHour: readonly (readonly number[])[],
): { readonly weekday: string; readonly hour: number; readonly count: number } | undefined {
  let peak: { weekday: string; hour: number; count: number } | undefined
  byHour.forEach((row, day) => {
    row.forEach((count, hour) => {
      if (count > 0 && (peak === undefined || count > peak.count)) {
        peak = { weekday: ISO_WEEKDAYS[day] ?? "", hour, count }
      }
    })
  })
  return peak
}

const HOUR_MS = 3_600_000
const WEEK_HOURS = 7 * 24

/**
 * Whether the window touched a UTC weekday-hour (ISO weekday index, Monday 0): an hour counts when
 * any part of it lies in [from, to). A week or more covers all 168; unparseable bounds cover all
 * too, since the grid cannot tell which hours were missed and must not invent gaps.
 */
function coveredHours(bounds: WindowBounds): (day: number, hour: number) => boolean {
  const fromMs = Date.parse(bounds.from)
  const toMs = Date.parse(bounds.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return () => true
  const firstHour = Math.floor(fromMs / HOUR_MS)
  const hours = Math.ceil(toMs / HOUR_MS) - firstHour
  if (hours >= WEEK_HOURS) return () => true
  const seen = new Set<number>()
  for (let index = 0; index < hours; index++) {
    const at = new Date((firstHour + index) * HOUR_MS)
    seen.add(((at.getUTCDay() + 6) % 7) * 24 + at.getUTCHours())
  }
  return (day, hour) => seen.has(day * 24 + hour)
}

function pad(hour: number): string {
  return String(hour).padStart(2, "0")
}
