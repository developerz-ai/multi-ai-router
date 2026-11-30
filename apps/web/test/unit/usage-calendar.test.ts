import { describe, expect, test } from "bun:test"
import {
  buildCalendar,
  calendarPeak,
  calendarView,
  dayLabel,
  describeCount,
  describeSpend,
  heatLevel,
  heatLevels,
  heatScale,
  spendDays,
} from "../../src/lib/usage-calendar"

const day = (date: string, value: number) => ({ at: `${date}T00:00:00.000Z`, value })

describe("heatLevels", () => {
  test("splits the non-zero days into quartiles, the busiest always the darkest step", () => {
    expect(heatLevels([1, 2, 3, 4, 5, 6, 7, 8])).toEqual([1, 1, 2, 2, 3, 3, 4, 4])
  })

  test("a quiet day in the window is step 0, never an empty cell", () => {
    expect(heatLevels([0, 5])).toEqual([0, 4])
  })

  test("equal days share one step, and that step is the top one", () => {
    expect(heatLevels([3, 3, 3])).toEqual([4, 4, 4])
  })

  test("one outlier does not wash every other day into step 1", () => {
    // A max-relative scale would put 1, 2 and 3 all at step 1 under a 1000.
    expect(heatLevels([1, 2, 3, 1000])).toEqual([1, 2, 3, 4])
  })

  test("heatLevel of a value outside the set still lands on the scale", () => {
    expect(heatLevel(0, [1, 2])).toBe(0)
    expect(heatLevel(2, [1, 2])).toBe(4)
  })
})

describe("buildCalendar", () => {
  // 2026-09-09 is a Wednesday.
  const points = [day("2026-09-09", 4), day("2026-09-10", 390), day("2026-09-11", 0)]

  test("weeks are columns from Monday, Mon–Sun rows, and days outside the window are empty", () => {
    const calendar = buildCalendar(points, describeCount("requests"))
    expect(calendar.weeks).toHaveLength(1)
    const [week] = calendar.weeks
    expect(week?.start).toBe("2026-09-07")
    const cells = week?.cells ?? []
    expect(cells.map((cell) => cell.date)).toEqual([
      "2026-09-07",
      "2026-09-08",
      "2026-09-09",
      "2026-09-10",
      "2026-09-11",
      "2026-09-12",
      "2026-09-13",
    ])
    // Monday and Tuesday precede the window; Saturday and Sunday follow it.
    expect(cells.map((cell) => cell.level)).toEqual([null, null, 2, 4, 0, null, null])
    expect(cells[0]?.value).toBeNull()
  })

  test("every cell carries its date and value in words, the empty ones too", () => {
    const cells = buildCalendar(points, describeCount("requests")).weeks[0]?.cells ?? []
    expect(cells[3]?.label).toBe("Thu Sep 10 · 390 requests")
    expect(cells[4]?.label).toBe("Fri Sep 11 · 0 requests")
    expect(cells[0]?.label).toBe("Mon Sep 7 · outside the window")
  })

  test("a window spanning a week boundary gets a column per week", () => {
    const calendar = buildCalendar(
      [day("2026-09-13", 1), day("2026-09-14", 2)],
      describeCount("errors"),
    )
    expect(calendar.weeks.map((week) => week.start)).toEqual(["2026-09-07", "2026-09-14"])
    expect(calendar.weeks[1]?.cells[0]?.label).toBe("Mon Sep 14 · 2 failed")
  })

  test("the total is the sum of the days drawn", () => {
    expect(buildCalendar(points, describeCount("requests")).total).toBe(394)
  })

  test("an empty series draws no weeks", () => {
    expect(buildCalendar([], describeCount("requests")).weeks).toEqual([])
  })
})

describe("dayLabel", () => {
  test("names the UTC day the server bucketed, whatever the viewer's zone", () => {
    // The bucket starts at UTC midnight; a local-time formatter west of UTC would say Wednesday.
    expect(dayLabel("2026-09-10T00:00:00.000Z")).toBe("Thu Sep 10")
    expect(dayLabel("2026-09-10T23:59:59.000Z")).toBe("Thu Sep 10")
  })
})

describe("calendarPeak", () => {
  test("names the busiest day, the earliest on a tie", () => {
    const peak = calendarPeak([day("2026-08-28", 30), day("2026-08-29", 30), day("2026-08-30", 2)])
    expect(peak).toEqual({ at: "2026-08-28T00:00:00.000Z", value: 30 })
  })

  test("there is no busiest day in a silent window", () => {
    expect(calendarPeak([day("2026-08-28", 0)])).toBeUndefined()
  })
})

describe("calendarView", () => {
  test("only one-day buckets with days in them make a daily calendar", () => {
    expect(calendarView("day", 1, 7)).toBe("heatmaps")
    expect(calendarView("hour", 1, 24)).toBe("coarse")
    // A long lifetime window widens its buckets; a cell would no longer be a day.
    expect(calendarView("day", 2, 200)).toBe("coarse")
  })

  test("a daily window with no buckets is its own case, not a grain problem", () => {
    expect(calendarView("day", 1, 0)).toBe("empty")
  })
})

describe("heatScale", () => {
  test("ranks by one sorted pass and agrees with the quartile rule on unsorted input", () => {
    const values = [8, 0, 3, 1, 5, 2, 7, 6, 4]
    expect(values.map(heatScale(values))).toEqual([4, 0, 2, 1, 3, 1, 4, 3, 2])
  })
})

describe("spend days", () => {
  const point = (at: string, metered?: number, notional?: number) => ({
    at: `${at}T00:00:00.000Z`,
    requests: 1,
    attempts: 1,
    errors: 0,
    ...(metered === undefined ? {} : { costMetered: metered }),
    ...(notional === undefined ? {} : { costNotional: notional }),
  })

  test("metered is the value the ramp reads, notional rides beside it", () => {
    expect(spendDays([point("2026-09-10", 2.6, 14)])).toEqual([
      { at: "2026-09-10T00:00:00.000Z", value: 2.6, notional: 14 },
    ])
  })

  test("a bucket missing either cost means the calendar is not served, never a zero", () => {
    expect(spendDays([point("2026-09-10", 2.6, 14), point("2026-09-11", 1)])).toBeUndefined()
  })

  test("a spend day names both figures and never their sum", () => {
    const label = describeSpend({ at: "2026-09-10T00:00:00.000Z", value: 2.6, notional: 14 })
    expect(label).toBe("$2.60 metered · $14.00 notional")
    expect(label).not.toContain("16.60")
  })
})
