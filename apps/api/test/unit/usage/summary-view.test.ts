import { expect, test } from "bun:test"
import type { UsageGroupRow, UsageGroupSeriesPoint } from "@multi-ai-router/db"
import { EMPTY_TOTALS } from "../../../src/services/usage-read/rollup"
import { groupSeries, label } from "../../../src/services/usage-read/summary-view"

function row(id: string | null): UsageGroupRow {
  return { ...EMPTY_TOTALS, id, latencyP50Ms: null, latencyP95Ms: null, routerOverheadP95Ms: null }
}

const axis = ["2026-10-01T00:00:00.000Z", "2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00.000Z"]

test("grouped series match each row by id, including null ids, absent ids and non-ISO instants", () => {
  const points: UsageGroupSeriesPoint[] = [
    { id: "a", at: "2026-10-01T00:00:00.000Z", requests: 1 },
    { id: null, at: "2026-10-02T00:00:00Z", requests: 4 },
    { id: "a", at: "2026-10-03T00:00:00.000Z", requests: 3 },
    // A duplicate instant keeps the last point, as the per-row map always did.
    { id: "a", at: "2026-10-03T00:00:00.000Z", requests: 5 },
    // Off the axis: dropped, never appended, or two rows would no longer line up.
    { id: "a", at: "2026-10-04T00:00:00.000Z", requests: 9 },
  ]
  const rows = label(
    [row("a"), row(null), row("missing")],
    new Map([["a", "Alpha"]]),
    axis,
    groupSeries(axis, points),
  )
  expect(rows.map((r) => [r.id, r.label, r.note, r.series])).toEqual([
    ["a", "Alpha", null, [1, 0, 5]],
    [null, null, "none", [0, 4, 0]],
    ["missing", null, "deleted", [0, 0, 0]],
  ])
})

test("100 groups x 400 buckets label with bounded point reads, not per-row rescans", () => {
  const wide = Array.from({ length: 400 }, (_, i) =>
    new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
  )
  const ids = Array.from({ length: 100 }, (_, i) => `id-${i}`)
  let reads = 0
  const points: UsageGroupSeriesPoint[] = ids.flatMap((id) =>
    wide.map((at) => ({
      get id() {
        reads++
        return id
      },
      get at() {
        reads++
        return at
      },
      get requests() {
        reads++
        return 1
      },
    })),
  )
  const names = new Map(ids.map((id) => [id, `Label ${id}`]))
  const rows = ids.map(row)
  // Allow a few reads of each field per point, but not 100 scans of the whole dimension.
  // Getter counts observe the exported API's work regardless of runner scheduling or array method.
  const budget = points.length * 8
  const labelled = label(rows, names, wide, groupSeries(wide, points))
  expect(reads).toBeGreaterThan(0)
  expect(reads).toBeLessThanOrEqual(budget)
  expect(labelled.map((r) => [r.id, r.label, r.note, r.series])).toEqual(
    ids.map((id) => [id, `Label ${id}`, null, new Array<number>(400).fill(1)]),
  )

  // Negative control: the old approach returns the same values but rescans every point per row.
  reads = 0
  const rescanned = new Map(
    rows.map(({ id }) => {
      const buckets = new Map(
        points
          .filter((point) => point.id === id)
          .map((point) => [new Date(point.at).toISOString(), point.requests]),
      )
      return [id, wide.map((at) => buckets.get(at) ?? 0)]
    }),
  )
  expect(label(rows, names, wide, rescanned)).toEqual(labelled)
  expect(reads).toBeGreaterThan(budget)
})
