import { describe, expect, test } from "bun:test"
import { EMPTY_TOTALS } from "../../src/lib/api/usage"
import { latencyNote, requestsNote } from "../../src/lib/usage-headline"

describe("requestsNote", () => {
  test("names the attempts and their gap over requests, not a failover share it cannot measure", () => {
    // attempts − requests also counts first attempts whose request has not settled, so the line
    // names the gap and never calls it failover.
    const note = requestsNote({ ...EMPTY_TOTALS, requests: 10_000, attempts: 10_300 })
    expect(note).toBe("10.3k attempts · +3.0% over requests")
    expect(note).not.toContain("failover")
  })

  test("never reports a negative gap when legacy rows count fewer attempts", () => {
    expect(requestsNote({ ...EMPTY_TOTALS, requests: 10, attempts: 8 })).toBe(
      "8 attempts · +0.0% over requests",
    )
  })

  test("drops the share when there were no requests to divide by", () => {
    expect(requestsNote({ ...EMPTY_TOTALS, requests: 0, attempts: 0 })).toBe("0 attempts")
  })
})

describe("latencyNote", () => {
  test("puts p50, TTFB and the router's p95 overhead, with no p99 budget to compare it to", () => {
    expect(
      latencyNote({
        ...EMPTY_TOTALS,
        latencyP50Ms: 12_100,
        ttfbP95Ms: 3_900,
        routerOverheadP95Ms: 2,
      }),
    ).toBe("p50 12100 ms · TTFB p95 3900 ms · router p95 2 ms")
  })

  test("an unread reading is a dash, never 0 ms", () => {
    expect(latencyNote(EMPTY_TOTALS)).toBe("p50 — · TTFB p95 — · router p95 —")
  })
})
