import type { Env } from "../config/env"
import type { BillingRules } from "../services/dataplane/billing-rule"
import { createSubscriptionOnlyMatcher } from "../services/dataplane/subscription-only"

/**
 * Parsed env as the billing rule reads it; the warm price list joins it in `warm-state.ts`. Its own
 * module so the mapping is testable without a database, as `dispatch-options.ts` is.
 */
export function billingRulesFromEnv(env: Env): Omit<BillingRules, "prices"> {
  const { openRouterPriceCeiling: ceiling } = env
  return {
    // A `Set` built once: each request asks it one `has` for its key id.
    priceCeiling:
      ceiling === null
        ? undefined
        : {
            keyIds: ceiling.keyIds === "all" ? "all" : new Set(ceiling.keyIds),
            ceiling: ceiling.ceiling,
          },
    subscriptionOnly: createSubscriptionOnlyMatcher(env.subscriptionOnlyModels),
  }
}
