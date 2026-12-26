import { afterAll, beforeAll } from "bun:test"
import { eq } from "drizzle-orm"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import { createUsageHistoryRepository } from "../../src/repositories/usage-history-repository"
import { createUsageReadRepository } from "../../src/repositories/usage-read-repository"
import {
  createUsageRecordRepository,
  type UsageRecordInsert,
} from "../../src/repositories/usage-repository"
import { usageHistoryState } from "../../src/schema/usage-history-state"
import type { UsageRequestTerminalInsert } from "../../src/schema/usage-request-terminals"

export const historyUrl = process.env.DATABASE_URL ?? ""
/** Each suite owns a disposable database, so retention watermarks cannot touch other fixtures. */
export function usageHistoryFixture() {
  let admin: DatabaseHandle | undefined, handle: DatabaseHandle | undefined
  let fixtureUrl = ""
  const name = `usage_history_${crypto.randomUUID().replaceAll("-", "")}`
  beforeAll(async () => {
    if (!historyUrl) return
    admin = createDatabase({ url: historyUrl, maxConnections: 1 })
    await admin.sql.unsafe(`create database "${name}"`)
    const uri = new URL(historyUrl)
    uri.pathname = `/${name}`
    fixtureUrl = uri.toString()
    await runMigrations({ url: uri.toString(), migrationsFolder: defaultMigrationsFolder() })
    handle = createDatabase({ url: uri.toString(), maxConnections: 1 })
    // Creating a database and running every migration outlasts bun's 5 s hook default on a busy box.
  }, 60_000)
  afterAll(async () => {
    try {
      await handle?.close()
    } finally {
      try {
        await admin?.sql.unsafe(`drop database if exists "${name}" with (force)`)
      } finally {
        await admin?.close()
      }
    }
  }, 30_000)
  const get = () => {
    if (!handle) throw new Error("fixture uninitialized")
    return handle
  }
  return {
    url: () => fixtureUrl,
    get,
    db: () => get().db,
    usage: () => createUsageRecordRepository(get().db),
    history: () => createUsageHistoryRepository(get().db),
    raw: () => createUsageReadRepository(get().db),
    /** Moves the unpriced measure's first measured day — the migration seeds it tomorrow. */
    setUnpricedSince: async (day: string) => {
      await get()
        .db.update(usageHistoryState)
        .set({ unpricedSince: day })
        .where(eq(usageHistoryState.id, "v2"))
    },
    /** The retention, in days, whose first kept UTC day is this one. */
    keepingFrom: (day: string) => Math.floor((Date.now() - Date.parse(day)) / 86_400_000),
    window: { from: new Date("1984-01-01"), to: new Date("1984-02-01") },
  }
}
export function historyAttempt(over: Partial<UsageRecordInsert> = {}): UsageRecordInsert {
  return {
    id: crypto.randomUUID(),
    correlationId: crypto.randomUUID(),
    model: null,
    accountId: null,
    apiKeyId: null,
    poolId: null,
    outcome: "success",
    createdAt: new Date("1984-01-02T12:00:00Z"),
    tokensIn: 3,
    tokensOut: 2,
    costEstimate: "0.100000",
    costBasis: "metered",
    ...over,
  }
}
export function historyTerminal(
  row: UsageRecordInsert,
  over: Partial<UsageRequestTerminalInsert> = {},
): UsageRequestTerminalInsert {
  return {
    correlationId: row.correlationId,
    winnerEventId: row.id,
    apiKeyId: row.apiKeyId ?? null,
    accountId: row.accountId ?? null,
    poolId: row.poolId ?? null,
    provider: null,
    model: row.model ?? null,
    upstreamModel: null,
    outcome: "success",
    errorClass: null,
    responseStatus: 200,
    httpStatus: 200,
    attributionKind: "winning-attempt",
    startedAt: row.createdAt ?? new Date("1984-01-02"),
    settledAt: new Date("1984-01-03T00:01:00Z"),
    ...over,
  }
}
