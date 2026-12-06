import { describe, expect, test } from "bun:test"
import { estimateCost } from "../../../src/services/cost"
import type { TokenCounts } from "../../../src/services/usage"

/**
 * An Account billed `free` costs nothing per token, and that is a measurement, not an absence of
 * one: its attempts book `$0` as real (metered) spend rather than `unknown`, so a reader summing
 * spend or ranking by price never drops a free provider as `price_unknown` (developerz.ai plan 101,
 * 25-auto-model-routing G7).
 */

function tokens(overrides: Partial<TokenCounts> = {}): TokenCounts {
  return { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...overrides }
}

describe("pricing an attempt on a free account", () => {
  test("a model no table prices books a measured $0, not unknown", () => {
    const cost = estimateCost({
      provider: "kilo",
      model: "nvidia/nemotron-3.5-super-vl:free",
      tokens: tokens({ tokensIn: 5_000, tokensOut: 1_000 }),
      billing: "free",
    })
    expect(cost).toEqual({ costEstimate: "0.000000", costBasis: "metered" })
  })

  test("a shipped rate for the model does not bill a free account", () => {
    const cost = estimateCost({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      tokens: tokens({ tokensIn: 1_000_000, tokensOut: 1_000_000 }),
      billing: "free",
    })
    expect(cost).toEqual({ costEstimate: "0.000000", costBasis: "metered" })
  })

  test("a figure the upstream reported does not bill a free account either", () => {
    const cost = estimateCost({
      provider: "ollama",
      model: "qwen3:32b",
      tokens: tokens({ tokensIn: 10 }),
      billing: "free",
      reportedCost: 0.42,
    })
    expect(cost).toEqual({ costEstimate: "0.000000", costBasis: "metered" })
  })

  test("an attempt that never reached an account is still unknown", () => {
    const cost = estimateCost({ provider: null, model: "x", tokens: tokens(), billing: "free" })
    expect(cost).toEqual({ costEstimate: null, costBasis: "unknown" })
  })
})
