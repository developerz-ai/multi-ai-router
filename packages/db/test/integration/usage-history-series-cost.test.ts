import { describe, expect, test } from "bun:test"
import { historyAttempt, historyUrl, usageHistoryFixture } from "./usage-history-fixture"

/**
 * The headline series carries metered and notional spend per bucket — the Usage calendar's
 * "metered spend per day" — read from the same history facts as the request counts. The two
 * columns are never one figure: a subscription's attributed spend is not money paid.
 */
const fixture = usageHistoryFixture()
const at = (iso: string) => new Date(iso)

describe.skipIf(!historyUrl)("the history series carries both spends per bucket", () => {
  test("day buckets keep metered and notional apart, from the rollup and the partial edge", async () => {
    await fixture.usage().insertBatch({
      attempts: [
        historyAttempt({ createdAt: at("1984-03-02T09:00:00Z"), costEstimate: "0.250000" }),
        historyAttempt({
          createdAt: at("1984-03-02T10:00:00Z"),
          costEstimate: "1.500000",
          costBasis: "notional",
        }),
        // A failed attempt still carries the spend it burned, on its own day.
        historyAttempt({
          createdAt: at("1984-03-03T08:00:00Z"),
          outcome: "upstream_error",
          costEstimate: "0.125000",
        }),
        // On the window's partial last day: served from receipts, not the daily rollup.
        historyAttempt({
          createdAt: at("1984-03-04T01:00:00Z"),
          costEstimate: "2.000000",
          costBasis: "notional",
        }),
      ],
      terminals: [],
    })
    const window = { from: at("1984-03-01T00:00:00Z"), to: at("1984-03-04T06:00:00Z") }
    const series = await fixture.history().series(window, "day", 1, {})
    const byDay = new Map(
      series.map((point) => [
        point.at.slice(0, 10),
        [Number(point.costMetered), Number(point.costNotional)],
      ]),
    )

    expect(byDay.get("1984-03-02")).toEqual([0.25, 1.5])
    expect(byDay.get("1984-03-03")).toEqual([0.125, 0])
    expect(byDay.get("1984-03-04")).toEqual([0, 2])
    // The forbidden figure: 1.75 is 03-02's two spends added together.
    expect(series.some((point) => Number(point.costMetered) === 1.75)).toBe(false)
  })

  test("hour buckets carry spend too, so a custom range under two days still has it", async () => {
    await fixture.usage().insertBatch({
      attempts: [
        historyAttempt({ createdAt: at("1984-04-02T07:15:00Z"), costEstimate: "0.300000" }),
      ],
      terminals: [],
    })
    const window = { from: at("1984-04-02T00:00:00Z"), to: at("1984-04-02T12:00:00Z") }
    const series = await fixture.history().series(window, "hour", 1, {})

    expect(
      series.map((point) => [point.at, Number(point.costMetered), Number(point.costNotional)]),
    ).toEqual([["1984-04-02T07:00:00.000Z", 0.3, 0]])
  })
})
