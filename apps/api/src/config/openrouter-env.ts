import type { ProviderPriceCeiling } from "@multi-ai-router/core"
import { EnvValidationError } from "./env-error"
import { accountIdList, atLeastOne, modelGlobList, routerKeys, usdPerMillionTokens } from "./fields"

/**
 * {@link modelGlobList} whose entries may start with `!`, which takes models back out. The characters
 * are listed, because what this lets through and no id contains is a rule that silently matches
 * nothing: a quote the file kept, a `;` for a `,`, or a `:variant`, `@version` or `~`, which are cut
 * off an id before it is held to a pattern (`dataplane/subscription-only.ts`). Refused with them: a `*`
 * that is not last, and a list of exceptions alone.
 */
const modelRuleList = modelGlobList
  .refine(
    (entries) => entries.every((entry) => /^!?[\w.+/-]+\*?$/.test(entry)),
    "must be comma-separated model ids of letters, digits and . _ - + / (no quotes, spaces, : or @), each exact or with one trailing *, a leading ! for an exception",
  )
  .refine(
    (entries) => entries.length === 0 || entries.some((entry) => !entry.startsWith("!")),
    "names only exceptions (!), so it would match nothing",
  )

/**
 * What the operator pays for by the token (docs/idea/03-providers.md): the models only a subscription
 * may serve, OpenRouter's `max_price` ceiling, how often its price list is read, and the price-sort
 * default for named accounts.
 */
export const OPENROUTER_ENV_FIELDS = {
  // Account ids whose OpenRouter requests get a price-sort `provider` preference at warm catalog
  // load when the account has no stored one. Unlike model ids, account ids take no globs: the
  // catalog matches them with exact `Set.has`, so a glob would silently enable nothing. Empty is off.
  OPENROUTER_PRICE_SORT_ACCOUNTS: accountIdList.optional(),
  // Models no account that bills by the token serves, whichever gateway it is
  // (`dataplane/subscription-only.ts`). Empty is no rule.
  SUBSCRIPTION_ONLY_MODELS: modelRuleList.optional(),
  // Router key ids (`api_keys.id`), or `*` for every key, under the operator's `provider.max_price`
  // ceiling on every OpenRouter egress, in USD per million tokens. Each half is optional; keys need at
  // least one, and a ceiling needs keys. A client may only tighten it.
  OPENROUTER_MAX_PRICE_KEYS: routerKeys.optional(),
  OPENROUTER_MAX_PRICE_PROMPT: usdPerMillionTokens.optional(),
  OPENROUTER_MAX_PRICE_COMPLETION: usdPerMillionTokens.optional(),
  // How often `openrouter_price_refresh` re-reads OpenRouter's public model prices; runs only with
  // a ceiling or `SUBSCRIPTION_ONLY_MODELS` configured.
  OPENROUTER_PRICE_REFRESH_HOURS: atLeastOne.optional(),
}

export interface OpenRouterPriceCeiling {
  /** Router key ids (`api_keys.id`), or every key. */
  readonly keyIds: readonly string[] | "all"
  readonly ceiling: ProviderPriceCeiling
}

const CEILING_VARIABLES = [
  "OPENROUTER_MAX_PRICE_KEYS",
  "OPENROUTER_MAX_PRICE_PROMPT",
  "OPENROUTER_MAX_PRICE_COMPLETION",
]

export function readOpenRouterEnv(raw: {
  readonly SUBSCRIPTION_ONLY_MODELS?: readonly string[]
  readonly OPENROUTER_MAX_PRICE_KEYS?: "all" | readonly string[]
  readonly OPENROUTER_MAX_PRICE_PROMPT?: number
  readonly OPENROUTER_MAX_PRICE_COMPLETION?: number
  readonly OPENROUTER_PRICE_REFRESH_HOURS?: number
}): {
  /** `null` when no router key is capped. */
  readonly openRouterPriceCeiling: OpenRouterPriceCeiling | null
  readonly openRouterPriceRefreshHours: number
  readonly subscriptionOnlyModels: readonly string[]
  /** Either rule reads the price list: it is also what says a model has no fixed price. */
  readonly readsOpenRouterPrices: boolean
} {
  const openRouterPriceCeiling = readPriceCeiling(raw)
  const subscriptionOnlyModels = raw.SUBSCRIPTION_ONLY_MODELS ?? []
  return {
    openRouterPriceCeiling,
    openRouterPriceRefreshHours: raw.OPENROUTER_PRICE_REFRESH_HOURS ?? 12,
    subscriptionOnlyModels,
    readsOpenRouterPrices: openRouterPriceCeiling !== null || subscriptionOnlyModels.length > 0,
  }
}

/**
 * The ceiling and the router keys it caps, or `null` with neither set. Half of it is refused at
 * boot: a ceiling with no key caps nothing while the operator believes the spend is bounded, and a
 * list with no ceiling names keys it does nothing to. "Every key" is said with `*`, never implied.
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
      "OPENROUTER_MAX_PRICE_KEYS: a price ceiling is set but no router key is named, so nothing would be capped; name key ids, or * for every key",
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
