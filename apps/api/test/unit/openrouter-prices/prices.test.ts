import { describe, expect, test } from "bun:test"
import { InvalidRequestError } from "@multi-ai-router/core"
import type { OpenRouterModelPriceRow } from "@multi-ai-router/db"
import { overCeilingRefusal } from "../../../src/services/dataplane/price-ceiling"
import {
  createOpenRouterPriceStore,
  exceedsCeiling,
  parseOpenRouterPrices,
  perMillion,
} from "../../../src/services/openrouter-prices"

const CEILING = { prompt: 1, completion: 5 }

describe("OpenRouter's listing, read as prices per million tokens", () => {
  test("per-token strings become USD per million, exactly", () => {
    expect(perMillion("0.000004")).toBe(4)
    expect(perMillion("0.00002")).toBe(20)
    expect(perMillion("0.000001")).toBe(1)
    expect(perMillion("0")).toBe(0)
    expect(perMillion("1e-7")).toBe(0.1)
  })

  test("a variable, absent or unreadable price is unknown", () => {
    for (const value of ["-1", "", "abc", null, undefined, {}, "Infinity"]) {
      expect(perMillion(value)).toBeNull()
    }
  })

  test("entries are read, unreadable ones dropped, a non-listing refused", () => {
    const rows = parseOpenRouterPrices({
      data: [
        { id: "anthropic/claude-opus-5.5", pricing: { prompt: "0.000004", completion: "0.00002" } },
        { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
        { id: "no/pricing" },
        { name: "no id" },
        "junk",
      ],
    })
    expect(rows).toEqual([
      { modelId: "anthropic/claude-opus-5.5", promptPerMtok: 4, completionPerMtok: 20 },
      { modelId: "openrouter/auto", promptPerMtok: null, completionPerMtok: null },
      { modelId: "no/pricing", promptPerMtok: null, completionPerMtok: null },
    ])
    expect(parseOpenRouterPrices({ error: "nope" })).toBeNull()
    expect(parseOpenRouterPrices("<html>")).toBeNull()
  })
})

describe("exceedsCeiling, the pure filter", () => {
  test("above either named half refuses; at the ceiling does not", () => {
    expect(exceedsCeiling({ promptPerMtok: 4, completionPerMtok: 20 }, CEILING)).toBe(true)
    expect(exceedsCeiling({ promptPerMtok: 0.5, completionPerMtok: 6 }, CEILING)).toBe(true)
    expect(exceedsCeiling({ promptPerMtok: 1, completionPerMtok: 5 }, CEILING)).toBe(false)
  })

  test("an unknown half, or a half the ceiling does not name, never refuses", () => {
    expect(exceedsCeiling({ promptPerMtok: null, completionPerMtok: null }, CEILING)).toBe(false)
    expect(exceedsCeiling({ promptPerMtok: null, completionPerMtok: 5 }, CEILING)).toBe(false)
    expect(exceedsCeiling({ promptPerMtok: 9, completionPerMtok: 1 }, { completion: 5 })).toBe(
      false,
    )
  })
})

describe("overCeilingRefusal", () => {
  const prices = {
    priceOf: (model: string) =>
      model === "anthropic/claude-opus-5.5" ? { promptPerMtok: 4, completionPerMtok: 20 } : null,
  }
  const refuse = overCeilingRefusal(CEILING, prices)

  test("an OpenRouter candidate listed above the ceiling is refused with a 400 naming it", () => {
    const error = refuse("openrouter", "anthropic/claude-opus-5.5")
    expect(error).toBeInstanceOf(InvalidRequestError)
    expect(error?.status).toBe(400)
    expect(error?.message).toContain("price ceiling ($1/M in, $5/M out)")
    expect(error?.message).toContain("OpenRouter lists it at $4/M in, $20/M out")
  })

  test("another vendor, and an unknown price, are never refused", () => {
    expect(refuse("anthropic-api", "anthropic/claude-opus-5.5")).toBeNull()
    expect(refuse("openrouter", "deepseek/deepseek-v4.1-flash")).toBeNull()
  })
})

describe("the warm price store", () => {
  const HOUR = 3_600_000
  const row = (fetchedAt: Date): OpenRouterModelPriceRow => ({
    modelId: "anthropic/claude-opus-5.5",
    promptPerMtok: 4,
    completionPerMtok: 20,
    fetchedAt,
  })

  test("answers a fresh price, and nothing once it is older than maxAgeMs", async () => {
    let now = new Date("2026-12-11T00:00:00Z")
    const store = createOpenRouterPriceStore({
      load: async () => [row(new Date("2026-12-11T00:00:00Z"))],
      refreshIntervalMs: 30_000,
      maxAgeMs: 24 * HOUR,
      now: () => now,
    })
    expect(store.priceOf("anthropic/claude-opus-5.5")).toBeNull()
    await store.refresh()
    expect(store.priceOf("anthropic/claude-opus-5.5")).toEqual({
      promptPerMtok: 4,
      completionPerMtok: 20,
    })
    expect(store.priceOf("unlisted/model")).toBeNull()
    now = new Date(now.getTime() + 24 * HOUR + 1)
    expect(store.priceOf("anthropic/claude-opus-5.5")).toBeNull()
  })

  test("a failed reload keeps the last prices", async () => {
    let fail = false
    const store = createOpenRouterPriceStore({
      load: async () => {
        if (fail) throw new Error("db down")
        return [row(new Date())]
      },
      refreshIntervalMs: 30_000,
      maxAgeMs: 24 * HOUR,
    })
    await store.refresh()
    fail = true
    await expect(store.refresh()).rejects.toThrow("db down")
    expect(store.priceOf("anthropic/claude-opus-5.5")).not.toBeNull()
  })
})
