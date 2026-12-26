import { describe, expect, test } from "bun:test"
import type { UsageWindow } from "@multi-ai-router/db"
import { resolveReadWindow } from "../../../src/services/usage-read/read-window"

/**
 * Resolving the window needs the db clock, the first counted day and the first day that still has
 * its raw rows: the lightweight `clock()` read, never `coverage()` (#250).
 */

const DB_NOW = new Date("2026-10-16T18:00:00.000Z")

function stub(earliestAt: Date | null, detailFrom: Date | null = null) {
  let clockCalls = 0
  let coverageCalls = 0
  const history = {
    clock: async () => {
      clockCalls += 1
      return { dbNow: DB_NOW, earliestAt, detailFrom }
    },
    // The prod regression: the window step ran the full coverage scan. It must not be called here.
    coverage: async (_window?: UsageWindow) => {
      coverageCalls += 1
      throw new Error("resolveReadWindow must not run the full coverage scan")
    },
  }
  return { history, counts: () => ({ clockCalls, coverageCalls }) }
}

describe("resolveReadWindow", () => {
  test("takes the clock, never the full coverage scan", async () => {
    const { history, counts } = stub(new Date("2026-01-02T03:04:05.000Z"))
    await resolveReadWindow(history, { window: "30d" })
    expect(counts()).toEqual({ clockCalls: 1, coverageCalls: 0 })
  })

  test("lifetime starts at the earliest retained instant from the clock read", async () => {
    const earliest = new Date("2026-01-02T03:04:05.000Z")
    const { history } = stub(earliest)
    const window = await resolveReadWindow(history, { window: "lifetime" })
    expect(window.from).toBe(earliest)
    expect(window.to).toBe(DB_NOW)
    expect(window.label).toBe("lifetime")
  })

  test("lifetime with no retained history collapses to the clock instant", async () => {
    const { history } = stub(null)
    const window = await resolveReadWindow(history, { window: "lifetime" })
    expect(window.from).toEqual(DB_NOW)
    expect(window.to).toEqual(DB_NOW)
  })

  test("a named window is resolved against the db clock, not the wall clock", async () => {
    const { history } = stub(null)
    const window = await resolveReadWindow(history, { window: "30d" })
    expect(window.to).toBe(DB_NOW)
    expect(window.from).toEqual(new Date(DB_NOW.getTime() - 30 * 24 * 60 * 60 * 1000))
  })

  describe("a day whose raw rows retention has deleted", () => {
    const { history } = stub(null, new Date("2026-07-18T00:00:00.000Z"))
    const read = (from: string, to: string) =>
      resolveReadWindow(history, { from: `2026-07-${from}.000Z`, to: `2026-07-${to}.000Z` })

    test("has no hours to draw, so a short window over it is drawn in days", async () => {
      expect((await read("17T00:00:00", "18T00:00:00")).bucket).toBe("day")
      expect((await read("17T12:00:00", "18T12:00:00")).bucket).toBe("day")
      expect((await read("18T00:00:00", "19T00:00:00")).bucket).toBe("hour")
    })

    test("is counted whole when the window cuts it, and the window says so", async () => {
      expect((await read("17T12:00:00", "20T00:00:00")).wholeDays).toBe(true)
      expect((await read("15T00:00:00", "17T12:00:00")).wholeDays).toBe(true)
      // Nothing cut before the horizon: whole days are exact, and later ones have their rows.
      expect((await read("15T00:00:00", "18T12:00:00")).wholeDays).toBe(false)
      expect((await read("18T12:00:00", "19T12:00:00")).wholeDays).toBe(false)
    })
  })
})
