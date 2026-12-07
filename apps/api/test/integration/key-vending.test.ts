import { describe, expect, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import type { LeaseGrant, LeaseView } from "../../src/services/leases"
import { plainKey, vendHarness } from "./key-vending-harness"

/**
 * Key vending end to end (plan 101): lease issue, scope, selection, report → state, renew,
 * release, and the one place a vended key may appear — the `POST /v1/leases` 201 body.
 */
const fixture = ownDatabaseFixture("key_vending")

describe.skipIf(ownDatabaseUrl === "")("key vending: leases", () => {
  const h = () => vendHarness(fixture.get)

  test("a pools-scoped key leases the raw key, and only the 201 body carries it", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-issue" })
    const secret = plainKey()
    const account = await harness.vendAccount([pool.id], "kubeez-1", secret)
    const key = await harness.routerKey("kv-app", "pools", [pool.id])

    const response = await harness.call("POST", "/v1/leases", key, { pool: "kv-issue" })
    expect(response.status).toBe(201)
    const lease = await harness.read<LeaseGrant>(response)
    expect(lease).toMatchObject({
      pool: "kv-issue",
      accountId: account.id,
      accountLabel: "kubeez-1",
      service: "kubeez",
      baseUrl: "https://api.kubeez.test",
      credential: secret,
      authHeader: "X-API-Key",
      authScheme: "raw",
    })
    expect(typeof lease.leaseId).toBe("string")
    expect(Date.parse(lease.expiresAt) - Date.parse(lease.issuedAt)).toBe(900_000)

    // Nowhere else: not a log line, not the audit row, not the console's listings.
    expect(harness.logLines.join("\n")).not.toContain(secret)
    const audit = await harness.auditEvents.list(50, { kind: "lease.issued" })
    expect(audit.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).not.toContain(secret)
    expect(audit[0]).toMatchObject({ actor: "kv-app", actorKind: "router_key" })
    const listed = await harness.call("GET", `/api/admin/pools/${pool.id}/leases`, null)
    expect(listed.status).toBe(200)
    const rows = await harness.read<LeaseView[]>(listed)
    expect(rows).toMatchObject([{ id: lease.leaseId, accountLabel: "kubeez-1", active: true }])
    expect(JSON.stringify(rows)).not.toContain(secret)
    const status = await harness.call("GET", `/api/admin/pools/${pool.id}/vend-status`, null)
    expect(await status.json()).toMatchObject({ pool: "kv-issue", ready: 1 })
  })

  test("all- and accounts-scoped keys, and a pools key without this pool, are refused 403", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-scope" })
    const other = await harness.pools.create({ name: "kv-scope-other" })
    await harness.vendAccount([pool.id], "kubeez-scope", plainKey())
    for (const key of [
      await harness.routerKey("kv-all", "all"),
      await harness.routerKey("kv-accounts", "accounts"),
      await harness.routerKey("kv-elsewhere", "pools", [other.id]),
    ]) {
      const response = await harness.call("POST", "/v1/leases", key, { pool: "kv-scope" })
      expect(response.status).toBe(403)
      expect(JSON.stringify(await response.json())).toContain("scope_violation")
    }
    const scoped = await harness.routerKey("kv-scoped", "pools", [pool.id])
    expect((await harness.call("POST", "/v1/leases", scoped, { pool: "kv-nope" })).status).toBe(404)
    expect((await harness.call("POST", "/v1/leases", null, { pool: "kv-scope" })).status).toBe(401)
  })

  test("leases spread by fewest active leases, then round-robin", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-spread" })
    const a = await harness.vendAccount([pool.id], "kubeez-a", plainKey())
    const b = await harness.vendAccount([pool.id], "kubeez-b", plainKey())
    const key = await harness.routerKey("kv-spread", "pools", [pool.id])
    const picks: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const response = await harness.call("POST", "/v1/leases", key, { pool: pool.id })
      picks.push((await harness.read<LeaseGrant>(response)).accountId)
    }
    expect(picks.filter((id) => id === a.id)).toHaveLength(2)
    expect(picks.filter((id) => id === b.id)).toHaveLength(2)
  })

  test("a reported exhaustion parks the account: the next lease skips it, then 402", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-exhaust" })
    const a = await harness.vendAccount([pool.id], "kubeez-x", plainKey())
    const b = await harness.vendAccount([pool.id], "kubeez-y", plainKey())
    const key = await harness.routerKey("kv-exhaust", "pools", [pool.id])

    const first = await harness.issue(key, { pool: pool.id })
    const report = await harness.call("POST", `/v1/leases/${first.leaseId}/report`, key, {
      state: "exhausted",
      detail: "402 from kubeez",
    })
    expect(report.status).toBe(200)
    expect(await report.json()).toMatchObject({ accountId: first.accountId, state: "exhausted" })
    expect((await harness.accounts.findById(first.accountId))?.status).toBe("exhausted")
    const reported = await harness.auditEvents.list(50, { kind: "lease.reported" })
    expect(reported.find((row) => row.subjectId === first.leaseId)).toMatchObject({
      actor: "kv-exhaust",
      actorKind: "router_key",
    })

    const survivor = first.accountId === a.id ? b.id : a.id
    for (let i = 0; i < 3; i += 1) {
      const next = await harness.issue(key, { pool: pool.id })
      expect(next.accountId).toBe(survivor)
    }

    const last = await harness.issue(key, { pool: pool.id })
    await harness.call("POST", `/v1/leases/${last.leaseId}/report`, key, { state: "exhausted" })
    const walled = await harness.call("POST", "/v1/leases", key, { pool: pool.id })
    expect(walled.status).toBe(402)
    expect(walled.headers.get("retry-after")).toBeNull()
  })

  test("a reported rate limit cools the only account: 429 with Retry-After", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-cool" })
    await harness.vendAccount([pool.id], "kubeez-cool", plainKey())
    const key = await harness.routerKey("kv-cool", "pools", [pool.id])
    const lease = await harness.issue(key, { pool: pool.id })
    const report = await harness.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "rate_limited",
      retryAfterSeconds: 30,
    })
    expect(await report.json()).toMatchObject({ state: "cooling_down" })

    const cooled = await harness.call("POST", "/v1/leases", key, { pool: pool.id })
    expect(cooled.status).toBe(429)
    const retryAfter = Number(cooled.headers.get("retry-after"))
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(30)
    harness.vend.stop()
  })

  test("an invalid key goes needs_reauth; renew, release and 410; another key's lease is 404", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-life" })
    const account = await harness.vendAccount([pool.id], "kubeez-life", plainKey())
    const key = await harness.routerKey("kv-life", "pools", [pool.id])
    const stranger = await harness.routerKey("kv-stranger", "pools", [pool.id])

    const lease = await harness.issue(key, { pool: pool.id, ttlSeconds: 60 })
    const renewed = await harness.call("POST", `/v1/leases/${lease.leaseId}/renew`, key, {
      ttlSeconds: 120,
    })
    expect(renewed.status).toBe(200)
    const body = await harness.read<{ expiresAt: string }>(renewed)
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.parse(lease.expiresAt))

    expect((await harness.call("POST", `/v1/leases/${lease.leaseId}/renew`, stranger)).status).toBe(
      404,
    )
    const released = await harness.call("POST", `/v1/leases/${lease.leaseId}/release`, key)
    expect(released.status).toBe(204)
    // Idempotent, and an ended lease cannot be renewed or reported.
    expect((await harness.call("POST", `/v1/leases/${lease.leaseId}/release`, key)).status).toBe(
      204,
    )
    expect((await harness.call("POST", `/v1/leases/${lease.leaseId}/renew`, key)).status).toBe(410)
    const late = await harness.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "invalid",
    })
    expect(late.status).toBe(410)
    expect((await harness.call("POST", "/v1/leases/not-a-uuid/release", key)).status).toBe(404)

    const again = await harness.issue(key, { pool: pool.id })
    const invalid = await harness.call("POST", `/v1/leases/${again.leaseId}/report`, key, {
      state: "invalid",
    })
    expect(await invalid.json()).toMatchObject({ state: "needs_reauth" })
    expect((await harness.accounts.findById(account.id))?.status).toBe("needs_reauth")
    const dead = await harness.call("POST", "/v1/leases", key, { pool: pool.id })
    expect(dead.status).toBe(503)
  })

  test("a pinned lease: allowed on an exhausted account, 409 on needs_reauth, 403 outside the pool", async () => {
    const harness = h()
    const pool = await harness.pools.create({ name: "kv-pin" })
    const elsewhere = await harness.pools.create({ name: "kv-pin-elsewhere" })
    const drained = await harness.vendAccount([pool.id], "kubeez-drained", plainKey())
    const dead = await harness.vendAccount([pool.id], "kubeez-dead", plainKey())
    const outside = await harness.vendAccount([elsewhere.id], "kubeez-outside", plainKey())
    await harness.accounts.updateStatus(drained.id, "exhausted", new Date())
    await harness.accounts.updateStatus(dead.id, "needs_reauth", new Date())
    const key = await harness.routerKey("kv-pin", "pools", [pool.id])

    const pinned = await harness.call("POST", "/v1/leases", key, {
      pool: pool.id,
      accountId: drained.id,
    })
    expect(pinned.status).toBe(201)
    expect((await harness.read<LeaseGrant>(pinned)).accountId).toBe(drained.id)

    const refused = await harness.call("POST", "/v1/leases", key, {
      pool: pool.id,
      accountId: dead.id,
    })
    expect(refused.status).toBe(409)
    expect(JSON.stringify(await refused.json())).toContain("lease_account_unavailable")

    const foreign = await harness.call("POST", "/v1/leases", key, {
      pool: pool.id,
      accountId: outside.id,
    })
    expect(foreign.status).toBe(403)
  })
})
