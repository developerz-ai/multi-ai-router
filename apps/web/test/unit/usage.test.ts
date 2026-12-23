import { describe, expect, test } from "bun:test"
import {
  breakdownFor,
  USAGE_DIMENSIONS,
  USAGE_WINDOWS,
  usageDimensionLabel,
  usageWindowLabel,
} from "../../src/lib/api/usage"
import { EMPTY_TOTALS } from "../support/usage-totals"

/**
 * The usage module's contract with the screens that render it.
 *
 * Parsing the wire is covered in `usage-summary-wire.test.ts`. What is pinned here is which part of
 * a parsed summary each control reads, and the words it shows.
 */

describe("breakdownFor", () => {
  test("selects the dimension the table is showing", () => {
    const row = { id: "a", label: "a", note: "", series: [], totals: EMPTY_TOTALS }
    const summary = {
      byKey: [row],
      byAccount: [row, row],
      byPool: [],
      byModel: [row, row, row],
    } as never

    expect(breakdownFor(summary, "key")).toHaveLength(1)
    expect(breakdownFor(summary, "account")).toHaveLength(2)
    expect(breakdownFor(summary, "pool")).toHaveLength(0)
    expect(breakdownFor(summary, "model")).toHaveLength(3)
  })
})

describe("owner and tool dimensions", () => {
  test("are offered, labelled, and select their own breakdown", () => {
    expect(USAGE_DIMENSIONS).toContain("owner")
    expect(USAGE_DIMENSIONS).toContain("tool")
    expect(usageDimensionLabel("owner")).toBe("Owner")
    expect(usageDimensionLabel("tool")).toBe("Tool")
    const row = { id: "a", label: "a", note: "", series: [], totals: EMPTY_TOTALS }
    const summary = { byOwner: [row, row], byTool: [row] } as never
    expect(breakdownFor(summary, "owner")).toHaveLength(2)
    expect(breakdownFor(summary, "tool")).toHaveLength(1)
  })
})

describe("labels", () => {
  test("every window and dimension has one, so no control renders a raw key", () => {
    for (const window of USAGE_WINDOWS) expect(usageWindowLabel(window).length).toBeGreaterThan(0)
    for (const dimension of USAGE_DIMENSIONS) {
      expect(usageDimensionLabel(dimension).length).toBeGreaterThan(0)
    }
  })
})
