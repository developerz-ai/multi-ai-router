import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { inArray } from "drizzle-orm"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import {
  type AccountRepository,
  createAccountRepository,
} from "../../src/repositories/account-repository"
import { accounts } from "../../src/schema/accounts"

/** #597: a spend_limit window's dollar cap is stored, kept, and read back with the window. */

const url = process.env.DATABASE_URL ?? ""
let handle: DatabaseHandle | undefined
let repo: AccountRepository
const ids: string[] = []
beforeAll(async () => {
  if (!url) return
  await runMigrations({ url, migrationsFolder: defaultMigrationsFolder() })
  handle = createDatabase({ url, maxConnections: 2 })
  repo = createAccountRepository(handle.db)
})
afterAll(async () => {
  if (handle && ids.length) await handle.db.delete(accounts).where(inArray(accounts.id, ids))
  await handle?.close()
})

async function seed() {
  const row = await repo.create({ label: "spend-limit-fixture", provider: "openrouter" })
  ids.push(row.id)
  return row.id
}

const capReading = (lastCheckedAt: Date, utilization: number, limitUsd?: number) => ({
  window: "spend_limit" as const,
  utilization,
  utilizationSource: "continuous" as const,
  resetSource: "unknown" as const,
  lastCheckedAt,
  advisory: true,
  ...(limitUsd === undefined ? {} : { limitUsd }),
})

describe.skipIf(!url)("spend_limit dollar cap", () => {
  test("the cap is stored with the reading and listed back with the window", async () => {
    const id = await seed()
    const written = await repo.upsertQuotaWindow(
      id,
      capReading(new Date("2026-11-30T10:00:00Z"), 0.25, 30),
    )
    expect(written.limitUsd).toBe(30)
    const [listed] = await repo.listQuotaWindows([id])
    expect(listed?.limitUsd).toBe(30)
  })

  test("a newer reading that states no cap keeps the stored one", async () => {
    const id = await seed()
    await repo.upsertQuotaWindow(id, capReading(new Date("2026-11-30T10:00:00Z"), 0.25, 30))
    const later = await repo.upsertQuotaWindow(
      id,
      capReading(new Date("2026-11-30T11:00:00Z"), 0.5),
    )
    expect(later.utilization).toBe(0.5)
    expect(later.limitUsd).toBe(30)
  })

  test("a newer reading with a new cap replaces it", async () => {
    const id = await seed()
    await repo.upsertQuotaWindow(id, capReading(new Date("2026-11-30T10:00:00Z"), 0.25, 30))
    const raised = await repo.upsertQuotaWindow(
      id,
      capReading(new Date("2026-11-30T11:00:00Z"), 0.1, 50),
    )
    expect(raised.limitUsd).toBe(50)
  })

  test("every other window carries no cap", async () => {
    const id = await seed()
    const window = await repo.upsertQuotaWindow(id, {
      window: "five_hour",
      utilization: 0.4,
      utilizationSource: "continuous",
      resetSource: "unknown",
      lastCheckedAt: new Date("2026-11-30T10:00:00Z"),
    })
    expect(window.limitUsd).toBeNull()
  })
})
