import { beforeAll, describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import type { Database } from "../../src/client"
import { createAccountRepository } from "../../src/repositories/account-repository"
import {
  createModelCatalogRepository,
  type ModelCatalogEntry,
  type ModelCatalogRepository,
} from "../../src/repositories/model-catalog-repository"
import {
  createModelTryRepository,
  type ModelTryRepository,
} from "../../src/repositories/model-try-repository"
import { accounts } from "../../src/schema/accounts"
import { modelTries } from "../../src/schema/model-tries"
import { usageRecords } from "../../src/schema/usage-records"
import { usageHistoryFixture } from "./usage-history-fixture"

/**
 * Needs a real PostgreSQL. What a stub cannot prove about models no listing names: that one replica
 * of two takes a due row, that the usage read's filtered aggregates are valid SQL and come back as
 * dates, and that a learned row outlives the sweep that replaces the rows around it.
 */
const runnable = (process.env.DATABASE_URL ?? "") !== ""

const NOW = new Date("2026-12-25T12:00:00.000Z")
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000)
const MODEL = "vendor-model-6"
const REFUSED = "model_unsupported"

const fixture = usageHistoryFixture()
let db: Database
let tries: ModelTryRepository
let catalog: ModelCatalogRepository

beforeAll(() => {
  if (!runnable) return
  db = fixture.db()
  tries = createModelTryRepository(db)
  catalog = createModelCatalogRepository(db)
})

async function seedAccount(): Promise<string> {
  const row = await createAccountRepository(db).create({
    label: `tries-${crypto.randomUUID()}`,
    provider: "anthropic-oauth",
  })
  return row.id
}

async function onlyDue(accountId: string, now: Date) {
  const [row, ...rest] = await tries.due([accountId], now, 10)
  expect(rest).toEqual([])
  if (row === undefined) throw new Error("nothing is due")
  return row
}

const entry = (
  modelId: string,
  listingSource: ModelCatalogEntry["listingSource"],
): ModelCatalogEntry => ({
  modelId,
  contextTokens: null,
  maxOutputTokens: null,
  contextSource: null,
  listingSource,
  resolvedModel: null,
})

describe.skipIf(!runnable)("model tries against a live database", () => {
  test("two replicas claiming one due row: one of them sends the request", async () => {
    const accountId = await seedAccount()
    await tries.propose([{ accountId, modelId: MODEL }], NOW)
    const row = await onlyDue(accountId, NOW)

    const claims = await Promise.all([1, 2, 3, 4].map(() => tries.claim(row, NOW, later(24))))
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(await tries.due([accountId], later(23), 10)).toEqual([])
    expect(await onlyDue(accountId, later(24))).toMatchObject({ tries: 1, triedAt: NOW })
  })

  test("proposing again moves nothing that waits, and reopens what had answered", async () => {
    const accountId = await seedAccount()
    const key = { accountId, modelId: MODEL }
    await tries.propose([key], NOW)
    await tries.claim(await onlyDue(accountId, NOW), NOW, later(24))
    await tries.propose([key], later(1))
    expect(await tries.due([accountId], later(1), 10)).toEqual([])

    await tries.settle(key)
    expect(await tries.due([accountId], later(1_000), 10)).toEqual([])
    await tries.propose([key], later(1))
    expect(await onlyDue(accountId, later(1))).toMatchObject({ tries: 1 })
  })

  test("a released claim counts for nothing and goes behind the rows already waiting", async () => {
    const accountId = await seedAccount()
    const before = await tries.sentSince(later(-24))
    await tries.propose([{ accountId, modelId: MODEL }], NOW)
    const row = await onlyDue(accountId, NOW)
    await tries.claim(row, later(1), later(25))
    expect(await tries.sentSince(later(-24))).toBe(before + 1)

    await tries.propose([{ accountId, modelId: "vendor-model-7" }], later(1))
    await tries.release(row, later(2))
    expect(await tries.sentSince(later(-24))).toBe(before)
    const due = await tries.due([accountId], later(2), 10)
    expect(due.map(({ modelId }) => modelId)).toEqual(["vendor-model-7", MODEL])
    expect(due[1]).toMatchObject({ tries: 0, triedAt: null })
  })

  test("a deferred model waits, whether or not it was ever asked for", async () => {
    const accountId = await seedAccount()
    await tries.defer({ accountId, modelId: MODEL }, later(24))
    await tries.propose([{ accountId, modelId: MODEL }], NOW)
    expect(await tries.due([accountId], later(23), 10)).toEqual([])
    expect(await onlyDue(accountId, later(24))).toMatchObject({ tries: 0 })
  })

  test("only the accounts asked about are due, and the rows go with the account", async () => {
    const [one, two] = [await seedAccount(), await seedAccount()]
    await tries.propose(
      [one, two].map((accountId) => ({ accountId, modelId: MODEL })),
      NOW,
    )
    expect((await tries.due([one], NOW, 10)).map((row) => row.accountId)).toEqual([one])
    expect(await tries.due([one, two], NOW, 0)).toEqual([])
    expect(await tries.due([], NOW, 10)).toEqual([])

    await db.delete(accounts).where(eq(accounts.id, one))
    expect(await db.select().from(modelTries).where(eq(modelTries.accountId, one))).toEqual([])
  })
})

describe.skipIf(!runnable)("what an account's traffic says about a model", () => {
  async function attempt(
    accountId: string,
    upstreamModel: string,
    at: Date,
    row: Partial<typeof usageRecords.$inferInsert>,
  ) {
    await db.insert(usageRecords).values({
      correlationId: crypto.randomUUID(),
      accountId,
      upstreamModel,
      outcome: "success",
      createdAt: at,
      ...row,
    })
  }

  test("the newest answer and the newest refusal by name, per account and model", async () => {
    const [one, two] = [await seedAccount(), await seedAccount()]
    const refused = { outcome: "client_error", errorClass: REFUSED } as const
    await attempt(one, MODEL, later(1), { tokensOut: 5 })
    await attempt(one, MODEL, later(2), { tokensOut: 5 })
    await attempt(one, MODEL, later(3), refused)
    // Before the window, a success that produced nothing, and a failure that says nothing about the
    // model: none of them is a verdict.
    await attempt(one, "too-old", later(-1), { tokensOut: 5 })
    await attempt(one, "counted-only", later(1), { tokensOut: null })
    await attempt(one, "overloaded", later(1), { outcome: "upstream_error" })
    await attempt(two, MODEL, later(1), refused)

    const rows = await tries.verdictsSince({
      accountIds: [one],
      since: NOW,
      refusedClass: REFUSED,
    })
    expect(rows).toEqual([
      { accountId: one, modelId: MODEL, answeredAt: later(2), refusedAt: later(3) },
    ])
    expect(
      await tries.verdictsSince({ accountIds: [], since: NOW, refusedClass: REFUSED }),
    ).toEqual([])
  })
})

describe.skipIf(!runnable)("an answered row in the catalog", () => {
  const listed = async (accountId: string) =>
    (await catalog.listForAccount(accountId)).map((row) => [row.modelId, row.listingSource])
  const age = async (accountId: string) =>
    (await catalog.lastRefreshedAt()).find((row) => row.accountId === accountId)?.refreshedAt

  test("outlives a sweep that does not name it, until the listing names it itself", async () => {
    const accountId = await seedAccount()
    await catalog.replaceForAccount(accountId, [entry("a", "live"), entry("b", "live")], NOW)
    await catalog.addAnswered(accountId, entry(MODEL, "answered"), later(1))
    // Newer than the sweep's own rows, which is what makes every replica reload the account.
    expect(await age(accountId)).toEqual(later(1))

    const keep = { keepAnswered: true }
    await catalog.replaceForAccount(accountId, [entry("a", "live")], later(2), keep)
    expect(await listed(accountId)).toEqual([
      ["a", "live"],
      [MODEL, "answered"],
    ])
    await catalog.replaceForAccount(accountId, [entry(MODEL, "live")], later(3), keep)
    expect(await listed(accountId)).toEqual([[MODEL, "live"]])
    // And a row the listing wrote is never relabelled.
    await catalog.addAnswered(accountId, entry(MODEL, "answered"), later(4))
    expect(await listed(accountId)).toEqual([[MODEL, "live"]])
  })

  test("without the option a sweep still replaces everything", async () => {
    const accountId = await seedAccount()
    await catalog.addAnswered(accountId, entry(MODEL, "answered"), NOW)
    await catalog.replaceForAccount(accountId, [entry("a", "upstream")], later(1))
    expect(await listed(accountId)).toEqual([["a", "upstream"]])
  })

  test("is taken off alone, and the account's age moves so that every replica reloads", async () => {
    const accountId = await seedAccount()
    await catalog.replaceForAccount(accountId, [entry("a", "live")], NOW)
    await catalog.addAnswered(accountId, entry(MODEL, "answered"), later(1))
    await catalog.addAnswered(accountId, entry("other", "answered"), later(1))

    expect(await catalog.removeAnswered(accountId, [MODEL, "a"], later(2))).toEqual([MODEL])
    expect(await listed(accountId)).toEqual([
      ["a", "live"],
      ["other", "answered"],
    ])
    expect(await age(accountId)).toEqual(later(2))
    // The other learned row keeps the time it answered, which a later refusal is compared with.
    const other = (await catalog.listForAccount(accountId)).find((row) => row.modelId === "other")
    expect(other?.refreshedAt).toEqual(later(1))
    expect(await catalog.removeAnswered(accountId, [], later(3))).toEqual([])
  })
})
