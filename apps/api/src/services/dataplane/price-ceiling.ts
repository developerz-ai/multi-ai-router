import type { ProviderPriceCeiling } from "@multi-ai-router/core"
import type { VerifiedKey } from "./auth/verifier"

/**
 * OpenRouter's price ceiling, as the composition root builds it from `OPENROUTER_MAX_PRICE_*`. Held in
 * memory for the process: the key ids as a `Set`, so a request resolves its ceiling with one `has` and
 * no store.
 */
export interface PriceCeilingOptions {
  readonly keyIds: ReadonlySet<string> | "all"
  readonly ceiling: ProviderPriceCeiling
}

/** What decides whether a router key is under the ceiling. */
export type CeilingKey = Pick<VerifiedKey, "id" | "viaConnect">

/**
 * This request's ceiling, `undefined` for a key that has none: the configured one for a key it names,
 * for every key the console login handed out, whose id nobody could have named beforehand, and with
 * `"all"` for whoever asks. `null` is the router itself (a probe, the catalog sweep), which holds no
 * key: only `"all"` covers it.
 */
export function priceCeilingFor(
  options: PriceCeilingOptions | undefined,
  key: CeilingKey | null,
): ProviderPriceCeiling | undefined {
  if (options === undefined) return undefined
  const { keyIds, ceiling } = options
  if (keyIds === "all") return ceiling
  return key !== null && (key.viaConnect === true || keyIds.has(key.id)) ? ceiling : undefined
}

/** The words every refusal over the price opens with, whichever side found it. */
export function priceCeilingSentence(model: string, ceiling: ProviderPriceCeiling): string {
  return `${JSON.stringify(model)} exceeds this router key's OpenRouter price ceiling (${describePrice(ceiling)})`
}

/** `$1/M in, $5/M out`: USD per million tokens, the unit `max_price` is stated in. */
export function describePrice(price: {
  readonly prompt?: number | undefined
  readonly completion?: number | undefined
}): string {
  const parts = [
    price.prompt === undefined ? null : `$${price.prompt}/M in`,
    price.completion === undefined ? null : `$${price.completion}/M out`,
  ]
  return parts.filter((part) => part !== null).join(", ")
}
