import { describe, expect, test } from "bun:test"
import {
  estimateCost,
  listShippedRates,
  lookupRates,
  priceCeiling,
} from "../../../src/services/cost"
import { type ModelRates, rates, tiered } from "../../../src/services/cost/rates"

/** `priceCeiling`: the one price published for a name that accounts with different prices serve. */

const flat = rates(10, 1, { read: 1, write: 10 })
const other = rates(1, 20, { read: 0.5 })
const long = tiered(rates(2, 4, { read: 0.2 }), 200_000, rates(4, 6, { read: 0.4 }))
const longer = tiered(rates(1, 9, { read: 0.1 }), 500_000, rates(8, 9, { read: 0.8 }))
const withHour: ModelRates = { ...rates(3, 15, { read: 0.3, write: 3.75 }), cacheWrite1hPerMtok: 6 }

/** Its 1-hour rate is under its ordinary write rate: no vendor does it, and the fold must not assume so. */
const cheapHour: ModelRates = { ...rates(1, 5, { write: 10 }), cacheWrite1hPerMtok: 6 }

/** What a request costs at a price, through the same arithmetic a usage record goes through. */
function cost(
  price: ModelRates,
  promptTokens: number,
  direction: "in" | "out" | "read" | "write" | "write1h",
) {
  const tokens = {
    tokensIn: direction === "in" ? promptTokens : 0,
    tokensOut: direction === "out" ? 1_000_000 : 0,
    cacheReadTokens: direction === "read" ? promptTokens : direction === "out" ? promptTokens : 0,
    cacheWriteTokens: direction === "write" || direction === "write1h" ? promptTokens : 0,
    cacheWrite1hTokens: direction === "write1h" ? promptTokens : 0,
  }
  const { costEstimate } = estimateCost({
    provider: "openai-compatible",
    model: "m",
    tokens,
    billing: "metered",
    prices: () => price,
  })
  return Number(costEstimate)
}

describe("the ceiling of two prices", () => {
  const all = { flat, other, long, longer, withHour, cheapHour }
  const pairs = Object.entries(all).flatMap(([left, a]) =>
    Object.entries(all).map(([right, b]) => [left, right, a, b] as const),
  )

  test.each(pairs)("%s and %s: no request costs more than the ceiling", (_l, _r, a, b) => {
    const ceiling = priceCeiling(a, b)
    for (const prompt of [1_000, 199_999, 200_000, 499_999, 500_000, 1_000_000])
      for (const direction of ["in", "out", "read", "write", "write1h"] as const) {
        const charged = Math.max(cost(a, prompt, direction), cost(b, prompt, direction))
        expect(cost(ceiling, prompt, direction)).toBeGreaterThanOrEqual(charged)
      }
    expect(priceCeiling(b, a)).toEqual(ceiling)
  })

  test.each(Object.entries(all))("%s with itself is itself", (_label, price) => {
    expect(priceCeiling(price, price)).toEqual(price)
  })

  test("every shipped price with itself is itself: pooling two accounts of one plan changes nothing", () => {
    for (const { provider, model } of listShippedRates()) {
      const price = lookupRates(provider, model, { billing: "subscription" })
      if (price !== null) expect(priceCeiling(price, price)).toEqual(price)
    }
  })

  test("a 1-hour write rate on one side is held against the other's ordinary write rate", () => {
    expect(priceCeiling(withHour, flat).cacheWrite1hPerMtok).toBe(10)
    expect(priceCeiling(flat, other)).not.toHaveProperty("cacheWrite1hPerMtok")
  })
})
