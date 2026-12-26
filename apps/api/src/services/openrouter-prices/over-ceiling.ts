import type { ProviderPriceCeiling } from "@multi-ai-router/core"

/** One model's listed price, USD per million tokens, or {@link VARIABLE_PRICE} for both. */
export interface ModelPrice {
  readonly promptPerMtok: number
  readonly completionPerMtok: number
}

/**
 * OpenRouter's own mark for a price that depends on the request, kept as it is from the listing to the
 * stored row to memory. Not `null`: a stored NULL is also what a release before this mark wrote for a
 * price it could not read, and taken for a variable one it would refuse an ordinary model.
 */
export const VARIABLE_PRICE = -1

/**
 * Whether a listed price is above the ceiling on a half the ceiling names. A variable one is never
 * above anything ({@link hasNoFixedPrice} is the question to ask of one). Pure.
 */
export function exceedsCeiling(price: ModelPrice, ceiling: ProviderPriceCeiling): boolean {
  return (
    over(price.promptPerMtok, ceiling.prompt) || over(price.completionPerMtok, ceiling.completion)
  )
}

function over(price: number, limit: number | undefined): boolean {
  return limit !== undefined && price > limit
}

/**
 * Listed, but at no fixed price: OpenRouter picks another model for each request and bills that one's
 * (`openrouter/auto`, `nvidia/switchyard`: `"-1"`). Whether that is dear, nobody can say beforehand.
 */
export function hasNoFixedPrice(price: ModelPrice): boolean {
  return price.promptPerMtok === VARIABLE_PRICE || price.completionPerMtok === VARIABLE_PRICE
}
