import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { inArray } from "drizzle-orm"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import {
  type AccountBalanceRepository,
  createAccountBalanceRepository,
} from "../../src/repositories/account-balance-repository"
import {
  type AccountRepository,
  createAccountRepository,
} from "../../src/repositories/account-repository"
import { accounts } from "../../src/schema/accounts"

/** The balance snapshot: replaced whole, fresher clock wins, gone with its account. */

const url = process.env.DATABASE_URL ?? ""
let handle: DatabaseHandle | undefined
let repo: AccountBalanceRepository
let accountRepo: AccountRepository
const ids: string[] = []
beforeAll(async () => {
  if (!url) return
  await runMigrations({ url, migrationsFolder: defaultMigrationsFolder() })
  handle = createDatabase({ url, maxConnections: 3 })
  repo = createAccountBalanceRepository(handle.db)
  accountRepo = createAccountRepository(handle.db)
})
afterAll(async () => {
  if (handle && ids.length) await handle.db.delete(accounts).where(inArray(accounts.id, ids))
  await handle?.close()
})

async function seed() {
  const row = await accountRepo.create({ label: "balance-fixture", provider: "deepseek" })
  ids.push(row.id)
  return row.id
}

const T1 = new Date("2026-12-05T10:00:00Z")
const T2 = new Date("2026-12-05T10:30:00Z")

describe.skipIf(!url)("account balance snapshots, failures first", () => {
  test("an older reading never overwrites a newer one", async () => {
    const id = await seed()
    await repo.replaceSnapshot(id, [{ currency: "USD", available: 5 }], T2)
    expect(await repo.replaceSnapshot(id, [{ currency: "USD", available: 9 }], T1)).toBe(false)
    const [held] = await repo.listForAccounts([id])
    expect(held?.available).toBe(5)
  })

  test("an older write that starts while a newer one is uncommitted is refused", async () => {
    const id = await seed()
    const db = handle?.db
    if (db === undefined) throw new Error("no database")
    let older: Promise<boolean> | undefined
    let olderSettledEarly = false
    await db.transaction(async (tx) => {
      expect(
        await createAccountBalanceRepository(tx).replaceSnapshot(
          id,
          [{ currency: "USD", available: 5 }],
          T2,
        ),
      ).toBe(true)
      // The newer reading is written and still uncommitted: the older writer must wait for it.
      older = repo.replaceSnapshot(id, [{ currency: "USD", available: 9 }], T1)
      void older.then(() => {
        olderSettledEarly = true
      })
      await Bun.sleep(300)
    })
    expect(olderSettledEarly).toBe(false)
    expect(await older).toBe(false)
    const rows = await repo.listForAccounts([id])
    expect(rows.map((row) => row.available)).toEqual([5])
  })

  test("the sweep's stamps are one per read account, latest first wins", async () => {
    const id = await seed()
    await repo.replaceSnapshot(id, [{ currency: "USD", available: 1 }], T2)
    const stamps = await repo.lastFetchedAt()
    expect(stamps.get(id)).toEqual(T2)
  })

  test("an account deleted before the write takes no row and no error", async () => {
    const id = await seed()
    await handle?.db.delete(accounts).where(inArray(accounts.id, [id]))
    expect(await repo.replaceSnapshot(id, [{ currency: "USD", available: 1 }], T1)).toBe(false)
    expect(await repo.listForAccounts([id])).toEqual([])
  })
})

describe.skipIf(!url)("account balance snapshots", () => {
  test("a reading replaces every currency of the last one", async () => {
    const id = await seed()
    await repo.replaceSnapshot(
      id,
      [
        { currency: "CNY", available: 110 },
        { currency: "USD", available: -1.5 },
      ],
      T1,
    )
    await repo.replaceSnapshot(id, [{ currency: "USD", available: 3.25 }], T2)

    const rows = await repo.listForAccounts([id])
    expect(rows).toEqual([{ accountId: id, currency: "USD", available: 3.25, fetchedAt: T2 }])
  })

  test("the snapshot goes with its account", async () => {
    const id = await seed()
    await repo.replaceSnapshot(id, [{ currency: "USD", available: 1 }], T1)
    await handle?.db.delete(accounts).where(inArray(accounts.id, [id]))
    expect(await repo.listForAccounts([id])).toEqual([])
  })
})
