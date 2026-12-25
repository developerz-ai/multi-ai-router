import type { AccountBilling, Dialect, ModelReasoning } from "@multi-ai-router/core"
import type { Context } from "hono"
import type { RouterKeyEnv } from "../../middleware/routerKeyAuth"
import type { RateCard } from "../../services/cost"
import type { CatalogModel, CatalogProvider, FreeModel } from "../../services/dataplane"
import { CONTEXT_TABLE_AS_OF, FREE_RANKING_AS_OF } from "../../services/models"
import type { KeyDayUsage } from "../../services/usage-read"

/**
 * `GET /v1/catalog` and `GET /v1/providers` — this router's **own** listings.
 *
 * Shaped after OpenRouter's models endpoint in what it answers, not byte-for-byte in how it spells
 * it, and the difference is deliberate rather than laziness. Copying that shape exactly would mean
 * publishing `pricing.prompt` as a per-*token* decimal string, a `top_provider` block naming an
 * upstream this router chooses per request, and `architecture` fields nothing here can verify —
 * a listing that looks like an aggregator's while being unable to stand behind half of it. So:
 * per-million-token numbers, the unit every price in this system already uses; a provider *list*
 * rather than a winner, because pooling is the product and the depth behind a name is the useful
 * fact; and no field this router cannot source.
 *
 * `null` means **unknown** in every numeric field here, never zero and never unlimited. A client
 * that read a missing context window as "no limit" would build a request its upstream rejects.
 *
 * Neither path is a passthrough surface, so neither has a dialect to answer in — unlike
 * `GET /v1/models`, which serves two ecosystems and picks its shape from the credential style. This
 * is one shape for one router.
 */

interface CatalogBody {
  readonly object: "catalog"
  readonly data: readonly CatalogEntry[]
  /**
   * When the shipped context table was last checked against its vendors. A window labelled
   * `shipped` is only as current as this date, and a listing that could not age visibly is one a
   * reader has no way to judge.
   */
  readonly context_table_as_of: string
}

interface CatalogEntry {
  readonly id: string
  readonly providers: readonly string[]
  /** In-scope accounts serving this model — the pooling depth behind the name. */
  readonly accounts: number
  readonly context_length: number | null
  readonly max_output_tokens: number | null
  /** `upstream` (the provider's own listing) or `shipped` (this image's table). Null with no size. */
  readonly context_source: string | null
  readonly pricing: PricingBody | null
  /**
   * The upstream listing's own `{supported, toggle?, effort?}`. Absent when unstated, so a reader
   * tells "this model does not think" (`supported: false`) from "nobody said".
   */
  readonly reasoning?: ModelReasoning
  /** These three mean what they mean on `GET /v1/models` (`models.ts`), over this row's accounts. */
  readonly billing_class: AccountBilling
  readonly billing_classes: readonly AccountBilling[]
  readonly preferred_dialect?: Dialect
  /**
   * Each in-scope provider's own answer, in provider order. The fields above are the smallest
   * known across every account behind the name — the size any of them can take — so a client
   * wanting the largest window reads which provider holds it here.
   */
  readonly offers: readonly OfferBody[]
}

interface OfferBody {
  readonly provider: string
  readonly accounts: number
  readonly context_length: number | null
  readonly max_output_tokens: number | null
  readonly context_source: string | null
  readonly pricing: PricingBody | null
}

/** US dollars per million tokens. The unit every price in this system is stated in. */
interface PricingBody extends CardBody {
  readonly currency: "USD"
  /**
   * The card that replaces this one, every token direction, once a request's total prompt
   * (input + cache read + cache write) reaches `from_prompt_tokens`. Absent: one price whatever the
   * prompt. The same rule the router prices its own usage records by (`services/cost/rates.ts`).
   */
  readonly long_context?: CardBody & { readonly from_prompt_tokens: number }
}

interface CardBody {
  readonly input_per_mtok: number
  readonly output_per_mtok: number
  readonly cache_read_per_mtok: number
  readonly cache_write_per_mtok: number
}

export function renderCatalog(c: Context<RouterKeyEnv>, models: readonly CatalogModel[]): Response {
  const body: CatalogBody = {
    object: "catalog",
    data: models.map(toEntry),
    context_table_as_of: CONTEXT_TABLE_AS_OF,
  }
  return c.json(body)
}

export function renderProviders(
  c: Context<RouterKeyEnv>,
  providers: readonly CatalogProvider[],
  usage: KeyDayUsage | null,
): Response {
  return c.json({
    object: "list",
    // The status counts sit flat beside `accounts` and `available`, additive: a reader written
    // before them keeps parsing, and one sizing capacity reads `active` instead of `accounts`.
    data: providers.map((provider) => ({
      id: provider.id,
      accounts: provider.accounts,
      available: provider.available,
      ...provider.statuses,
      // What the router holds out on a clock, for this key's scope only, and until when. The
      // instant is the router's own expectation (`reset_source` says whose word it is); the
      // account is re-checked against the upstream on `cooldown_recheck`'s clock before then.
      cooling: provider.cooling.map((entry) => ({
        cooldown_until: entry.until?.toISOString() ?? null,
        reason: entry.reason,
        window: entry.window ?? null,
        reset_source: entry.resetSource,
      })),
      billing: provider.billing,
      windows: provider.windows.map((entry) => ({
        window: entry.window,
        accounts: entry.accounts,
        used: entry.used,
        resets_at: entry.resetsAt?.toISOString() ?? null,
        // What a `spend_limit` is in dollars, over the accounts that state their cap; else null.
        limit_usd: entry.cap?.limitUsd ?? null,
        left_usd: entry.cap?.leftUsd ?? null,
      })),
      usage: usage === null ? null : toUsage(usage, provider.id),
    })),
  })
}

/** The presenting key's own numbers and nobody else's. A provider it did not use reads zero. */
function toUsage({ since, byProvider }: KeyDayUsage, provider: string) {
  const used = byProvider.get(provider) ?? { requests: 0, tokens: 0, costUsd: 0 }
  return {
    since: since.toISOString(),
    requests: used.requests,
    tokens: used.tokens,
    cost_usd: used.costUsd,
  }
}

/** Smartest first; `rank` restates the order for a reader that re-sorts. */
export function renderFreeModels(c: Context<RouterKeyEnv>, models: readonly FreeModel[]): Response {
  return c.json({
    object: "list",
    data: models.map((model, at) => ({
      id: model.id,
      rank: at + 1,
      intelligence_index: model.intelligenceIndex,
      ranked: model.ranked,
      providers: model.providers,
      context_length: model.contextTokens,
      max_output_tokens: model.maxOutputTokens,
    })),
    ranking_as_of: FREE_RANKING_AS_OF,
  })
}

function toEntry(model: CatalogModel): CatalogEntry {
  return {
    id: model.id,
    providers: model.providers,
    accounts: model.accounts,
    context_length: model.contextTokens,
    max_output_tokens: model.maxOutputTokens,
    context_source: model.contextSource,
    pricing: toPricing(model.pricing),
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
    billing_class: model.billingClass,
    billing_classes: model.billingClasses,
    ...(model.preferredDialect === undefined ? {} : { preferred_dialect: model.preferredDialect }),
    offers: model.offers.map((offer) => ({
      provider: offer.provider,
      accounts: offer.accounts,
      context_length: offer.contextTokens,
      max_output_tokens: offer.maxOutputTokens,
      context_source: offer.contextSource,
      pricing: toPricing(offer.pricing),
    })),
  }
}

function toPricing(pricing: CatalogModel["pricing"]): PricingBody | null {
  if (pricing === null) return null
  const long = pricing.longContext
  return {
    currency: "USD",
    ...toCard(pricing),
    ...(long === undefined
      ? {}
      : { long_context: { from_prompt_tokens: long.fromPromptTokens, ...toCard(long) } }),
  }
}

function toCard(card: RateCard): CardBody {
  return {
    input_per_mtok: card.inputPerMtok,
    output_per_mtok: card.outputPerMtok,
    cache_read_per_mtok: card.cacheReadPerMtok,
    cache_write_per_mtok: card.cacheWritePerMtok,
  }
}
