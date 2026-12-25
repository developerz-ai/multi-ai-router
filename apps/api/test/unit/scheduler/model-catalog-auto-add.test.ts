import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import { createLogger } from "../../../src/logging/logger"
import { createModelCatalogRefreshTask } from "../../../src/scheduler"
import type { ModelAutoAdder } from "../../../src/services/accounts"
import type { CatalogRefreshOutcome, ListedAt } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"

/**
 * The sweep's hand-off to the add-only `supported_models` extension: which outcomes reach it, what
 * it logs, and that its failure costs one Account's new ids for one tick and nothing more. The
 * decision itself is tested beside it (`test/unit/accounts/auto-add-models.test.ts`).
 */

const NOW = new Date("2026-11-30T12:00:00.000Z")

function run(options: {
  readonly outcome: CatalogRefreshOutcome
  readonly autoAdd: ModelAutoAdder
}) {
  const task = createModelCatalogRefreshTask({
    accounts: { list: async () => [accountRow({ id: "a", provider: "zai" })] },
    catalog: {
      lastRefreshedAt: async () => [],
      lastAttemptedAt: async () => [],
      recordAttempt: async () => undefined,
      clearAttempt: async () => undefined,
    },
    refresh: async () => options.outcome,
    autoAdd: options.autoAdd,
    intervalMs: 3_600_000,
    batchSize: 25,
    startupDelayMs: 30_000,
  })
  const logs: Record<string, unknown>[] = []
  const result = task.run({
    now: NOW,
    signal: new AbortController().signal,
    logger: createLogger({
      level: "debug",
      write: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
    }),
  })
  return { result, logs }
}

function recorder(answer: Awaited<ReturnType<ModelAutoAdder>>) {
  const calls: { account: AccountRow; listed: readonly string[]; listedAt?: ListedAt }[] = []
  const autoAdd: ModelAutoAdder = async (account, listed, listedAt) => {
    calls.push({ account, listed, listedAt })
    return answer
  }
  return { calls, autoAdd }
}

describe("the catalog sweep's auto-add hand-off", () => {
  test("a failed or skipped listing is never handed over", async () => {
    for (const outcome of [
      { kind: "failed", reason: "discovery_failed" },
      { kind: "skipped", reason: "http:no-model-listing" },
    ] as const) {
      const { calls, autoAdd } = recorder({ ok: true, value: [] })
      await run({ outcome, autoAdd }).result
      expect(calls).toEqual([])
    }
  })

  test("a refresh with no listed ids (the subscription path) is never handed over", async () => {
    const { calls, autoAdd } = recorder({ ok: true, value: [] })
    await run({ outcome: { kind: "refreshed", models: 3 }, autoAdd }).result
    expect(calls).toEqual([])
  })

  test("a throwing auto-add is a warn line, not a failed tick", async () => {
    const { result, logs } = run({
      outcome: { kind: "refreshed", models: 1, listed: ["glm-5.2"] },
      autoAdd: async () => {
        throw new Error("database went away")
      },
    })
    expect(await result).toMatchObject({ outcome: "success", itemsProcessed: 1 })
    expect(logs).toContainEqual(
      expect.objectContaining({ msg: "account models auto-add failed", accountId: "a" }),
    )
  })

  test("nothing added logs nothing about it", async () => {
    const { calls, autoAdd } = recorder({ ok: true, value: [] })
    const { result, logs } = run({
      outcome: { kind: "refreshed", models: 1, listed: ["glm-4.6"] },
      autoAdd,
    })
    await result
    expect(calls.map((call) => call.listed)).toEqual([["glm-4.6"]])
    expect(logs.some((line) => line.msg === "account models auto-added")).toBe(false)
  })

  test("an aggregator's days are handed over with its ids", async () => {
    const { calls, autoAdd } = recorder({ ok: true, value: [] })
    const listedAt = new Map([["vendor/x-4", 1_794_838_706]])
    await run({
      outcome: { kind: "refreshed", models: 1, listed: ["vendor/x-4"], listedAt },
      autoAdd,
    }).result
    expect(calls.map((call) => call.listedAt)).toEqual([listedAt])
  })

  test("the listed ids are handed over, and a gain is one info line with the count", async () => {
    const { calls, autoAdd } = recorder({ ok: true, value: ["glm-5.2", "glm-5.3"] })
    const { result, logs } = run({
      outcome: { kind: "refreshed", models: 3, listed: ["glm-4.6", "glm-5.2", "glm-5.3"] },
      autoAdd,
    })
    await result
    expect(calls.map((call) => [call.account.id, call.listed])).toEqual([
      ["a", ["glm-4.6", "glm-5.2", "glm-5.3"]],
    ])
    expect(logs).toContainEqual(
      expect.objectContaining({ msg: "account models auto-added", accountId: "a", count: 2 }),
    )
    expect(logs).toContainEqual(
      expect.objectContaining({ msg: "model catalog refresh", autoAdded: 2 }),
    )
  })
})
