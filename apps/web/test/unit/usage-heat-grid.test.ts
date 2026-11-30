import { describe, expect, test } from "bun:test"
import { buildCalendar, describeCount } from "../../src/lib/usage-calendar"
import { calendarGrid, rateLimitGrid, rateLimitPeak } from "../../src/lib/usage-heat-grid"

const day = (date: string, value: number) => ({ at: `${date}T00:00:00.000Z`, value })

describe("calendarGrid", () => {
  test("weekdays become rows and a month is named over its first week only", () => {
    const calendar = buildCalendar(
      [day("2026-08-31", 1), day("2026-09-07", 1), day("2026-09-14", 1)],
      describeCount("requests"),
    )
    const grid = calendarGrid(calendar)
    expect(grid.columns.map((column) => column.mark)).toEqual(["Aug", "Sep", ""])
    expect(grid.rows.map((row) => row.name)).toEqual([
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
      "Sun",
    ])
    expect(grid.rows[0]?.cells.map((cell) => cell.label)).toEqual([
      "Mon Aug 31 · 1 requests",
      "Mon Sep 7 · 1 requests",
      "Mon Sep 14 · 1 requests",
    ])
  })
})

describe("rate-limit grid", () => {
  const empty = () => Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))

  test("rows are UTC weekdays from Monday, columns hours from 00:00, every cell labelled", () => {
    const byHour = empty()
    const tuesday = byHour[1]
    if (tuesday === undefined) throw new Error("fixture")
    tuesday[14] = 3
    const grid = rateLimitGrid(byHour)
    expect(grid?.rows).toHaveLength(7)
    expect(grid?.columns).toHaveLength(24)
    expect(grid?.columns.map((column) => column.mark).filter(Boolean)).toEqual([
      "00",
      "06",
      "12",
      "18",
    ])
    expect(grid?.rows[1]?.cells[14]).toEqual({ level: 4, label: "Tue 14:00 UTC · 3 rate limited" })
    // A quiet hour is step 0 — the window covered it — never an empty cell.
    expect(grid?.rows[0]?.cells[0]).toEqual({ level: 0, label: "Mon 00:00 UTC · 0 rate limited" })
  })

  test("a body that is not 7 × 24 draws nothing rather than misplace counts", () => {
    expect(rateLimitGrid([[1, 2, 3]])).toBeUndefined()
    expect(rateLimitGrid(empty().slice(0, 6))).toBeUndefined()
  })

  test("names the worst hour, and none when nothing was rate limited", () => {
    const byHour = empty()
    const sunday = byHour[6]
    if (sunday === undefined) throw new Error("fixture")
    sunday[23] = 9
    expect(rateLimitPeak(byHour)).toEqual({ weekday: "Sun", hour: 23, count: 9 })
    expect(rateLimitPeak(empty())).toBeUndefined()
  })
})
