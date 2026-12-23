import { describe, expect, test } from "bun:test"
import type {
  UsageDimension,
  UsageFilter,
  UsageKeyAttribution,
  UsageWindow,
} from "../../src/repositories/usage-read-types"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "./usage-history-fixture"

/**
 * Differential: the one-statement `summaryAggregates` must return exactly what `totals` and the six
 * `breakdown` reads return, over full days and partial-day edges, with and without a filter, at a
 * limit that cuts groups and one that does not, with ties broken the same way.
 */
const fixture = usageHistoryFixture()
const dims: readonly UsageDimension[] = [
  "apiKeyId",
  "accountId",
  "poolId",
  "model",
  "owner",
  "tool",
]

const KEYS = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
const ACCOUNTS = [crypto.randomUUID(), crypto.randomUUID()]
const POOL = crypto.randomUUID()
// KEYS[2] is deliberately unlabelled (a key with no attribution: "#deleted"); a null key is "#none".
const attribution: UsageKeyAttribution = {
  ids: [KEYS[0] ?? "", KEYS[1] ?? ""],
  owners: ["alice", null],
  ownerKinds: ["person", null],
  tools: ["claude-code", "ci"],
}

async function seed() {
  const attempts = []
  const terminals = []
  for (let day = 2; day <= 6; day++) {
    for (let i = 0; i < 6; i++) {
      const row = historyAttempt({
        createdAt: new Date(Date.UTC(1984, 0, day, 3 + i * 3, 17)),
        apiKeyId: i === 5 ? null : (KEYS[i % 3] ?? null),
        accountId: ACCOUNTS[i % 2] ?? null,
        poolId: i % 3 === 0 ? POOL : null,
        model: i % 4 === 0 ? null : `model-${i % 3}`,
        // Equal token counts across groups on some days, so the id tiebreak is exercised.
        tokensIn: day % 2 === 0 ? 5 : i + day,
        tokensOut: 2,
        costEstimate: `0.${String(i + 1).padStart(6, "0")}`,
        costBasis: i === 4 ? "unknown" : "metered",
      })
      attempts.push(row)
      terminals.push(historyTerminal(row, { settledAt: row.createdAt ?? new Date(0) }))
    }
  }
  await fixture.usage().insertBatch({ attempts, terminals })
}

async function separately(window: UsageWindow, limit: number, filter: UsageFilter) {
  const history = fixture.history()
  const breakdowns = Object.fromEntries(
    await Promise.all(
      dims.map(async (d) => [
        d,
        d === "owner" || d === "tool"
          ? await history.breakdown(window, d, limit, filter, attribution)
          : await history.breakdown(window, d, limit, filter),
      ]),
    ),
  )
  return { totals: await history.totals(window, filter), breakdowns }
}

describe.skipIf(!historyUrl)("summaryAggregates", () => {
  test("equals totals + six breakdowns across windows, limits and filters", async () => {
    await seed()
    await fixture.setUnpricedSince("1984-01-04")
    const windows: UsageWindow[] = [
      // Whole days only.
      { from: new Date("1984-01-02T00:00:00Z"), to: new Date("1984-01-07T00:00:00Z") },
      // Partial edges on both sides: receipts carry the edges, aggregates the middle.
      { from: new Date("1984-01-02T10:00:00Z"), to: new Date("1984-01-05T07:30:00Z") },
      // Wholly before the unpriced measure starts.
      { from: new Date("1984-01-02T00:00:00Z"), to: new Date("1984-01-03T00:00:00Z") },
      // Nothing in it at all.
      { from: new Date("1985-01-01T00:00:00Z"), to: new Date("1985-01-02T00:00:00Z") },
    ]
    const filters: UsageFilter[] = [
      {},
      { accountIds: [ACCOUNTS[0] ?? ""] },
      { models: ["model-1"] },
    ]
    let compared = 0
    for (const window of windows)
      for (const filter of filters)
        for (const limit of [1, 2, 101]) {
          const together = await fixture
            .history()
            .summaryAggregates(window, limit, filter, attribution)
          expect(together).toEqual(await separately(window, limit, filter))
          compared++
        }
    expect(compared).toBe(36)
    // The fixture actually exercises the cut and the buckets.
    const full = await fixture
      .history()
      .summaryAggregates(windows[0] ?? { from: new Date(0), to: new Date(0) }, 101, {}, attribution)
    expect(full.breakdowns.apiKeyId.length).toBe(4)
    expect(full.breakdowns.owner.map((row) => row.id).sort()).toEqual(
      ["#deleted", "#none", "#unassigned", "person/alice"].sort(),
    )
    expect(full.totals.attempts).toBe(30)
    // 36 comparisons x 8 statements, each on a disposable database. The default 5 s budget is
    // shorter than one cold pass on shared CI; this is a throughput budget, not a weaker oracle.
  }, 60_000)

  test("a cached prompt outranks a bigger uncached one, so the row cap cannot drop it", async () => {
    const at = (iso: string) => new Date(iso)
    await fixture.usage().insertBatch({
      attempts: [
        historyAttempt({ createdAt: at("1984-01-20T10:00:00Z"), model: "small", tokensIn: 900 }),
        historyAttempt({
          createdAt: at("1984-01-20T11:00:00Z"),
          model: "cached",
          tokensIn: 5,
          cacheReadTokens: 90_000,
        }),
        historyAttempt({
          createdAt: at("1984-01-20T12:00:00Z"),
          model: "written",
          tokensIn: 5,
          cacheWriteTokens: 50_000,
        }),
      ],
      terminals: [],
    })
    const window = { from: at("1984-01-20T00:00:00Z"), to: at("1984-01-21T00:00:00Z") }
    const together = await fixture.history().summaryAggregates(window, 2, {}, attribution)
    expect(together.breakdowns.model.map((row) => row.id)).toEqual(["cached", "written"])
    expect(together).toEqual(await separately(window, 2, {}))
  }, 30_000)

  test("refuses a limit outside the breakdown bounds", async () => {
    const window: UsageWindow = { from: new Date(0), to: new Date(1) }
    await expect(fixture.history().summaryAggregates(window, 0, {}, attribution)).rejects.toThrow()
  })

  // The summary asked the six sparkline series as six statements, each rebuilding the facts union.
  // One GROUPING SETS statement must return exactly the points the six did, id-narrowed alike.
  test("seriesByDimensions equals the six seriesByDimension reads", async () => {
    const history = fixture.history()
    const windows: UsageWindow[] = [
      { from: new Date("1984-01-02T00:00:00Z"), to: new Date("1984-01-07T00:00:00Z") },
      { from: new Date("1984-01-02T10:00:00Z"), to: new Date("1984-01-05T07:30:00Z") },
      { from: new Date("1985-01-01T00:00:00Z"), to: new Date("1985-01-02T00:00:00Z") },
    ]
    const filters: UsageFilter[] = [
      {},
      { accountIds: [ACCOUNTS[0] ?? ""] },
      { models: ["model-1"] },
    ]
    const sorted = (points: readonly { at: string; id: string | null }[]) =>
      [...points].sort((a, b) => `${a.at} ${a.id}`.localeCompare(`${b.at} ${b.id}`))
    let compared = 0
    let points = 0
    for (const window of windows)
      for (const filter of filters)
        for (const [bucket, width] of [
          ["day", 1],
          ["hour", 1],
          ["hour", 6],
        ] as const) {
          // Every group but the largest, so the narrowing is exercised; the null group included.
          const picked = await separately(window, 101, filter)
          const ids = Object.fromEntries(
            dims.map((d) => [
              d,
              (picked.breakdowns[d] as { id: string | null }[]).slice(1).map((row) => row.id),
            ]),
          ) as Record<UsageDimension, (string | null)[]>
          const together = await history.seriesByDimensions?.(
            window,
            bucket,
            width,
            ids,
            filter,
            attribution,
          )
          if (together === undefined) throw new Error("the real repository states it")
          for (const d of dims) {
            const alone =
              d === "owner" || d === "tool"
                ? await history.seriesByDimension(
                    window,
                    bucket,
                    d,
                    width,
                    ids[d],
                    filter,
                    attribution,
                  )
                : await history.seriesByDimension(window, bucket, d, width, ids[d], filter)
            expect(sorted(together[d])).toEqual(sorted(alone))
            points += alone.length
            compared++
          }
        }
    expect(compared).toBe(162)
    // Not vacuous: the fixture produced real points to compare.
    expect(points).toBeGreaterThan(200)
    // 27 windows x 6 dimensions x 2 statements; see the budget note on the differential above.
  }, 60_000)
})
