import { describe, expect, test } from "bun:test"
import { CLAUDE_SUBSCRIPTION_ALIASES, CLAUDE_SUBSCRIPTION_MODELS } from "@multi-ai-router/core"
import {
  listableModels,
  mergeResolution,
  shippedSubscriptionCatalog,
  shippedSubscriptionModels,
  subscriptionCatalog,
} from "../../../src/services/models"
import type { AccountSnapshot } from "../../../src/services/routing"

/**
 * The pure half of a subscription's catalog: how the SDK's answer and the shipped table become
 * rows, which of them `GET /v1/models` lists, and whose word wins on what an alias means.
 */

function snapshot(overrides: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    id: "sub-1",
    label: "sub-1",
    provider: "anthropic-oauth",
    status: "active",
    weight: 100,
    priority: 0,
    health: { consecutiveFailures: 0, inFlight: 0, recentTokens: 0 },
    ...overrides,
  }
}

describe("building a subscription's catalog rows", () => {
  test("a live listing is written as it came, labelled live, sized by what it resolves to", () => {
    const rows = subscriptionCatalog([
      { id: "claude-haiku-4-5", resolvedModel: null, displayName: "Haiku" },
      { id: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku (latest)" },
    ])

    expect(rows).toEqual([
      {
        modelId: "claude-haiku-4-5",
        contextTokens: 200_000,
        maxOutputTokens: 64_000,
        // The SDK states no size, so the numbers are the shipped table's — and say so.
        contextSource: "shipped",
        listingSource: "live",
        resolvedModel: null,
      },
      {
        modelId: "haiku",
        // The window of `haiku` is the window of whatever `haiku` is today.
        contextTokens: 200_000,
        maxOutputTokens: 64_000,
        contextSource: "shipped",
        listingSource: "live",
        resolvedModel: "claude-haiku-4-5",
      },
    ])
  })

  test("the SDK's own resolution beats the shipped alias map", () => {
    const [row] = subscriptionCatalog([
      { id: "sonnet", resolvedModel: "claude-sonnet-6", displayName: null },
    ])
    expect(row?.resolvedModel).toBe("claude-sonnet-6")
    // Unknown to this image: no window rather than the wrong one.
    expect(row?.contextTokens).toBeNull()
    expect(row?.contextSource).toBeNull()
  })

  test("an alias the SDK listed without resolving falls back to the shipped map", () => {
    const [row] = subscriptionCatalog([{ id: "opus", resolvedModel: null, displayName: null }])
    expect(row?.resolvedModel).toBe(CLAUDE_SUBSCRIPTION_ALIASES.opus)
  })

  for (const id of ["constructor", "toString", "__proto__"]) {
    test(`an unknown live model named ${id} cannot inherit a shipped alias`, () => {
      const [row] = subscriptionCatalog([{ id, resolvedModel: null, displayName: null }])
      expect(row).toEqual({
        modelId: id,
        resolvedModel: null,
        contextTokens: null,
        maxOutputTokens: null,
        contextSource: null,
        listingSource: "live",
      })
    })
  }

  test("the shipped fallback is every shipped model plus every alias, labelled shipped", () => {
    const rows = shippedSubscriptionCatalog()

    expect(rows.map((row) => row.modelId)).toEqual([
      ...CLAUDE_SUBSCRIPTION_MODELS,
      ...Object.keys(CLAUDE_SUBSCRIPTION_ALIASES),
    ])
    expect(rows.every((row) => row.listingSource === "shipped")).toBe(true)
    expect(rows.find((row) => row.modelId === "fable")?.resolvedModel).toBe("claude-fable-5-2")
    expect(rows.find((row) => row.modelId === "sonnet")?.resolvedModel).toBe("claude-sonnet-5-6")
    expect(rows.find((row) => row.modelId === "opus")?.resolvedModel).toBe("claude-opus-5-6")
    // Every shipped model has a shipped window — a fallback with unknown sizes would be half a row.
    expect(rows.every((row) => row.contextTokens !== null)).toBe(true)
  })

  test("aliases resolve to the latest of each family", () => {
    expect(CLAUDE_SUBSCRIPTION_ALIASES).toEqual({
      fable: "claude-fable-5-2",
      opus: "claude-opus-5-6",
      sonnet: "claude-sonnet-5-6",
      haiku: "claude-haiku-5-5",
    })
  })

  /** An alias pointing at an id the shipped list omits would label a row with a model it never lists. */
  test("every alias target is itself a shipped model with a shipped window", () => {
    const rows = shippedSubscriptionCatalog()
    for (const target of Object.values(CLAUDE_SUBSCRIPTION_ALIASES)) {
      expect(CLAUDE_SUBSCRIPTION_MODELS).toContain(target)
      expect(rows.find((row) => row.modelId === target)?.contextTokens).not.toBeNull()
    }
  })

  test("the current lineup is listed beside the generations it replaced, which stay listed", () => {
    for (const id of [
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
    ]) {
      expect(CLAUDE_SUBSCRIPTION_MODELS).toContain(id)
    }
    // Still served, so still listed: a client pinned to the previous generation must find it.
    for (const id of ["claude-opus-5", "claude-sonnet-5"]) {
      expect(CLAUDE_SUBSCRIPTION_MODELS).toContain(id)
    }
  })

  /**
   * A "-5-2" id has no lookup row of its own only if the table forgot it: `modelLookupKeys` strips a
   * date snapshot suffix, never a version suffix, so `claude-fable-5-2` cannot borrow
   * `claude-fable-5`'s window. Asserting the numbers, not just non-null, so a future row edits them.
   */
  test("the newest Fable row carries its own shipped window", () => {
    expect(CLAUDE_SUBSCRIPTION_MODELS).toContain("claude-fable-5-2")
    expect(shippedSubscriptionCatalog().find((row) => row.modelId === "claude-fable-5-2")).toEqual({
      modelId: "claude-fable-5-2",
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
      contextSource: "shipped",
      listingSource: "shipped",
      resolvedModel: null,
    })
  })
})

describe("what an account contributes to GET /v1/models", () => {
  test("thinking modes follow the upstream id, and a row without them adds no key", () => {
    const reasoning = { supported: true, effort: ["high"] }
    const row = {
      id: "GLM-5",
      contextTokens: null,
      maxOutputTokens: null,
      contextSource: null,
      listingSource: "upstream" as const,
      resolvedModel: null,
      reasoning,
    }
    const account = snapshot({
      provider: "zai",
      modelAliases: { sonnet: "glm-5" },
      supportedModels: ["glm-5", "glm-4"],
    })

    const listed = listableModels(account, [row])

    expect(listed.find((model) => model.id === "sonnet")?.reasoning).toEqual(reasoning)
    expect(listed.find((model) => model.id === "glm-5")?.reasoning).toEqual(reasoning)
    expect(listed.find((model) => model.id === "glm-4")).toEqual({
      id: "glm-4",
      resolvedModel: null,
      contextTokens: null,
      maxOutputTokens: null,
    })
  })

  test("a subscription with no catalog rows yet lists the shipped table", () => {
    const listed = listableModels(snapshot(), [])

    expect(listed.map((model) => model.id)).toEqual(
      shippedSubscriptionModels().map((model) => model.id),
    )
    // The shipped window of whatever `sonnet` resolves to today rides on the alias row.
    expect(listed.find((model) => model.id === "sonnet")).toEqual({
      id: "sonnet",
      resolvedModel: "claude-sonnet-5-6",
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
    })
    expect(listed.find((model) => model.id === "claude-opus-5")?.resolvedModel).toBeNull()
  })

  test("a swept subscription lists its rows first, the live word wins, and the shipped aliases stay listed", () => {
    const rows = shippedSubscriptionModels()
    const base = rows[0]
    if (base === undefined) throw new Error("the shipped subscription catalog is empty")
    const live = [
      { ...base, id: "claude-opus-5", listingSource: "live" as const },
      {
        ...base,
        id: "sonnet",
        listingSource: "live" as const,
        resolvedModel: "claude-sonnet-6",
      },
      // What the CLI actually reports for a 1M-context plan: a suffixed alias the shipped table
      // never spells, listed as it came.
      {
        ...base,
        id: "opus[1m]",
        listingSource: "live" as const,
        resolvedModel: "claude-opus-5[1m]",
      },
    ]
    const listed = listableModels(snapshot(), live)
    const byId = new Map(listed.map((model) => [model.id, model.resolvedModel]))

    // Live rows come first and their resolution is the one shown.
    expect(listed.slice(0, 3).map((model) => model.id)).toEqual([
      "claude-opus-5",
      "sonnet",
      "opus[1m]",
    ])
    expect(byId.get("sonnet")).toBe("claude-sonnet-6")
    expect(byId.get("opus[1m]")).toBe("claude-opus-5[1m]")
    // The shipped family aliases and canonical ids the handshake did not spell are still there —
    // a client typing `--model opus` or `fable` must find it — each resolving to the latest family member.
    expect(byId.get("opus")).toBe("claude-opus-5-6")
    expect(byId.get("fable")).toBe("claude-fable-5-2")
    expect(byId.get("haiku")).toBe("claude-haiku-5-5")
    expect(byId.has("claude-sonnet-5")).toBe(true)
    // Nothing is listed twice.
    expect(new Set(listed.map((model) => model.id)).size).toBe(listed.length)
  })

  test("an operator's declared model set narrows a subscription exactly as it narrows any account", () => {
    const listed = listableModels(snapshot({ supportedModels: ["claude-opus-5"] }), [])
    expect(listed.map((model) => model.id)).toEqual(["claude-opus-5"])
  })

  test("routing's own alias map is advertised with what it resolves to, on every provider", () => {
    const listed = listableModels(
      snapshot({ provider: "zai", modelAliases: { sonnet: "glm-4.7" } }),
      [],
    )
    // Nothing swept for the account yet: the shipped table's size for the upstream id, which is
    // what a sweep of z.ai's bare listing would write.
    expect(listed).toEqual([
      { id: "sonnet", resolvedModel: "glm-4.7", contextTokens: 204_800, maxOutputTokens: 131_072 },
    ])
  })

  test("an alias row takes the size its account's catalog states for the upstream id it sends", () => {
    const listed = listableModels(
      snapshot({ provider: "zai", modelAliases: { sonnet: "glm-4.7" } }),
      [
        {
          id: "GLM-4.7",
          contextTokens: 200_000,
          maxOutputTokens: 128_000,
          contextSource: "shipped",
          listingSource: "upstream",
          resolvedModel: null,
        },
      ],
    )
    // Case-insensitively, as the warm store indexes it: the listing and the alias map are written
    // by different hands.
    expect(listed).toEqual([
      { id: "sonnet", resolvedModel: "glm-4.7", contextTokens: 200_000, maxOutputTokens: 128_000 },
    ])
  })

  test("an HTTP passthrough account's catalog rows stay off the wire listing", () => {
    // The documented asymmetry: discovered models go on /v1/catalog until the operator promotes
    // them with the discover button. Only a subscription — which has no such button — lists them.
    const rows = shippedSubscriptionModels()
    expect(listableModels(snapshot({ provider: "anthropic-api" }), rows)).toEqual([])
  })

  test("across accounts the first known resolution wins and a known one beats an unknown one", () => {
    expect(mergeResolution(null, "claude-sonnet-5")).toBe("claude-sonnet-5")
    expect(mergeResolution("claude-sonnet-5", "claude-sonnet-6")).toBe("claude-sonnet-5")
    expect(mergeResolution(null, null)).toBeNull()
  })
})
