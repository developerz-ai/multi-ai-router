import { describe, expect, test } from "bun:test"
import type { OpenRouterModelPriceRow } from "@multi-ai-router/db"
import { billingRuleFor } from "../../../src/services/dataplane/billing-rule"
import {
  createOpenRouterPriceStore,
  exceedsCeiling,
  hasNoFixedPrice,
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

  test("entries are read, a non-listing refused", () => {
    const read = parseOpenRouterPrices({
      data: [
        { id: "anthropic/claude-opus-5.5", pricing: { prompt: "0.000004", completion: "0.00002" } },
        { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
        { name: "no id" },
        "junk",
      ],
    })
    expect(read).toEqual({
      rows: [
        { modelId: "anthropic/claude-opus-5.5", promptPerMtok: 4, completionPerMtok: 20 },
        { modelId: "openrouter/auto", promptPerMtok: -1, completionPerMtok: -1 },
      ],
      unreadable: [],
    })
    expect(parseOpenRouterPrices({ error: "nope" })).toBeNull()
    expect(parseOpenRouterPrices("<html>")).toBeNull()
  })

  test.each([
    ["no pricing", undefined],
    ["a renamed field", { input: "0.0000001", output: "0.0000004" }],
    ["one half missing", { prompt: "0.0000001" }],
    ["an object where the string was", { prompt: { usd: "0.0000001" }, completion: "0.0000004" }],
    ["an empty string", { prompt: "", completion: "" }],
    ["null", { prompt: null, completion: null }],
    ["a negative price that is not the mark", { prompt: "-2", completion: "0.0000004" }],
  ])("%s is an unknown price, never a variable one", (_name, pricing) => {
    // Stored as variable, it refused the model: one renamed field would have stopped them all.
    const good = { id: "c/d", pricing: { prompt: "0", completion: "0" } }
    expect(parseOpenRouterPrices({ data: [{ id: "a/b", pricing }, good] })).toEqual({
      rows: [{ modelId: "c/d", promptPerMtok: 0, completionPerMtok: 0 }],
      unreadable: ["a/b"],
    })
  })
})

describe("a price that is not one number", () => {
  const read = (pricing: object) =>
    parseOpenRouterPrices({ data: [{ id: "a/b", pricing }] })?.rows.map((row) => [
      row.promptPerMtok,
      row.completionPerMtok,
    ])

  test("a dearer price for a long prompt is the price, a cheaper one at night is not", () => {
    const base = { prompt: "0.0000003", completion: "0.0000019" }
    expect(
      read({ ...base, overrides: [{ min_prompt_tokens: 256000, prompt: "0.0000013" }] }),
    ).toEqual([[1.3, 1.9]])
    expect(
      read({ ...base, overrides: [{ utc_start: 1500, prompt: "0.0000001", completion: "0" }] }),
    ).toEqual([[0.3, 1.9]])
    // An override nobody can read costs that override, never the row.
    expect(read({ ...base, overrides: "soon" })).toEqual([[0.3, 1.9]])
    expect(read({ ...base, overrides: [null, { prompt: "0.0000013" }, 7] })).toEqual([[1.3, 1.9]])
  })

  test("a million overrides are a price like any other", () => {
    const overrides = Array.from({ length: 1_000_000 }, () => ({}))
    expect(read({ prompt: "0.0000003", completion: "0.0000019", overrides })).toEqual([[0.3, 1.9]])
  })

  test("a variable price stays one, whatever its overrides say", () => {
    expect(read({ prompt: "-1", completion: "-1", overrides: [{ prompt: "0.0000001" }] })).toEqual([
      [-1, -1],
    ])
    expect(read({ prompt: -1, completion: "0.000002" })).toEqual([[-1, -1]])
    expect(hasNoFixedPrice({ promptPerMtok: -1, completionPerMtok: -1 })).toBe(true)
    expect(hasNoFixedPrice({ promptPerMtok: 0, completionPerMtok: 0 })).toBe(false)
  })
})

describe("exceedsCeiling, the pure filter", () => {
  test("above either named half refuses; at the ceiling does not", () => {
    expect(exceedsCeiling({ promptPerMtok: 4, completionPerMtok: 20 }, CEILING)).toBe(true)
    expect(exceedsCeiling({ promptPerMtok: 0.5, completionPerMtok: 6 }, CEILING)).toBe(true)
    expect(exceedsCeiling({ promptPerMtok: 1, completionPerMtok: 5 }, CEILING)).toBe(false)
  })

  test("a variable price, or a half the ceiling does not name, never refuses", () => {
    expect(exceedsCeiling({ promptPerMtok: -1, completionPerMtok: -1 }, CEILING)).toBe(false)
    expect(exceedsCeiling({ promptPerMtok: 9, completionPerMtok: 1 }, { completion: 5 })).toBe(
      false,
    )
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

  test("that a model has no fixed price does not go stale", async () => {
    let now = new Date("2026-12-11T00:00:00Z")
    const auto = { modelId: "openrouter/auto", promptPerMtok: -1, completionPerMtok: -1 }
    const store = createOpenRouterPriceStore({
      load: async () => [{ ...auto, fetchedAt: new Date("2026-12-11T00:00:00Z") }],
      refreshIntervalMs: 30_000,
      maxAgeMs: 24 * HOUR,
      now: () => now,
    })
    await store.refresh()
    now = new Date(now.getTime() + 240 * HOUR)
    expect(store.priceOf("openrouter/auto")).toEqual({ promptPerMtok: -1, completionPerMtok: -1 })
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

describe("rows a release before the variable mark left in the table", () => {
  /** What a request is told from such a table, before the first refresh of this release replaces it. */
  async function judged(
    model: string,
    stored: readonly Omit<OpenRouterModelPriceRow, "fetchedAt">[],
  ) {
    const prices = createOpenRouterPriceStore({
      load: async () => stored.map((row) => ({ ...row, fetchedAt: new Date() })),
      refreshIntervalMs: 30_000,
      maxAgeMs: 24 * 3_600_000,
    })
    await prices.refresh()
    const rule = billingRuleFor({ priceCeiling: { keyIds: "all", ceiling: CEILING }, prices }, null)
    return rule?.({ provider: "openrouter", billing: "metered" }, model) ?? null
  }
  const NULLS = { promptPerMtok: null, completionPerMtok: null }

  test("an ordinary model stored with no price, or half of one, is served", async () => {
    // That release wrote NULL for a price it could not read and for a variable one alike.
    const ordinary = "deepseek/deepseek-v4.1-flash"
    expect(await judged(ordinary, [{ modelId: ordinary, ...NULLS }])).toBeNull()
    for (const half of [{ promptPerMtok: 0.1 }, { completionPerMtok: 0.4 }])
      expect(await judged(ordinary, [{ modelId: ordinary, ...NULLS, ...half }])).toBeNull()
  })

  test("OpenRouter's own pickers are refused by name, whatever the row says", async () => {
    for (const stored of [[], [{ modelId: "openrouter/auto", ...NULLS }]])
      expect(await judged("openrouter/auto", stored)).toContain("no fixed price")
  })

  test("another vendor's picker is refused once the row says so itself", async () => {
    const modelId = "nvidia/switchyard"
    expect(await judged(modelId, [{ modelId, ...NULLS }])).toBeNull()
    const marked = [{ modelId, promptPerMtok: -1, completionPerMtok: -1 }]
    expect(await judged(modelId, marked)).toContain("no fixed price")
  })
})
