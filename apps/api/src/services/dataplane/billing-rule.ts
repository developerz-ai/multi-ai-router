import type { ProviderPriceCeiling } from "@multi-ai-router/core"
import { exceedsCeiling, hasNoFixedPrice, type ModelPrice } from "../openrouter-prices/over-ceiling"
import { type BilledAccount, type BillingRule, routingVariantBase } from "../routing"
import type { ModelMatcher } from "../routing/model-globs"
import { NAMES_MAX, type NamedModels, namedModels, TOOLS_MAX_BYTES } from "./body/named-models"
import { MODEL_NAME_MAX_BYTES } from "./body/scanner-types"
import {
  type CeilingKey,
  describePrice,
  type PriceCeilingOptions,
  priceCeilingFor,
  priceCeilingSentence,
} from "./price-ceiling"

/**
 * **What this installation refuses to pay for by the token**, as one rule: asked while an account is
 * chosen (`routing/filter.ts`), so the account is passed over and the next one serves, and by every
 * listing and every request of the router's own, so none offers or asks for what a client is refused.
 *
 * - `SUBSCRIPTION_ONLY_MODELS`: no account that bills by the token serves these, OpenRouter or any
 *   other gateway.
 * - `OPENROUTER_MAX_PRICE_*`: no OpenRouter account serves a model listed above the ceiling, nor one
 *   with no fixed price.
 *
 * It judges the **upstream** id, after the account's alias map, and whatever other model the body
 * makes OpenRouter run (`body/named-models.ts`). Memory only, per candidate (non-negotiable 8), and the
 * names are the client's: one too long to be a model, or more than are read, keeps the accounts that
 * bill by the token out instead of being judged. Not a client error, because a subscription, which
 * ignores those fields, still serves the request.
 *
 * **An unknown price is let through**: an unlisted model is most often a new cheap one, and
 * `provider.max_price` on the wire has OpenRouter refuse a dear one by its live price
 * (`chain-price-ceiling.ts`). So a price list that never loaded neither stops the cheap models nor
 * opens the dear ones. Where nothing goes over the wire to be refused, an unknown price can wait:
 * `unknownPrice: "refuse"`, for the writers of an account's model list.
 */
export interface BillingRules {
  readonly priceCeiling?: PriceCeilingOptions | undefined
  /** `SUBSCRIPTION_ONLY_MODELS` (`subscription-only.ts`). */
  readonly subscriptionOnly?: ModelMatcher | undefined
  readonly prices?: OpenRouterPriceList | undefined
}

/** The warm list of OpenRouter's prices (`services/openrouter-prices/store.ts`). */
export interface OpenRouterPriceList {
  /** `null`: unlisted, never read, or read too long ago to trust. */
  priceOf(modelId: string): ModelPrice | null
}

export interface BillingQuestion {
  /** The request's body, read once and only for an account that may bill (`body/named-models.ts`). */
  readonly body?: Uint8Array
  readonly unknownPrice?: "refuse"
}

/** The rule for one router key, or for the router itself (`null`); undefined where none applies. */
export function billingRuleFor(
  rules: BillingRules | undefined,
  key: CeilingKey | null,
  { body, unknownPrice }: BillingQuestion = {},
): BillingRule | undefined {
  const ceiling = priceCeilingFor(rules?.priceCeiling, key)
  const subscriptionOnly = rules?.subscriptionOnly
  if (ceiling === undefined && subscriptionOnly === undefined) return undefined

  /** At any gateway. Its length first: `GET /v1/models/:id` names one no body limit has seen. */
  const byVendor = (model: string): string | null => {
    if (Buffer.byteLength(model) > MODEL_NAME_MAX_BYTES)
      return `a model name longer than ${MODEL_NAME_MAX_BYTES} bytes is no model an account may be billed for by the token`
    return subscriptionOnly?.(model) === true
      ? `${JSON.stringify(model)} is never billed by the token here (SUBSCRIPTION_ONLY_MODELS): only a subscription account may serve it, so connect or reconnect one, or name another model`
      : null
  }
  /** At OpenRouter, for a name {@link byVendor} let through. */
  const byPrice = (account: BilledAccount, model: string): string | null => {
    const price = rules?.prices?.priceOf(listedId(account, model)) ?? null
    return openRouterRefusal(model, price, ceiling, unknownPrice)
  }

  // The names beside the model are the request's, not the account's: read and judged once, however
  // many accounts are asked about.
  let named: NamedModels | undefined
  let namedByVendor: string | null | undefined
  let namedByPrice: string | null | undefined
  return (account, upstreamModel) => {
    if (!billsByTheToken(account)) return null
    const atOpenRouter = account.provider === "openrouter"
    const own = byVendor(upstreamModel) ?? (atOpenRouter ? byPrice(account, upstreamModel) : null)
    if (own !== null || body === undefined) return own

    named ??= namedModels(body)
    const { names, unnamed } = named
    if (names === null)
      return `the models the request names beside its own were not read (more than ${NAMES_MAX}, or an OpenRouter tool in over ${TOOLS_MAX_BYTES / 1024} KiB of tools), so it is not billed by the token: name fewer, or send fewer tools`
    if (namedByVendor === undefined) namedByVendor = firstRefusal(names, byVendor)
    if (namedByVendor !== null || !atOpenRouter) return namedByVendor
    if (unnamed !== null)
      return `the request lets OpenRouter run a model nobody named (${unnamed}), at a price nothing bounds: leave it out`
    // Every OpenRouter account has the driver's routing variants, so one account's answer is all of theirs.
    if (namedByPrice === undefined)
      namedByPrice = firstRefusal(names, (model) => byPrice(account, model))
    return namedByPrice
  }
}

function firstRefusal(
  names: readonly string[],
  judge: (model: string) => string | null,
): string | null {
  for (const name of names) {
    const refusal = judge(name)
    if (refusal !== null) return refusal
  }
  return null
}

/** An OpenRouter account bills by the token whatever its row says: OpenRouter sells no plan. */
function billsByTheToken({ provider, billing }: BilledAccount): boolean {
  return provider === "openrouter" || billing === undefined || billing === "metered"
}

/**
 * A name that is no model: OpenRouter picks one per request. The listing says so with a price of `-1`;
 * these are also known without it, because the ceiling does not hold for all of them
 * (`openrouter/fusion` runs its panel without the request's `provider`). `openrouter/free` picks among
 * free models. Provenance: openrouter.ai/docs/guides `routing/routers`, `features/plugins/fusion` and
 * `features/presets`, read 2026-12-26. Blast radius: these names, on an account under a rule.
 */
const PICKS_A_MODEL = /^openrouter\/(?!free(?::|$))|@preset\//i

function openRouterRefusal(
  model: string,
  price: ModelPrice | null,
  ceiling: ProviderPriceCeiling | undefined,
  unknownPrice: BillingQuestion["unknownPrice"],
): string | null {
  const id = JSON.stringify(model)
  if (price === null ? PICKS_A_MODEL.test(model) : hasNoFixedPrice(price))
    return `${id} has no fixed price: OpenRouter picks another model for each request, so nothing bounds the bill; name the model itself`
  if (ceiling === undefined) return null
  if (price === null) return unknownPrice === "refuse" ? `${id} has no known price yet` : null
  if (!exceedsCeiling(price, ceiling)) return null
  const listed = describePrice({ prompt: price.promptPerMtok, completion: price.completionPerMtok })
  return `${priceCeilingSentence(model, ceiling)}: OpenRouter lists it at ${listed}; ${PRICE_WAY_OUT}`
}

export const PRICE_WAY_OUT =
  "a subscription account may still serve it, or name a model within the ceiling"

/**
 * The id OpenRouter lists the model under: a routing variant is never an entry of its own, and an id
 * is answered in any case. The catalog variants (`:free`, `:batch`) are entries with their own price.
 */
function listedId(account: BilledAccount, model: string): string {
  let id = model.toLowerCase()
  for (;;) {
    const base = routingVariantBase(account, id)
    if (base === null) return id
    id = base
  }
}
