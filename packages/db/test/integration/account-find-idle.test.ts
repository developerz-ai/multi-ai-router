import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { inArray } from "drizzle-orm"
import { createDatabase, type Database, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import {
  type AccountRepository,
  createAccountRepository,
} from "../../src/repositories/account-repository"
import type { IdleAccountQuery } from "../../src/repositories/background-account-eligibility"
import { accounts } from "../../src/schema/accounts"

/**
 * Needs a real PostgreSQL 18.
 *
 * `findIdle` is the reader of the very column the pre-#77 `markUsed` never stamped, and its whole
 * contract lives in one raw `order by ... asc nulls first` fragment: never-used accounts (NULL)
 * must sort ahead of every stamped one, then oldest first. Postgres defaults to NULLS LAST under
 * ASC, so the fragment is load-bearing — and a fragment is exactly what a unit test against an
 * in-memory fake cannot prove. This file stamps through the real writer (`markUsed`) and reads
 * through the real query, so the pair that shipped broken for a year is asserted end to end.
 *
 * It never talks to a provider, only to the database, and removes every row it wrote.
 */
const url = process.env.DATABASE_URL ?? ""
const runnable = url !== ""

const OLDEST = new Date("2026-07-18T00:00:00.000Z")
const OLD = new Date("2026-07-20T00:00:00.000Z")
const FRESH = new Date("2026-07-30T00:00:00.000Z")
/** Between OLD and FRESH: the boundary that splits "idle" from "recently used". */
const BEFORE = new Date("2026-07-25T00:00:00.000Z")

/** Wide enough that other rows in a shared dev database cannot squeeze ours out of the page. */
const LIMIT = 1_000

let handle: DatabaseHandle | undefined
let db: Database
let repository: AccountRepository

const accountIds: string[] = []

beforeAll(async () => {
  if (!runnable) return
  await runMigrations({ url, migrationsFolder: defaultMigrationsFolder() })
  handle = createDatabase({ url, maxConnections: 2 })
  db = handle.db
  repository = createAccountRepository(db)
})

afterAll(async () => {
  if (handle !== undefined && accountIds.length > 0) {
    await db.delete(accounts).where(inArray(accounts.id, accountIds))
  }
  await handle?.close()
})

function findIdle(input: Partial<Pick<IdleAccountQuery, "limit" | "after">> = {}) {
  return repository.findIdle({
    before: BEFORE,
    limit: input.limit ?? LIMIT,
    providers: ["zai"],
    after: input.after,
  })
}

async function seed(label: string, lastUsedAt?: Date) {
  const row = await repository.create({ label: `test-find-idle-${label}`, provider: "zai" })
  accountIds.push(row.id)
  // Through the real writer, not a direct column write: this is the pair under test.
  if (lastUsedAt !== undefined) await repository.markUsed([row.id], lastUsedAt)
  return row.id
}

describe.skipIf(!runnable)("findIdle against a live database", () => {
  test("never-used sorts first, then oldest stamp; a fresh stamp is not idle", async () => {
    const never = await seed("never")
    const oldest = await seed("oldest", OLDEST)
    const old = await seed("old", OLD)
    const fresh = await seed("fresh", FRESH)

    const rows = await findIdle()
    // The dev database is shared, so assert on our rows' relative order, not absolute positions.
    const mine = rows.map((row) => row.id).filter((id) => accountIds.includes(id))

    expect(mine).toEqual([never, oldest, old])
    expect(mine).not.toContain(fresh)
  })

  test("a disabled account is never offered, however neglected", async () => {
    const disabled = await seed("disabled", OLDEST)
    await repository.disable(disabled, new Date("2026-07-21T00:00:00.000Z"))

    const rows = await findIdle()

    expect(rows.map((row) => row.id)).not.toContain(disabled)
  })

  test("only the providers asked for are offered, so one nobody can probe never fills a batch", async () => {
    const vend = await repository.create({
      label: "test-find-idle-vend",
      provider: "generic-key",
      authMaterial: "sealed",
      baseUrl: "https://api.kubeez.test",
      vendProfile: { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" },
    })
    const unprobed = await repository.create({
      label: "test-find-idle-unprobed",
      provider: "openrouter",
    })
    accountIds.push(vend.id, unprobed.id)

    const ids = (await findIdle()).map((row) => row.id)

    expect(ids).not.toContain(vend.id)
    expect(ids).not.toContain(unprobed.id)
    expect(await repository.findIdle({ before: BEFORE, limit: LIMIT, providers: [] })).toEqual([])
  })

  test("batches resumed from the last account taken visit every one once, in order", async () => {
    // Two of each kind, so a page can end on a tie: both never used, both stamped the same instant.
    for (const [label, at] of [
      ["page-never-1", undefined],
      ["page-never-2", undefined],
      ["page-same-1", OLD],
      ["page-same-2", OLD],
      ["page-oldest", OLDEST],
    ] as const)
      await seed(label, at)
    const whole = (await findIdle()).map((row) => row.id)

    for (const limit of [1, 2]) {
      const paged: string[] = []
      let after: IdleAccountQuery["after"]
      for (;;) {
        const batch = await findIdle({ limit, after })
        after = batch.at(-1)
        if (after === undefined) break
        paged.push(...batch.map((row) => row.id))
      }
      expect(paged).toEqual(whole)
    }
  })

  test("a stamp exactly at the boundary is not idle — the comparison is strict", async () => {
    const boundary = await seed("boundary", BEFORE)

    const rows = await findIdle()

    expect(rows.map((row) => row.id)).not.toContain(boundary)
  })

  test("a non-positive limit asks for nothing and issues no query", async () => {
    expect(await findIdle({ limit: 0 })).toEqual([])
    expect(await findIdle({ limit: -1 })).toEqual([])
  })
})
