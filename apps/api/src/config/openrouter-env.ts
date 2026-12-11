import type { ProviderPriceCeiling } from "@multi-ai-router/core"
import { EnvValidationError } from "./env-error"
import { accountIdList, atLeastOne, usdPerMillionTokens } from "./fields"

/**
 * OpenRouter's operator knobs (docs/idea/03-providers.md): the price-sort default for named
 * accounts, the per-router-key `max_price` ceiling, and how often the ceiling's price list is read.
 */
export const OPENROUTER_ENV_FIELDS = {
  // Account ids whose OpenRouter requests get a price-sort `provider` preference at warm catalog
  // load when the account has no stored one. Unlike model ids, account ids take no globs: the
  // catalog matches them with exact `Set.has`, so a glob would silently enable nothing. Empty is off.
  OPENROUTER_PRICE_SORT_ACCOUNTS: accountIdList.optional(),
  // Router key ids (`api_keys.id`) whose requests carry the operator's `provider.max_price` ceiling
  // on every OpenRouter egress, in USD per million tokens. Each half is optional; a list needs at
  // least one, and a ceiling needs a list. A client may only tighten it.
  OPENROUTER_MAX_PRICE_KEYS: accountIdList.optional(),
  OPENROUTER_MAX_PRICE_PROMPT: usdPerMillionTokens.optional(),
  OPENROUTER_MAX_PRICE_COMPLETION: usdPerMillionTokens.optional(),
  // How often `openrouter_price_refresh` re-reads OpenRouter's public model prices; runs only with
  // a ceiling configured.
  OPENROUTER_PRICE_REFRESH_HOURS: atLeastOne.optional(),
}

export interface OpenRouterPriceCeiling {
  /** Router key ids (`api_keys.id`). */
  readonly keyIds: readonly string[]
  readonly ceiling: ProviderPriceCeiling
}

const CEILING_VARIABLES = [
  "OPENROUTER_MAX_PRICE_KEYS",
  "OPENROUTER_MAX_PRICE_PROMPT",
  "OPENROUTER_MAX_PRICE_COMPLETION",
]

export function readOpenRouterEnv(raw: {
  readonly OPENROUTER_MAX_PRICE_KEYS?: readonly string[]
  readonly OPENROUTER_MAX_PRICE_PROMPT?: number
  readonly OPENROUTER_MAX_PRICE_COMPLETION?: number
  readonly OPENROUTER_PRICE_REFRESH_HOURS?: number
}): {
  /** `null` when no router key is capped. */
  readonly openRouterPriceCeiling: OpenRouterPriceCeiling | null
  readonly openRouterPriceRefreshHours: number
} {
  return {
    openRouterPriceCeiling: readPriceCeiling(raw),
    openRouterPriceRefreshHours: raw.OPENROUTER_PRICE_REFRESH_HOURS ?? 12,
  }
}

/**
 * The ceiling and the router keys it caps, or `null` with neither set. Half of it is refused at
 * boot: a ceiling with no key caps nothing while the operator believes the spend is bounded, and a
 * list with no ceiling names keys it does nothing to. There is no implicit "every key".
 */
function readPriceCeiling(
  raw: Parameters<typeof readOpenRouterEnv>[0],
): OpenRouterPriceCeiling | null {
  const keyIds = raw.OPENROUTER_MAX_PRICE_KEYS ?? []
  const prompt = raw.OPENROUTER_MAX_PRICE_PROMPT
  const completion = raw.OPENROUTER_MAX_PRICE_COMPLETION
  const priced = prompt !== undefined || completion !== undefined
  if (keyIds.length === 0 && !priced) return null
  if (keyIds.length === 0)
    throw new EnvValidationError(
      "OPENROUTER_MAX_PRICE_KEYS: a price ceiling is set but no router key is named, so nothing would be capped",
      CEILING_VARIABLES,
    )
  if (!priced)
    throw new EnvValidationError(
      "OPENROUTER_MAX_PRICE_PROMPT, OPENROUTER_MAX_PRICE_COMPLETION: router keys are named but no ceiling is set; set at least one",
      CEILING_VARIABLES,
    )
  return {
    keyIds,
    ceiling: {
      ...(prompt === undefined ? {} : { prompt }),
      ...(completion === undefined ? {} : { completion }),
    },
  }
}
