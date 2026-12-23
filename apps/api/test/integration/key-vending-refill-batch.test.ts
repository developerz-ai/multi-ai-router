import { describe, expect, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createLogger } from "../../src/logging/logger"
import { createVendRefillTask } from "../../src/scheduler/tasks/vend-refill"
import { plainKey, vendHarness } from "./key-vending-harness"

/**
 * `vend_refill` is bounded like `balance_read`: `VEND_REFILL_BATCH_SIZE` balance GETs per tick,
 * longest-unprobed first, so a fleet of drained keys is walked round by round, never all at once.
 * Its own database: the probe walks every vend account the table holds.
 */
const fixture = ownDatabaseFixture("key_vending_refill_batch")
const quiet = createLogger({ level: "error", write: () => undefined })

describe.skipIf(ownDatabaseUrl === "")("vend refill batch", () => {
  test("one GET per tick at batch 1, each account in turn, the never-probed first", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-batch" })
    const keys = [plainKey(), plainKey(), plainKey()]
    for (const [index, key] of keys.entries()) {
      const row = await harness.vendAccount([pool.id], `kubeez-batch-${index}`, key)
      await harness.accounts.update(row.id, { status: "exhausted" }, new Date())
    }
    harness.platform.balance = 0
    const task = createVendRefillTask({
      ...harness.vend.vendRefill,
      intervalMs: 15 * 60_000,
      batchSize: 1,
      minBalance: 0,
      schedule: { firstMs: 3_600_000, maxMs: 86_400_000, tickMs: 960_000 },
    })

    const start = Date.now()
    for (let tick = 0; tick < 3; tick += 1)
      await task.run({
        now: new Date(start + tick * 60_000),
        logger: quiet,
        signal: new AbortController().signal,
      })

    const probed = harness.platform.calls.map((call) => call.headers.get("x-api-key"))
    expect(probed).toHaveLength(3)
    expect(new Set(probed)).toEqual(new Set(keys))
  })

  test("a balance read off a key replaced meanwhile does not ready the drained one that took its place", async () => {
    const harness = vendHarness(fixture.get)
    const pool = await harness.pools.create({ name: "kv-refill-rekey" })
    const row = await harness.vendAccount([pool.id], "kubeez-refill-rekey", plainKey())
    await harness.accounts.update(row.id, { status: "exhausted" }, new Date())
    harness.platform.balance = 100
    const { vendRefill } = harness.vend
    const task = createVendRefillTask({
      ...vendRefill,
      probe: async (probed, signal) => {
        const read = await vendRefill.probe(probed, signal)
        if (probed.id === row.id) {
          const patch = { authMaterial: "sealed-replacement" }
          await harness.accounts.updateOperatorAccount({ id: row.id, patch, now: new Date() })
        }
        return read
      },
      intervalMs: 15 * 60_000,
      batchSize: 10,
      minBalance: 0,
      schedule: { firstMs: 3_600_000, maxMs: 86_400_000, tickMs: 960_000 },
    })

    await task.run({ now: new Date(), logger: quiet, signal: new AbortController().signal })

    expect((await harness.accounts.findById(row.id))?.status).toBe("exhausted")
  })
})
