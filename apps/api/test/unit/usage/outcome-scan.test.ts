import { describe, expect, test } from "bun:test"
import type { UsageOutcomeHourCount } from "@multi-ai-router/db"
import { emptyQuotaHourGrid, foldOutcomeScan } from "../../../src/services/usage-read/outcome-scan"

function scanRow(
  outcome: UsageOutcomeHourCount["outcome"],
  attempts: number,
  isoDow: number | null = null,
  hourUtc: number | null = null,
): UsageOutcomeHourCount {
  return { outcome, attempts, isoDow, hourUtc }
}

describe("foldOutcomeScan", () => {
  test("folds the hour split back into one count per outcome", () => {
    const { outcomes } = foldOutcomeScan([
      scanRow("success", 90),
      scanRow("quota_exhausted", 4, 1, 9),
      scanRow("quota_exhausted", 3, 5, 23),
      scanRow("credits_exhausted", 2),
    ])

    expect(new Map(outcomes.map((row) => [row.outcome, row.attempts]))).toEqual(
      new Map([
        ["success", 90],
        ["quota_exhausted", 7],
        ["credits_exhausted", 2],
      ]),
    )
    // Rate limited and out of credits stay two numbers (CLAUDE.md non-negotiable 7).
    expect(outcomes.some((row) => row.attempts === 9)).toBe(false)
  })

  test("places rate-limited attempts Monday-first, hour 0 first, dense", () => {
    const { quotaExhaustedByHour: grid } = foldOutcomeScan([
      scanRow("quota_exhausted", 4, 1, 0),
      scanRow("quota_exhausted", 3, 7, 23),
      scanRow("quota_exhausted", 2, 3, 14),
    ])

    expect(grid).toHaveLength(7)
    expect(grid.every((day) => day.length === 24)).toBe(true)
    expect(grid[0]?.[0]).toBe(4)
    expect(grid[6]?.[23]).toBe(3)
    expect(grid[2]?.[14]).toBe(2)
    expect(grid.flat().reduce((sum, n) => sum + n, 0)).toBe(9)
  })

  test("only quota_exhausted reaches the grid", () => {
    const { quotaExhaustedByHour } = foldOutcomeScan([
      scanRow("key_rate_limited", 5),
      scanRow("credits_exhausted", 1),
      scanRow("upstream_error", 8),
    ])

    expect(quotaExhaustedByHour).toEqual(emptyQuotaHourGrid())
  })

  test("an empty scan is an empty split and an all-zero grid, never absent", () => {
    expect(foldOutcomeScan([])).toEqual({
      outcomes: [],
      quotaExhaustedByHour: emptyQuotaHourGrid(),
    })
  })

  test("a rate-limited row without an hour inside the grid is a broken scan, not dropped data", () => {
    expect(() => foldOutcomeScan([scanRow("quota_exhausted", 1)])).toThrow(/outside the week grid/)
    expect(() => foldOutcomeScan([scanRow("quota_exhausted", 1, 0, 3)])).toThrow()
    expect(() => foldOutcomeScan([scanRow("quota_exhausted", 1, 8, 3)])).toThrow()
    expect(() => foldOutcomeScan([scanRow("quota_exhausted", 1, 1, 24)])).toThrow()
  })
})
