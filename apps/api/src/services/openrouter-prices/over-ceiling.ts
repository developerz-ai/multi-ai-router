import type { ProviderPriceCeiling } from "@multi-ai-router/core"

/** One model's listed price, USD per million tokens; `null` is unknown. */
export interface ModelPrice {
  readonly promptPerMtok: number | null
  readonly completionPerMtok: number | null
}

/**
 * Whether a listed price is above the ceiling on a half the ceiling names. An unknown half is never
 * above anything: the pre-check refuses only on a price it knows, and leaves the rest to
 * `provider.max_price` on the wire. Pure.
 */
export function exceedsCeiling(price: ModelPrice, ceiling: ProviderPriceCeiling): boolean {
  return (
    over(price.promptPerMtok, ceiling.prompt) || over(price.completionPerMtok, ceiling.completion)
  )
}

function over(price: number | null, limit: number | undefined): boolean {
  return price !== null && limit !== undefined && price > limit
}
