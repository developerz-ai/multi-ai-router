import { describe, expect, test } from "bun:test"
import {
  type AutoAddInput,
  createModelAutoAdder,
  planAutoAdd,
  planSupportedModelsEdit,
} from "../../../src/services/accounts"
import { createAuditRecorder } from "../../../src/services/admin"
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
    ...overrides,
  }
}

describe("planAutoAdd declines", () => {
  test("an Account with no list — null or empty is passthrough, and must stay that way", () => {
    expect(planAutoAdd(input({ supportedModels: null }))).toEqual([])
    expect(planAutoAdd(input({ supportedModels: [] }))).toEqual([])
  })

  test("an Account whose operator turned auto-add off", () => {
    expect(planAutoAdd(input({ autoAddModels: false }))).toEqual([])
  })

  test("an aggregator, whose models the operator picks", () => {
    expect(planAutoAdd(input({ catalogSweep: "declared" }))).toEqual([])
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
  async function seeded(supportedModels: string[] | null, autoAddModels = true) {
    const store = createMemoryStore()
    const audit = createAuditRecorder(store.audit, silentLogger())
    const writer = testSupportedModelsWriter(store.accounts, { audit, now: () => NOW })
    const row = await store.accounts.create({
      label: "zai-1",
      provider: "zai",
      supportedModels,
      autoAddModels,
    })
    return { store, row, add: createModelAutoAdder(writer) }
  }

  test("writes nothing and audits nothing for a passthrough Account", async () => {
    const { store, row, add } = await seeded(null)
    expect(await add(row, ["glm-5.2"])).toEqual({ ok: true, value: [] })
    expect((await store.accounts.findById(row.id))?.supportedModels).toBeNull()
    expect(store.rows.audit).toEqual([])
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
})
