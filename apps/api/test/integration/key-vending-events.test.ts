import { describe, expect, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createLogger } from "../../src/logging/logger"
import { createLeaseSweepTask } from "../../src/scheduler/tasks/lease-sweep"
import { createVendRefillTask } from "../../src/scheduler/tasks/vend-refill"
import type { LeaseView, PoolVendStatus } from "../../src/services/leases"
import { plainKey, vendHarness } from "./key-vending-harness"

/**
 * Key vending's notifications and exits (plan 101): the pool status apps poll, the SSE event a
 * report emits, the refill probe against a mocked balance endpoint, the bounded re-test of an
 * exhausted account without one, and the lease sweep's auto-return.
 */
const fixture = ownDatabaseFixture("key_vending_events")
const quiet = createLogger({ level: "error", write: () => undefined })
const tick = (now = new Date()) => ({ now, logger: quiet, signal: new AbortController().signal })
const schedule = { firstMs: 60 * 60_000, maxMs: 24 * 60 * 60_000, tickMs: 16 * 60_000 }

/** Reads SSE frames off a response until `done` says enough, or the deadline passes. */
async function readFrames(response: Response, done: (text: string) => boolean): Promise<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error("no stream")
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + 5_000
  while (!done(text) && Date.now() < deadline) {
    const { value, done: ended } = await reader.read()
    if (ended) break
    text += decoder.decode(value)
  }
  await reader.cancel()
  return text
}

describe.skipIf(ownDatabaseUrl === "")("key vending: status, events and exits", () => {
  test("status lists each account's state and live leases, for a key scoped to the pool only", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-status" })
    const a = await harness.vendAccount([pool.id], "kubeez-s1", plainKey())
    const b = await harness.vendAccount([pool.id], "kubeez-s2", plainKey())
    await harness.accounts.update(b.id, { status: "exhausted" }, new Date())
    const key = await harness.routerKey("kv-status", "pools", [pool.id])
    await harness.call("POST", "/v1/leases", key, { pool: pool.id })

    const status = await harness.call("GET", "/v1/pools/kv-status/status", key)
    expect(status.status).toBe(200)
    expect(await status.json()).toEqual({
      pool: "kv-status",
      accounts: [
        { accountId: a.id, label: "kubeez-s1", state: "ready", activeLeases: 1 },
        { accountId: b.id, label: "kubeez-s2", state: "exhausted", activeLeases: 0 },
      ],
      ready: 1,
    })
    const all = await harness.routerKey("kv-status-all", "all")
    expect((await harness.call("GET", "/v1/pools/kv-status/status", all)).status).toBe(403)
  })

  test("a report reaches a pool subscriber as an SSE event", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-events" })
    const account = await harness.vendAccount([pool.id], "kubeez-ev", plainKey())
    const key = await harness.routerKey("kv-events", "pools", [pool.id])
    const abort = new AbortController()
    const stream = await harness.call(
      "GET",
      "/v1/pools/kv-events/events",
      key,
      undefined,
      abort.signal,
    )
    expect(stream.status).toBe(200)
    expect(stream.headers.get("content-type")).toContain("text/event-stream")

    const lease = await harness.issue(key, { pool: pool.id })
    await harness.call("POST", `/v1/leases/${lease.leaseId}/report`, key, { state: "exhausted" })

    const text = await readFrames(stream, (seen) => seen.includes("account.exhausted"))
    abort.abort()
    expect(text).toContain(": ping")
    expect(text).toContain("event: account.exhausted")
    const data = text.split("\n").find((line) => line.startsWith("data: "))
    expect(JSON.parse(data?.slice("data: ".length) ?? "{}")).toMatchObject({
      accountId: account.id,
      label: "kubeez-ev",
      pool: "kv-events",
      state: "exhausted",
    })
    // The operator's half: a warn line with stable fields, and still no key.
    const alert = harness.logLines.find((line) => line.includes("vend account state changed"))
    expect(alert).toBeDefined()
    expect(alert).toContain('"vendState":"exhausted"')
    expect(harness.logLines.join("\n")).not.toContain(lease.credential)
  })

  test("refill: the balance probe reads a mocked endpoint, and a positive balance makes it ready", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-refill" })
    const secret = plainKey()
    const account = await harness.vendAccount([pool.id], "kubeez-refill", secret)
    await harness.accounts.update(account.id, { status: "exhausted" }, new Date())
    const task = createVendRefillTask({
      ...harness.vend.vendRefill,
      intervalMs: 15 * 60_000,
      batchSize: 25,
      minBalance: 0,
      schedule,
    })

    harness.platform.balance = 0
    await task.run(tick())
    expect((await harness.accounts.findById(account.id))?.status).toBe("exhausted")
    // Other suites' exhausted accounts share this database; find this account's own GET.
    const call = harness.platform.calls.find((entry) => entry.headers.get("x-api-key") === secret)
    expect(call?.url).toBe("https://api.kubeez.test/v1/balance")

    harness.platform.balance = 250
    const outcome = await task.run(tick())
    expect(outcome.outcome).toBe("success")
    expect((await harness.accounts.findById(account.id))?.status).toBe("active")
    const key = await harness.routerKey("kv-refill", "pools", [pool.id])
    const status = await harness.read<PoolVendStatus>(
      await harness.call("GET", `/v1/pools/${pool.id}/status`, key),
    )
    expect(status.accounts[0]).toMatchObject({ state: "ready", balance: 250 })
    expect(harness.logLines.join("\n")).not.toContain(secret)
  })

  test("no balance profile: the bounded re-test puts an exhausted account back, on its clock", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-retest" })
    const secret = plainKey()
    const account = await harness.vendAccount([pool.id], "kubeez-nobal", secret, false)
    await harness.accounts.update(account.id, { status: "exhausted" }, new Date())
    const task = createVendRefillTask({
      ...harness.vend.vendRefill,
      intervalMs: 15 * 60_000,
      batchSize: 25,
      minBalance: 0,
      schedule,
    })
    const start = new Date()
    await task.run(tick(start))
    expect((await harness.accounts.findById(account.id))?.status).toBe("exhausted")
    await task.run(tick(new Date(start.getTime() + schedule.firstMs + 1)))
    expect((await harness.accounts.findById(account.id))?.status).toBe("active")
    // No balance profile, so its key was never sent anywhere.
    expect(harness.platform.calls.every((entry) => entry.headers.get("x-api-key") !== secret)).toBe(
      true,
    )
  })

  test("the lease sweep returns expired leases at their expiry", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-sweep" })
    await harness.vendAccount([pool.id], "kubeez-sweep", plainKey())
    const key = await harness.routerKey("kv-sweep", "pools", [pool.id])
    const lease = await harness.issue(key, { pool: pool.id, ttlSeconds: 1 })
    const sweep = createLeaseSweepTask({
      leases: harness.vend.leaseSweep.leases,
      intervalMs: 300_000,
      retentionMs: 30 * 86_400_000,
      batchSize: 100,
    })
    await sweep.run(tick(new Date(Date.parse(lease.expiresAt) + 1_000)))
    const rows = await harness.read<LeaseView[]>(
      await harness.call("GET", `/api/admin/pools/${pool.id}/leases`, null),
    )
    expect(rows[0]).toMatchObject({ releasedAt: lease.expiresAt, active: false })
  })
})
