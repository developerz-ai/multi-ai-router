import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import { UsageHistoryExpired } from "../../src/repositories/usage-batch-mutation"
import { createUsageRecordRepository } from "../../src/repositories/usage-repository"
import * as schema from "../../src/schema/index"
import { usageRecords } from "../../src/schema/usage-records"
import { usageRequestTerminals } from "../../src/schema/usage-request-terminals"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "./usage-history-fixture"

const fixture = usageHistoryFixture()
describe.skipIf(!historyUrl)("idempotent event-time history admission", () => {
  test("failover and midnight settlement produce three attempts and one winning terminal", async () => {
    const a = historyAttempt({
      accountId: crypto.randomUUID(),
      poolId: crypto.randomUUID(),
      outcome: "upstream_error",
      createdAt: new Date("1984-01-02T23:59:59Z"),
    })
    const b = historyAttempt({
      accountId: crypto.randomUUID(),
      correlationId: a.correlationId,
      outcome: "upstream_error",
    })
    const c = historyAttempt({
      accountId: crypto.randomUUID(),
      correlationId: a.correlationId,
      createdAt: new Date("1984-01-03T00:00:01Z"),
    })
    const terminal = historyTerminal(a, { outcome: "upstream_error", responseStatus: 503 })
    const write = fixture.usage()
    expect(await write.insertBatch({ attempts: [a, b, c], terminals: [terminal] })).toEqual({
      insertedAttempts: 3,
      insertedTerminals: 1,
    })
    const before = await fixture.history().totals(fixture.window, {})
    expect(before).toMatchObject({ requests: 1, attempts: 3, errors: 2, tokensIn: 9 })
    const groups = await fixture.history().breakdown(fixture.window, "accountId", undefined, {})
    expect(groups.find((row) => row.id === a.accountId)).toMatchObject({ requests: 1, attempts: 1 })
    expect(groups.find((row) => row.id === c.accountId)).toMatchObject({ requests: 0, attempts: 1 })
    expect(await write.insertBatch({ attempts: [a, b, c], terminals: [terminal] })).toEqual({
      insertedAttempts: 0,
      insertedTerminals: 0,
    })
    await write.deleteRetainedBatch({ retentionDays: fixture.keepingFrom("1984-01-04"), limit: 10 })
    expect(await fixture.history().totals(fixture.window, {})).toEqual(before)
    expect(await fixture.db().select().from(usageRecords)).toHaveLength(0)
    expect(await fixture.db().select().from(usageRequestTerminals)).toHaveLength(0)
    const series = await fixture.history().series(fixture.window, "day", undefined, {})
    expect(series.reduce((sum, row) => sum + row.requests, 0)).toBe(1)
    expect(series.find((row) => row.at === "1984-01-03T00:00:00.000Z")).toMatchObject({
      requests: 1,
    })
  })
  test("a late event counts on its own day, not the day it was stored", async () => {
    const row = historyAttempt({ createdAt: new Date("1984-01-10T12:34:00Z") })
    await fixture.usage().insertBatch({ attempts: [row], terminals: [] })
    const series = await fixture.history().series(fixture.window, "day", undefined, {})
    expect(series.find((point) => point.at === "1984-01-10T00:00:00.000Z")?.attempts).toBe(1)
    const partial = await fixture
      .history()
      .totals({ from: new Date("1984-01-10T12:00:00Z"), to: new Date("1984-01-10T13:00:00Z") }, {})
    expect(partial.attempts).toBe(1)
  })
  test("an event of a day past raw retention is refused: its row is gone, so it could count twice", async () => {
    const row = historyAttempt({ createdAt: new Date("1984-01-11T23:59:59Z") })
    const write = fixture.usage()
    await write.insertBatch({ attempts: [row], terminals: [] })
    await write.deleteRetainedBatch({
      retentionDays: fixture.keepingFrom("1984-01-12"),
      limit: 100,
    })
    const before = await fixture.history().totals(fixture.window, {})
    await expect(write.insertBatch({ attempts: [row], terminals: [] })).rejects.toBeInstanceOf(
      UsageHistoryExpired,
    )
    await expect(
      write.insertBatch({
        attempts: [],
        terminals: [historyTerminal(row, { settledAt: new Date("1984-01-11T23:59:59Z") })],
      }),
    ).rejects.toBeInstanceOf(UsageHistoryExpired)
    expect(await fixture.history().totals(fixture.window, {})).toEqual(before)
    // The first day that is kept is admitted from its first instant.
    const kept = historyAttempt({ createdAt: new Date("1984-01-12T00:00:00Z") })
    expect((await write.insertBatch({ attempts: [kept], terminals: [] })).insertedAttempts).toBe(1)
  })
  test("real overflow aborts raw, terminal and additive deltas atomically", async () => {
    const before = await fixture.history().totals(fixture.window, {})
    const valid = historyAttempt({ createdAt: new Date("1984-01-13") }),
      bad = historyAttempt({ createdAt: new Date("1984-01-13"), tokensIn: 2147483648 })
    await expect(
      fixture.usage().insertBatch({ attempts: [valid, bad], terminals: [historyTerminal(valid)] }),
    ).rejects.toThrow()
    expect(
      await fixture.db().select().from(usageRecords).where(eq(usageRecords.id, valid.id)),
    ).toHaveLength(0)
    expect(await fixture.history().totals(fixture.window, {})).toEqual(before)
    await expect(
      fixture.usage().insertBatch({
        attempts: [valid],
        terminals: [historyTerminal(valid, { responseStatus: 40000 })],
      }),
    ).rejects.toThrow()
    expect(
      await fixture.db().select().from(usageRecords).where(eq(usageRecords.id, valid.id)),
    ).toHaveLength(0)
  })
  test("the first write of an id stands: a replay that says something else changes nothing", async () => {
    const row = historyAttempt({ createdAt: new Date("1984-01-14") })
    const window = { from: new Date("1984-01-14"), to: new Date("1984-01-15") }
    const write = fixture.usage()
    // Twice in one batch, then again in another.
    expect(
      await write.insertBatch({ attempts: [row, { ...row, tokensIn: 99 }], terminals: [] }),
    ).toEqual({ insertedAttempts: 1, insertedTerminals: 0 })
    await write.insertBatch({ attempts: [{ ...row, tokensIn: 99 }], terminals: [] })
    expect(await fixture.history().totals(window, {})).toMatchObject({ attempts: 1, tokensIn: 3 })
  })
  test("one flush is one lock and one statement for each kind of row", async () => {
    const statements: string[] = []
    const logged = drizzle(fixture.get().sql, {
      schema,
      logger: { logQuery: (query) => statements.push(query) },
    })
    const row = historyAttempt({ createdAt: new Date("1984-01-16") })
    const terminal = historyTerminal(row, { settledAt: new Date("1984-01-16") })
    await createUsageRecordRepository(logged).insertBatch({
      attempts: [row],
      terminals: [terminal],
    })
    expect(statements).toHaveLength(3)
    expect(statements[0]).toContain("for update")
  })
  // 13 500 admitted terminals across three batches, each one a transaction with
  // its own rollup: the work outlasts bun's 5 s default on a busy box.
  test("terminal batches beyond one Bind statement commit once and later-chunk failure rolls back", async () => {
    const attempt = historyAttempt({ createdAt: new Date("1984-01-20T12:00:00Z") })
    const terminals = Array.from({ length: 4500 }, () =>
      historyTerminal(attempt, {
        correlationId: crypto.randomUUID(),
        winnerEventId: null,
        attributionKind: "unstarted",
        settledAt: new Date("1984-01-20T12:00:00Z"),
      }),
    )
    const write = fixture.usage(),
      window = { from: new Date("1984-01-20"), to: new Date("1984-01-21") }
    expect(await write.insertBatch({ attempts: [], terminals })).toEqual({
      insertedAttempts: 0,
      insertedTerminals: 4500,
    })
    expect((await fixture.history().totals(window, {})).requests).toBe(4500)
    expect(await write.insertBatch({ attempts: [], terminals })).toEqual({
      insertedAttempts: 0,
      insertedTerminals: 0,
    })
    const invalid = terminals.map((terminal) => ({
      ...terminal,
      correlationId: crypto.randomUUID(),
    }))
    const last = invalid.at(-1)
    if (last === undefined) throw Error("fixture terminal absent")
    last.responseStatus = 40000
    await expect(write.insertBatch({ attempts: [attempt], terminals: invalid })).rejects.toThrow()
    expect((await fixture.history().totals(window, {})).requests).toBe(4500)
    expect(
      await fixture.db().select().from(usageRecords).where(eq(usageRecords.id, attempt.id)),
    ).toHaveLength(0)
    const first = invalid[0]
    if (first === undefined) throw Error("fixture terminal absent")
    expect(
      await fixture
        .db()
        .select()
        .from(usageRequestTerminals)
        .where(eq(usageRequestTerminals.correlationId, first.correlationId)),
    ).toHaveLength(0)
  }, 60_000)
})
