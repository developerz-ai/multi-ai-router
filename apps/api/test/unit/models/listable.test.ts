import { describe, expect, test } from "bun:test"
import type { ModelDescriptor } from "@multi-ai-router/core"
import { listableModels, shippedSubscriptionModels } from "../../../src/services/models"
import { account, subscriptionAccount } from "../dataplane/fixtures"

/**
 * Sweep 101, 04.7. `GET /v1/models` rebuilt ~35 shipped rows, two lookups and up to three
 * `resolveModel` calls per name for every in-scope subscription on every request. Both inputs are
 * replaced wholesale on refresh, so identity is their version.
 */

const row = (id: string): ModelDescriptor => ({
  id,
  contextTokens: 200_000,
  maxOutputTokens: 64_000,
  contextSource: "upstream",
  listingSource: "upstream",
  resolvedModel: null,
})

describe("listableModels memo", () => {
  test("the same snapshot and rows answer the same array", () => {
    const { snapshot } = subscriptionAccount("s1")
    const rows = [row("claude-sonnet-5")]

    const first = listableModels(snapshot, rows)
    expect(first.length).toBeGreaterThan(0)
    expect(listableModels(snapshot, rows)).toBe(first)
  })

  test("a refreshed rows array, or a new snapshot, recomputes", () => {
    const { snapshot } = subscriptionAccount("s1")
    const first = listableModels(snapshot, [row("claude-sonnet-5")])

    expect(listableModels(snapshot, [row("claude-sonnet-5")])).not.toBe(first)
    expect(listableModels({ ...snapshot }, [row("claude-sonnet-5")])).not.toBe(first)
  })

  test("the shipped table is built once", () => {
    expect(shippedSubscriptionModels()).toBe(shippedSubscriptionModels())
    expect(Object.isFrozen(shippedSubscriptionModels())).toBe(true)
  })
})

/**
 * A number the catalog row leaves unstated is the shipped table's, and an account the sweep has
 * not reached states the shipped sizes — what a sweep of a bare listing would write anyway. Live
 * data always outranks a row.
 */
describe("the shipped table is only ever a fallback", () => {
  const zai = account("zai", {
    provider: "zai",
    modelAliases: { best: "glm-5.4" },
    snapshot: { supportedModels: ["glm-5.4", "glm-4.7", "glm-unknown"] },
  }).snapshot
  const sizes = (rows: readonly ModelDescriptor[]) =>
    Object.fromEntries(
      listableModels(zai, rows).map((model) => [
        model.id,
        [model.contextTokens, model.maxOutputTokens],
      ]),
    )

  test("a live row wins, and only what it leaves unstated is filled", () => {
    const rows = [{ ...row("glm-5.4"), contextTokens: 300_000, maxOutputTokens: null }]
    expect(sizes(rows)["glm-5.4"]).toEqual([300_000, 131_072])
    // An alias is as big as what it is sent as.
    expect(sizes(rows).best).toEqual([300_000, 131_072])
    expect(sizes([row("glm-5.4")])["glm-5.4"]).toEqual([200_000, 64_000])
  })

  test("a routing variant is as big as the base model its listing names", () => {
    const routed = account("openrouter", {
      provider: "openrouter",
      snapshot: { supportedModels: ["vendor/routed:floor"], routingVariants: [":floor"] },
    }).snapshot
    const base = { ...row("vendor/routed"), contextTokens: 524_288, maxOutputTokens: 32_768 }
    const listed = listableModels(routed, [base])
    expect(listed.map((model) => [model.id, model.contextTokens, model.maxOutputTokens])).toEqual([
      ["vendor/routed:floor", 524_288, 32_768],
    ])
  })

  test("a name a swept account's listing does not carry stays unknown", () => {
    // The upstream said what it serves; a shipped size for a model it left out would describe a
    // model this account no longer answers for.
    expect(sizes([row("glm-5.4")])["glm-4.7"]).toEqual([null, null])
  })

  test("an account the sweep has not reached states the shipped sizes", () => {
    expect(sizes([])).toEqual({
      "glm-5.4": [1_000_000, 131_072],
      best: [1_000_000, 131_072],
      "glm-4.7": [204_800, 131_072],
      "glm-unknown": [null, null],
    })
  })
})
