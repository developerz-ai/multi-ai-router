import { expect, test } from "bun:test"
import { createLogger } from "../../../src/logging/logger"
import { createModelCatalogRefreshTask } from "../../../src/scheduler"
import type { CatalogRefreshOutcome, ModelDiscoveryInput } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"

/** The sweep's hand-off to model discovery. What discovery does is `models/discovery.test.ts`. */

const accounts = ["listed", "failing", "waiting"].map((id) => accountRow({ id, provider: "zai" }))
const OUTCOMES: Record<string, CatalogRefreshOutcome> = {
  listed: { kind: "refreshed", models: 1, listed: ["x-5"], listedAt: new Map([["x-5", 1]]) },
  failing: { kind: "failed", reason: "discovery_failed" },
}

function sweep(discover: (input: ModelDiscoveryInput) => Promise<void>, aborted = false) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  const logs: Record<string, unknown>[] = []
  const task = createModelCatalogRefreshTask({
    accounts: { list: async () => accounts },
    catalog: {
      lastRefreshedAt: async () => [],
      lastAttemptedAt: async () => [],
      recordAttempt: async () => undefined,
      clearAttempt: async () => undefined,
    },
    refresh: async ({ id }) => OUTCOMES[id] ?? { kind: "skipped", reason: "x" },
    discover,
    intervalMs: 3_600_000,
    batchSize: 2,
    startupDelayMs: 0,
  })
  const result = task.run({
    now: new Date("2026-12-25T12:00:00.000Z"),
    signal: controller.signal,
    logger: createLogger({ level: "debug", write: (line) => logs.push(JSON.parse(line)) }),
  })
  return { result, logs }
}

test("discovery sees every account, not the batch, and only the listings that were read", async () => {
  const calls: ModelDiscoveryInput[] = []
  await sweep(async (input) => {
    calls.push(input)
  }).result
  expect(calls).toHaveLength(1)
  expect(calls[0]?.accounts.map(({ id }) => id)).toEqual(["listed", "failing", "waiting"])
  expect(calls[0]?.listings).toEqual([{ listed: ["x-5"], listedAt: new Map([["x-5", 1]]) }])
})

test("a discovery that throws is a warn line, and the sweep's own result stands", async () => {
  const { result, logs } = sweep(async () => {
    throw new Error("database went away")
  })
  expect(await result).toEqual({ outcome: "partial", itemsProcessed: 1 })
  expect(logs).toContainEqual(expect.objectContaining({ msg: "model discovery failed" }))
})

test("a sweep cut short by shutdown looks for nothing", async () => {
  let called = false
  await sweep(async () => {
    called = true
  }, true).result
  expect(called).toBe(false)
})
