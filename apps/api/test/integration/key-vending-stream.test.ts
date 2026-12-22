import { describe, expect, setDefaultTimeout, test } from "bun:test"
import type { AccountRow, PoolRow } from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import type { VendEvent } from "../../src/services/leases/events"
import { drainServer } from "../../src/services/shutdown/drain"
import { plainKey, vendHarness } from "./key-vending-harness"

/** How long a `GET /v1/pools/:pool/events` stream may live: what ends it, and what never opens one. */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("key_vending_stream", 4)

async function watched(name: string, options: { readonly keepaliveSeconds?: number } = {}) {
  const harness = vendHarness(fixture.get, options)
  const pool = await harness.pools.create({ name })
  const account = await harness.vendAccount([pool.id], `${name}-1`, plainKey())
  const key = await harness.routerKey(name, "pools", [pool.id])
  let live = 0
  const { events } = harness.vend
  const subscribe = events.subscribe
  events.subscribe = (poolId, listener) => {
    live += 1
    const unsubscribe = subscribe(poolId, listener)
    return () => {
      live -= 1
      unsubscribe()
    }
  }
  const row = (await harness.keys.list()).find((candidate) => candidate.name === name)
  if (row === undefined) throw new Error("router key missing")
  return { harness, pool, account, key, keyId: row.id, live: () => live }
}

/** Everything the stream still sends, once it has ended by itself. */
async function restOf(reader: ReturnType<typeof readerOf>): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return text
    text += decoder.decode(value)
  }
}

function readerOf(response: Response) {
  if (response.body === null) throw new Error("no stream")
  return response.body.getReader()
}

const exhausted = (pool: PoolRow, account: AccountRow): VendEvent => ({
  event: "account.exhausted",
  data: {
    accountId: account.id,
    label: account.label,
    pool: pool.name,
    state: "exhausted",
    at: new Date().toISOString(),
  },
})

describe.skipIf(ownDatabaseUrl === "")("key vending: the event stream's lifetime", () => {
  test("shutdown ends an open stream instead of waiting out the drain on it", async () => {
    const { harness, key, live } = await watched("stream-drain")
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: harness.app.fetch })
    const response = await fetch(`${server.url}v1/pools/stream-drain/events`, {
      headers: { authorization: `Bearer ${key}` },
    })
    const reader = readerOf(response)
    await reader.read()
    expect(live()).toBe(1)

    harness.vend.events.close()
    const outcome = await drainServer({ server, timeoutMs: 5_000 })

    expect(outcome).toMatchObject({ timedOut: false, abandoned: 0 })
    expect(live()).toBe(0)
  })

  test("a stream opened after the close ends at once", async () => {
    const { harness, key, live } = await watched("stream-late")
    harness.vend.events.close()
    const response = await harness.call("GET", "/v1/pools/stream-late/events", key)
    await restOf(readerOf(response))
    expect(live()).toBe(0)
  })

  test("a revoked key hears nothing more: the next event ends its stream", async () => {
    const { harness, pool, account, key, keyId, live } = await watched("stream-revoked")
    const response = await harness.call("GET", "/v1/pools/stream-revoked/events", key)
    const reader = readerOf(response)
    await reader.read()

    await harness.keys.markRevoked(keyId, new Date())
    harness.verifier.invalidate(keyId)
    harness.vend.events.publish(pool.id, exhausted(pool, account))

    expect(await restOf(reader)).not.toContain("account.exhausted")
    expect(live()).toBe(0)
  })

  test("a key revoked while the store cannot answer for it hears nothing more either", async () => {
    const { harness, pool, account, key, keyId } = await watched("stream-unverifiable")
    const response = await harness.call("GET", "/v1/pools/stream-unverifiable/events", key)
    const reader = readerOf(response)
    await reader.read()

    await harness.keys.markRevoked(keyId, new Date())
    harness.verifier.invalidate(keyId)
    const { sql } = fixture.get()
    await sql.unsafe("alter table api_keys rename to api_keys_away")
    try {
      harness.vend.events.publish(pool.id, exhausted(pool, account))
      const next = await Promise.race([reader.read(), Bun.sleep(3_000).then(() => "still open")])
      expect(next).toEqual({ done: true, value: undefined })
    } finally {
      await sql.unsafe("alter table api_keys_away rename to api_keys")
      await reader.cancel()
    }
  })

  test("a frame waits on nothing after its key check: a pool Postgres will not read delays none", async () => {
    const { harness, pool, account, key } = await watched("stream-outage")
    const response = await harness.call("GET", "/v1/pools/stream-outage/events", key)
    const reader = readerOf(response)
    await reader.read()

    await fixture.get().sql.begin(async (tx) => {
      await tx`lock table pools in access exclusive mode`
      harness.vend.events.publish(pool.id, exhausted(pool, account))
      const next = await Promise.race([reader.read(), Bun.sleep(3_000).then(() => undefined)])
      expect(new TextDecoder().decode(next?.value)).toContain("account.exhausted")
    })
    await reader.cancel()
  })

  test("a key re-scoped off the pool loses a quiet stream at the next ping", async () => {
    const { harness, key, keyId, live } = await watched("stream-rescoped", { keepaliveSeconds: 1 })
    const response = await harness.call("GET", "/v1/pools/stream-rescoped/events", key)
    const reader = readerOf(response)
    await reader.read()

    const elsewhere = await harness.pools.create({ name: "stream-elsewhere" })
    await harness.keys.replaceScopeTargets(keyId, { poolIds: [elsewhere.id] })
    harness.verifier.invalidate(keyId)

    await restOf(reader)
    expect(live()).toBe(0)
  })

  test("HEAD answers the stream's headers and opens none", async () => {
    const { harness, key, live } = await watched("stream-head")
    const server = Bun.serve({ port: 0, fetch: harness.app.fetch })
    try {
      const response = await fetch(`${server.url}v1/pools/stream-head/events`, {
        method: "HEAD",
        headers: { authorization: `Bearer ${key}` },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      expect(live()).toBe(0)
    } finally {
      await server.stop(true)
    }
  })
})
