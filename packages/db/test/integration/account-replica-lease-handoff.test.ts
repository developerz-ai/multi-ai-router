import { describe, expect, test } from "bun:test"
import { createDatabase } from "../../src/client"
import { createAccountReplicaLeaseRepository } from "../../src/repositories/account-replica-lease-repository"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

const fixture = ownDatabaseFixture("replica_lease_handoff")
describe.skipIf(!ownDatabaseUrl)("replica-lease voluntary handoff", () => {
  test("a successor asks a live incumbent to drain and takes over after it releases", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    try {
      const incumbent = createAccountReplicaLeaseRepository(fixture.db())
      const successor = createAccountReplicaLeaseRepository(other.db)
      const accountId = crypto.randomUUID()
      const incumbentOwner = crypto.randomUUID()
      const successorOwner = crypto.randomUUID()
      const held = await incumbent.acquire(accountId, incumbentOwner, 10_000)
      if (!held) throw new Error("initial acquire failed")
      expect(await incumbent.ready(held, "shared-volume")).toBe(true)

      // Contention: the successor cannot acquire, but its request reaches the incumbent.
      expect(await successor.acquire(accountId, successorOwner, 10_000)).toBeUndefined()
      expect(await successor.requestHandoff(accountId, successorOwner)).toBe(true)
      expect((await incumbent.handoffOf(held))?.owner).toBe(successorOwner)
      expect(await successor.acquire(accountId, successorOwner, 10_000)).toBeUndefined()
      // Still fenced before the incumbent lets go, and its heartbeat keeps the row alive.
      expect(await incumbent.heartbeat(held, 10_000)).toBe(true)

      // Voluntary drain + release, initiated by the incumbent, not by SIGTERM or expiry.
      expect(await incumbent.drain(held)).toBe(true)
      expect(await incumbent.release(held)).toBe(true)
      const [released] = await fixture.sql()`SELECT handoff_owner, handoff_requested_at
        FROM account_replica_leases WHERE account_id = ${accountId}::uuid`
      expect(released?.handoff_owner).toBeNull()
      expect(released?.handoff_requested_at).toBeNull()
      expect(await incumbent.handoffOf(held)).toBeUndefined()

      const acquired = await successor.acquire(accountId, successorOwner, 10_000)
      if (!acquired) throw new Error("handoff acquire failed")
      expect(acquired.generation).toBe(held.generation + 1n)
      expect(acquired.storageIdentity).toBe("shared-volume")
      // The takeover clears the marker, and the old generation stays fenced.
      expect(await successor.handoffOf(acquired)).toBeUndefined()
      expect(await incumbent.heartbeat(held, 10_000)).toBe(false)
      expect(await incumbent.ready(held, "shared-volume")).toBe(false)
      expect(await successor.ready(acquired, "shared-volume")).toBe(true)
    } finally {
      await other.close()
    }
  })

  test("a pending request cannot be displaced and clearing is fenced per account", async () => {
    const repo = createAccountReplicaLeaseRepository(fixture.db())
    const accountId = crypto.randomUUID()
    const held = await repo.acquire(accountId, crypto.randomUUID(), 10_000)
    if (!held) throw new Error("initial acquire failed")
    expect(await repo.ready(held, "shared-volume")).toBe(true)
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    expect(await repo.requestHandoff(accountId, first)).toBe(true)
    expect(await repo.requestHandoff(accountId, first)).toBe(false)
    expect((await repo.handoffOf(held))?.owner).toBe(first)
    expect(await repo.requestHandoff(accountId, second)).toBe(true)
    expect(await repo.requestHandoff(accountId, first)).toBe(false)
    expect((await repo.handoffOf(held))?.owner).toBe(second)
    const other = await repo.acquire(crypto.randomUUID(), held.owner, 10_000)
    if (!other) throw new Error("second acquire failed")
    expect(await repo.requestHandoff(other.accountId, first)).toBe(true)
    expect(await repo.clearHandoff({ ...held, generation: held.generation + 1n }, first)).toBe(
      false,
    )
    expect(await repo.clearHandoff(held, second)).toBe(true)
    expect((await repo.handoffOf(other))?.owner).toBe(first)
    // The incumbent cannot ask itself to hand off.
    expect(await repo.requestHandoff(accountId, held.owner)).toBe(false)
    expect((await repo.handoffOf(other))?.owner).toBe(first)
  })

  test("an expired or released row cannot be asked to hand off", async () => {
    const repo = createAccountReplicaLeaseRepository(fixture.db())
    const accountId = crypto.randomUUID()
    expect(await repo.requestHandoff(accountId, crypto.randomUUID())).toBe(false)
    const held = await repo.acquire(accountId, crypto.randomUUID(), 10_000)
    if (!held) throw new Error("initial acquire failed")
    const liveSuccessor = crypto.randomUUID()
    expect(await repo.requestHandoff(accountId, liveSuccessor)).toBe(true)
    expect((await repo.handoffOf(held))?.owner).toBe(liveSuccessor)

    await fixture.sql()`UPDATE account_replica_leases SET expires_at = clock_timestamp() - interval '1 second'
      WHERE account_id = ${accountId}::uuid`
    expect(await repo.requestHandoff(accountId, crypto.randomUUID())).toBe(false)
    expect(await repo.handoffOf(held)).toBeUndefined()
    let [row] = await fixture.sql()`SELECT handoff_owner
      FROM account_replica_leases WHERE account_id = ${accountId}::uuid`
    if (!row) throw new Error("missing lease row")
    expect(row.handoff_owner).toBe(liveSuccessor)

    await fixture.sql()`UPDATE account_replica_leases SET state = 'released'
      WHERE account_id = ${accountId}::uuid`
    expect(await repo.requestHandoff(accountId, crypto.randomUUID())).toBe(false)
    ;[row] = await fixture.sql()`SELECT handoff_owner
      FROM account_replica_leases WHERE account_id = ${accountId}::uuid`
    expect(row?.handoff_owner).toBe(liveSuccessor)
  })
})
