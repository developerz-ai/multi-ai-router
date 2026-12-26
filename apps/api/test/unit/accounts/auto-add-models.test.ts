import { describe, expect, test } from "bun:test"
import {
  type AutoAddInput,
  createModelAutoAdder,
  planAutoAdd,
  planSupportedModelsEdit,
} from "../../../src/services/accounts"
import { createAuditRecorder } from "../../../src/services/admin"
import { billingRuleFor } from "../../../src/services/dataplane/billing-rule"
import { createSubscriptionOnlyMatcher } from "../../../src/services/dataplane/subscription-only"
import type { BillingRule } from "../../../src/services/routing"
import { createMemoryStore } from "../../support/memory-store"
import { silentLogger } from "../../support/silent-logger"
import { testSupportedModelsWriter } from "../../support/supported-models-writer"

/**
 * The catalog sweep's add-only extension of `supported_models` (owner decision 2026-11-30).
 *
 * Failure cases first: every way it must decline to write. Writing a first list onto an empty one
 * narrows a passthrough account to one listing, and bringing back an operator's removal undoes a
 * deliberate edit — both are the routing changes the old "no timer" rule existed to prevent.
 */

const NOW = new Date("2026-11-30T12:00:00.000Z")
const DAY = 86_400_000
const CONTEXT = { now: NOW, by: "system:model_catalog_refresh", memoryMs: 30 * DAY }

function input(overrides: Partial<AutoAddInput> = {}): AutoAddInput {
  return {
    autoAddModels: true,
    transport: "http",
    catalogSweep: "all",
    supportedModels: ["a"],
    supportedModelsRemoved: null,
    listed: ["a", "b"],
    listedAt: new Map(),
    ...overrides,
  }
}

/** OpenRouter's rows on 2026-12-25, ids with the second it listed each (`created`). */
const LISTED_AT: ReadonlyMap<string, number> = new Map([
  ["tencent/hy4-flash", 1_794_838_706],
  ["tencent/hy4.1-flash", 1_798_084_902],
  ["deepseek/deepseek-v4.1-flash", 1_789_021_285],
  ["deepseek/deepseek-v4.1-flash-1017", 1_792_225_624],
  ["deepseek/deepseek-v4.1-flash-1214", 1_797_250_980],
  ["deepseek/deepseek-v4.1-flash-1214:batch", 1_797_250_980],
  ["z-ai/glm-5.4", 1_796_186_836],
])
const aggregator = (supportedModels: string[], overrides: Partial<AutoAddInput> = {}) =>
  input({
    catalogSweep: "declared",
    supportedModels,
    listed: [...LISTED_AT.keys()],
    listedAt: LISTED_AT,
    ...overrides,
  })

describe("planAutoAdd declines", () => {
  test("an Account with no list — null or empty is passthrough, and must stay that way", () => {
    expect(planAutoAdd(input({ supportedModels: null }))).toEqual([])
    expect(planAutoAdd(input({ supportedModels: [] }))).toEqual([])
  })

  test("an Account whose operator turned auto-add off", () => {
    expect(planAutoAdd(input({ autoAddModels: false }))).toEqual([])
  })

  test("an aggregator's model of a line the Account does not name: the operator picks", () => {
    expect(planAutoAdd(input({ catalogSweep: "declared" }))).toEqual([])
    expect(planAutoAdd(aggregator(["openai/gpt-6.2-sol"]))).toEqual([])
  })

  test("an aggregator's newer version, when auto-add is off, it was removed, or no list is", () => {
    const removed = [{ model: "tencent/hy4.1-flash", removedAt: NOW.toISOString(), by: "ops" }]
    const named = ["tencent/hy4-flash"]
    expect(planAutoAdd(aggregator(named, { autoAddModels: false }))).toEqual([])
    expect(planAutoAdd(aggregator(named, { supportedModelsRemoved: removed }))).toEqual([])
    expect(planAutoAdd(aggregator([]))).toEqual([])
  })

  test("a Claude subscription, whose catalog the SDK owns", () => {
    expect(planAutoAdd(input({ transport: "agent-sdk" }))).toEqual([])
  })

  test("an id the operator removed, while the removal is remembered", () => {
    const removed = [{ model: "b", removedAt: NOW.toISOString(), by: "ops@example.test" }]
    expect(planAutoAdd(input({ supportedModelsRemoved: removed }))).toEqual([])
  })

  test("an empty listing", () => {
    expect(planAutoAdd(input({ listed: [] }))).toEqual([])
  })

  test("a listing that carries nothing the list lacks", () => {
    expect(planAutoAdd(input({ supportedModels: ["a", "b"] }))).toEqual([])
  })
})

describe("planAutoAdd adds", () => {
  test("only the listed ids the list lacks, once each", () => {
    expect(planAutoAdd(input({ listed: ["c", "a", "b", "c"] }))).toEqual(["c", "b"])
  })

  test("on an aggregator, only the newer versions of the models the Account names", () => {
    expect(
      planAutoAdd(aggregator(["tencent/hy4-flash", "deepseek/deepseek-v4.1-flash-1017"])),
    ).toEqual(["tencent/hy4.1-flash", "deepseek/deepseek-v4.1-flash-1214"])
  })
})

describe("the writer's extend edit, under the row lock", () => {
  test("re-checks the rule against the locked row: an emptied list stays empty", () => {
    const plan = planSupportedModelsEdit(
      { supportedModels: null, supportedModelsRemoved: null },
      { kind: "extend", add: ["b"] },
      CONTEXT,
    )
    expect(plan.ok && plan.change.added).toEqual([])
  })

  test("an aggregator's newer version whose older one left the list meanwhile is not added", () => {
    const edit = {
      kind: "extend" as const,
      add: ["tencent/hy4.1-flash", "deepseek/deepseek-v4.1-flash-1214"],
      newerOnly: LISTED_AT,
    }
    const plan = planSupportedModelsEdit(
      { supportedModels: ["tencent/hy4-flash"], supportedModelsRemoved: null },
      edit,
      CONTEXT,
    )
    expect(plan.ok && plan.change).toEqual({
      before: ["tencent/hy4-flash"],
      after: ["tencent/hy4-flash", "tencent/hy4.1-flash"],
      added: ["tencent/hy4.1-flash"],
      removed: [],
    })
  })

  test("a removal landing after the listing still wins, and stays remembered", () => {
    const removal = { model: "b", removedAt: NOW.toISOString(), by: "ops@example.test" }
    const plan = planSupportedModelsEdit(
      { supportedModels: ["a"], supportedModelsRemoved: [removal] },
      { kind: "extend", add: ["b", "c"] },
      CONTEXT,
    )
    expect(plan).toEqual({
      ok: true,
      change: { before: ["a"], after: ["a", "c"], added: ["c"], removed: [] },
      removals: [removal],
    })
  })
})

describe("createModelAutoAdder", () => {
  async function seeded(
    supportedModels: string[] | null,
    autoAddModels = true,
    provider: "zai" | "openrouter" = "zai",
    billingRule?: BillingRule,
  ) {
    const store = createMemoryStore()
    const audit = createAuditRecorder(store.audit, silentLogger())
    const writer = testSupportedModelsWriter(store.accounts, { audit, now: () => NOW })
    const row = await store.accounts.create({
      label: `${provider}-1`,
      provider,
      supportedModels,
      autoAddModels,
    })
    return { store, row, add: createModelAutoAdder(writer, billingRule) }
  }

  test("writes nothing and audits nothing for a passthrough Account", async () => {
    const { store, row, add } = await seeded(null)
    expect(await add(row, ["glm-5.2"])).toEqual({ ok: true, value: [] })
    expect((await store.accounts.findById(row.id))?.supportedModels).toBeNull()
    expect(store.rows.audit).toEqual([])
  })

  test("adds nothing the Account may not be billed for, and one not priced yet once it is", async () => {
    let price = null as { promptPerMtok: number; completionPerMtok: number } | null
    const rule = billingRuleFor(
      {
        priceCeiling: { keyIds: "all", ceiling: { prompt: 1, completion: 5 } },
        subscriptionOnly: createSubscriptionOnlyMatcher(["openai/*"]),
        prices: {
          priceOf: (id) =>
            id === "tencent/hy4.1-flash" ? price : { promptPerMtok: 3, completionPerMtok: 15 },
        },
      },
      null,
      { unknownPrice: "refuse" },
    )
    const { store, row, add } = await seeded(["tencent/hy4-flash"], true, "openrouter", rule)
    const listed = ["tencent/hy4.1-flash", "tencent/hy4.1-pro", "openai/gpt-6-luna"]
    const listedAt = new Map([
      ["tencent/hy4-flash", 1],
      ...listed.map((id): [string, number] => [id, 2]),
    ])
    const tick = () => add(row, ["tencent/hy4-flash", ...listed], listedAt)

    expect(await tick()).toEqual({ ok: true, value: [] })
    price = { promptPerMtok: 0.1, completionPerMtok: 0.4 }
    expect(await tick()).toEqual({ ok: true, value: ["tencent/hy4.1-flash"] })
    expect((await store.accounts.findById(row.id))?.supportedModels).not.toContain(
      "openai/gpt-6-luna",
    )
  })

  test("without a ceiling no price is waited for", async () => {
    const rule = billingRuleFor(
      { subscriptionOnly: createSubscriptionOnlyMatcher(["openai/*"]) },
      null,
      { unknownPrice: "refuse" },
    )
    const { row, add } = await seeded(["tencent/hy4-flash"], true, "openrouter", rule)
    const listed = ["tencent/hy4-flash", "tencent/hy4.1-flash", "openai/gpt-6-luna"]
    const listedAt = new Map(listed.map((id, i): [string, number] => [id, i === 0 ? 1 : 2]))
    expect(await add(row, listed, listedAt)).toEqual({ ok: true, value: ["tencent/hy4.1-flash"] })
  })

  test("writes nothing when the Account opted out", async () => {
    const { store, row, add } = await seeded(["glm-4.6"], false)
    expect(await add(row, ["glm-4.6", "glm-5.2"])).toEqual({ ok: true, value: [] })
    expect((await store.accounts.findById(row.id))?.supportedModels).toEqual(["glm-4.6"])
  })

  test("appends the new ids through the one writer, audited as the catalog sweep", async () => {
    const { store, row, add } = await seeded(["pinned", "glm-4.6"])
    expect(await add(row, ["glm-4.6", "glm-5.2"])).toEqual({ ok: true, value: ["glm-5.2"] })
    // A hand-added id the listing never carried is kept: add-only.
    expect((await store.accounts.findById(row.id))?.supportedModels).toEqual([
      "pinned",
      "glm-4.6",
      "glm-5.2",
    ])
    const event = store.rows.audit.find((r) => r.kind === "account.supported_models_changed")
    expect(event?.detail).toMatchObject({
      source: "catalog-sweep",
      added: ["glm-5.2"],
      removed: [],
    })
  })

  // The registry's word on OpenRouter, end to end: the older version stays, one new name joins.
  test("an OpenRouter Account gains the newer version beside the older, and nothing else", async () => {
    const { store, row, add } = await seeded(["tencent/hy4-flash"], true, "openrouter")
    const written = await add(row, [...LISTED_AT.keys()], LISTED_AT)
    expect(written).toEqual({ ok: true, value: ["tencent/hy4.1-flash"] })
    expect((await store.accounts.findById(row.id))?.supportedModels).toEqual([
      "tencent/hy4-flash",
      "tencent/hy4.1-flash",
    ])
  })
})
