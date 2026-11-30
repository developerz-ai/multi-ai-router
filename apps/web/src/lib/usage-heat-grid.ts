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

/**
 * When rate limits hit: `quota_exhausted` counts by UTC weekday (Monday first) × hour (00:00
 * first), levelled across all 168 cells. Undefined when the shape is not 7 × 24 — a grid drawn
 * from a malformed body would put counts on the wrong hours.
 */
export function rateLimitGrid(byHour: readonly (readonly number[])[]): HeatGrid | undefined {
  if (byHour.length !== 7 || byHour.some((row) => row.length !== 24)) return undefined
  const level = heatScale(byHour.flat())
  const columns = Array.from({ length: 24 }, (_, hour) => ({
    mark: hour % 6 === 0 ? pad(hour) : "",
    name: `${pad(hour)}:00 UTC`,
  }))
  const rows = ISO_WEEKDAYS.map((weekday, day) => ({
    name: weekday,
    printed: PRINTED_WEEKDAYS.has(weekday),
    cells: (byHour[day] ?? []).map((count, hour) => ({
      level: level(count),
      label: `${weekday} ${pad(hour)}:00 UTC · ${formatCount(count)} rate limited`,
    })),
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

function pad(hour: number): string {
  return String(hour).padStart(2, "0")
}
