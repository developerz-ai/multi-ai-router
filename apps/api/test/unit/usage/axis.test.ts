import { describe, expect, test } from "bun:test"
import { resolveWindow } from "../../../src/services/usage-read"
import { axisBucketWidth, buildAxis } from "../../../src/services/usage-read/axis"

/**
 * The chart axis.
 *
 * The property under test is that a quiet bucket is a **zero, not a gap**. Aggregate queries
 * return only buckets that had traffic; plotting those directly draws a sparkline that never dips,
 * because the empty hours simply are not there. Every row's series is also plotted on the same
 * axis, which is what makes two rows in a breakdown comparable at a glance.
 */

const NOW = new Date("2026-03-15T14:30:00.000Z")

describe("buildAxis", () => {
  test("hourly buckets start on the hour and run to now", () => {
    const axis = buildAxis(resolveWindow({ window: "today" }, NOW))

    expect(axis[0]).toBe("2026-03-15T00:00:00.000Z")
    // 00:00 through 14:00 inclusive — the current, incomplete hour is a point, not an omission.
    expect(axis).toHaveLength(15)
    expect(axis.at(-1)).toBe("2026-03-15T14:00:00.000Z")
  })

  test("a daily window is one point per day", () => {
    expect(buildAxis(resolveWindow({ window: "7d" }, NOW))).toHaveLength(8)
  })

  test("a range ending on a bucket boundary has no bucket for the instant it excludes", () => {
    // The weekly report's own link: Monday to Monday. An eighth day would chart as a quiet zero.
    const week = resolveWindow(
      { from: "2026-03-02T00:00:00.000Z", to: "2026-03-09T00:00:00.000Z" },
      NOW,
    )
    const axis = buildAxis(week)
    expect(axis).toHaveLength(7)
    expect(axis.at(-1)).toBe("2026-03-08T00:00:00.000Z")
  })

  test("today at exactly midnight still gets its first hour", () => {
    const midnight = new Date("2026-03-15T00:00:00.000Z")
    expect(buildAxis(resolveWindow({ window: "today" }, midnight))).toEqual([
      "2026-03-15T00:00:00.000Z",
    ])
  })

  test("a lifetime window is capped rather than returning tens of thousands of points", () => {
    const axis = buildAxis(resolveWindow({ window: "lifetime" }, NOW))

    // Epoch to now in days is far past anything a sparkline can render honestly.
    expect(axis.length).toBeLessThanOrEqual(400)
    expect(axis.length).toBeGreaterThan(0)
    expect(Date.parse(axis.at(-1) ?? "")).toBeGreaterThan(NOW.getTime() - 60 * 24 * 60 * 60 * 1_000)
  })

  test("a configured small point ceiling still includes the modern end of a lifetime", () => {
    const window = resolveWindow({ window: "lifetime" }, NOW)
    const width = axisBucketWidth(window, 12)
    const axis = buildAxis(window, width)
    expect(axis.length).toBeLessThanOrEqual(12)
    expect(Date.parse(axis.at(-1) ?? "") + width * 24 * 60 * 60 * 1_000).toBeGreaterThan(
      NOW.getTime(),
    )
    expect(() => buildAxis(window, 0)).toThrow("bucketWidth")
  })

  test("a window shorter than one bucket still gets a bucket", () => {
    const axis = buildAxis(
      resolveWindow({ from: "2026-03-15T14:10:00.000Z", to: "2026-03-15T14:20:00.000Z" }, NOW),
    )

    // Otherwise the chart is empty for the first hour of every deployment.
    expect(axis).toEqual(["2026-03-15T14:00:00.000Z"])
  })
})
