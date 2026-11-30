import { describe, expect, test } from "bun:test"
import { createPoolsService } from "../../../src/services/pools"
import { POOL_MEMBER_LIMIT } from "../../../src/services/pools/schemas"
import { createMemoryStore } from "../../support/memory-store"
import { silentLogger } from "../../support/silent-logger"

/**
 * One-member writes (multi-ai-router#580) against the in-memory store: the checks around the
 * single statement. The races themselves are Postgres's (pool-membership-races.test.ts).
 */
async function harness(accountCount: number) {
  const store = createMemoryStore()
  const service = createPoolsService({
    logger: silentLogger(),
    mutations: store.mutations,
    onCommitted: () => {},
    pools: store.pools,
    accounts: store.accounts,
    now: () => new Date("2026-07-24T12:00:00.000Z"),
  })
  const ids: string[] = []
  for (let index = 0; index < accountCount; index += 1) {
    ids.push((await store.accounts.create({ label: `zai-${index}`, provider: "zai" })).id)
  }
  return { service, store, ids }
}

describe("addMember", () => {
  test("refuses an add past the member limit, so the pool never outgrows its own PATCH", async () => {
    const { service, store, ids } = await harness(POOL_MEMBER_LIMIT + 1)
    const full = ids.slice(0, POOL_MEMBER_LIMIT).map((accountId) => ({ accountId }))
    const created = await service.create({ name: "full", members: full })
    if (!created.ok) throw new Error("seed")
    const auditBefore = store.rows.audit.length
    const extra = ids.at(-1) ?? ""

    const result = await service.addMember(created.value.id, { accountId: extra })

    expect(result).toMatchObject({
      ok: false,
      failure: { status: 409, code: "pool_member_limit" },
    })
    expect(await store.pools.listMembers(created.value.id)).toHaveLength(POOL_MEMBER_LIMIT)
    expect(store.rows.audit).toHaveLength(auditBefore)
    // Still editable as a whole: a rename passes the same cap.
    expect((await service.update(created.value.id, { name: "renamed" })).ok).toBe(true)
  })

  test("adds the last member the limit allows", async () => {
    const { service, ids } = await harness(POOL_MEMBER_LIMIT)
    const almost = ids.slice(0, POOL_MEMBER_LIMIT - 1).map((accountId) => ({ accountId }))
    const created = await service.create({ name: "almost", members: almost })
    if (!created.ok) throw new Error("seed")

    const result = await service.addMember(created.value.id, { accountId: ids.at(-1) ?? "" })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.members).toHaveLength(POOL_MEMBER_LIMIT)
  })
})
