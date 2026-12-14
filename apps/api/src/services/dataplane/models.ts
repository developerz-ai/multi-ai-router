import {
  type AccountBilling,
  BILLING_SPEND_ORDER,
  DEFAULT_ACCOUNT_BILLING,
  isStandingBlock,
  ModelNotFoundError,
  type ModelReasoning,
  type ProviderId,
} from "@multi-ai-router/core"
import { listableModels, type ModelCatalogStore, mergeResolution } from "../models"
import {
  type AccountSnapshot,
  type Candidate,
  evaluateCandidate,
  resolveScope,
  type ScopeGroup,
  selectAccounts,
  servesNamedModel,
} from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import type { HealthStore } from "./health"
import { buildSnapshot } from "./snapshot"
import { accountLookup, type RoutingCatalog } from "./types"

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
 */

export interface ReachableModel {
  readonly id: string
  /** The first in-scope provider offering it. Listings want an owner, not the whole set. */
  readonly owner: ProviderId
  /**
   * For an alias (`sonnet`), what it resolves to today under the first account that says so.
   * Information only — the request path still sends the client's own string (non-negotiable 4).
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
}

/** The warm model catalog, or nothing: a runtime built without one lists routing's view alone. */
export type ReachableModelsCatalog = Pick<ModelCatalogStore, "modelsOf" | "describe"> | undefined

export function reachableModels(
  catalog: RoutingCatalog,
  health: HealthStore,
  key: VerifiedKey,
  now: Date,
  models: ReachableModelsCatalog = undefined,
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

  for (const account of catalog.accounts()) {
    if (!inScope.has(account.id)) continue
    const view = live.get(account.id) ?? account.snapshot
    if (isStandingBlock(view.status)) continue
    for (const model of listableModels(account.snapshot, models?.modelsOf(account.id) ?? [])) {
      const cheapest = foldClass(
        classes.get(model.id),
        account.billing,
        servesNow(view, model.id, now),
      )
      classes.set(model.id, cheapest)
      const seen = every.get(model.id) ?? new Set<AccountBilling>()
      every.set(model.id, seen.add(account.billing))
      const current = merged.get(model.id)
      // Sizes fold to the smallest known, as `/v1/catalog` does (`catalog-listing.ts` `fold`): a
      // request may land on any account serving the name, so only the minimum is safe to plan by
      // (13.15). A known number beats an unknown one.
      const reasoning = current?.reasoning ?? model.reasoning
      merged.set(model.id, {
        ...(reasoning === undefined ? {} : { reasoning }),
        owner: current?.owner ?? account.driver.provider,
        resolvedModel: mergeResolution(current?.resolvedModel ?? null, model.resolvedModel),
        contextTokens: smallest(current?.contextTokens, model.contextTokens),
        maxOutputTokens: smallest(current?.maxOutputTokens, model.maxOutputTokens),
        billingClass: classOf(cheapest),
        billingClasses: spendOrdered(seen),
      })
    }
  }

  return [...merged]
    .map(([id, row]) => ({ id, ...row }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * `GET /v1/models/:id` — the single-model probe the listing above exists to answer without
 * enumerating everything. "Reachable" is decided the same way an actual request would be routed,
 * not by re-deriving the list and checking membership: {@link selectAccounts} already runs scope
 * intersection, filtering, and the model match (including passthrough accounts, which advertise
 * no enumerable name yet legitimately serve any id) — reusing it means this answers "would a real
 * request for this id find an account" rather than a narrower "is it in the display catalog".
 *
 * A miss throws {@link ModelNotFoundError} (`404`) carrying the same scope-aware reason
 * `services/routing/no-candidates.ts` would have put on a failed inference attempt, so an
 * operator debugging "why can't my key reach model X" gets one explanation either way.
 */
export function reachableModel(
  catalog: RoutingCatalog,
  health: HealthStore,
  key: VerifiedKey,
  id: string,
  now: Date,
  models: ReachableModelsCatalog = undefined,
): ReachableModel {
  const snapshot = buildSnapshot(catalog, health, now)
  const selection = selectAccounts(snapshot, { sessionKey: "", model: id, keyScope: key.scope })

  if (!selection.ok) {
    throw new ModelNotFoundError(`model "${id}" is not reachable: ${selection.error.message}`, {
      cause: selection.error,
    })
  }

  // `SelectionSuccess.candidates` is documented never-empty; the check only satisfies
  // `noUncheckedIndexedAccess` rather than covering a real code path.
  const head = selection.candidates[0]
  if (head === undefined) {
    throw new ModelNotFoundError(`model "${id}" is not reachable: no eligible account`)
  }
  // What the id resolves to under the account that would serve it, if that account's catalog knows
  // — a subscription's `sonnet` — or under its own alias map. Null for a concrete id.
  const account = head.account
  const listed = listableModels(account, models?.modelsOf(account.id) ?? []).find(
    (model) => model.id === id,
  )
  // A passthrough account serves ids it never advertised; its upstream's listing may still have
  // sized the one asked for.
  const described =
    listed === undefined ? models?.describe(account.id, head.upstreamModel) : undefined
  const reasoning = listed?.reasoning ?? described?.reasoning
  return {
    ...(reasoning === undefined ? {} : { reasoning }),
    id,
    owner: account.provider,
    resolvedModel: listed?.resolvedModel ?? null,
    contextTokens: listed?.contextTokens ?? described?.contextTokens ?? null,
    maxOutputTokens: listed?.maxOutputTokens ?? described?.maxOutputTokens ?? null,
    // The candidates are exactly the accounts that would take this request now.
    billingClass: cheapestOf(selection.candidates.map(billingIn(catalog))),
    // The candidates plus every listing account that is only cooling: it will take one again.
    billingClasses: spendOrdered(
      new Set([
        ...selection.candidates.map(billingIn(catalog)),
        ...listingClasses(catalog, snapshot, key, id, models),
      ]),
    ),
  }
}

/**
 * The billing of each in-scope account that lists `id` and is not under a standing block — the
 * same accounts {@link reachableModels} folds for that id, cooling ones included.
 */
function listingClasses(
  catalog: RoutingCatalog,
  snapshot: ReturnType<typeof buildSnapshot>,
  key: VerifiedKey,
  id: string,
  models: ReachableModelsCatalog,
): AccountBilling[] {
  const { groups } = resolveScope(snapshot, { sessionKey: "", model: "", keyScope: key.scope })
  const inScope = namedServers(groups)
  const live = new Map(snapshot.accounts.map((account) => [account.id, account]))
  return catalog
    .accounts()
    .filter(
      (account) =>
        inScope.has(account.id) &&
        !isStandingBlock((live.get(account.id) ?? account.snapshot).status) &&
        listableModels(account.snapshot, models?.modelsOf(account.id) ?? []).some(
          (model) => model.id === id,
        ),
    )
    .map((account) => account.billing)
}

/** The distinct classes, in `BILLING_SPEND_ORDER`. */
function spendOrdered(classes: ReadonlySet<AccountBilling>): AccountBilling[] {
  return BILLING_SPEND_ORDER.filter((billing) => classes.has(billing))
}

/**
 * The accounts in scope that may serve a **named** model: a `cost-tier` pool without a free tail
 * keeps its free members for the `free` model name alone (`routing/free-tail.ts`), so listing their
 * models here would promise a 404. An overflow is the pool's own opt-in and always counts.
 */
function namedServers(groups: readonly ScopeGroup[]): ReadonlySet<string> {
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
function servesNow(account: AccountSnapshot, model: string, now: Date): boolean {
  const member = {
    account,
    poolId: null,
    weight: account.weight,
    priority: account.priority,
    order: 0,
  }
  return evaluateCandidate(member, model, now).ok
}

interface Cheapest {
  /** Among the accounts that serve the model right now. */
  readonly live?: AccountBilling
  /** Among every account listing it, live or not. */
  readonly any: AccountBilling
}

function foldClass(
  current: Cheapest | undefined,
  billing: AccountBilling,
  live: boolean,
): Cheapest {
  const any = current === undefined ? billing : cheapestOf([current.any, billing])
  const liveClass = live
    ? current?.live === undefined
      ? billing
      : cheapestOf([current.live, billing])
    : current?.live
  return liveClass === undefined ? { any } : { live: liveClass, any }
}

function classOf(cheapest: Cheapest): AccountBilling {
  return cheapest.live ?? cheapest.any
}

/** The earliest in `BILLING_SPEND_ORDER`. Never called empty: a listed model has an account. */
function cheapestOf(classes: readonly AccountBilling[]): AccountBilling {
  return BILLING_SPEND_ORDER.find((billing) => classes.includes(billing)) ?? DEFAULT_ACCOUNT_BILLING
}

/** How the catalog says a candidate is billed — the column usage is priced by. */
function billingIn(catalog: RoutingCatalog): (candidate: Candidate) => AccountBilling {
  const lookup = accountLookup(catalog)
  return (candidate) => lookup(candidate.account.id)?.billing ?? DEFAULT_ACCOUNT_BILLING
}

/** The smaller of two sizes, where an unknown (`null`) never wins over a known one. */
function smallest(current: number | null | undefined, next: number | null): number | null {
  if (current === undefined || current === null) return next
  if (next === null) return current
  return Math.min(current, next)
}
