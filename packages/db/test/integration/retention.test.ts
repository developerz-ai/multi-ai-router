import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { createDatabase, type Database, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { createApiKeyRepository } from "../../src/repositories/api-key-repository"
import { createApiKeyTombstoneRepository } from "../../src/repositories/api-key-tombstone-repository"
import { createAuditRepository } from "../../src/repositories/audit-repository"
import { createScheduledTaskRepository } from "../../src/repositories/scheduled-task-repository"
import { createUsageHistoryRepository } from "../../src/repositories/usage-history-repository"
import { createUsageRecordRepository } from "../../src/repositories/usage-repository"
import { accounts } from "../../src/schema/accounts"
import { apiKeyTombstones } from "../../src/schema/api-key-tombstones"
import { apiKeys } from "../../src/schema/api-keys"
import { auditEvents } from "../../src/schema/audit-events"
import { scheduledTaskRuns } from "../../src/schema/scheduled-task-runs"
import { usageAttemptDailyV2 } from "../../src/schema/usage-aggregate-v2"
import { usageRecords } from "../../src/schema/usage-records"

/**
 * Needs a real PostgreSQL 18. A unit test can only lock the SQL a repository
 * builds; whether `delete … where id in (select … limit n)` actually stops at
 * `n`, and whether `returning` counts what was removed, is a question only the
 * planner answers. Both are load-bearing: the janitor runs these against live
 * write traffic and reports `partial` off the count.
 *
 * Every fixture is stamped in 1999 and swept with a year-2000 cutoff, so a run
 * against a shared development database can only ever reach its own rows.
 * It never talks to a provider, only to the database.
 */
// `DATABASE_URL` and nothing else: `bin/check` refuses to run without one and
// `bin/test` names this file when it skips, so the skip can no longer be silent.
const url = process.env.DATABASE_URL ?? ""
const runnable = url !== ""

/** Older than any row the router could have written. */
const ANCIENT = new Date("1999-01-01T00:00:00.000Z")
const CUTOFF = new Date("2000-01-01T00:00:00.000Z")
/** The same cutoff as the usage sweeps take it: how many days back the first kept one is. */
const retentionDays = Math.floor((Date.now() - CUTOFF.getTime()) / 86_400_000)

let handle: DatabaseHandle | undefined
let admin: DatabaseHandle | undefined
const databaseName = `retention_${crypto.randomUUID().replaceAll("-", "")}`
let db: Database

const accountIds: string[] = []
const keyIds: string[] = []

beforeAll(async () => {
  if (!runnable) return
  admin = createDatabase({ url, maxConnections: 1 })
  await admin.sql.unsafe(`create database "${databaseName}"`)
  const uri = new URL(url)
  uri.pathname = `/${databaseName}`
  await runMigrations({ url: uri.toString(), migrationsFolder: defaultMigrationsFolder() })
  handle = createDatabase({ url: uri.toString(), maxConnections: 2 })
  db = handle.db
  // Creating a database and running every migration outlasts bun's 5 s hook default on a busy box.
}, 60_000)

afterAll(async () => {
  if (handle !== undefined) {
    // Anything the sweeps under test left behind, plus the rows they are not
    // allowed to touch. A shared dev database must look untouched afterwards.
    await db.delete(apiKeyTombstones).where(inArray(apiKeyTombstones.id, keyIds))
    if (keyIds.length > 0) await db.delete(apiKeys).where(inArray(apiKeys.id, keyIds))
    if (accountIds.length > 0) await db.delete(accounts).where(inArray(accounts.id, accountIds))
    await db.delete(auditEvents).where(eq(auditEvents.kind, "test.retention"))
    await db.delete(usageRecords).where(eq(usageRecords.model, "test-retention-model"))
    await db
      .delete(usageAttemptDailyV2)
      .where(eq(usageAttemptDailyV2.model, "test-retention-daily"))
  }
  await handle?.close()
  await admin?.sql.unsafe(`drop database if exists "${databaseName}" with (force)`)
  await admin?.close()
}, 30_000)

describe.skipIf(!runnable)("bounded retention deletes against a live database", () => {
  test("usage records: the batch stops at the limit and the count is what went", async () => {
    const repository = createUsageRecordRepository(db)
    const correlationId = "44444444-4444-4444-4444-444444444444"
    await repository.insertBatch({
      attempts: Array.from({ length: 5 }, () => ({
        id: crypto.randomUUID(),
        correlationId,
        model: "test-retention-model",
        outcome: "success" as const,
        createdAt: ANCIENT,
      })),
      terminals: [],
    })
    // One row inside the retention window, to prove the cutoff is a cutoff.
    await repository.insertBatch({
      attempts: [
        {
          id: crypto.randomUUID(),
          correlationId,
          model: "test-retention-model",
          outcome: "success" as const,
        },
      ],
      terminals: [],
    })

    // A filled batch: five are old, three may go.
    expect(await repository.deleteRetainedBatch({ retentionDays, limit: 3 })).toBe(3)
    // The remainder, in order — the sweep resumes where it stopped.
    expect(await repository.deleteRetainedBatch({ retentionDays, limit: 3 })).toBe(2)
    // Caught up. The recent row is untouched.
    expect(await repository.deleteRetainedBatch({ retentionDays, limit: 3 })).toBe(0)

    const left = await db
      .select({ id: usageRecords.id })
      .from(usageRecords)
      .where(eq(usageRecords.correlationId, correlationId))
    expect(left).toHaveLength(1)
  })

  test("audit events: age is the only thing that removes a row", async () => {
    const repository = createAuditRepository(db)
    for (const subjectType of ["account", "api_key", "pool"]) {
      await db
        .insert(auditEvents)
        .values({ kind: "test.retention", subjectType, createdAt: ANCIENT })
    }
    const recent = await repository.append({ kind: "test.retention", subjectType: "pool" })

    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(2)
    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(1)
    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(0)

    const left = await db.select().from(auditEvents).where(eq(auditEvents.id, recent.id))
    expect(left).toHaveLength(1)
  })

  test("revoked keys: purged (with a tombstone) by revocation age, and only when revoked", async () => {
    const repository = createApiKeyRepository(db)
    const swept = await repository.create({
      name: "test-retention-swept",
      value: "envelope",
      prefix: "mar_live_aaaa",
    })
    const liveButStamped = await repository.create({
      name: "test-retention-live",
      value: "envelope",
      prefix: "mar_live_bbbb",
    })
    const noStamp = await repository.create({
      name: "test-retention-unstamped",
      value: "envelope",
      prefix: "mar_live_cccc",
    })
    keyIds.push(swept.id, liveButStamped.id, noStamp.id)

    await db
      .update(apiKeys)
      .set({ revoked: true, revokedAt: ANCIENT })
      .where(eq(apiKeys.id, swept.id))
    // Stamped but never revoked: verification still accepts it, so the sweep
    // must not reach it.
    await db.update(apiKeys).set({ revokedAt: ANCIENT }).where(eq(apiKeys.id, liveButStamped.id))
    // Revoked with no stamp: no measurable age, so it stays until one exists.
    await db.update(apiKeys).set({ revoked: true }).where(eq(apiKeys.id, noStamp.id))

    const tombstones = createApiKeyTombstoneRepository(db)
    expect(await tombstones.purgeRevoked(CUTOFF, new Date("2031-01-01T00:00:00.000Z"), 100)).toBe(1)
    expect(await repository.findById(swept.id)).toBeUndefined()
    expect(await repository.findById(liveButStamped.id)).toBeDefined()
    expect(await repository.findById(noStamp.id)).toBeDefined()
    // A tombstone exists for the swept key only.
    const stoneIds = (await tombstones.listAll()).map((row) => row.id)
    expect(stoneIds).toContain(swept.id)
    expect(stoneIds).not.toContain(liveButStamped.id)
    expect(stoneIds).not.toContain(noStamp.id)
  })

  test("daily usage: aggregates go by day, and the cutoff's own day stays", async () => {
    const repository = createUsageHistoryRepository(db)
    const accountId = "55555555-5555-5555-5555-555555555555"
    const apiKeyId = "66666666-6666-6666-6666-666666666666"
    // No foreign key on either column — a lifetime total outlives the key that earned it — so
    // these rows need no fixtures beyond themselves.
    const rows = ["1999-01-01", "1999-06-15", "1999-12-31", "2000-01-01"].map((day) => ({
      day,
      apiKeyId,
      accountId,
      model: "test-retention-daily",
      basis: "live" as const,
    }))
    await db.insert(usageAttemptDailyV2).values(rows)
    // Raw retention goes first, as in the janitor: a day keeps its counters while its rows can be read.
    await createUsageRecordRepository(db).deleteRetainedBatch({ retentionDays, limit: 1 })

    // Three days are older than the cutoff; the batch stops at two of them.
    let total = 0
    for (let i = 0; i < 20; i++) {
      const count = await repository.deleteRetainedHistory({ retentionDays, limit: 2 })
      expect(count).toBeLessThanOrEqual(2)
      total += count
      if (count === 0) break
    }
    expect(total).toBeGreaterThanOrEqual(3)
    expect(await repository.deleteRetainedHistory({ retentionDays, limit: 2 })).toBe(0)

    // The cutoff's own day survives: "older than 2000-01-01" is not "up to and including it".
    const left = await db
      .select({ day: usageAttemptDailyV2.day })
      .from(usageAttemptDailyV2)
      .where(eq(usageAttemptDailyV2.accountId, accountId))
    expect(left.map((row) => row.day)).toEqual(["2000-01-01"])
  })

  test("scheduled task runs: finished runs go by age, an unfinished one never does", async () => {
    const repository = createScheduledTaskRepository(db)
    const finished = await Promise.all(
      [1, 2, 3].map(async () => {
        const id = await repository.begin("janitor_sweep", ANCIENT)
        await repository.finish(id, { outcome: "success", itemsProcessed: 0 }, ANCIENT)
        return id
      }),
    )
    // Ancient and still running: the one row that says a task wedged or a process died holding
    // the lock. A sweep that took it would delete the only evidence of the failure.
    const wedged = await repository.begin("janitor_sweep", ANCIENT)
    // Finished, but inside the window.
    const recent = await repository.begin("janitor_sweep", new Date())
    await repository.finish(recent, { outcome: "success" }, new Date())

    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(2)
    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(1)
    expect(await repository.deleteOlderThan(CUTOFF, 2)).toBe(0)

    const left = await db
      .select({ id: scheduledTaskRuns.id })
      .from(scheduledTaskRuns)
      .where(inArray(scheduledTaskRuns.id, [...finished, wedged, recent]))
    expect(left.map((row) => row.id).sort()).toEqual([wedged, recent].sort())

    await db.delete(scheduledTaskRuns).where(inArray(scheduledTaskRuns.id, [wedged, recent]))
  })

  test("quota windows are read back per account, ordered and complete", async () => {
    const repository = createAccountRepository(db)
    const account = await repository.create({ label: "test-retention-acct", provider: "zai" })
    const other = await repository.create({ label: "test-retention-other", provider: "zai" })
    accountIds.push(account.id, other.id)

    const lastCheckedAt = new Date("2026-07-24T12:00:00.000Z")
    await repository.upsertQuotaWindow(account.id, {
      window: "seven_day",
      utilization: 0.5,
      utilizationSource: "continuous",
      resetSource: "unknown",
      lastCheckedAt,
    })
    await repository.upsertQuotaWindow(account.id, {
      window: "five_hour",
      utilizationSource: "threshold-triggered",
      resetSource: "unknown",
      lastCheckedAt,
    })

    const rows = await repository.listQuotaWindows([account.id, other.id])
    expect(rows.map((row) => row.window)).toEqual(["five_hour", "seven_day"])
    // An account that has never been probed contributes nothing, rather than a
    // synthesized full or empty window.
    expect(rows.every((row) => row.accountId === account.id)).toBe(true)
    expect(rows[0]?.utilization).toBeNull()
  })
})
