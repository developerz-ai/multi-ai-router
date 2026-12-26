import type { ProviderPriceCeiling } from "@multi-ai-router/core"

/** One model's listed price, USD per million tokens; `null` is a variable one. */
export interface ModelPrice {
  readonly promptPerMtok: number | null
  readonly completionPerMtok: number | null
}

/**
 * Whether a listed price is above the ceiling on a half the ceiling names. A variable one is never
 * above anything ({@link hasNoFixedPrice} is the question to ask of one). Pure.
 */
export function exceedsCeiling(price: ModelPrice, ceiling: ProviderPriceCeiling): boolean {
  return (
    over(price.promptPerMtok, ceiling.prompt) || over(price.completionPerMtok, ceiling.completion)
  )
}

function over(price: number | null, limit: number | undefined): boolean {
  return price !== null && limit !== undefined && price > limit
}

/**
 * Listed, but at no fixed price: OpenRouter picks another model for each request and bills that one's
 * (`openrouter/auto`, `nvidia/switchyard`: `"-1"`). Whether that is dear, nobody can say beforehand.
 */
export function hasNoFixedPrice(price: ModelPrice): boolean {
  return price.promptPerMtok === null || price.completionPerMtok === null
}
