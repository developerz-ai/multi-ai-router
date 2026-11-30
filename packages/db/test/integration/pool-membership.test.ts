import { describe, expect, test } from "bun:test"
import type { DatabaseExecutor } from "../../src/client"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { createPoolRepository } from "../../src/repositories/pool-repository"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

/**
 * multi-ai-router#580: a one-member write is one statement — no read of the current set for a
 * concurrent write to slip past — and it moves the pool's revision (`updated_at`) with it.
 */
const fixture = ownDatabaseFixture("pool_membership")
const FROZEN = new Date("2026-10-03T00:00:00.000Z")

/** Counts every query-issuing call made on the executor itself, the statement count's proxy. */
function counted(db: DatabaseExecutor) {
  const calls: string[] = []
  const issuing = new Set(["execute", "select", "insert", "update", "delete", "transaction"])
  const proxy = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof property !== "string" || !issuing.has(property) || typeof value !== "function") {
        return value
      }
      return (...args: unknown[]) => {
        calls.push(property)
        return value.apply(target, args)
      }
    },
  })
  return { db: proxy, calls }
}

describe.skipIf(ownDatabaseUrl === "")("pool membership, one member at a time", () => {
  async function seed(name: string, memberCount: number) {
    const db = fixture.db()
    const pools = createPoolRepository(db)
    const accounts = createAccountRepository(db)
    const ids: string[] = []
    for (let index = 0; index < memberCount; index += 1) {
      ids.push(
        (await accounts.create({ label: `${name}-${index}`, provider: "zai", authMaterial: "c" }))
          .id,
      )
    }
    const pool = await pools.create({ name })
    return { pools, accounts, pool, ids }
  }

  test("addMember is a single statement and moves the revision", async () => {
    const { pools, pool, ids } = await seed("membership-add", 1)
    const [a] = ids
    if (a === undefined) throw new Error("seed")
    const { db, calls } = counted(fixture.db())

    const row = await createPoolRepository(db).addMember(
      pool.id,
      { accountId: a, weight: 250, priority: 3 },
      FROZEN,
    )

    expect(calls).toEqual(["execute"])
    expect(row).toMatchObject({ poolId: pool.id, accountId: a, weight: 250, priority: 3 })
    expect(row?.createdAt).toBeInstanceOf(Date)
    const after = await pools.findById(pool.id)
    expect(after?.updatedAt.getTime()).toBeGreaterThan(pool.updatedAt.getTime())
    // The empty-pool trigger still fires through the CTE.
    expect(after?.emptySince).toBeNull()
  })

  test("adding a held member writes nothing and leaves the revision alone", async () => {
    const { pools, pool, ids } = await seed("membership-add-twice", 1)
    const [a] = ids
    if (a === undefined) throw new Error("seed")
    await pools.addMember(pool.id, { accountId: a, weight: 100, priority: 0 }, FROZEN)
    const before = await pools.findById(pool.id)

    const again = await pools.addMember(pool.id, { accountId: a, weight: 5, priority: 5 }, FROZEN)

    expect(again).toBeUndefined()
    expect((await pools.findById(pool.id))?.updatedAt).toEqual(before?.updatedAt)
    expect((await pools.listMembers(pool.id)).map((member) => member.weight)).toEqual([100])
  })

  test("removeMember is a single statement, clears the overflow it named, and marks empty", async () => {
    const { pools, pool, ids } = await seed("membership-remove", 1)
    const [a] = ids
    if (a === undefined) throw new Error("seed")
    await pools.replaceMembers(pool.id, [{ accountId: a }])
    await pools.update(pool.id, { overflowAccountId: a }, FROZEN)
    const before = await pools.findById(pool.id)
    const { db, calls } = counted(fixture.db())

    const removed = await createPoolRepository(db).removeMember(pool.id, a, FROZEN)

    expect(calls).toEqual(["execute"])
    expect(removed?.accountId).toBe(a)
    const after = await pools.findById(pool.id)
    expect(after?.overflowAccountId).toBeNull()
    expect(after?.emptySince).toBeInstanceOf(Date)
    expect(after?.updatedAt.getTime()).toBeGreaterThan(before?.updatedAt.getTime() ?? Infinity)
    expect(await pools.removeMember(pool.id, a, FROZEN)).toBeUndefined()
  })

  test("a frozen clock still moves the revision on every write", async () => {
    const { pools, pool } = await seed("membership-frozen", 0)
    const first = await pools.update(pool.id, { policy: "weighted" }, FROZEN)
    const second = await pools.update(pool.id, { policy: "sticky" }, FROZEN)
    expect(first?.updatedAt.toISOString()).not.toBe(second?.updatedAt.toISOString())
  })
})
