import { describe, expect, test } from "bun:test"
import { ProviderId } from "@multi-ai-router/core"
import {
  estimateCost,
  listShippedRates,
  lookupRates,
  PRICE_TABLE_AS_OF,
  PRICED_OFFERINGS_WITHOUT_PUBLISHED_ID,
  type RateLookup,
} from "../../../src/services/cost"
import type { TokenCounts } from "../../../src/services/usage"

/**
 * Cost estimation is a pure function over a table shipped with the image, so these tests need no
 * clock, no store, and no mock — only numbers.
 *
 * The assertions that matter are the three about *not* knowing: an unpriced model, an unpriced
 * provider, and an attempt that never selected an account all report NULL. A zero there would read
 * as "this request was free", which is the one wrong answer a spend column can give.
 *
 * The second group is about **which** basis a priced attempt reports under, which is a fact about
 * the Account and not about the provider: the same z.ai key serves a metered API and a flat-fee
 * coding plan, and only the operator can say which was bought.
 */

function tokens(overrides: Partial<TokenCounts> = {}): TokenCounts {
  return { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...overrides }
}

describe("pricing a metered attempt", () => {
  test("input and output bill at the model's published per-Mtok rates", () => {
    // Sonnet 5 at $2 / $10: 1M in and 1M out is $12 exactly.
    const cost = estimateCost({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 }),
    })
    expect(cost).toEqual({ costEstimate: "12.000000", costBasis: "metered" })
  })

  /**
   * The gap this guards: lookup is the exact name, then the name with a date pin stripped, and
   * nothing else — there is no family fallback, so a model released after the table was last
   * edited prices as unknown and its spend silently reads NULL until a row names it.
   */
  test("a model with no row of its own is unknown — a sibling's price is never borrowed", () => {
    for (const model of ["claude-opus-5-7", "claude-sonnet-5-7", "claude-fable-5-3"]) {
      expect(lookupRates("anthropic-api", model)).toBeNull()
    }
  })

  /**
   * The failure this guards: a fast-mode variant priced by *multiplying* its base.
   *
   * Anthropic publishes fast mode as a request flag on the ordinary model id, at a rate the vendor
   * states outright — $8 / $40 for Opus 5.5 and $10 / $50 for Opus 5 and Opus 4.8. A table that
   * derived "fast" from the base rate would land on $8 / $40 for Opus 5.5 by luck (2x) and on
   * $10 / $50 for Opus 5 (2x), but there is no rule: Opus 4.7 has no fast mode at all, and Opus 5.5
   * is 2x while a naive 3x would say otherwise. So the check is that **no published id is priced as
   * a fast variant**, and that the published fast figures live in the registry rather than in a
   * row.
   */
  test("a fast-mode variant is priced by its own published figure, never by multiplying a base", () => {
    // There is no published fast-mode model id, so none may be priced at all — a row here would
    // be a rate for a name Anthropic does not serve.
    for (const model of [
      "claude-opus-5-5-fast",
      "claude-opus-5-fast",
      "claude-opus-4-8-fast",
      "claude-opus-4-7-fast",
    ]) {
      expect(lookupRates("anthropic-api", model), `${model} has no published id`).toBeNull()
      expect(
        estimateCost({
          provider: "anthropic-api",
          model,
          tokens: tokens({ tokensIn: 1_000_000 }),
        }),
      ).toEqual({ costEstimate: null, costBasis: "unknown" })
    }

    // The published fast figures are recorded, so the number is readable without a row that
    // invents an id.
    const fast = PRICED_OFFERINGS_WITHOUT_PUBLISHED_ID.filter((offering) =>
      offering.offering.includes("fast mode"),
    )
    expect(fast.length).toBeGreaterThan(0)
    for (const offering of fast) {
      expect(offering.publishedPrice.length, offering.offering).toBeGreaterThan(0)
      // A published price, not a multiplier of some base rate.
      expect(offering.publishedPrice).toContain("$")
    }
  })

  test("the current lineup is priced at its own published rates, not its predecessor's", () => {
    const counts = tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 })
    const priced = (model: string) =>
      estimateCost({ provider: "anthropic-api", model, tokens: counts }).costEstimate

    // Opus 5.5 is $4 / $20 — cheaper than Opus 5's $5 / $25, which a family default would have used.
    expect(priced("claude-opus-5-6")).toBe("24.000000")
    expect(priced("claude-opus-5-5")).toBe("24.000000")
    expect(priced("claude-opus-5")).toBe("30.000000")
    expect(priced("claude-sonnet-5-6")).toBe("12.000000")
    expect(priced("claude-sonnet-5-5")).toBe("12.000000")
    expect(priced("claude-fable-5-1")).toBe("60.000000")
    expect(priced("claude-fable-5-2")).toBe("48.000000")
  })

  test("Haiku 5.5 changes its whole card only above 100k total prompt tokens", () => {
    const price = (cached: number) =>
      estimateCost({
        provider: "anthropic-oauth",
        model: "claude-haiku-5-5",
        billing: "subscription",
        tokens: tokens({ tokensIn: 90_000, cacheReadTokens: cached, tokensOut: 1_000 }),
      })
    expect(price(10_000)).toMatchObject({ costEstimate: "0.009600", costBasis: "notional" })
    expect(price(10_001)).toMatchObject({ costEstimate: "0.048000", costBasis: "notional" })
  })

  test("Haiku 5.5 one-hour cache writes use the published card on both sides of 100k", () => {
    const price = (written: number) =>
      estimateCost({
        provider: "anthropic-api",
        model: "claude-haiku-5-5",
        tokens: tokens({ cacheWriteTokens: written, cacheWrite1hTokens: written }),
      }).costEstimate
    expect(price(100_000)).toBe("0.020000")
    expect(price(100_001)).toBe("0.100001")
  })

  test("a subscription values the current lineup too, rather than recording NULL", () => {
    for (const model of ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"]) {
      const cost = estimateCost({
        provider: "anthropic-oauth",
        model,
        tokens: tokens({ tokensIn: 1_000 }),
        billing: "subscription",
      })
      expect(cost.costBasis).toBe("notional")
      expect(cost.costEstimate).not.toBeNull()
    }
  })

  test("the cache-read multiple is the one the vendor footnotes per model, not one constant", () => {
    // 0.025x on Fable 5.1, 0.05x on Opus 5.5 and Sonnet 5.5 (pricing page footnote 2, read
    // 2026-11-24), the standard 0.1x everywhere else.
    expect(lookupRates("anthropic-api", "claude-fable-5-1")?.cacheReadPerMtok).toBe(0.25)
    expect(lookupRates("anthropic-api", "claude-fable-5")?.cacheReadPerMtok).toBe(1)
    expect(lookupRates("anthropic-api", "claude-opus-5-5")?.cacheReadPerMtok).toBe(0.2)
    expect(lookupRates("anthropic-api", "claude-sonnet-5-5")?.cacheReadPerMtok).toBe(0.1)
    expect(lookupRates("anthropic-api", "claude-sonnet-5")?.cacheReadPerMtok).toBe(0.2)
    // The 5-minute write multiple did not move: 1.25x on every row.
    expect(lookupRates("anthropic-api", "claude-fable-5-1")?.cacheWritePerMtok).toBe(12.5)
    expect(lookupRates("anthropic-api", "claude-opus-5-5")?.cacheWritePerMtok).toBe(5)
    expect(lookupRates("anthropic-api", "claude-sonnet-5-5")?.cacheWritePerMtok).toBe(2.5)
  })

  test("cache reads and cache writes are their own rates, not the input rate", () => {
    // A cache read at 0.1x and a cache write at 1.25x of Opus 4.8's $5 input rate.
    const cost = estimateCost({
      provider: "anthropic-api",
      model: "claude-opus-4-8",
      tokens: tokens({ cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }),
    })
    expect(cost.costEstimate).toBe("6.750000")
    const rates = lookupRates("anthropic-api", "claude-opus-4-8")
    expect(rates?.cacheReadPerMtok).toBe(0.5)
    expect(rates?.cacheWritePerMtok).toBe(6.25)
  })

  test("a priced model with no tokens cost nothing, and that is a measurement", () => {
    // Distinct from the unknown-model case below: the rate is known, and zero tokens times a known
    // rate is genuinely zero.
    expect(
      estimateCost({ provider: "anthropic-api", model: "claude-haiku-4-5", tokens: tokens() }),
    ).toEqual({ costEstimate: "0.000000", costBasis: "metered" })
  })

  test("a model a vendor publishes at zero is metered zero, not unknown", () => {
    // z.ai's Flash line is free on the international platform. That is a price, so it reports as
    // one — the single case where a zero in a spend column is the truth rather than a stand-in.
    expect(
      estimateCost({
        provider: "zai",
        model: "glm-4.7-flash",
        tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 }),
      }),
    ).toEqual({ costEstimate: "0.000000", costBasis: "metered" })
  })

  test("fractions land at the column's six-decimal scale", () => {
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-haiku-4-5",
        tokens: tokens({ tokensIn: 1 }),
      }).costEstimate,
    ).toBe("0.000001")
  })
})

describe("pricing the nine providers that used to report nothing", () => {
  // Every one of these was `unknown` for every request until this table shipped, which for a
  // deployment routing OpenAI traffic meant no cost visibility at all on its largest provider.
  const PRICED: ReadonlyArray<readonly [ProviderId, string]> = [
    ["openai-api", "gpt-5.6-sol"],
    ["openai-oauth", "gpt-5.6-sol"],
    ["gemini", "gemini-2.5-flash"],
    ["zai", "glm-4.7"],
    ["minimax", "minimax-m3"],
    ["groq", "qwen/qwen3.8-27b"],
    ["deepseek", "deepseek-v4-pro"],
    ["xai", "grok-4.5"],
    ["mistral", "mistral-large-latest"],
    ["together", "moonshotai/kimi-k3"],
    ["cerebras", "gpt-oss-120b"],
  ]

  for (const [provider, model] of PRICED) {
    test(`${provider} prices ${model} rather than reporting unknown`, () => {
      const cost = estimateCost({ provider, model, tokens: tokens({ tokensIn: 1_000_000 }) })

      expect(cost.costBasis).not.toBe("unknown")
      expect(cost.costEstimate).not.toBeNull()
      // A rate of zero for a model nobody publishes as free would be a table gap wearing a number.
      expect(Number(cost.costEstimate)).toBeGreaterThan(0)
    })
  }
})

describe("which basis a priced attempt reports under", () => {
  const counts = tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 })

  test("a subscription account is notional at the public API price, not metered", () => {
    const sub = estimateCost({
      provider: "anthropic-oauth",
      model: "claude-sonnet-5",
      tokens: counts,
      billing: "subscription",
    })
    const api = estimateCost({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      tokens: counts,
    })

    // Same number, different basis: a flat monthly fee has no per-request charge, so the figure is
    // an attribution. The two totals are reported separately and never summed.
    expect(sub.costEstimate).toBe(api.costEstimate)
    expect(sub.costBasis).toBe("notional")
    expect(api.costBasis).toBe("metered")
  })

  test("a coding-plan account on a metered provider is notional too", () => {
    // The decision this replaced a hardcoded provider set to make. z.ai, Kimi and MiniMax each sell
    // a flat-fee plan behind the same endpoint and key shape as their metered API; nothing on the
    // wire tells them apart, so the operator's answer on the Account is the only one there is.
    const plan = estimateCost({
      provider: "zai",
      model: "glm-4.7",
      tokens: counts,
      billing: "subscription",
    })
    const metered = estimateCost({ provider: "zai", model: "glm-4.7", tokens: counts })

    expect(plan.costEstimate).toBe(metered.costEstimate)
    expect(plan.costBasis).toBe("notional")
    expect(metered.costBasis).toBe("metered")
  })

  test("saying nothing prices as metered, which is what an unstated account row holds", () => {
    expect(estimateCost({ provider: "zai", model: "glm-4.7", tokens: counts }).costBasis).toBe(
      "metered",
    )
    expect(
      estimateCost({ provider: "zai", model: "glm-4.7", tokens: counts, billing: "metered" })
        .costBasis,
    ).toBe("metered")
  })

  test("the basis is the account's, never the provider's — the same provider answers both ways", () => {
    // The bug this closed: a two-element provider set decided this, so every account of a provider
    // shared one answer and a coding plan was indistinguishable from a metered key.
    const pairs = [
      ["zai", "glm-4.7"],
      ["minimax", "minimax-m3"],
      ["openai-api", "gpt-5.6-sol"],
    ] as const

    for (const [provider, model] of pairs) {
      const metered = estimateCost({ provider, model, tokens: counts, billing: "metered" })
      const sub = estimateCost({ provider, model, tokens: counts, billing: "subscription" })

      expect(metered.costBasis).toBe("metered")
      expect(sub.costBasis).toBe("notional")
      expect(sub.costEstimate).toBe(metered.costEstimate)
    }
  })

  test("a subscription on an unpriced model reports unknown, not a notional nothing", () => {
    // `notional` claims we valued the row. Without a rate there is nothing to value it at.
    expect(
      estimateCost({
        provider: "anthropic-oauth",
        model: "claude-not-a-model",
        tokens: tokens({ tokensIn: 5_000 }),
        billing: "subscription",
      }),
    ).toEqual({ costEstimate: null, costBasis: "unknown" })
  })
})

describe("a long-context tier replaces the standard card, it does not top it up", () => {
  // Every vendor publishing one of these bills the *whole* request at the higher rate once the
  // prompt crosses the line. Charging only the excess would understate a long request by about half.
  test("a prompt one token under the threshold bills at the standard rate", () => {
    // Standard card: $5/Mtok input (gpt-5.6-sol's published standard rate).
    expect(
      estimateCost({
        provider: "openai-api",
        model: "gpt-5.6-sol",
        tokens: tokens({ tokensIn: 271_999 }),
      }).costEstimate,
    ).toBe(((271_999 * 5) / 1_000_000).toFixed(6))
  })

  test("a prompt at the threshold bills the entire request at the long-context rate", () => {
    const long = estimateCost({
      provider: "openai-api",
      model: "gpt-5.6-sol",
      tokens: tokens({ tokensIn: 272_000 }),
    })
    // $10/Mtok across all 272k, not $5 on the first 272k plus $10 on nothing.
    expect(long.costEstimate).toBe((272_000 * (10 / 1_000_000)).toFixed(6))
  })

  test("the threshold is measured against the whole prompt, cached tokens included", () => {
    // What a long-context tier is measured against is how much context the request carried, not how
    // much of it happened to miss the cache.
    const split = estimateCost({
      provider: "openai-api",
      model: "gpt-5.6-sol",
      tokens: tokens({ tokensIn: 100_000, cacheReadTokens: 172_000 }),
    })
    // Long-context card: $10 input, $1 cached read.
    expect(split.costEstimate).toBe(((100_000 * 10 + 172_000 * 1) / 1_000_000).toFixed(6))
  })

  test("a model with no published tier is one price whatever the prompt", () => {
    const small = estimateCost({
      provider: "openai-api",
      model: "gpt-5.4-mini",
      tokens: tokens({ tokensIn: 1_000_000 }),
    })
    const huge = estimateCost({
      provider: "openai-api",
      model: "gpt-5.4-mini",
      tokens: tokens({ tokensIn: 2_000_000 }),
    })
    expect(Number(huge.costEstimate)).toBe(Number(small.costEstimate) * 2)
  })
})

describe("pricing the GPT-6 family (#181)", () => {
  test("gpt-6.1-sol on a Codex subscription reports notional with a real cost", () => {
    const cost = estimateCost({
      provider: "openai-oauth",
      model: "gpt-6.1-sol",
      tokens: tokens({
        tokensIn: 200_000,
        tokensOut: 50_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 0,
      }),
      billing: "subscription",
    })
    expect(cost).toEqual({ costEstimate: "0.905000", costBasis: "notional" })
  })

  test("gpt-6-luna: 200k in + 200k out prices 0.120000 USD on both openai-api (metered) and openai-oauth (notional)", () => {
    // Standard card: 0.10 input, 0.50 output. 200_000 * (0.10 + 0.50) / 1_000_000 = 0.120000.
    const counts = tokens({ tokensIn: 200_000, tokensOut: 200_000 })
    const metered = estimateCost({ provider: "openai-api", model: "gpt-6-luna", tokens: counts })
    const notional = estimateCost({
      provider: "openai-oauth",
      model: "gpt-6-luna",
      tokens: counts,
      billing: "subscription",
    })
    expect(metered.costEstimate).toBe("0.120000")
    expect(notional.costEstimate).toBe("0.120000")
    expect(metered.costBasis).toBe("metered")
    expect(notional.costBasis).toBe("notional")
  })

  test("gpt-6-luna: 1M in + 1M out prices 0.950000 USD (the long-context card)", () => {
    // Long card: 0.20 input, 0.75 output, for the whole request. 1_000_000 * (0.20 + 0.75) / 1_000_000
    // = 0.950000.
    const cost = estimateCost({
      provider: "openai-api",
      model: "gpt-6-luna",
      tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 }),
    })
    expect(cost.costEstimate).toBe("0.950000")
  })

  test("gpt-6-luna: 300k in and no output prices 0.060000 USD (long-context card, output-only token is zero)", () => {
    // 300_000 input at 0.20 USD/Mtok = 0.060000.
    const cost = estimateCost({
      provider: "openai-api",
      model: "gpt-6-luna",
      tokens: tokens({ tokensIn: 300_000, tokensOut: 0 }),
    })
    expect(cost.costEstimate).toBe("0.060000")
  })
})

describe("pricing glm-5.3-flash (z.ai vendor list, 2026-10-15)", () => {
  test("1M in + 1M out + 1M cached read prices 0.680000 USD on a metered zai account", () => {
    // Red before 2.28.0: the zai table had no row, so this priced null / unknown.
    // 0.15 input + 0.50 output + 0.03 cached read = 0.68 USD.
    const cost = estimateCost({
      provider: "zai",
      model: "glm-5.3-flash",
      tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000, cacheReadTokens: 1_000_000 }),
    })
    expect(cost).toEqual({ costEstimate: "0.680000", costBasis: "metered" })
  })

  test("a coding-plan account reports the same number as notional", () => {
    const cost = estimateCost({
      provider: "zai",
      model: "glm-5.3-flash",
      tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 }),
      billing: "subscription",
    })
    expect(cost).toEqual({ costEstimate: "0.650000", costBasis: "notional" })
  })
})

describe("what the table does not know", () => {
  test("an unpriced model is null and unknown, never zero", () => {
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-not-a-model",
        tokens: tokens({ tokensIn: 5_000 }),
      }),
    ).toEqual({ costEstimate: null, costBasis: "unknown" })
  })

  test("the four providers with no price to ship stay unknown by design", () => {
    // Not omissions. OpenRouter's price is whichever upstream it routed to, decided per request;
    // Ollama runs on the operator's own hardware; the two `*-compatible` hatches are the operator's
    // own contract with whatever they pointed at. A number here would be invented, not stale.
    for (const provider of [
      "openrouter",
      "ollama",
      "openai-compatible",
      "anthropic-compatible",
    ] as const) {
      expect(
        estimateCost({ provider, model: "gpt-5.6-sol", tokens: tokens({ tokensIn: 5_000 }) }),
      ).toEqual({ costEstimate: null, costBasis: "unknown" })
    }
  })

  test("an attempt that never selected an account has no provider to price against", () => {
    expect(
      estimateCost({
        provider: null,
        model: "claude-sonnet-5",
        tokens: tokens({ tokensIn: 5_000 }),
      }),
    ).toEqual({ costEstimate: null, costBasis: "unknown" })
  })

  test("an unpriced attempt is unknown whatever the account's billing says", () => {
    // Billing decides which of two priced bases is reported. It cannot conjure a price.
    for (const billing of ["metered", "subscription"] as const) {
      expect(
        estimateCost({
          provider: "ollama",
          model: "llama3",
          tokens: tokens({ tokensIn: 5_000 }),
          billing,
        }),
      ).toEqual({ costEstimate: null, costBasis: "unknown" })
    }
  })

  test("a count no column can hold reports unknown rather than failing the insert", () => {
    // `numeric(14, 6)` tops out under $100M. An upstream reporting a nonsense token count must not
    // take down the batch every other record is written in.
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-fable-5",
        tokens: tokens({ tokensOut: 1e15 }),
      }),
    ).toEqual({ costEstimate: null, costBasis: "unknown" })
  })
})

describe("listing the shipped table", () => {
  // The settings screen renders these rows beside the operator's overrides, which is only possible
  // because the table can be enumerated at all — it used to be probeable one key at a time.
  test("every standard row agrees with the single-model lookup", () => {
    const rows = listShippedRates().filter((row) => row.fromPromptTokens === undefined)

    expect(rows.length).toBeGreaterThan(0)
    for (const { provider, model, sourceId: _source, notionalOnly, ...rates } of rows) {
      const looked = lookupRates(
        provider,
        model,
        notionalOnly ? { billing: "subscription" } : undefined,
      )
      // The lookup returns the nested shape; a listed row is the flattened standard card.
      const { longContext: _tier, ...standard } = looked ?? {}
      expect(standard).toEqual(rates)
    }
  })

  test("a tiered model lists its tier as a second row under the same name", () => {
    const rows = listShippedRates().filter(
      (row) => row.provider === "openai-api" && row.model === "gpt-5.6-sol",
    )

    expect(rows.length).toBe(2)
    expect(rows[0]?.fromPromptTokens).toBeUndefined()
    expect(rows[1]?.fromPromptTokens).toBe(272_000)
    expect(lookupRates("openai-api", "gpt-5.6-sol")?.longContext?.fromPromptTokens).toBe(272_000)
  })

  test("both anthropic surfaces are listed, priced identically and separately", () => {
    const api = listShippedRates().filter((row) => row.provider === "anthropic-api")
    const oauth = listShippedRates().filter((row) => row.provider === "anthropic-oauth")

    // A subscription is valued at what the same tokens cost on the API, so it carries the same
    // rows — and an operator overriding one must be able to see it is not overriding the other.
    expect(oauth.length).toBe(api.length)
    expect(oauth.map((row) => row.model)).toEqual(api.map((row) => row.model))
  })

  test("every provider with a driver and a published price list is in the table", () => {
    const priced = new Set(listShippedRates().map((row) => row.provider))

    // The coverage claim, kept honest by naming the exceptions rather than counting rows: anything
    // not in this set must be one of the eight that deliberately ship none.
    const unpriced = ProviderId.options.filter((id) => !priced.has(id))
    expect(unpriced.sort()).toEqual([
      "anthropic-compatible",
      // Key vending: a non-LLM platform's key, never priced per token.
      "generic-key",
      "kilo",
      "nvidia",
      "ollama",
      "openai-compatible",
      "opencode-oauth",
      "openrouter",
    ])
  })

  test("the order is stable across calls and groups a provider's models together", () => {
    // A list read against an operator's own edits must not reshuffle between renders.
    const first = listShippedRates().map((row) => `${row.provider}/${row.model}`)
    const second = listShippedRates().map((row) => `${row.provider}/${row.model}`)
    expect(first).toEqual(second)

    // One contiguous run per provider, so a screen renders one heading each without re-sorting.
    const providers = listShippedRates().map((row) => row.provider)
    const runs = providers.filter((id, i) => id !== providers[i - 1]).length
    expect(runs).toBe(new Set(providers).size)
  })

  test("no shipped row carries a rate that could only be a placeholder", () => {
    for (const row of listShippedRates()) {
      for (const rate of [
        row.inputPerMtok,
        row.outputPerMtok,
        row.cacheReadPerMtok,
        row.cacheWritePerMtok,
      ]) {
        expect(Number.isFinite(rate)).toBe(true)
        expect(rate).toBeGreaterThanOrEqual(0)
        // Nothing published is per-Mtok in the thousands; a figure that high is a units mistake
        // (a per-token rate written as if it were per-million).
        expect(rate).toBeLessThan(1_000)
      }
      expect(row.outputPerMtok).toBeGreaterThanOrEqual(row.cacheReadPerMtok)
    }
  })
})

describe("dating the shipped table", () => {
  test("the table states the day it was checked, in a form a metric can parse", () => {
    // A price table with no date is a table nobody can judge: the numbers ship compiled into an
    // image and vendors reprice without asking. `router_price_table_asof_timestamp_seconds` is this
    // value, and an age past what a deployment tolerates is the alert.
    expect(PRICE_TABLE_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Number.isFinite(Date.parse(`${PRICE_TABLE_AS_OF}T00:00:00Z`))).toBe(true)
  })
})

describe("an injected price lookup", () => {
  // The operator's override book is one of these, and `estimateCost` must not be able to tell.
  const flat: RateLookup = () => ({
    inputPerMtok: 100,
    outputPerMtok: 200,
    cacheReadPerMtok: 0,
    cacheWritePerMtok: 0,
  })

  test("wins over the shipped table for a model the shipped table also prices", () => {
    const counts = tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 })
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-sonnet-5",
        tokens: counts,
        prices: flat,
      }),
    ).toEqual({ costEstimate: "300.000000", costBasis: "metered" })
    // The shipped table itself is untouched — an override layers over it, it does not replace it.
    expect(lookupRates("anthropic-api", "claude-sonnet-5")?.inputPerMtok).toBe(2)
  })

  test("prices a provider the shipped table has no list for at all", () => {
    // OpenRouter's price is decided per request by whichever upstream it chose, so only an operator
    // can say what one costs.
    expect(
      estimateCost({
        provider: "openrouter",
        model: "some/model",
        tokens: tokens({ tokensIn: 1_000_000 }),
        prices: flat,
      }),
    ).toEqual({ costEstimate: "100.000000", costBasis: "metered" })
  })

  test("is genuinely consulted: a lookup that knows nothing reports unknown", () => {
    // Proves the injection replaces the table rather than merging with it. If the shipped rate
    // leaked through here, an override that removed a price would silently keep charging.
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-sonnet-5",
        tokens: tokens({ tokensIn: 1 }),
        prices: () => null,
      }),
    ).toEqual({ costEstimate: null, costBasis: "unknown" })
  })

  test("an override with no tier is one price whatever the prompt", () => {
    // An override is deliberately flat: writing one for a tiered model is the operator saying
    // "this is the rate, whatever the prompt", and a shipped tier must not leak back through it.
    const huge = estimateCost({
      provider: "openai-api",
      model: "gpt-5.6-sol",
      tokens: tokens({ tokensIn: 1_000_000 }),
      prices: flat,
    })
    expect(huge.costEstimate).toBe("100.000000")
  })

  test("omitting it prices exactly as passing the shipped table does", () => {
    const counts = tokens({ tokensIn: 4_000, cacheReadTokens: 9_000 })
    for (const model of ["claude-opus-4-8", "claude-not-a-model"]) {
      expect(estimateCost({ provider: "anthropic-api", model, tokens: counts })).toEqual(
        estimateCost({ provider: "anthropic-api", model, tokens: counts, prices: lookupRates }),
      )
    }
  })
})

describe("model name matching", () => {
  test("a dated snapshot prices as its family", () => {
    const snapshot = estimateCost({
      provider: "anthropic-api",
      model: "claude-haiku-4-5-20251001",
      tokens: tokens({ tokensIn: 1_000_000 }),
    })
    expect(snapshot).toEqual({ costEstimate: "1.000000", costBasis: "metered" })
  })

  test("an openai-style dated snapshot prices as its family too", () => {
    // The two vendors that pin dates spell them differently: `-20251001` and `-2025-04-14`.
    expect(lookupRates("openai-api", "gpt-4.1-2025-04-14")?.inputPerMtok).toBe(2)
  })

  test("a snapshot the vendor prices apart from its family keeps its own rate", () => {
    // The exact name is tried before the date is stripped, so an explicit row always wins.
    expect(lookupRates("openai-api", "gpt-4o-2024-05-13")?.inputPerMtok).toBe(5)
    expect(lookupRates("openai-api", "gpt-4o")?.inputPerMtok).toBe(2.5)
  })

  test("casing and stray whitespace do not lose a price", () => {
    expect(lookupRates("anthropic-api", "  Claude-Sonnet-5 ")?.inputPerMtok).toBe(2)
  })
})

test("six-decimal rounding cannot overflow numeric(14,6)", () => {
  const justBelow = 100_000_000 - 2 ** -26
  expect(justBelow).toBeLessThan(100_000_000)
  expect(justBelow.toFixed(6)).toBe("100000000.000000")
  const price =
    (inputPerMtok: number): RateLookup =>
    () => ({
      inputPerMtok,
      outputPerMtok: 0,
      cacheReadPerMtok: 0,
      cacheWritePerMtok: 0,
    })
  const input = {
    provider: "openai-api" as const,
    model: "synthetic",
    tokens: tokens({ tokensIn: 1_000_000 }),
  }
  expect(estimateCost({ ...input, prices: price(justBelow) })).toEqual({
    costEstimate: null,
    costBasis: "unknown",
  })
  expect(estimateCost({ ...input, prices: price(99_999_999.999999) })).toEqual({
    costEstimate: "99999999.999999",
    costBasis: "metered",
  })
})

/**
 * 07.8: Anthropic bills a 1-hour cache write at 2x input and a 5-minute one at 1.25x; the usage
 * object states the split (`cache_creation.ephemeral_1h_input_tokens`, typed on `Usage` in
 * `@anthropic-ai/sdk`). Before this, every write was priced at 1.25x — 1 M 1-hour write tokens on a
 * $4/MTok model recorded $5.00 for an $8.00 charge.
 */
describe("1-hour cache writes", () => {
  const price = (overrides: Partial<TokenCounts>) =>
    estimateCost({ provider: "anthropic-api", model: "claude-opus-5-5", tokens: tokens(overrides) })

  test("are priced at twice the input rate", () => {
    expect(price({ cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 }).costEstimate).toBe(
      "8.000000",
    )
  })

  test("a mixed write prices each part at its own rate", () => {
    expect(price({ cacheWriteTokens: 2_000_000, cacheWrite1hTokens: 1_000_000 }).costEstimate).toBe(
      "13.000000",
    )
  })

  test("a write with no stated split keeps the 5-minute rate", () => {
    expect(price({ cacheWriteTokens: 1_000_000 }).costEstimate).toBe("5.000000")
  })

  test("a card without a 1-hour rate (an operator override) prices the split at the write rate", () => {
    const override: RateLookup = () => ({
      inputPerMtok: 4,
      outputPerMtok: 20,
      cacheReadPerMtok: 0.4,
      cacheWritePerMtok: 5,
    })
    expect(
      estimateCost({
        provider: "anthropic-api",
        model: "claude-opus-5-5",
        tokens: tokens({ cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 }),
        prices: override,
      }).costEstimate,
    ).toBe("5.000000")
  })
})
