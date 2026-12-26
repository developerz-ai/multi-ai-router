import { describe, expect, test } from "bun:test"
import { PgDialect } from "drizzle-orm/pg-core"
import { historySource } from "../../../src/repositories/usage-history-source"
import type { UsageWindow } from "../../../src/repositories/usage-read-repository"

/**
 * Raw rows are read only for the hours a window cuts out of a day, never for the days it holds
 * whole: 30 days of them would be read to find that out (#250). Shape, not timing. No database.
 */
const window = (from: string, to: string): UsageWindow => ({
  from: new Date(from),
  to: new Date(to),
})
const render = (range: UsageWindow, hourly = false) =>
  new PgDialect().sqlToQuery(historySource(range, hourly, {}))
/** The `created_at` ranges bound for the attempts arm, in order. */
const ranges = (range: UsageWindow, hourly = false) => {
  const { sql, params } = render(range, hourly)
  return [
    ...sql.matchAll(
      /"usage_records"\."created_at" >= \$(\d+) and "usage_records"\."created_at" < \$(\d+)/g,
    ),
  ].map(([, from, to]) => [params[Number(from) - 1], params[Number(to) - 1]])
}

describe("historySource raw ranges", () => {
  test("a rolling window reads its two cut days and nothing between them", () => {
    const month = window("2026-09-16T18:42:00.000Z", "2026-10-16T18:42:00.000Z")
    expect(ranges(month)).toEqual([
      ["2026-09-16T18:42:00.000Z", "2026-09-17T00:00:00.000Z"],
      ["2026-10-16T00:00:00.000Z", "2026-10-16T18:42:00.000Z"],
    ])
  })

  test("a window inside one day, and one across a single midnight, are read once each", () => {
    expect(ranges(window("2026-10-16T10:00:00.000Z", "2026-10-16T11:00:00.000Z"))).toEqual([
      ["2026-10-16T10:00:00.000Z", "2026-10-16T11:00:00.000Z"],
    ])
    expect(ranges(window("2026-10-15T23:00:00.000Z", "2026-10-16T01:00:00.000Z"))).toEqual([
      ["2026-10-15T23:00:00.000Z", "2026-10-16T00:00:00.000Z"],
      ["2026-10-16T00:00:00.000Z", "2026-10-16T01:00:00.000Z"],
    ])
  })

  test("whole UTC days read none: `GET /v1/providers` asks for one key's day this way", () => {
    const day = window("2026-10-15T00:00:00.000Z", "2026-10-16T00:00:00.000Z")
    expect(ranges(day)).toEqual([])
    expect(render(day).sql).toContain('from "usage_records" where false')
  })

  test("an hourly series reads the whole window from the rows, which alone know the hour", () => {
    const day = window("2026-10-15T00:00:00.000Z", "2026-10-16T00:00:00.000Z")
    expect(ranges(day, true)).toEqual([["2026-10-15T00:00:00.000Z", "2026-10-16T00:00:00.000Z"]])
  })

  test("an empty window is still a statement", () => {
    const at = "2026-10-16T00:00:00.000Z"
    expect(render(window(at, at)).sql).toContain('from "usage_attempt_daily_v2"')
  })
})
