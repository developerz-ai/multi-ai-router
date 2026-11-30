import { describe, expect, test } from "bun:test"
import type {
  UsageGroupRow,
  UsageHistoryRepository,
  UsageOutcomeHourCount,
  UsageReadRepository,
  UsageTotals,
} from "@multi-ai-router/db"
import {
  createUsageService,
  EMPTY_FAILURES,
  resolveWindow,
  usageWindowQuery,
} from "../../../src/services/usage-read"
import { emptyQuotaHourGrid } from "../../../src/services/usage-read/outcome-scan"
import { composedAggregates } from "./history-fixture"

/**
 * The usage read surface.
 *
 * Two properties carry the weight here. A window is a pure function of `now`, so the totals and
 * the series can never be built from two different readings of the clock. And a breakdown row
 * whose subject has been deleted still renders — usage rows outlive the keys and accounts they
 * name, so dropping them would make the breakdowns stop adding up to the totals shown beside them.
 */

const NOW = new Date("2026-03-15T14:30:00.000Z")

const ZERO: UsageTotals = {
  requests: 0,
  attempts: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: "0",
  costNotional: "0",
  unpriced: { attempts: null, since: "infinity" },
}

function groupRow(id: string | null): UsageGroupRow {
  return { id, ...ZERO, latencyP50Ms: null, latencyP95Ms: null, routerOverheadP95Ms: null }
}

interface Stub {
  /** The per-outcome scan behind the failure split. Empty unless a case cares. */
  readonly outcomes?: readonly UsageOutcomeHourCount[]
  /** The stitched total the split is folded against, for the `partial` rule. */
  readonly totals?: UsageTotals
  /** Counts snapshot reads, the unit a coalesced summary must issue once. */
  readonly snapshots?: { count: number }
  readonly summaryCacheMs?: number
  readonly now?: () => Date
}

function service(rows: readonly UsageGroupRow[], stub: Stub = {}) {
  const raw: UsageReadRepository = {
    totals: async () => stub.totals ?? ZERO,
    breakdown: async () => [...rows],
    series: async () => [],
    seriesByDimension: async () => [],
    latency: async () => ({ p50Ms: null, p95Ms: null, routerOverheadP95Ms: null, ttfbP95Ms: null }),
    outcomes: async () => [...(stub.outcomes ?? [])],
    tokensSince: async () => {
      throw new Error("the summary must not read quota tokens")
    },
  }
  const history: UsageHistoryRepository = {
    clock: async () => ({ dbNow: NOW, earliestAt: NOW }),
    coverage: async () => ({
      dbNow: NOW,
      earliestAt: NOW,
      legacy: false,
      incomplete: false,
      rawFrom: NOW,
      rawTo: NOW,
      timeBasis: "event-time",
      requestsBasis: "terminal",
      historicalPrecision: "day",
    }),
    withSnapshot: async (callback) => {
      if (stub.snapshots !== undefined) stub.snapshots.count += 1
      return callback(history, raw)
    },
    backfill: async () => ({ processed: 0, remaining: false }),
    rollupDay: async () => 0,
    deleteOlderThan: async () => 0,
    deleteRetainedHistory: async () => 0,
    totals: async () => stub.totals ?? ZERO,
    series: async () => [],
    seriesByDimension: async () => [],
    breakdown: async () => [...rows],
    summaryAggregates: (window, limit, filter, attribution) =>
      composedAggregates(history, window, limit, filter, attribution),
    exportRows: async () => {
      throw new Error("the summary must not export usage rows")
    },
    weekRows: async () => {
      throw new Error("the summary must not read weekly report rows")
    },
  }
  return createUsageService({
    exportMaxRows: 50_000,
    history,
    // The live feed is its own read and its own test file; a summary that
    // touched it would be reading rows no chart on the screen plots.
    recent: {
      recent: async () => {
        throw new Error("the summary must not read raw attempt rows")
      },
    },
    labels: async () => ({
      keys: new Map([
        [
          "key-1",
          {
            name: "dev-laptops",
            owner: null,
            ownerKind: null,
            tool: null,
            retired: false,
            prefix: "mar_dev",
          },
        ],
      ]),
      accounts: new Map([["acct-1", "claude-max-01"]]),
      pools: new Map([["pool-1", "default"]]),
    }),
    now: stub.now ?? (() => NOW),
    summaryCacheMs: stub.summaryCacheMs,
  })
}

describe("window resolution", () => {
  test("today runs to now, not to the end of the day", () => {
    const window = resolveWindow({ window: "today" }, NOW)

    expect(window.from.toISOString()).toBe("2026-03-15T00:00:00.000Z")
    // Including the rest of an unfinished day would make every morning read as a collapse.
    expect(window.to).toBe(NOW)
    expect(window.bucket).toBe("hour")
  })

  test("a long window buckets by day, a short custom range by hour", () => {
    expect(resolveWindow({ window: "30d" }, NOW).bucket).toBe("day")
    // Chosen from the span, not the name: a 3-hour custom range in day buckets is a single bar.
    expect(
      resolveWindow({ from: "2026-03-15T09:00:00.000Z", to: "2026-03-15T12:00:00.000Z" }, NOW)
        .bucket,
    ).toBe("hour")
  })

  test("a named window and a custom range are mutually exclusive", () => {
    expect(usageWindowQuery.safeParse({ window: "7d", from: NOW.toISOString() }).success).toBe(
      false,
    )
  })

  test("a custom range needs both ends", () => {
    expect(usageWindowQuery.safeParse({ from: NOW.toISOString() }).success).toBe(false)
    expect(
      usageWindowQuery.safeParse({ from: "2026-03-15T00:00:00.000Z", to: NOW.toISOString() })
        .success,
    ).toBe(true)
  })
})

describe("breakdown labelling", () => {
  test("a known id gets its name", async () => {
    const result = await service([groupRow("key-1")]).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.byKey[0]).toMatchObject({ id: "key-1", label: "dev-laptops", note: null })
  })

  test("a deleted subject still renders, marked deleted", async () => {
    const result = await service([groupRow("key-gone")]).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Dropping the row would make the breakdown disagree with the total printed above it.
    expect(result.value.byKey).toHaveLength(1)
    expect(result.value.byKey[0]).toMatchObject({ id: "key-gone", label: null, note: "deleted" })
  })

  test("a null id means the dimension did not apply, which is not the same as deleted", async () => {
    const result = await service([groupRow(null)]).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // No pool was in play (including a failure before an account was selected).
    expect(result.value.byPool[0]).toMatchObject({ id: null, label: null, note: "none" })
  })

  test("a null model stays unattributed rather than becoming a deleted model", async () => {
    const result = await service([groupRow(null)]).summary({ window: "today" }, {})
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("summary failed")
    expect(result.value.byModel[0]).toMatchObject({ id: null, label: null, note: "none" })
  })

  test("a model is its own label and is never marked deleted", async () => {
    const result = await service([groupRow("glm-4.7")]).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.byModel[0]).toMatchObject({ id: "glm-4.7", label: "glm-4.7", note: null })
  })
})

/**
 * The split rides on the summary rather than on a second endpoint: it answers a
 * question about a number already on the screen, and a separate fetch for it
 * would let the tile and its own breakdown be read from two different windows.
 */
describe("the failure split", () => {
  test("rides on the summary, with quota and credits as two numbers", async () => {
    const result = await service([], {
      outcomes: [
        { outcome: "success", attempts: 90, isoDow: null, hourUtc: null },
        // Rate-limited attempts arrive split by hour; the split folds them back to one count.
        { outcome: "quota_exhausted", attempts: 4, isoDow: 1, hourUtc: 9 },
        { outcome: "quota_exhausted", attempts: 3, isoDow: 5, hourUtc: 23 },
        { outcome: "credits_exhausted", attempts: 3, isoDow: null, hourUtc: null },
      ],
      totals: { ...ZERO, attempts: 100 },
    }).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.failures.errors).toBe(10)
    expect(result.value.failures.byOutcome).toEqual([
      { outcome: "quota_exhausted", attempts: 7 },
      { outcome: "credits_exhausted", attempts: 3 },
    ])
    expect(result.value.failures.partial).toBe(false)
    // Monday 09:00 UTC and Friday 23:00 UTC; credits never reach the rate-limit grid.
    expect(result.value.failures.quotaExhaustedByHour[0]?.[9]).toBe(4)
    expect(result.value.failures.quotaExhaustedByHour[4]?.[23]).toBe(3)
    expect(result.value.failures.quotaExhaustedByHour.flat().reduce((a, n) => a + n, 0)).toBe(7)
  })

  test("is folded against the summary's own total, so it can say when it is a floor", async () => {
    // The rollup counted a thousand attempts; the raw rows behind the split hold a hundred.
    const result = await service([], {
      outcomes: [
        { outcome: "success", attempts: 98, isoDow: null, hourUtc: null },
        { outcome: "upstream_timeout", attempts: 2, isoDow: null, hourUtc: null },
      ],
      totals: { ...ZERO, attempts: 1000 },
    }).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.failures.attempts).toBe(100)
    expect(result.value.failures.partial).toBe(true)
  })

  test("a quiet window is an empty split, not a missing field", async () => {
    const result = await service([]).summary({ window: "today" }, {})

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.failures).toEqual({
      ...EMPTY_FAILURES,
      quotaExhaustedByHour: emptyQuotaHourGrid(),
    })
  })
})

describe("summary coalescing", () => {
  test("two concurrent identical summaries issue one set of queries", async () => {
    const snapshots = { count: 0 }
    const usage = service([], { snapshots })
    const [first, second] = await Promise.all([
      usage.summary({ window: "7d" }, { model: ["m"] }),
      usage.summary({ window: "7d" }, { model: ["m"] }),
    ])
    expect(snapshots.count).toBe(1)
    expect(second).toEqual(first)
  })

  test("differing filters do not coalesce, and nothing is reused once settled without a ttl", async () => {
    const snapshots = { count: 0 }
    const usage = service([], { snapshots })
    await Promise.all([
      usage.summary({ window: "7d" }, { model: ["m"] }),
      usage.summary({ window: "7d" }, { model: ["n"] }),
    ])
    expect(snapshots.count).toBe(2)
    await usage.summary({ window: "7d" }, { model: ["m"] })
    expect(snapshots.count).toBe(3)
  })

  test("a settled summary answers identical reads for the configured ttl, then expires", async () => {
    const snapshots = { count: 0 }
    let at = NOW.getTime()
    const usage = service([], { snapshots, summaryCacheMs: 10_000, now: () => new Date(at) })
    await usage.summary({ window: "today" }, {})
    at += 9_999
    await usage.summary({ window: "today" }, {})
    expect(snapshots.count).toBe(1)
    at += 2
    await usage.summary({ window: "today" }, {})
    expect(snapshots.count).toBe(2)
  })
})
