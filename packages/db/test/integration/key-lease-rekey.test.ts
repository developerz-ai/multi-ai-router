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
      // Long enough for the re-key to reach the database before this lease is inserted.
      await Bun.sleep(200)
      return scope.issue(lease)
    })
    await rekeyed
    expect((await leases.findForKey(issued.id, lease.routerKeyId))?.releasedAt).toEqual(NOW)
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
