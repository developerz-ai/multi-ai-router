import {
  InvalidRequestError,
  type ProviderId,
  type ProviderPriceCeiling,
  type RouterError,
} from "@multi-ai-router/core"
import { exceedsCeiling, type ModelPrice } from "../openrouter-prices/over-ceiling"
import type { VerifiedKey } from "./auth/verifier"
import { describe, priceCeilingSentence } from "./chain-price-ceiling"

/**
 * The per-router-key OpenRouter price ceiling, as the composition root builds it from
 * `OPENROUTER_MAX_PRICE_*`. Held in memory for the process: the key ids as a `Set`, so a request
 * resolves its ceiling with one `has` and no store.
 */
export interface PriceCeilingOptions {
  readonly keyIds: ReadonlySet<string>
  readonly ceiling: ProviderPriceCeiling
}

/** What decides whether a router key is under the ceiling. */
export type CeilingKey = Pick<VerifiedKey, "id" | "viaConnect">

/**
 * This request's ceiling, `undefined` for a key that has none: the configured one for a key it names,
 * and for every key the console login handed out, whose id nobody could have named beforehand.
 */
export function priceCeilingFor(
  options: PriceCeilingOptions | undefined,
  key: CeilingKey,
): ProviderPriceCeiling | undefined {
  if (options === undefined) return undefined
  return key.viaConnect === true || options.keyIds.has(key.id) ? options.ceiling : undefined
}

/** What one request carries of its key's ceiling: the body's cap, and the pre-check where prices are known. */
export function requestCeiling(input: {
  readonly apiKeyId: string
  readonly viaConnect?: boolean | undefined
  readonly priceCeilings?: PriceCeilingOptions
  readonly openRouterPrices?: OpenRouterPriceList
}): {
  readonly priceCeiling?: ProviderPriceCeiling
  readonly overCeiling?: ReturnType<typeof overCeilingRefusal>
} {
  const { apiKeyId: id, viaConnect, priceCeilings, openRouterPrices } = input
  const priceCeiling = priceCeilingFor(priceCeilings, { id, viaConnect: viaConnect === true })
  if (priceCeiling === undefined) return {}
  if (openRouterPrices === undefined) return { priceCeiling }
  return { priceCeiling, overCeiling: overCeilingRefusal(priceCeiling, openRouterPrices) }
}

/** The warm list of OpenRouter's prices (`services/openrouter-prices/store.ts`). */
export interface OpenRouterPriceList {
  /** `null`: unlisted, never read, or read too long ago to trust. */
  priceOf(modelId: string): ModelPrice | null
}

/**
 * Whether this key's ceiling refuses an account's model, asked by the listings: a model a request
 * would be refused for is not one the key can reach. The pre-check's own answer, so the two agree.
 */
export type OverCeiling = (provider: ProviderId, upstreamModel: string) => boolean

/** Per router key; `undefined` for one that has no ceiling. */
export function overCeilingOf(
  options: PriceCeilingOptions | undefined,
  prices: OpenRouterPriceList | undefined,
): (key: CeilingKey) => OverCeiling | undefined {
  return (key) => {
    const ceiling = priceCeilingFor(options, key)
    if (ceiling === undefined || prices === undefined) return undefined
    return (provider, upstreamModel) => priceOver(ceiling, prices, provider, upstreamModel) !== null
  }
}

/** OpenRouter's listed price where it is above the ceiling; `null` for any other candidate. */
function priceOver(
  ceiling: ProviderPriceCeiling,
  prices: OpenRouterPriceList,
  provider: ProviderId,
  upstreamModel: string,
): ModelPrice | null {
  if (provider !== "openrouter") return null
  const price = prices.priceOf(upstreamModel)
  return price !== null && exceedsCeiling(price, ceiling) ? price : null
}

/**
 * The pre-check: an OpenRouter candidate whose model OpenRouter lists above this key's ceiling is
 * refused before it is called, with the same `400` the upstream's own max-price refusal becomes
 * (`chain-price-ceiling.ts`). Every other candidate — another vendor, a subscription serving the
 * same model — is untouched, so it is still tried. An unknown or stale price answers `null`: the
 * request goes upstream under `max_price`, which OpenRouter enforces. Memory only, per candidate.
 */
export function overCeilingRefusal(
  ceiling: ProviderPriceCeiling,
  prices: OpenRouterPriceList,
): (provider: ProviderId, upstreamModel: string) => RouterError | null {
  return (provider, upstreamModel) => {
    const price = priceOver(ceiling, prices, provider, upstreamModel)
    if (price === null) return null
    return new InvalidRequestError(
      `${priceCeilingSentence(upstreamModel, ceiling)}: OpenRouter lists it at ${describe({
        ...(price.promptPerMtok === null ? {} : { prompt: price.promptPerMtok }),
        ...(price.completionPerMtok === null ? {} : { completion: price.completionPerMtok }),
      })}`,
    )
  }
}
