import { afterEach, describe, expect, test } from "bun:test"
import { fetchUsageSummary } from "../../src/lib/api/usage"
import { wireRow, wireSummary } from "../support/usage-wire"

/**
 * The Usage calendar's two server figures at the parse edge: per-bucket spend (metered and
 * notional, parsed from numeric text, never summed) and the 7 × 24 rate-limit grid.
 */
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function serve(body: object) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch
}

const grid = Array.from({ length: 7 }, (_, day) =>
  Array.from({ length: 24 }, (_, hour) => (day === 1 && hour === 14 ? 2 : 0)),
)

describe("fetchUsageSummary — calendar figures", () => {
  test("parses both spends on each bucket as numbers, side by side", async () => {
    const base = wireSummary()
    serve({
      ...base,
      series: [
        {
          at: "2026-07-20T00:00:00.000Z",
          requests: 3,
          attempts: 3,
          errors: 0,
          costMetered: "0.250000",
          costNotional: "1.500000",
        },
      ],
      failures: { ...base.failures, quotaExhaustedByHour: grid },
    })
    const summary = await fetchUsageSummary("7d")

    expect(summary.series[0]?.costMetered).toBe(0.25)
    expect(summary.series[0]?.costNotional).toBe(1.5)
    expect(summary.failures.quotaExhaustedByHour?.[1]?.[14]).toBe(2)
  })

  test("a body without the figures leaves them absent, never a zero", async () => {
    // Built by hand: the fixture always carries the figures, and this is an older server's body.
    const body = wireSummary()
    const { quotaExhaustedByHour: _hours, ...failures } = body.failures
    serve({
      ...body,
      failures,
      series: [{ at: "2026-07-20T00:00:00.000Z", requests: 1, attempts: 1, errors: 0 }],
    })
    const summary = await fetchUsageSummary("7d")

    expect(summary.series[0]).not.toHaveProperty("costMetered")
    expect(summary.series[0]).not.toHaveProperty("costNotional")
    expect(summary.failures).not.toHaveProperty("quotaExhaustedByHour")
  })
})

test("an unmeasured percentile stays null, in the totals and in a row, never a perfect 0 ms", async () => {
  const none = { p50Ms: null, p95Ms: null, routerOverheadP95Ms: null, ttfbP95Ms: null }
  const quiet = wireRow("k1", "quiet", null, { retired: false }, { requests: 0 })
  serve({ ...wireSummary({ byKey: [quiet] }), latency: none })
  const summary = await fetchUsageSummary("7d")

  for (const totals of [summary.totals, summary.byKey[0]?.totals]) {
    expect(totals).toMatchObject({
      latencyP50Ms: null,
      latencyP95Ms: null,
      routerOverheadP95Ms: null,
      ttfbP95Ms: null,
    })
  }
})
