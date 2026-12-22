import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { defaultMigrationsFolder, runMigrations } from "@multi-ai-router/db"
import { Hono } from "hono"
import { adminAuth } from "../../src/middleware/adminAuth"
import { errorHandler } from "../../src/middleware/errorHandler"
import { requestId } from "../../src/middleware/requestId"
import { ADMIN_POOLS_BASE_PATH, adminPoolRoutes } from "../../src/routes/admin/pools"
import type { AppEnv } from "../../src/types"
import { adminMutationDatabase, deferred } from "../support/admin-mutation-database"
import { silentLogger } from "../support/silent-logger"

/**
 * multi-ai-router#580, against Postgres: membership edits were whole-set replacements built from
 * the console's snapshot, so operator 1 removing A from [A, B] dropped the C operator 2 had just
 * added, and two removes from one [A, B, C] snapshot let the later write restore A. One-member
 * writes never read the set; a whole-set `PATCH` built from a stale read is refused.
 */

const url = process.env.DATABASE_URL ?? ""
const TOKEN = "m".repeat(48)
const fixtures: ReturnType<typeof adminMutationDatabase>[] = []

beforeAll(async () => {
  if (url !== "") await runMigrations({ url, migrationsFolder: defaultMigrationsFolder() })
})

afterAll(async () => {
  for (const fixture of fixtures) await fixture.close()
})

interface PoolBody {
  readonly id: string
  readonly revision: string
  readonly overflowAccountId: string | null
  readonly members: readonly {
    readonly accountId: string
    readonly weight: number
    readonly priority: number
  }[]
  readonly error?: { readonly code: string }
}

function harness() {
  const db = adminMutationDatabase(url, 4)
  fixtures.push(db)
  const guard = adminAuth(
    { authenticate: async () => Promise.reject(new Error("token only")), assertCsrf: () => {} },
    false,
    TOKEN,
    1,
  )
  const app = new Hono<AppEnv>()
  app.use("*", requestId())
  app.onError(errorHandler(silentLogger(), null))
  app.route(ADMIN_POOLS_BASE_PATH, adminPoolRoutes({ guard, service: db.poolService }))
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`${ADMIN_POOLS_BASE_PATH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: (await response.json()) as PoolBody }
  }
  const seedPool = async (memberCount: number, overflow = false) => {
    const accounts = []
    for (let index = 0; index < memberCount; index += 1) accounts.push(await db.seedAccount())
    const created = await call("POST", "", {
      name: db.name(`pool-${crypto.randomUUID()}`),
      members: accounts.map((account) => ({ accountId: account.id })),
      ...(overflow && accounts[0] !== undefined ? { overflowAccountId: accounts[0].id } : {}),
    })
    expect(created.status).toBe(201)
    const ids = accounts.map((account) => account.id)
    const [a = "", b = "", c = ""] = ids
    return { pool: created.body, ids, a, b, c }
  }
  const memberIds = async (poolId: string) =>
    (await call("GET", `/${poolId}`)).body.members.map((member) => member.accountId).sort()
  return { db, call, seedPool, memberIds }
}

describe.skipIf(url === "")("pool membership under concurrent operators (#580)", () => {
  test("an add racing a remove keeps the added member", async () => {
    const { db, call, seedPool, memberIds } = harness()
    const { pool, a, b } = await seedPool(2)
    const c = (await db.seedAccount()).id

    const [added, removed] = await Promise.all([
      call("POST", `/${pool.id}/members`, { accountId: c }),
      call("DELETE", `/${pool.id}/members/${a}`),
    ])

    expect(added.status).toBe(201)
    expect(removed.status).toBe(200)
    expect(await memberIds(pool.id)).toEqual([b, c].sort())
  })

  test("two removes from the same snapshot never restore either member", async () => {
    const { call, seedPool, memberIds } = harness()
    const { pool, a, b, c } = await seedPool(3)

    const results = await Promise.all([
      call("DELETE", `/${pool.id}/members/${a}`),
      call("DELETE", `/${pool.id}/members/${b}`),
    ])

    expect(results.map((result) => result.status)).toEqual([200, 200])
    expect(await memberIds(pool.id)).toEqual([c])
  })

  test("a whole-set PATCH built from a stale read is refused, not applied", async () => {
    const { db, call, seedPool, memberIds } = harness()
    const { pool, a, b } = await seedPool(2)
    const c = (await db.seedAccount()).id
    // Operator 1 loaded the pool; operator 2 then adds C.
    expect((await call("POST", `/${pool.id}/members`, { accountId: c })).status).toBe(201)

    const stale = await call("PATCH", `/${pool.id}`, {
      members: [{ accountId: b }],
      revision: pool.revision,
    })

    expect(stale.status).toBe(409)
    expect(stale.body.error?.code).toBe("pool_revision_conflict")
    expect(await memberIds(pool.id)).toEqual([a, b, c].sort())
  })

  test("two PATCHes from one snapshot, overlapping: one lands, the other is refused", async () => {
    const { db, call, seedPool, memberIds } = harness()
    const { pool, a, b, c } = await seedPool(3)
    // Hold the first PATCH inside its transaction — past the pool's row lock and the revision
    // check — until the second is queued on that lock. A check made before the lock would let
    // the second pass too, and both would answer 200.
    const entered = deferred()
    const gate = deferred()
    let held = false
    db.transform((scope) => ({
      ...scope,
      pools: {
        ...scope.pools,
        replaceMembers: async (id, members) => {
          if (!held) {
            held = true
            entered.release()
            await gate.promise
          }
          return scope.pools.replaceMembers(id, members)
        },
      },
    }))

    const first = call("PATCH", `/${pool.id}`, {
      members: [{ accountId: b }, { accountId: c }],
      revision: pool.revision,
    })
    await entered.promise
    const second = call("PATCH", `/${pool.id}`, {
      members: [{ accountId: a }, { accountId: c }],
      revision: pool.revision,
    })
    await waitForLockWaiter(db)
    gate.release()
    const results = await Promise.all([first, second])

    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    expect(results.find((result) => result.status === 409)?.body.error?.code).toBe(
      "pool_revision_conflict",
    )
    // The first PATCH won the lock, so its removal of A stands and A is never restored.
    expect(await memberIds(pool.id)).toEqual([b, c].sort())
    // The harness clock is frozen, so the revision moves on the write itself, not the clock.
    const landed = results.find((result) => result.status === 200)?.body.revision
    expect(landed).not.toBe(pool.revision)
    const fresh = await call("PATCH", `/${pool.id}`, {
      members: [{ accountId: c }],
      revision: landed,
    })
    expect(fresh.status).toBe(200)
  })

  test("removing one member leaves every survivor's own tuning alone", async () => {
    const { db, call, memberIds } = harness()
    const [a, b] = [(await db.seedAccount()).id, (await db.seedAccount()).id]
    const created = await call("POST", "", {
      name: db.name(`tuned-${crypto.randomUUID()}`),
      members: [
        { accountId: a, weight: 100, priority: 0 },
        { accountId: b, weight: 275, priority: 4 },
      ],
    })

    const removed = await call("DELETE", `/${created.body.id}/members/${a}`)

    expect(removed.status).toBe(200)
    expect(removed.body.members).toEqual([
      expect.objectContaining({ accountId: b, weight: 275, priority: 4 }),
    ])
    expect(await memberIds(created.body.id)).toEqual([b])
  })

  test("each one-member write is audited as pool.updated and moves the revision", async () => {
    const { db, call, seedPool } = harness()
    const { pool, a } = await seedPool(1)
    const c = (await db.seedAccount()).id

    const added = await call("POST", `/${pool.id}/members`, { accountId: c, weight: 300 })
    const removed = await call("DELETE", `/${pool.id}/members/${a}`)

    expect(added.body.revision).not.toBe(pool.revision)
    expect(removed.body.revision).not.toBe(added.body.revision)
    const rows = (await db.audit.listForSubject(pool.id, 10)).filter(
      (row) => row.kind === "pool.updated",
    )
    const named = (accountId: string) => [{ accountId, name: expect.any(String) }]
    expect(rows.map((row) => row.detail)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fields: ["members"],
          memberCount: 2,
          membersAdded: named(c),
          membersRemoved: [],
        }),
        expect.objectContaining({
          fields: ["members"],
          memberCount: 1,
          membersAdded: [],
          membersRemoved: named(a),
        }),
      ]),
    )
  })

  test("refusals name why: already a member, not a member, missing pool or account", async () => {
    const { call, seedPool } = harness()
    const { pool, a } = await seedPool(1)
    const missing = "11111111-1111-4111-8111-111111111111"

    const twice = await call("POST", `/${pool.id}/members`, { accountId: a })
    expect(twice.status).toBe(409)
    expect(twice.body.error?.code).toBe("already_member")
    expect((await call("DELETE", `/${pool.id}/members/${missing}`)).status).toBe(404)
    expect((await call("POST", `/${missing}/members`, { accountId: a })).status).toBe(404)
    expect((await call("POST", `/${pool.id}/members`, { accountId: missing })).status).toBe(404)
    expect((await call("POST", `/${pool.id}/members`, { accountId: "nope" })).status).toBe(400)
  })

  test("an upper-case account id names the same account", async () => {
    const { db, call, seedPool, memberIds } = harness()
    const { pool, a } = await seedPool(1)
    const c = (await db.seedAccount()).id

    const added = await call("POST", `/${pool.id}/members`, { accountId: c.toUpperCase() })
    expect(added.status).toBe(201)
    expect(await memberIds(pool.id)).toEqual([a, c].sort())
    const twice = await call("POST", `/${pool.id}/members`, { accountId: a.toUpperCase() })
    expect(twice.body.error?.code).toBe("already_member")
    expect((await call("DELETE", `/${pool.id}/members/${c.toUpperCase()}`)).status).toBe(200)
    expect(await memberIds(pool.id)).toEqual([a])
  })

  test("removing the overflow member clears the designation with it", async () => {
    const { call, seedPool, memberIds } = harness()
    const { pool, a, b } = await seedPool(2, true)

    const removed = await call("DELETE", `/${pool.id}/members/${a}`)

    expect(removed.status).toBe(200)
    expect(removed.body.overflowAccountId).toBeNull()
    expect(await memberIds(pool.id)).toEqual([b])
  })
})

/** Waits until a session on this database is queued on a lock: the second PATCH at the row lock. */
async function waitForLockWaiter(db: ReturnType<typeof adminMutationDatabase>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await db.handle.sql<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`
    if ((row?.waiting ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("the second PATCH never queued on the pool's row lock")
}
