import { beforeAll, describe, expect, test } from "bun:test"
import type { Database } from "../../src/client"
import {
  type AccountRepository,
  createAccountRepository,
} from "../../src/repositories/account-repository"
import {
  createUsageReadRepository,
  type UsageReadRepository,
  type UsageWindow,
} from "../../src/repositories/usage-read-repository"
import type { UsageRecordInsert } from "../../src/repositories/usage-repository"
import { usageRecords } from "../../src/schema/usage-records"
import { historyAttempt, historyTerminal, usageHistoryFixture } from "./usage-history-fixture"

/**
 * Needs a real PostgreSQL 18.
 *
 * The aggregate readers — the history facts' `totals`, `series` and `seriesByDimension`, the raw
 * detail's `breakdown`, `outcomes` and `latency` — are built from raw fragments no unit test can execute: `percentile_disc ... within group`, filtered
 * counts, `date_trunc` over a bound bucket name, and a group-by-ordinal that exists because
 * repeating the bucket expression would bind a second placeholder and unground the select
 * (`usage-read-repository.ts` documents the hazard). Each of them has to run against a live
 * planner at least once, which is this file — the class of gap that let #77 ship broken.
 *
 * Each suite owns a disposable database and drops it after the assertions. Direct
 * raw fixtures deliberately have no receipts; production deletion guards remain
 * active, and repeated runs cannot retain their rows in the shared router database.
 */
const url = process.env.DATABASE_URL ?? ""
const runnable = url !== ""

/** A day nothing else writes into — window isolation on a shared database. */
const DAY = "2031-03-01"
const WINDOW: UsageWindow = {
  from: new Date(`${DAY}T00:00:00.000Z`),
  to: new Date("2031-03-02T00:00:00.000Z"),
}
const EMPTY_WINDOW: UsageWindow = {
  from: new Date("2031-06-01T00:00:00.000Z"),
  to: new Date("2031-06-02T00:00:00.000Z"),
}
/** A window whose token sum crosses 2^31 — the overflow that answered the usage page a `500`. */
const BIG_DAY = "2031-09-01"
const BIG_WINDOW: UsageWindow = {
  from: new Date(`${BIG_DAY}T00:00:00.000Z`),
  to: new Date("2031-09-02T00:00:00.000Z"),
}
/** Fits an `integer` column on its own; two of them do not fit an `int` sum. */
const HALF_OVERFLOW = 1_500_000_000

const fixture = usageHistoryFixture()
let db: Database
let accountsRepo: AccountRepository
let usage: UsageReadRepository

let accountA = ""
let accountB = ""

/** One attempt with every measured field spelled out, at a chosen instant. */
function attempt(
  accountId: string,
  correlationId: string,
  at: string,
  fields: Partial<UsageRecordInsert>,
): UsageRecordInsert {
  return {
    id: crypto.randomUUID(),
    correlationId,
    accountId,
    model: "glm-4.6",
    outcome: "success",
    createdAt: new Date(`${DAY}T${at}`),
    ...fields,
  }
}

beforeAll(async () => {
  if (!runnable) return
  db = fixture.db()
  accountsRepo = createAccountRepository(db)
  usage = createUsageReadRepository(db)

  accountA = (await accountsRepo.create({ label: `test-agg-a-${Date.now()}`, provider: "zai" })).id
  accountB = (await accountsRepo.create({ label: `test-agg-b-${Date.now()}`, provider: "zai" })).id

  const c1 = crypto.randomUUID()
  const c2 = crypto.randomUUID()
  const c4 = crypto.randomUUID()
  // Account A: three attempts across two requests (c2 is a two-attempt failover chain) and two
  // hours; one failure; one metered and one notional cost; one attempt with no TTFB.
  // Account B: one clean attempt in a third hour.
  await db.insert(usageRecords).values([
    attempt(accountA, c1, "10:15:00.000Z", {
      tokensIn: 100,
      tokensOut: 10,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      latencyMs: 100,
      routerOverheadMs: 5,
      ttfbMs: 50,
      costEstimate: "0.5",
      costBasis: "metered",
    }),
    attempt(accountA, c2, "10:45:00.000Z", {
      outcome: "upstream_error",
      tokensIn: 20,
      latencyMs: 300,
      routerOverheadMs: 15,
      ttfbMs: null,
      costEstimate: "1.25",
      costBasis: "notional",
    }),
    attempt(accountA, c2, "11:15:00.000Z", {
      tokensIn: 30,
      tokensOut: 3,
      latencyMs: 200,
      routerOverheadMs: 10,
      ttfbMs: 70,
    }),
    attempt(accountB, c4, "14:30:00.000Z", {
      tokensIn: 1_000,
      tokensOut: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
      latencyMs: 400,
      routerOverheadMs: 20,
      ttfbMs: 90,
    }),
  ])

  // Production measured 4.7 billion cache-read tokens over one week; two rows are enough to cross
  // the `int` ceiling the aggregates used to cast through.
  await db.insert(usageRecords).values([
    {
      correlationId: crypto.randomUUID(),
      accountId: accountA,
      model: "glm-4.6",
      outcome: "success",
      createdAt: new Date(`${BIG_DAY}T10:00:00.000Z`),
      cacheReadTokens: HALF_OVERFLOW,
    },
    {
      correlationId: crypto.randomUUID(),
      accountId: accountB,
      model: "glm-4.6",
      outcome: "success",
      createdAt: new Date(`${BIG_DAY}T11:00:00.000Z`),
      cacheReadTokens: HALF_OVERFLOW,
    },
  ])
})

describe.skipIf(!runnable)("usage aggregates against a live database", () => {
  test("breakdown and outcomes: a token sum past 2^31 is answered, not raised as out of range", async () => {
    const byAccount = await usage.breakdown(BIG_WINDOW, "accountId", undefined, undefined, {})
    expect(byAccount.map((row) => row.cacheReadTokens).sort()).toEqual([
      HALF_OVERFLOW,
      HALF_OVERFLOW,
    ])
    const outcomes = await usage.outcomes(BIG_WINDOW, {})
    expect(outcomes).toEqual([{ outcome: "success", attempts: 2, isoDow: null, hourUtc: null }])
  })

  test("breakdown: grouped by account, biggest first, per-group percentiles", async () => {
    const rows = await usage.breakdown(WINDOW, "accountId", undefined, undefined, {})

    expect(rows.map((row) => row.id)).toEqual([accountA, accountB])
    expect(rows[0]).toMatchObject({
      requests: 2,
      attempts: 3,
      errors: 1,
      // percentile_disc answers a latency that actually occurred, per group.
      latencyP50Ms: 200,
      latencyP95Ms: 300,
      routerOverheadP95Ms: 15,
    })
    expect(rows[1]).toMatchObject({ requests: 1, attempts: 1, errors: 0, latencyP50Ms: 400 })
  })

  test("latency: global percentiles, TTFB excluding the attempt that relayed no byte", async () => {
    const latency = await usage.latency(WINDOW, {})

    expect(latency).toEqual({
      p50Ms: 200,
      p95Ms: 400,
      routerOverheadP95Ms: 20,
      // p95 of {50, 70, 90}: the NULL-ttfb attempt is excluded, not counted as zero.
      ttfbP95Ms: 90,
    })
  })

  test("latency: an empty window is nulls, never zeros", async () => {
    expect(await usage.latency(EMPTY_WINDOW, {})).toEqual({
      p50Ms: null,
      p95Ms: null,
      routerOverheadP95Ms: null,
      ttfbP95Ms: null,
    })
  })

  test("outcomes: one row per outcome that occurred", async () => {
    const rows = await usage.outcomes(WINDOW, {})

    const byOutcome = new Map(rows.map((row) => [row.outcome, row.attempts]))
    expect(byOutcome.get("success")).toBe(3)
    expect(byOutcome.get("upstream_error")).toBe(1)
  })

  // The summary read these as six statements (prod: 340-450 ms each inside a 9 s usage page). One
  // statement must answer every dimension with exactly the numbers the six did.
  test("groupLatency: one statement equals the six per-dimension breakdowns", async () => {
    // A key the seeded attempts really use, so the owner and tool groups carry real rows: with an
    // id no attempt used, the parity below held even if every label was lost.
    const labelled = crypto.randomUUID()
    const unlabelled = crypto.randomUUID()
    const keyed = (apiKeyId: string, time: string, latencyMs: number, routerOverheadMs: number) =>
      attempt(accountA, crypto.randomUUID(), time, { apiKeyId, latencyMs, routerOverheadMs })
    await db
      .insert(usageRecords)
      .values([
        keyed(labelled, "20:00:00.000Z", 1000, 7),
        keyed(labelled, "20:01:00.000Z", 3000, 9),
        keyed(labelled, "20:02:00.000Z", 2000, 8),
        keyed(unlabelled, "20:03:00.000Z", 5000, 1),
      ])
    const attribution = {
      ids: [labelled],
      owners: ["alice"],
      ownerKinds: ["person"],
      tools: ["a-tool"],
    }
    const latency = (rows: readonly { id: string | null }[]) =>
      [...rows]
        .map((row) => {
          const { id, latencyP50Ms, latencyP95Ms, routerOverheadP95Ms } = row as never
          return { id, latencyP50Ms, latencyP95Ms, routerOverheadP95Ms }
        })
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    const columns = ["apiKeyId", "accountId", "poolId", "model"] as const
    for (const filter of [{}, { accountIds: [accountA] }, { models: ["no-such-model"] }]) {
      const expected = {
        apiKeyId: await usage.breakdown(WINDOW, "apiKeyId", undefined, 1000, filter),
        accountId: await usage.breakdown(WINDOW, "accountId", undefined, 1000, filter),
        poolId: await usage.breakdown(WINDOW, "poolId", undefined, 1000, filter),
        model: await usage.breakdown(WINDOW, "model", undefined, 1000, filter),
        owner: await usage.breakdown(WINDOW, "owner", undefined, 1000, filter, attribution),
        tool: await usage.breakdown(WINDOW, "tool", undefined, 1000, filter, attribution),
      }
      const ids = {
        apiKeyId: expected.apiKeyId.map((row) => row.id),
        accountId: expected.accountId.map((row) => row.id),
        poolId: expected.poolId.map((row) => row.id),
        model: expected.model.map((row) => row.id),
        owner: expected.owner.map((row) => row.id),
        tool: expected.tool.map((row) => row.id),
      }
      const grouped = await usage.groupLatency?.(WINDOW, filter, attribution, ids)
      if (grouped === undefined) throw new Error("the real repository states groupLatency")
      for (const dimension of [...columns, "owner", "tool"] as const)
        expect(latency(grouped[dimension])).toEqual(latency(expected[dimension]))
    }
    const named = await usage.groupLatency?.(WINDOW, {}, attribution, {
      apiKeyId: [labelled],
      accountId: [],
      poolId: [],
      model: [],
      owner: ["person/alice", "#deleted", "#none"],
      tool: ["a-tool"],
    })
    const alice = { latencyP50Ms: 2000, latencyP95Ms: 3000, routerOverheadP95Ms: 9 }
    expect(named?.apiKeyId).toEqual([{ id: labelled, ...alice }])
    expect(named?.owner.find((row) => row.id === "person/alice")).toEqual({
      id: "person/alice",
      ...alice,
    })
    expect(named?.tool).toEqual([{ id: "a-tool", ...alice }])
    // The key with no label and the keyless attempts are their own groups, not alice's.
    expect(named?.owner.find((row) => row.id === "#deleted")).toMatchObject({ latencyP95Ms: 5000 })
    expect(named?.owner.find((row) => row.id === "#none")).toMatchObject({ latencyP95Ms: 400 })
    // Only the selected ids come back: `model` is client-typed, so "every group" has no ceiling.
    const none: (string | null)[] = []
    const only = await usage.groupLatency?.(WINDOW, {}, attribution, {
      apiKeyId: none,
      accountId: [accountA],
      poolId: [null],
      model: none,
      owner: none,
      tool: none,
    })
    // Account A's own rows, the four added above included (its slowest is the 5000 ms one).
    expect(only?.accountId).toEqual([expect.objectContaining({ id: accountA, latencyP95Ms: 5000 })])
    expect(only?.model).toEqual([])
    expect(only?.apiKeyId).toEqual([])
    expect(only?.poolId.map((row) => row.id)).toEqual([null])
  })
})

/**
 * The facts behind the usage page's totals and charts, written the way the recorder writes them:
 * one batch of attempts with a settled terminal per request.
 */
describe.skipIf(!runnable)("usage history facts against a live database", () => {
  const FACTS_DAY = "1984-05-01"
  const FACTS_WINDOW: UsageWindow = {
    from: new Date(`${FACTS_DAY}T00:00:00.000Z`),
    to: new Date("1984-05-02T00:00:00.000Z"),
  }
  const at = (time: string) => new Date(`${FACTS_DAY}T${time}`)
  /** A request counts where it settled, so each settles with the attempt that served it. */
  const settled = (row: UsageRecordInsert) => historyTerminal(row, { settledAt: row.createdAt })

  beforeAll(async () => {
    const first = historyAttempt({
      accountId: accountA,
      createdAt: at("10:15:00.000Z"),
      tokensIn: 100,
      tokensOut: 10,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      costEstimate: "0.5",
      costBasis: "metered",
    })
    // One request, two attempts: a failure at 10:45 and the account that served it at 11:15.
    const failed = historyAttempt({
      accountId: accountA,
      createdAt: at("10:45:00.000Z"),
      outcome: "upstream_error",
      tokensIn: 20,
      tokensOut: 0,
      costEstimate: "1.25",
      costBasis: "notional",
    })
    const served = historyAttempt({
      accountId: accountA,
      correlationId: failed.correlationId,
      createdAt: at("11:15:00.000Z"),
      tokensIn: 30,
      tokensOut: 3,
      costEstimate: "0",
    })
    const other = historyAttempt({
      accountId: accountB,
      createdAt: at("14:30:00.000Z"),
      tokensIn: 1_000,
      tokensOut: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
      costEstimate: "0",
    })
    await fixture.usage().insertBatch({
      attempts: [first, failed, served, other],
      terminals: [settled(first), settled(served), settled(other)],
    })
  })

  test("totals: nine measures over the window, requests distinct from attempts", async () => {
    const totals = await fixture.history().totals(FACTS_WINDOW, {})

    expect(totals).toMatchObject({
      requests: 3,
      attempts: 4,
      errors: 1,
      tokensIn: 1_150,
      tokensOut: 113,
      cacheReadTokens: 55,
      cacheWriteTokens: 22,
    })
    // Metered and notional stay apart — asserting both proves neither absorbed the other.
    expect(Number(totals.costMetered)).toBeCloseTo(0.5)
    expect(Number(totals.costNotional)).toBeCloseTo(1.25)
  })

  test("a token sum past 2^31 is answered, not raised as integer out of range", async () => {
    const window = { from: new Date("1984-06-01"), to: new Date("1984-06-02") }
    const rows = [accountA, accountB].map((accountId) =>
      historyAttempt({
        accountId,
        createdAt: new Date("1984-06-01T10:00:00.000Z"),
        cacheReadTokens: HALF_OVERFLOW,
      }),
    )
    await fixture.usage().insertBatch({ attempts: rows, terminals: rows.map(settled) })

    expect(await fixture.history().totals(window, {})).toMatchObject({
      cacheReadTokens: 2 * HALF_OVERFLOW,
      attempts: 2,
      requests: 2,
    })
    const byModel = await fixture.history().breakdown(window, "model", undefined, {})
    expect(byModel.map((row) => row.cacheReadTokens)).toEqual([2 * HALF_OVERFLOW])
  })

  test("totals: an empty window answers zeros, not an absent row", async () => {
    const empty = { from: new Date("1984-07-01"), to: new Date("1984-07-02") }
    const totals = await fixture.history().totals(empty, {})

    expect(totals).toMatchObject({ requests: 0, attempts: 0, errors: 0, tokensIn: 0 })
    expect(Number(totals.costMetered)).toBe(0)
  })

  test("series: buckets in order, ISO strings formatted in Postgres", async () => {
    const hours = await fixture.history().series(FACTS_WINDOW, "hour", undefined, {})
    expect(hours).toMatchObject([
      { at: `${FACTS_DAY}T10:00:00.000Z`, requests: 1, attempts: 2, errors: 1 },
      { at: `${FACTS_DAY}T11:00:00.000Z`, requests: 1, attempts: 1, errors: 0 },
      { at: `${FACTS_DAY}T14:00:00.000Z`, requests: 1, attempts: 1, errors: 0 },
    ])

    const days = await fixture.history().series(FACTS_WINDOW, "day", undefined, {})
    expect(days).toMatchObject([
      { at: `${FACTS_DAY}T00:00:00.000Z`, requests: 3, attempts: 4, errors: 1 },
    ])
  })

  test("seriesByDimension: one query, one point per (group, bucket)", async () => {
    const points = await fixture
      .history()
      .seriesByDimension(FACTS_WINDOW, "hour", "accountId", undefined, undefined, {})

    // Unordered by contract — sort before comparing.
    const sorted = points
      .map(({ id, at, requests }) => ({ id, at, requests }))
      .sort((a, b) => a.at.localeCompare(b.at))
    expect(sorted).toEqual([
      { id: accountA, at: `${FACTS_DAY}T10:00:00.000Z`, requests: 1 },
      { id: accountA, at: `${FACTS_DAY}T11:00:00.000Z`, requests: 1 },
      { id: accountB, at: `${FACTS_DAY}T14:00:00.000Z`, requests: 1 },
    ])
  })
})
