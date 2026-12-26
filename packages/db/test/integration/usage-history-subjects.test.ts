import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { createApiKeyRepository } from "../../src/repositories/api-key-repository"
import {
  createPriceOverrideRepository,
  PriceOverrideAccountConflict,
} from "../../src/repositories/price-override-repository"
import { accounts } from "../../src/schema/accounts"
import { apiKeys } from "../../src/schema/api-keys"
import { pools } from "../../src/schema/pools"
import { usageRecords } from "../../src/schema/usage-records"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "./usage-history-fixture"

const fixture = usageHistoryFixture()
describe.skipIf(!historyUrl)("immutable history subjects and scoped prices", () => {
  test("a deleted key, account and pool keep their usage, by hour and by day, before and after the raw rows go", async () => {
    const account = await createAccountRepository(fixture.db()).create({
      label: "history",
      provider: "zai",
    })
    const key = await createApiKeyRepository(fixture.db()).create({
      name: "history",
      value: "encrypted",
      prefix: "mar_history",
    })
    const [pool] = await fixture.db().insert(pools).values({ name: "history" }).returning()
    if (!pool) throw new Error("pool absent")
    const row = historyAttempt({ accountId: account.id, apiKeyId: key.id, poolId: pool.id })
    const terminal = historyTerminal(row)
    await fixture.usage().insertBatch({ attempts: [row], terminals: [terminal] })
    await fixture.db().delete(accounts).where(eq(accounts.id, account.id))
    await fixture.db().delete(apiKeys).where(eq(apiKeys.id, key.id))
    await fixture.db().delete(pools).where(eq(pools.id, pool.id))
    const [stored] = await fixture.db().select().from(usageRecords)
    expect(stored).toMatchObject({ accountId: account.id, apiKeyId: key.id, poolId: pool.id })
    // Part of a day, read from the rows: their ids are plain columns, so no deletion clears them.
    const noon = { from: new Date("1984-01-02T11:00:00Z"), to: new Date("1984-01-02T13:00:00Z") }
    for (const [dimension, id] of [
      ["accountId", account.id],
      ["apiKeyId", key.id],
      ["poolId", pool.id],
    ] as const)
      expect(await fixture.history().breakdown(noon, dimension, undefined, {})).toMatchObject([
        { id, attempts: 1 },
      ])
    const before = await fixture.history().totals(fixture.window, {})
    const retentionDays = fixture.keepingFrom("1984-02-01")
    expect(await fixture.usage().deleteRetainedBatch({ retentionDays, limit: 10 })).toBe(2)
    expect(await fixture.history().totals(fixture.window, {})).toEqual(before)
    expect(
      (await fixture.history().breakdown(fixture.window, "accountId", undefined, {}))[0]?.id,
    ).toBe(account.id)
    expect(
      (await fixture.history().breakdown(fixture.window, "poolId", undefined, {}))[0]?.id,
    ).toBe(pool.id)
  })
  test("scoped/global same-model prices coexist; duplicate NULL scope and provider mismatch roll back", async () => {
    const account = await createAccountRepository(fixture.db()).create({
      label: "prices",
      provider: "zai",
    })
    const repo = createPriceOverrideRepository(fixture.db())
    const global = {
      provider: "zai" as const,
      model: "glm",
      inputPerMtok: 1,
      outputPerMtok: 2,
      cacheReadPerMtok: 0,
      cacheWritePerMtok: 0,
    }
    const initial = await repo.replaceAll(
      [global, { ...global, accountId: account.id, inputPerMtok: 3 }],
      new Date(),
    )
    expect(initial).toHaveLength(2)
    await expect(repo.replaceAll([global, global], new Date())).rejects.toMatchObject({
      cause: { code: "23505" },
    })
    expect(await repo.list()).toEqual(initial)
    await expect(
      repo.replaceAll(
        [{ ...global, accountId: account.id, provider: "anthropic-api" as const }],
        new Date(),
      ),
    ).rejects.toBeInstanceOf(PriceOverrideAccountConflict)
    expect(await repo.list()).toEqual(initial)
    await fixture.db().delete(accounts).where(eq(accounts.id, account.id))
    expect(await repo.list()).toHaveLength(1)
  })
  test("history retention drains the day counters in bounded batches and leaves raw rows alone", async () => {
    const createdAt = new Date("1984-02-02T12:00:00Z")
    const attempts = [historyAttempt({ createdAt }), historyAttempt({ createdAt })]
    await fixture.usage().insertBatch({ attempts, terminals: [] })
    // Raw retention is past that day and one batch short of done.
    const past = { retentionDays: fixture.keepingFrom("1984-02-03"), limit: 1 }
    expect(await fixture.usage().deleteRetainedBatch(past)).toBe(1)
    const purge = async (first: string) => {
      const retentionDays = fixture.keepingFrom(first)
      let total = 0
      for (;;) {
        const count = await fixture.history().deleteRetainedHistory({ retentionDays, limit: 1 })
        expect(count).toBeLessThanOrEqual(1)
        if (count === 0) return total
        total += count
      }
    }
    expect(await purge("1984-02-02")).toBe(2)
    expect((await fixture.history().clock()).earliestAt).toEqual(new Date("1984-02-02"))
    expect(await purge("1984-02-03")).toBe(1)
    expect((await fixture.history().clock()).earliestAt).toBeNull()
    expect(await fixture.db().select().from(usageRecords)).toHaveLength(1)
  })
})
