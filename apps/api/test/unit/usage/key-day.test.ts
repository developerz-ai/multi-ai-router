import { describe, expect, test } from "bun:test"
import type { UsageFilter, UsageGroupRow, UsageHistoryRepository } from "@multi-ai-router/db"
import { createLogger } from "../../../src/logging/logger"
import { createKeyDayReader, foldByProvider } from "../../../src/services/usage-read/key-day"
import { account, catalog } from "../dataplane/fixtures"

/**
 * `usage` in `GET /v1/providers`: what the presenting key used through each provider since the UTC
 * day began. The two ways it could be wrong are telling a key about another one, and failing or
 * holding up a listing over a number nobody needs to have.
 */

const NOW = new Date("2026-03-15T14:30:00.000Z")
const SINCE = new Date("2026-03-15T00:00:00.000Z")

function row(id: string | null, over: Partial<UsageGroupRow> = {}): UsageGroupRow {
  return {
    id,
    requests: 1,
    attempts: 1,
    errors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMetered: "0.000000",
    costNotional: "0.000000",
    unpriced: { attempts: 0, since: "2026-01-01" },
    latencyP50Ms: null,
    latencyP95Ms: null,
    routerOverheadP95Ms: null,
    ...over,
  }
}

const ACCOUNTS = [
  account("zai-1", { provider: "zai" }),
  account("zai-2", { provider: "zai" }),
  account("gpt", { provider: "openai-oauth", billing: "subscription" }),
]

describe("folding a key's account rows into providers", () => {
  test("adds up a provider's accounts: every token kind, metered spend only, exact cents", () => {
    const usage = foldByProvider(
      [
        row("zai-1", {
          requests: 3,
          tokensIn: 1,
          tokensOut: 20,
          cacheReadTokens: 300,
          cacheWriteTokens: 4_000,
          costMetered: "0.100000",
          costNotional: "9.000000",
        }),
        row("zai-2", { requests: 2, tokensIn: 5, costMetered: "0.200000" }),
        row("gpt", { requests: 7, tokensOut: 11, costNotional: "4.500000" }),
      ],
      ACCOUNTS,
    )

    expect(Object.fromEntries(usage)).toEqual({
      zai: { requests: 5, tokens: 4_326, costUsd: 0.3 },
      // A flat fee is not spend: what it would have cost is never told as if it were billed.
      "openai-oauth": { requests: 7, tokens: 11, costUsd: 0 },
    })
  })

  test("a metered attempt with no known price makes the cost unknown, never understated", () => {
    const missing = { unpriced: { attempts: 1, since: "2026-01-01" } }
    expect(
      foldByProvider(
        [row("zai-1", { costMetered: "2.000000" }), row("zai-2", missing)],
        ACCOUNTS,
      ).get("zai")?.costUsd,
    ).toBeNull()
    // Not measured (the first day of an install) is not "nothing was unpriced".
    expect(
      foldByProvider(
        [row("zai-1", { unpriced: { attempts: null, since: "2026-03-16" } })],
        ACCOUNTS,
      ).get("zai")?.costUsd,
    ).toBeNull()
    // On a plan an unpriced model is still covered by the plan.
    expect(foldByProvider([row("gpt", missing)], ACCOUNTS).get("openai-oauth")?.costUsd).toBe(0)
  })

  test("a row of no account, or of one deleted since, belongs to no provider", () => {
    expect(foldByProvider([row(null), row("deleted")], ACCOUNTS).size).toBe(0)
  })
})

type Breakdown = (window: { from: Date; to: Date }, filter: UsageFilter) => Promise<UsageGroupRow[]>

function reader(breakdown: Breakdown, over: { cacheMs?: number; now?: () => Date } = {}) {
  const lines: string[] = []
  const inside = {
    breakdown: (
      window: { from: Date; to: Date },
      dimension: string,
      _limit: number | undefined,
      filter: UsageFilter,
    ) => {
      expect(dimension).toBe("accountId")
      return breakdown(window, filter)
    },
  } as unknown as UsageHistoryRepository
  const read = createKeyDayReader({
    history: { withSnapshot: (callback) => callback(inside, undefined as never) },
    catalog: catalog(ACCOUNTS),
    now: over.now ?? (() => NOW),
    cacheMs: over.cacheMs ?? 0,
    timeoutMs: 20,
    logger: createLogger({ level: "debug", write: (line) => void lines.push(line) }),
  })
  return { read, lines }
}

describe("reading a key's day", () => {
  test("asks for the presenting key alone, over the whole UTC day", async () => {
    const asked: unknown[] = []
    const { read } = reader(async (window, filter) => {
      asked.push({ window, filter })
      return [row("zai-1")]
    })

    const usage = await read("key-a")

    expect(usage?.since).toEqual(SINCE)
    expect([...(usage?.byProvider.keys() ?? [])]).toEqual(["zai"])
    // To midnight, not to now: a whole day is read from the daily tables, by their (day, key) index.
    expect(asked).toEqual([
      {
        window: { from: SINCE, to: new Date("2026-03-16T00:00:00.000Z") },
        filter: { apiKeyIds: ["key-a"] },
      },
    ])
  })

  test("a store that fails answers null and one log line, never a rejection", async () => {
    const { read, lines } = reader(async () => {
      throw new Error("connect ECONNREFUSED")
    })
    expect(await read("key-a")).toBeNull()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("ECONNREFUSED")
  })

  test("a store that does not answer in time answers null, and its late answer is kept", async () => {
    const slow = Promise.withResolvers<UsageGroupRow[]>()
    let loads = 0
    const { read, lines } = reader(
      () => {
        loads += 1
        return slow.promise
      },
      { cacheMs: 60_000 },
    )

    expect(await read("key-a")).toBeNull()
    expect(lines[0]).toContain("20 ms")
    slow.resolve([row("zai-1", { requests: 4 })])
    expect((await read("key-a"))?.byProvider.get("zai")?.requests).toBe(4)
    // The poll that came while the first read was open did not start a second one.
    expect(loads).toBe(1)
  })

  test("polls inside the cache window share one read, per key and per day", async () => {
    let at = NOW
    const keys: unknown[] = []
    const { read } = reader(
      async (_window, filter) => {
        keys.push(filter.apiKeyIds?.[0])
        return [row(filter.apiKeyIds?.[0] === "key-a" ? "zai-1" : "gpt")]
      },
      { cacheMs: 60_000, now: () => at },
    )

    await Promise.all([read("key-a"), read("key-a")])
    await read("key-a")
    const other = await read("key-b")
    expect(keys).toEqual(["key-a", "key-b"])
    expect([...(other?.byProvider.keys() ?? [])]).toEqual(["openai-oauth"])

    // A cached yesterday is never told as today, even one second past midnight.
    at = new Date("2026-03-15T23:59:59.500Z")
    await read("key-a")
    at = new Date("2026-03-16T00:00:00.500Z")
    expect((await read("key-a"))?.since).toEqual(new Date("2026-03-16T00:00:00.000Z"))
  })
})
