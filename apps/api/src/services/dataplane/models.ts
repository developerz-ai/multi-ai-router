import {
  type AccountBilling,
  type Dialect,
  isStandingBlock,
  type ModelReasoning,
  type ProviderId,
} from "@multi-ai-router/core"
import { listableModels, type ModelCatalogStore, mergeResolution } from "../models"
import {
  type AccountSnapshot,
  evaluateCandidate,
  resolveModel,
  resolveScope,
  type ScopeGroup,
  servesNamedModel,
} from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import type { HealthStore } from "./health"
import { type Cheapest, classOf, foldClass, spendOrdered } from "./model-billing"
import { type DialectPreference, dialectOffered, foldDialect } from "./model-dialect"
import { servingResolution } from "./model-resolution"
import { smallest } from "./model-sizes"
import type { OverCeiling } from "./price-ceiling"
import { buildSnapshot } from "./snapshot"
import type { RoutingCatalog } from "./types"

/**
 * The models reachable by the presenting key.
 *
 * "Reachable" means the same intersection everything else does — an out-of-scope Account is not
 * deprioritized here, it does not exist, including in this listing
 * (docs/idea/04-api-keys-and-access.md). Two keys pointed at the same router therefore see two
 * different catalogs, which is the whole point of scope.
 *
 * Names are **requested-side**: an Account that maps `sonnet` -> `glm-4.7` advertises `sonnet`,
 * because that is what a client sends. Its `supportedModels` are stated upstream-side, so which of
 * them survives as a requestable name is not this module's judgement to make — `advertisedModels`
 * (`services/routing/model.ts`) derives it from the same check selection runs, so a name listed
 * here is a name a request for it is actually served by. That is the whole contract of this
 * endpoint, and it is why the derivation lives next to the check rather than here.
 *
 * An Account that declares no model set supports everything — unknown is passthrough, not
 * exclusion — and therefore contributes no enumerable name beyond its alias keys. A deployment of
 * only such Accounts lists nothing rather than inventing a catalog it cannot stand behind — with
 * one exception. A **Claude subscription** has no HTTP listing and no discover button; the Agent
 * SDK's handshake is its only voice, and the warm model catalog holds what it said. So a
 * subscription also lists its catalog rows, aliases and their resolutions included, or the shipped
 * table until the sweep has reached it (`services/models/listable.ts` has the whole rule).
 *
 * An Account under a **standing** block (`disabled`, `exhausted`, `needs_reauth`) contributes
 * nothing either: listing a model no request can be served by sends the client to a 503 it could
 * have been spared. A `cooling_down` Account still contributes, deliberately — that block clears
 * on a clock, and a model that blinked out of the catalog for the length of a cooldown would look
 * to a client like the router had lost it.
 *
 * A key under an OpenRouter price ceiling is not listed what the ceiling refuses ({@link OverCeiling}):
 * a request for it is a `400` before anything is called, so that account does not offer it.
 */

export interface ReachableModel {
  readonly id: string
  /** The first in-scope provider offering it. Listings want an owner, not the whole set. */
  readonly owner: ProviderId
  /**
   * For an alias (`sonnet`), what it resolves to today. Where the accounts serving the name
   * disagree — one serves it under its own name, another aliases it — the word of the account
   * that would take a request now, as `GET /v1/models/:id` answers. Information only — the
   * request path still sends the client's own string (non-negotiable 4).
   */
  readonly resolvedModel: string | null
  /**
   * Context window in tokens, from the warm model catalog — the provider's own listing where it
   * states one, the shipped table where it does not. Null is **unknown**, never unlimited.
   */
  readonly contextTokens: number | null
  /** Largest completion in tokens, from the same place. Null is unknown. */
  readonly maxOutputTokens: number | null
  /** The upstream listing's word on thinking modes. Information only; absent when unstated. */
  readonly reasoning?: ModelReasoning
  /**
   * The cheapest way this key is served the model right now, in `BILLING_SPEND_ORDER`: the
   * cheapest class among the accounts that would take a request for it at this instant, else —
   * every one of them cooling — the cheapest among those listing it. A client ordering its own
   * fallbacks by cost reads this instead of guessing from the key (rendered as `billing_class`).
   */
  readonly billingClass: AccountBilling
  /**
   * Every class among the in-scope accounts that may serve the model — available now or cooling
   * down — in `BILLING_SPEND_ORDER`. `billingClass` alone hid a metered fallback behind a
   * subscription (claudes 0.5.0); this is what tells a user a request could be billed per token.
   */
  readonly billingClasses: readonly AccountBilling[]
  /**
   * The dialect to ask for the model in: the one whose request loses least on the way to the
   * accounts serving it (`model-dialect.ts`). Absent when no account's wire is known.
   */
  readonly preferredDialect?: Dialect
}

/** The warm model catalog, or nothing: a runtime built without one lists routing's view alone. */
export type ReachableModelsCatalog = Pick<ModelCatalogStore, "modelsOf" | "describe"> | undefined

export function reachableModels(
  catalog: RoutingCatalog,
  health: HealthStore,
  key: VerifiedKey,
  now: Date,
  models: ReachableModelsCatalog = undefined,
  overCeiling: OverCeiling | undefined = undefined,
): readonly ReachableModel[] {
  const snapshot = buildSnapshot(catalog, health, now)
  const { groups } = resolveScope(snapshot, {
    sessionKey: "",
    model: "",
    keyScope: key.scope,
  })

  const inScope = namedServers(groups)
  const every = new Map<string, Set<AccountBilling>>()
  // Live view, not the catalog's stored one: the health store is what knows an account went
  // `exhausted` thirty seconds ago, and the catalog only knows what the operator last saved.
  const live = new Map(snapshot.accounts.map((account) => [account.id, account]))
  const merged = new Map<string, Omit<ReachableModel, "id">>()
  const classes = new Map<string, Cheapest>()
  const dialects = new Map<string, DialectPreference | undefined>()
  // What each account says a name resolves to; a name any of them aliases is settled below.
  const words = new Map<string, Map<string, string | null>>()

  for (const account of catalog.accounts()) {
    if (!inScope.has(account.id)) continue
    const view = live.get(account.id) ?? account.snapshot
    if (isStandingBlock(view.status)) continue
    const offered = dialectOffered(account)
    for (const model of listableModels(account.snapshot, models?.modelsOf(account.id) ?? [])) {
      const { upstreamModel } = resolveModel(account.snapshot, model.id)
      if (overCeiling?.(account.driver.provider, upstreamModel) === true) continue
      const cheapest = foldClass(
        classes.get(model.id),
        account.billing,
        servesNow(view, model.id, now),
      )
      classes.set(model.id, cheapest)
      const seen = every.get(model.id) ?? new Set<AccountBilling>()
      every.set(model.id, seen.add(account.billing))
      const current = merged.get(model.id)
      const wire = foldDialect(dialects.get(model.id), offered)
      dialects.set(model.id, wire)
      // Sizes fold to the smallest known, as `/v1/catalog` does (`catalog-listing.ts` `fold`): a
      // request may land on any account serving the name, so only the minimum is safe to plan by
      // (13.15). A known number beats an unknown one.
      const reasoning = current?.reasoning ?? model.reasoning
      const said = words.get(model.id) ?? new Map<string, string | null>()
      words.set(model.id, said.set(account.id, model.resolvedModel))
      merged.set(model.id, {
        ...(reasoning === undefined ? {} : { reasoning }),
        owner: current?.owner ?? account.driver.provider,
        resolvedModel: mergeResolution(current?.resolvedModel ?? null, model.resolvedModel),
        contextTokens: smallest([current?.contextTokens, model.contextTokens]),
        maxOutputTokens: smallest([current?.maxOutputTokens, model.maxOutputTokens]),
        billingClass: classOf(cheapest),
        billingClasses: spendOrdered(seen),
        ...(wire === undefined ? {} : { preferredDialect: wire.dialect }),
      })
    }
  }

  for (const [id, row] of merged) {
    if (row.resolvedModel === null) continue
    const serving = servingResolution(snapshot, key, id, words, overCeiling)
    if (serving !== undefined) merged.set(id, { ...row, resolvedModel: serving })
  }

  return [...merged]
    .map(([id, row]) => ({ id, ...row }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * The accounts in scope that may serve a **named** model: a `cost-tier` pool without a free tail
 * keeps its free members for the `free` model name alone (`routing/free-tail.ts`), so listing their
 * models here would promise a 404. An overflow is the pool's own opt-in and always counts.
 */
export function namedServers(groups: readonly ScopeGroup[]): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const group of groups) {
    for (const member of group.members) {
      if (servesNamedModel(group, member.account)) ids.add(member.account.id)
    }
    if (group.overflow !== null) ids.add(group.overflow.account.id)
  }
  return ids
}

/** Would this account take a request for `model` at this instant — health, quota, holds. */
export function servesNow(account: AccountSnapshot, model: string, now: Date): boolean {
  const member = {
    account,
    poolId: null,
    weight: account.weight,
    priority: account.priority,
    order: 0,
  }
  return evaluateCandidate(member, model, now).ok
}
