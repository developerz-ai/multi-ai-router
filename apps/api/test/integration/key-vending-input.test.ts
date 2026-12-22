import { describe, expect, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import type { PoolVendStatus } from "../../src/services/leases"
import { plainKey, vendHarness } from "./key-vending-harness"

/** Bad input on the vending routes is refused before it moves anything. */
const fixture = ownDatabaseFixture("key_vending_input", 4)

async function leased(name: string) {
  const harness = vendHarness(fixture.get)
  const pool = await harness.pools.create({ name })
  await harness.vendAccount([pool.id], `${name}-1`, plainKey())
  const key = await harness.routerKey(name, "pools", [pool.id])
  return { harness, key, lease: await harness.issue(key, { pool: pool.id }) }
}

describe.skipIf(ownDatabaseUrl === "")("key vending: request validation", () => {
  test("a NUL in a pool name is a refusal, not a database error", async () => {
    const { harness, key } = await leased("input-pool")
    expect((await harness.call("GET", "/v1/pools/input%00/status", key)).status).toBe(404)
    expect((await harness.call("GET", "/v1/pools/input%00/events", key)).status).toBe(404)
    expect((await harness.call("POST", "/v1/leases", key, { pool: "a\u0000b" })).status).toBe(400)
  })

  test("a report whose detail holds a NUL is refused before it parks the account", async () => {
    const { harness, key, lease } = await leased("input-detail")
    const refused = await harness.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "exhausted",
      detail: "platform said \u0000",
    })
    expect(refused.status).toBe(400)
    const status = await harness.read<PoolVendStatus>(
      await harness.call("GET", "/v1/pools/input-detail/status", key),
    )
    expect(status).toMatchObject({ ready: 1, accounts: [{ state: "ready", activeLeases: 1 }] })
  })

  test("renew takes no body or a JSON one; a malformed one is refused, not renewed", async () => {
    const { harness, key, lease } = await leased("input-renew")
    const renew = (body?: string | ReadableStream) =>
      harness.app.request(`/v1/leases/${lease.leaseId}/renew`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body }),
      })
    expect((await renew()).status).toBe(200)
    // Chunked, and over before the first byte: no body either, though the request carries a stream.
    expect((await renew(new ReadableStream({ start: (c) => c.close() }))).status).toBe(200)
    expect((await renew("{}")).status).toBe(200)
    expect((await renew('{"ttlSeconds":60}')).status).toBe(200)
    expect((await renew('{"ttlSeconds": 60')).status).toBe(400)
  })
})
