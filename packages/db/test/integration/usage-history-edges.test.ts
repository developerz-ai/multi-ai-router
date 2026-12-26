import { beforeEach, describe, expect, test } from "bun:test"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "./usage-history-fixture"

/**
 * A day the window cuts is summed from raw rows, which know the hour. Once retention has deleted
 * them only the day's counter is left: the day is then read whole, never as zero.
 */
const fixture = usageHistoryFixture()
const at = (iso: string) => new Date(`1984-01-${iso}Z`)
const rows = [
  "10T06:00:00",
  "10T18:00:00",
  "10T20:00:00",
  "15T12:00:00",
  "15T13:00:00",
  "15T14:00:00",
]
/** One batch of raw retention: the December attempt and one of the 10th, whose other rows stay. */
const beginPurge = async () => {
  const retentionDays = fixture.keepingFrom("1984-01-11")
  expect(await fixture.usage().deleteRetainedBatch({ retentionDays, limit: 2 })).toBe(2)
}
const detailFrom = async () => (await fixture.history().clock()).detailFrom

describe.skipIf(!historyUrl)("days a window cuts", () => {
  beforeEach(async () => {
    await fixture.get().sql.unsafe(`
      truncate usage_records, usage_request_terminals, usage_attempt_daily_v2, usage_request_daily_v2;
      update usage_history_state set raw_before_day = null`)
    // Two outside every window below, on both sides.
    const outside = [new Date("1983-12-01T12:00:00Z"), new Date("1984-03-01T12:00:00Z")]
    const attempts = [...outside, ...rows.map(at)].map((createdAt) => historyAttempt({ createdAt }))
    await fixture.usage().insertBatch({
      attempts,
      terminals: attempts.map((row) => historyTerminal(row, { settledAt: row.createdAt as Date })),
    })
  })

  test("count exactly the rows inside the window while the rows are there", async () => {
    for (const [from, to, count] of [
      ["10T12:00:00", "31T00:00:00", 5],
      ["10T12:00:00", "15T13:30:00", 4],
      ["10T06:00:00", "10T18:00:00", 1],
      ["10T00:00:00", "16T00:00:00", 6],
    ] as const) {
      const window = { from: at(from), to: at(to) }
      const expected = { requests: count, attempts: count, tokensIn: 3 * count }
      expect(await fixture.history().totals(window, {})).toMatchObject(expected)
      const byKey = await fixture.history().breakdown(window, "apiKeyId", 100, {})
      expect(byKey).toMatchObject([expected])
      for (const bucket of ["hour", "day"] as const) {
        const series = await fixture.history().series(window, bucket, 1, {})
        expect(series.reduce((sum, point) => sum + point.requests, 0)).toBe(count)
      }
    }
    expect(await detailFrom()).toBeNull()
  })

  test("count whole once retention has begun to delete their rows, however far it got", async () => {
    const before = await fixture
      .history()
      .totals({ from: at("10T00:00:00"), to: at("16T00:00:00") }, {})
    // What is left of the 10th must not be counted beside its counters.
    await beginPurge()
    expect(await detailFrom()).toEqual(at("11T00:00:00"))

    const evening = { from: at("10T19:00:00"), to: at("15T13:30:00") }
    // All three of the 10th, two of the 15th.
    expect(await fixture.history().totals(evening, {})).toMatchObject({ requests: 5, attempts: 5 })
    expect(await fixture.history().series(evening, "hour", 1, {})).toMatchObject([
      { at: "1984-01-10T00:00:00.000Z", requests: 3 },
      { at: "1984-01-15T12:00:00.000Z", requests: 1 },
      { at: "1984-01-15T13:00:00.000Z", requests: 1 },
    ])
    expect(
      (await fixture.history().exportRows(evening, {}, 10)).map((row) => [row.day, row.attempts]),
    ).toEqual([
      ["1984-01-10", 3],
      ["1984-01-15", 2],
    ])
    const { from, to } = { from: at("10T00:00:00"), to: at("16T00:00:00") }
    expect(await fixture.history().totals({ from, to }, {})).toEqual(before)
  })

  test("the horizon never moves back when the retention window grows", async () => {
    await beginPurge()
    await fixture.usage().deleteRetainedBatch({ retentionDays: 1_000_000, limit: 1 })
    expect(await detailFrom()).toEqual(at("11T00:00:00"))
  })

  test("a day keeps its counters for as long as its rows can be read", async () => {
    await beginPurge()
    // The 15th is after the horizon, so its hours are read from its rows. Only its counters are past
    // this window, which no configuration allows: the daily one is never shorter than the raw one.
    const retentionDays = fixture.keepingFrom("1984-01-20")
    // The 10th, one row per kind; the December row fell with it.
    expect(await fixture.history().deleteRetainedHistory({ retentionDays, limit: 100 })).toBe(4)
    expect(await detailFrom()).toEqual(at("11T00:00:00"))
    const day = { from: at("15T00:00:00"), to: at("16T00:00:00") }
    const hours = await fixture.history().series(day, "hour", 1, {})
    expect(hours.reduce((sum, point) => sum + point.attempts, 0)).toBe(3)
    expect(await fixture.history().totals(day, {})).toMatchObject({ requests: 3, attempts: 3 })
  })

  test("a retention that is not a whole number of days deletes nothing", async () => {
    for (const retentionDays of [0, -1, 1.5, Number.NaN]) {
      await expect(
        fixture.usage().deleteRetainedBatch({ retentionDays, limit: 1 }),
      ).rejects.toThrow()
      await expect(
        fixture.history().deleteRetainedHistory({ retentionDays, limit: 1 }),
      ).rejects.toThrow()
    }
  })
})
