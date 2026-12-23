import { describe, expect, test } from "bun:test"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { createApiKeyRepository } from "../../src/repositories/api-key-repository"
import { createKeyLeaseRepository } from "../../src/repositories/key-lease-repository"
import { createPoolRepository } from "../../src/repositories/pool-repository"
import { createVendAccountRepository } from "../../src/repositories/vend-account-repository"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

/**
 * A vend account's leases belong to the key they handed out. Replacing the key ends them in the same
 * transaction, and nothing decided on the old key is written over the new one.
 */
const fixture = ownDatabaseFixture("key_lease_rekey", 4)
const NOW = new Date("2026-12-22T12:00:00.000Z")
const LATER = new Date("2026-12-22T13:00:00.000Z")

async function vended(name: string) {
  const db = fixture.db()
  const accounts = createAccountRepository(db)
  const pools = createPoolRepository(db)
  const leases = createKeyLeaseRepository(db)
  const account = await accounts.create({
    label: name,
    provider: "generic-key",
    authMaterial: "sealed-old",
    baseUrl: "https://api.kubeez.test",
    vendProfile: { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" },
  })
  const pool = await pools.create({ name })
  await pools.replaceMembers(pool.id, [{ accountId: account.id }])
  const key = await createApiKeyRepository(db).create({
    name,
    value: "sealed-router-key",
    prefix: name.slice(0, 17),
    scope: "pools",
  })
  const lease = {
    poolId: pool.id,
    accountId: account.id,
    routerKeyId: key.id,
    issuedAt: NOW,
    expiresAt: LATER,
  }
  const rekey = (authMaterial = "sealed-new") =>
    accounts.updateOperatorAccount({
      id: account.id,
      patch: { authMaterial },
      unpark: true,
      now: NOW,
    })
  return { accounts, leases, vendAccounts: createVendAccountRepository(db), account, lease, rekey }
}

/** Waits until one of this database's sessions is queued on a lock: the write that must wait. */
async function queuedOnLock(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await fixture.sql()<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`
    if ((row?.waiting ?? 0) > 0) return
    await Bun.sleep(10)
  }
  throw new Error("nothing ever queued on a lock")
}

describe.skipIf(ownDatabaseUrl === "")("replacing a vend account's key", () => {
  test("ends its active leases, and only a credential write does", async () => {
    const { accounts, leases, account, lease, rekey } = await vended("rekey-leases")
    const issued = await leases.issue(lease)
    await accounts.updateOperatorAccount({ id: account.id, patch: { weight: 5 }, now: NOW })
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toBeNull()

    await rekey()
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toEqual(NOW)
    const holder = { id: issued.id, routerKeyId: lease.routerKeyId, now: NOW }
    expect(await leases.renew(holder, LATER)).toBeUndefined()
  })

  test("ends no other account's lease", async () => {
    const [rekeyed, other] = [await vended("rekey-first"), await vended("rekey-second")]
    await rekeyed.leases.issue(rekeyed.lease)
    const kept = await other.leases.issue(other.lease)
    await rekeyed.rekey()
    expect((await other.leases.findForKey(kept.id, other.lease.routerKeyId))?.releasedAt).toBeNull()
  })

  test("a renew that started before the lease ran out does not outlive a re-key after it did", async () => {
    const { leases, lease, rekey } = await vended("rekey-renew-race")
    const ranOut = new Date(NOW.getTime() - 1)
    const issued = await leases.issue({ ...lease, issuedAt: new Date(0), expiresAt: ranOut })
    await rekey()
    const started = { id: issued.id, routerKeyId: lease.routerKeyId, now: new Date(0) }
    expect(await leases.renew(started, LATER)).toBeUndefined()
    // It ended when it ran out, not when the key was replaced.
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toEqual(ranOut)
  })

  test("readies a parked account, judged on the status the row holds when it is written", async () => {
    const { accounts, account, rekey } = await vended("rekey-status")
    for (const [held, after] of [
      ["exhausted", "active"],
      ["needs_reauth", "active"],
      ["disabled", "disabled"],
    ] as const) {
      await accounts.update(account.id, { status: held }, NOW)
      expect((await rekey(`sealed-${held}`))?.status).toBe(after)
    }
  })

  test("a lease being issued on the old key is ended by the re-key that waited for it", async () => {
    const { leases, lease, rekey } = await vended("rekey-issue-race")
    let rekeyed: ReturnType<typeof rekey> | undefined
    const issued = await leases.issueExclusive(lease.poolId, async (scope) => {
      expect((await scope.vendMembers())[0]?.authMaterial).toBe("sealed-old")
      rekeyed = rekey()
      await queuedOnLock()
      return scope.issue(lease)
    })
    await rekeyed
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toEqual(NOW)
  })

  test("the sweep leaves a lease renewed while it waited for the row", async () => {
    const { leases, lease } = await vended("sweep-renew-race")
    const issued = await leases.issue(lease)
    let swept: Promise<number> | undefined
    await fixture.db().transaction(async (tx) => {
      const holder = { id: issued.id, routerKeyId: lease.routerKeyId, now: NOW }
      const later = new Date(LATER.getTime() + 60_000)
      expect(await createKeyLeaseRepository(tx).renew(holder, later)).toBeDefined()
      swept = leases.releaseExpired(LATER, 10)
      await queuedOnLock()
    })
    await swept
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toBeNull()
  })

  test("a verdict on the old key does not park the account that holds a new one", async () => {
    const { accounts, vendAccounts, account, rekey } = await vended("rekey-verdict")
    const verdict = {
      id: account.id,
      authMaterial: account.authMaterial,
      from: ["active"] as const,
      to: "needs_reauth" as const,
      now: NOW,
    }
    await rekey()
    expect(await vendAccounts.park(verdict)).toBeUndefined()
    expect((await accounts.findById(account.id))?.status).toBe("active")
    expect((await vendAccounts.park({ ...verdict, authMaterial: "sealed-new" }))?.status).toBe(
      "needs_reauth",
    )
  })
})
