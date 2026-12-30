import {
  type AccountBilling,
  DEFAULT_ACCOUNT_BILLING,
  type Dialect,
  isStandingBlock,
  type ModelContextSource,
  type ModelDescriptor,
  type ModelReasoning,
  type ProviderId,
} from "@multi-ai-router/core"
import { PROVIDER_REGISTRY } from "../../providers"
import type { ModelRates, RateLookup } from "../cost"
import { type ModelCatalogStore, shippedSubscriptionModels } from "../models"
import { advertisedModels, type BillingRule, resolveModel, resolveScope } from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import type { HealthStore } from "./health"
import { type Cheapest, classOf, foldClass, spendOrdered } from "./model-billing"
import { type DialectPreference, dialectOffered, foldDialect } from "./model-dialect"
import { servesNow } from "./models"
import { buildSnapshot } from "./snapshot"
import type { RoutingCatalog } from "./types"

/**
 * The **rich** catalog behind `GET /v1/catalog`: every model the presenting key can reach, with how
 * much fits in it, what it costs, and which providers serve it.
 *
 * A separate endpoint from `GET /v1/models`, deliberately. `/v1/models` is a wire contract — an
 * OpenAI or Anthropic client parses it with a generated SDK — so it carries only the size fields those
 * shapes already define (`max_input_tokens`/`max_tokens`, `context_length`/`max_completion_tokens`).
 * This is the router's *own* listing, so it can say things neither of those shapes has a place for.
 *
 * Scope is enforced by exactly one implementation. The model set comes from the same intersection
 * `reachableModels` uses — pool members ∩ key scope, standing blocks dropped — because a second
 * opinion about what a key can reach is a second place for it to be wrong, and this one would be
 * wrong in the direction of *publishing a catalog of models the presenting key cannot use*.
 */

/** One provider's answer for a model: what its in-scope accounts serving the name can take. */
export interface CatalogOffer {
  readonly provider: ProviderId
  readonly accounts: number
  readonly contextTokens: number | null
  readonly maxOutputTokens: number | null
  readonly contextSource: ModelContextSource | null
  readonly pricing: ModelRates | null
}

/** One model, as this router can describe it, unioned across every in-scope account serving it. */
export interface CatalogModel {
  /** Requested-side name: what a client sends. */
  readonly id: string
  /** Every in-scope provider that serves it, in the enum's order. */
  readonly providers: readonly ProviderId[]
  /** How many in-scope accounts serve it — the pooling depth behind this name. */
  readonly accounts: number
  /**
   * The smallest known size among the accounts behind the name, because the router may send a
   * request to any of them: a client sizing a prompt from this number fits every one. Unknown
   * (null) only when no account states one.
   */
  readonly contextTokens: number | null
  readonly maxOutputTokens: number | null
  /** Where {@link contextTokens} came from: the label of the account whose number it is. */
  readonly contextSource: ModelContextSource | null
  /**
   * US dollars per million tokens, or null where this image ships no price and no operator set one.
   * Null is **unknown**, never free — the same rule the usage reports follow.
   */
  readonly pricing: ModelRates | null
  /** Each in-scope provider's own answer, in the enum's order. Additive to the fields above. */
  readonly offers: readonly CatalogOffer[]
  /** The upstream listing's word on thinking modes. Absent when no serving account stated one. */
  readonly reasoning?: ModelReasoning
  /** As on `GET /v1/models` (`ReachableModel`), over the accounts of this row. */
  readonly billingClass: AccountBilling
  readonly billingClasses: readonly AccountBilling[]
  readonly preferredDialect?: Dialect
}

export interface CatalogListingDeps {
  readonly catalog: RoutingCatalog
  readonly health: HealthStore
  readonly models: Pick<ModelCatalogStore, "describe" | "modelsOf">
  /** The warm book, so an operator's price override shows up here as it does in a usage report. */
  readonly prices: RateLookup
  /** What no account may be billed for on the presenting key. Absent: no rule. */
  readonly billingRule?: BillingRule | undefined
}

export function catalogListing(
  deps: CatalogListingDeps,
  key: VerifiedKey,
  now: Date,
): readonly CatalogModel[] {
  const snapshot = buildSnapshot(deps.catalog, deps.health, now)
  const { diagnostics } = resolveScope(snapshot, { sessionKey: "", model: "", keyScope: key.scope })
  const inScope = new Set(diagnostics.inScopeAccountIds)
  // Live status, not the catalog's stored one: the health store is what knows an account went
  // `exhausted` thirty seconds ago. `cooling_down` accounts still contribute — that block clears on
  // a clock, and a model that blinked out of a catalog for the length of a cooldown would look to a
  // client like the router had lost it.
  const live = new Map(snapshot.accounts.map((account) => [account.id, account]))

  const merged = new Map<string, Mutable>()

  for (const account of deps.catalog.accounts()) {
    if (!inScope.has(account.id)) continue
    const view = live.get(account.id) ?? account.snapshot
    if (isStandingBlock(view.status)) continue
    const { provider } = account.driver
    const wire = dialectOffered(account)

    for (const name of requestableNames(deps, account.id, account.snapshot)) {
      const upstream = resolveModel(account.snapshot, name).upstreamModel
      if (deps.billingRule?.(account.snapshot, upstream) != null) continue
      const row = absorb(
        merged,
        name,
        provider,
        deps.models.describe(account.id, upstream),
        // With the account: an override may price one account only, as a usage record is priced.
        deps.prices(provider, upstream, { accountId: account.id }),
      )
      row.cheapest = foldClass(row.cheapest, account.billing, servesNow(view, name, now))
      row.classes.add(account.billing)
      row.wire = foldDialect(row.wire, wire)
    }
  }

  return [...merged.values()].map(finish).sort((left, right) => left.id.localeCompare(right.id))
}

/** The routing catalog's account view, narrowed to what this module reads. */
type CatalogAccount = ReturnType<RoutingCatalog["accounts"]>[number]

/**
 * Every name a client may **send** this account: what routing already advertises, plus what the
 * upstream's own listing turned up.
 *
 * The second half is the reason this file is not simply `reachableModels` with extra columns. An
 * account declaring no `supported_models` is a passthrough — it serves any name — so it advertises
 * only the alias keys an operator happened to write down, and a freshly connected z.ai account
 * advertises *nothing*. Its upstream, meanwhile, has told the hourly sweep exactly which models it
 * serves. Listing those is the difference between a catalog and an empty page.
 *
 * A discovered id is admitted only if `resolveModel` says a request for it would be served, which
 * is the same check selection runs. That matters in both directions: an account that *does* declare
 * a model set must not have retired ids resurface through the catalog, and one whose alias map
 * renames an id must not advertise a name that would be renamed to something unserved.
 *
 * A **Claude subscription** additionally contributes the shipped table, exactly as
 * `services/models/listable.ts` does for `GET /v1/models`. Its own discovery voice is the Agent
 * SDK's handshake, so a subscription whose warm rows do not spell a shipped name out — an
 * unreached sweep, or a handshake narrower than this image's table — would otherwise be published
 * by one endpoint and missing from the other, and an operator reading both would have no way to
 * tell which is true. One union, both listings.
 */
function requestableNames(
  deps: Pick<CatalogListingDeps, "models">,
  accountId: string,
  snapshot: CatalogAccount["snapshot"],
): readonly string[] {
  const names = new Set(advertisedModels(snapshot))
  const discovered =
    PROVIDER_REGISTRY[snapshot.provider].transport === "agent-sdk"
      ? [...deps.models.modelsOf(accountId), ...shippedSubscriptionModels()]
      : deps.models.modelsOf(accountId)
  for (const model of discovered) {
    if (resolveModel(snapshot, model.id).supported) names.add(model.id)
  }
  return [...names]
}

interface Sizes {
  accounts: number
  contextTokens: number | null
  maxOutputTokens: number | null
  contextSource: ModelContextSource | null
  pricing: ModelRates | null
}

interface Mutable extends Sizes {
  readonly id: string
  readonly offers: Map<ProviderId, Sizes>
  /** First known answer wins: a thinking mode is a property of the model, not a size. */
  reasoning?: ModelReasoning
  cheapest?: Cheapest
  readonly classes: Set<AccountBilling>
  wire?: DialectPreference | undefined
}

/**
 * Fold one account's answer into the merged row and into its provider's offer.
 *
 * **The smallest known size wins, and a known answer beats an unknown one.** Selection may place
 * the request on any account behind the name, so the size a client can rely on is the one every
 * account can take; first-answer-wins published the first account's number and a prompt sized from
 * it failed on a smaller sibling. An unknown size says nothing about the account, so it never
 * shrinks a known one.
 *
 * **The dearest known price wins**, for the same reason: two accounts may each have a price of their
 * own, and a client that holds a spending limit against the cheaper one spends past it on the other.
 */
function absorb(
  merged: Map<string, Mutable>,
  id: string,
  provider: ProviderId,
  described: ModelDescriptor | null,
  pricing: ModelRates | null,
): Mutable {
  const row: Mutable = merged.get(id) ?? {
    id,
    offers: new Map<ProviderId, Sizes>(),
    classes: new Set(),
    ...emptySizes(),
  }
  const offer = row.offers.get(provider) ?? emptySizes()
  for (const sizes of [row, offer]) fold(sizes, described, pricing)
  row.offers.set(provider, offer)
  if (row.reasoning === undefined && described?.reasoning !== undefined) {
    row.reasoning = described.reasoning
  }
  merged.set(id, row)
  return row
}

function emptySizes(): Sizes {
  return {
    accounts: 0,
    contextTokens: null,
    maxOutputTokens: null,
    contextSource: null,
    pricing: null,
  }
}

function fold(sizes: Sizes, described: ModelDescriptor | null, pricing: ModelRates | null): void {
  sizes.accounts += 1
  const context = described?.contextTokens ?? null
  if (context !== null && (sizes.contextTokens === null || context < sizes.contextTokens)) {
    sizes.contextTokens = context
    // The label travels with the number it describes. Taking it from a different account's row
    // would be the mixed-provenance row `services/models/entries.ts` refuses to build.
    sizes.contextSource = described?.contextSource ?? null
  }
  const output = described?.maxOutputTokens ?? null
  if (output !== null && (sizes.maxOutputTokens === null || output < sizes.maxOutputTokens))
    sizes.maxOutputTokens = output
  sizes.pricing = dearer(sizes.pricing, pricing)
}

/** One of the two cards whole, never a mix: a card no account charges is nobody's price. */
function dearer(left: ModelRates | null, right: ModelRates | null): ModelRates | null {
  if (left === null || right === null) return left ?? right
  const cost = (card: ModelRates) => card.inputPerMtok + card.outputPerMtok
  return cost(right) > cost(left) ? right : left
}

function finish(row: Mutable): CatalogModel {
  const offers = [...row.offers]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([provider, sizes]) => ({ provider, ...sizes }))
  return {
    id: row.id,
    providers: offers.map((offer) => offer.provider),
    accounts: row.accounts,
    contextTokens: row.contextTokens,
    maxOutputTokens: row.maxOutputTokens,
    contextSource: row.contextSource,
    pricing: row.pricing,
    offers,
    ...(row.reasoning === undefined ? {} : { reasoning: row.reasoning }),
    billingClass: row.cheapest === undefined ? DEFAULT_ACCOUNT_BILLING : classOf(row.cheapest),
    billingClasses: spendOrdered(row.classes),
    ...(row.wire === undefined ? {} : { preferredDialect: row.wire.dialect }),
  }
}
