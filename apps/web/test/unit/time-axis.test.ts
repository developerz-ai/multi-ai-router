import { describe, expect, test } from "bun:test"
import {
  axisBounds,
  axisContains,
  axisPosition,
  axisTicks,
  FOCUS_MS,
  focusStrip,
  HOUR_MS,
  PAST_MS,
  WEEK_MS,
  ZOOM_RELATIVE_LABELS,
} from "../../src/lib/time-axis"
import { NOW } from "../support/overview-fleet"

// The one axis both the Overview timeline and the account cards draw on.
// zoom: past 2 h × 5 = 10, focus 12 h × 5 = 60, rest 156 h × 1 = 156 → 226 units.
const ZOOM_TOTAL = 226

describe("axisPosition, zoom", () => {
  test("the axis starts two hours back and ends a week out", () => {
    expect(axisPosition(NOW - PAST_MS, NOW, "zoom")).toBe(0)
    expect(axisPosition(NOW + WEEK_MS, NOW, "zoom")).toBe(1)
  })

  test("now sits at the past/focus boundary", () => {
    expect(axisPosition(NOW, NOW, "zoom")).toBeCloseTo(10 / ZOOM_TOTAL)
  })

  test("the focus strip ends twelve hours out, an hour in it five times an hour after it", () => {
    expect(axisPosition(NOW + FOCUS_MS, NOW, "zoom")).toBeCloseTo(70 / ZOOM_TOTAL)
    const inFocus = axisPosition(NOW + HOUR_MS, NOW, "zoom") - axisPosition(NOW, NOW, "zoom")
    const after =
      axisPosition(NOW + FOCUS_MS + HOUR_MS, NOW, "zoom") -
      axisPosition(NOW + FOCUS_MS, NOW, "zoom")
    expect(inFocus / after).toBeCloseTo(5)
  })

  test("instants outside the span clamp to its edges", () => {
    expect(axisPosition(NOW - 10 * HOUR_MS, NOW, "zoom")).toBe(0)
    expect(axisPosition(NOW + 2 * WEEK_MS, NOW, "zoom")).toBe(1)
  })

  test("monotonic across both boundaries", () => {
    const at = (hours: number) => axisPosition(NOW + hours * HOUR_MS, NOW, "zoom")
    for (let hours = -2; hours < 168; hours += 0.5)
      expect(at(hours + 0.5)).toBeGreaterThan(at(hours))
  })
})

describe("axisPosition, even and day", () => {
  test("even is linear over the same span", () => {
    expect(axisPosition(NOW, NOW, "even")).toBeCloseTo(2 / 170)
    expect(axisPosition(NOW + FOCUS_MS, NOW, "even")).toBeCloseTo(14 / 170)
    expect(focusStrip(NOW, "even")).toBeNull()
  })

  test("day is the next 24 hours, now at the left edge", () => {
    expect(axisPosition(NOW, NOW, "day")).toBe(0)
    expect(axisPosition(NOW + 12 * HOUR_MS, NOW, "day")).toBeCloseTo(0.5)
    expect(axisPosition(NOW + 30 * HOUR_MS, NOW, "day")).toBe(1)
  })
})

describe("focusStrip and ticks", () => {
  test("the strip spans now to twelve hours out", () => {
    const strip = focusStrip(NOW, "zoom")
    expect(strip?.from).toBeCloseTo(10 / ZOOM_TOTAL)
    expect(strip?.to).toBeCloseTo(70 / ZOOM_TOTAL)
  })

  test("a week axis ticks each local midnight, in order", () => {
    const ticks = axisTicks(NOW, "zoom")
    // 170 hours hold seven local midnights, or eight where the axis starts late in the evening.
    expect(ticks.length === 7 || ticks.length === 8).toBe(true)
    for (const tick of ticks) {
      const date = new Date(tick.atMs)
      expect([date.getHours(), date.getMinutes()]).toEqual([0, 0])
    }
    const positions = ticks.map((tick) => tick.position)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  test("the day axis ticks every six hours", () => {
    const ticks = axisTicks(NOW, "day")
    expect(ticks).toHaveLength(4)
    expect(ticks.every((tick) => new Date(tick.atMs).getHours() % 6 === 0)).toBe(true)
  })
})

describe("ZOOM_RELATIVE_LABELS (the account cards' axis)", () => {
  test("read now, +12h, then days, left to right, sparse enough for a third-width card", () => {
    expect(ZOOM_RELATIVE_LABELS.map((tick) => tick.label)).toEqual(["now", "+12h", "+4d", "+7d"])
    const positions = ZOOM_RELATIVE_LABELS.map((tick) => tick.position)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  test("sit where the zoom axis puts those instants, at any clock", () => {
    expect(ZOOM_RELATIVE_LABELS[0]?.position).toBeCloseTo(axisPosition(NOW, NOW, "zoom"), 10)
    expect(ZOOM_RELATIVE_LABELS[1]?.position).toBeCloseTo(
      axisPosition(NOW + FOCUS_MS, NOW, "zoom"),
      10,
    )
    expect(ZOOM_RELATIVE_LABELS[3]?.position).toBe(axisPosition(NOW + WEEK_MS, NOW, "zoom"))
  })
})

describe("axisContains", () => {
  test("true inside the drawn span, edges included; false outside, so nothing pins to an edge", () => {
    const week = axisBounds(NOW, "zoom")
    expect(axisContains(week, NOW - PAST_MS)).toBe(true)
    expect(axisContains(week, NOW + WEEK_MS)).toBe(true)
    expect(axisContains(week, NOW - PAST_MS - 1)).toBe(false)
    expect(axisContains(week, NOW + WEEK_MS + 1)).toBe(false)
    const day = axisBounds(NOW, "day")
    expect(axisContains(day, NOW + 2 * 24 * HOUR_MS)).toBe(false)
  })
})
