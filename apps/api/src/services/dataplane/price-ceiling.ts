import type { ProviderPriceCeiling } from "@multi-ai-router/core"

/**
 * The per-router-key OpenRouter price ceiling, as the composition root builds it from
 * `OPENROUTER_MAX_PRICE_*`. Held in memory for the process: the key ids as a `Set`, so a request
 * resolves its ceiling with one `has` and no store.
 */
export interface PriceCeilingOptions {
  readonly keyIds: ReadonlySet<string>
  readonly ceiling: ProviderPriceCeiling
}

/** This request's ceiling: the configured one for a key it names, `undefined` for any other. */
export function priceCeilingFor(
  options: PriceCeilingOptions | undefined,
  apiKeyId: string,
): ProviderPriceCeiling | undefined {
  return options?.keyIds.has(apiKeyId) === true ? options.ceiling : undefined
}
