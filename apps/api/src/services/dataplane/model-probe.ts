import { type AccountBilling, isStandingBlock, ModelNotFoundError } from "@multi-ai-router/core"
import { FREE_MODEL_RANKING, type ListedModel, listableModels } from "../models"
import {
  type AccountSnapshot,
  type FilterReason,
  resolveModel,
  resolveScope,
  type SelectionResult,
  selectAccounts,
} from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import { isFreeRequest, selectFree } from "./free-select"
import type { HealthStore } from "./health"
import { billingIn, cheapestOf, spendOrdered } from "./model-billing"
import { type DialectPreference, dialectOffered, foldDialect } from "./model-dialect"
import { smallest } from "./model-sizes"
import { namedServers, type ReachableModel, type ReachableModelsCatalog } from "./models"
import type { OverCeiling } from "./price-ceiling"
import { buildSnapshot } from "./snapshot"
import { accountLookup, type RoutableAccount, type RoutingCatalog } from "./types"

/**
 * `GET /v1/models/:id` — the single-model probe the listing above exists to answer without
 * enumerating everything. "Reachable" is decided the same way an actual request would be routed,
 * not by re-deriving the list and checking membership: the selection a request runs
 * ({@link selectAccounts}, or {@link selectFree} for the name `free`) already does scope
 * intersection, filtering, and the model match (including passthrough accounts, which advertise no
 * enumerable name yet legitimately serve any id) — reusing it means this answers "would a real
 * request for this id find an account" rather than a narrower "is it in the display catalog".
 *
 * An account the selection turned away only for a clock (cooling, a probe in flight, a spent
 * window) still makes the id reachable: the listing keeps such a model and a request for it is a
 * `429` with its reset, so a `404` here would be the third and wrong answer about one model.
 *
 * An account the key's price ceiling refuses is no server of the id ({@link OverCeiling}): the request
 * would be a `400` naming the ceiling, so an id with no other account is a miss that names it too.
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
  overCeiling: OverCeiling | undefined = undefined,
): ReachableModel {
  const snapshot = buildSnapshot(catalog, health, now)
  const request = { sessionKey: "", model: id, keyScope: key.scope }
  const free = isFreeRequest(snapshot, request)
  const selection = free
    ? selectFree(snapshot, request, undefined, FREE_MODEL_RANKING)
    : selectAccounts(snapshot, request)
  const affordable = (server: Server) =>
    overCeiling?.(server.account.provider, server.upstreamModel) !== true
  const ready = selection.ok ? selection.candidates.filter(affordable) : []
  const servers =
    ready.length > 0 ? ready : waitingOn(snapshot, selection.decision, id).filter(affordable)

  const head = servers[0]
  if (head === undefined) {
    const reason = selection.ok
      ? "OpenRouter lists it above this router key's price ceiling"
      : selection.error.message
    throw new ModelNotFoundError(`model "${id}" is not reachable: ${reason}`, {
      cause: selection.ok ? undefined : selection.error,
    })
  }
  // What the id resolves to under the account that would serve it, if that account's catalog knows
  // — a subscription's `sonnet` — or under its own alias map. Null for a concrete id. For `free`, the
  // ranked id the selection put first: what a request for it would send now.
  const { listed, said } = knownOf(head, id, models)
  const reasoning = said?.reasoning
  const listing = listingAccounts(catalog, snapshot, key, id, models, overCeiling)
  // Every account the request may land on, a cooling one included, as the listing folds them.
  const sizes = [
    ...servers.map((server) => knownOf(server, id, models).said),
    ...listing.map((entry) => entry.model),
  ]
  const billingOf = billingIn(catalog)
  // `free` is never billed, whatever the class of the account that gives a ranked id away.
  const billing: { billingClass: AccountBilling; billingClasses: AccountBilling[] } = free
    ? { billingClass: "free", billingClasses: ["free"] }
    : {
        // The accounts that would take this request now, else the ones only waiting on a clock.
        billingClass: cheapestOf(servers.map(billingOf)),
        // Those plus every listing account that is only cooling: it will take one again.
        billingClasses: spendOrdered(
          new Set([...servers.map(billingOf), ...listing.map((entry) => entry.account.billing)]),
        ),
      }
  // The listing's own answer, so the two never disagree; an id nobody lists has only its servers.
  const lookup = accountLookup(catalog)
  const wire =
    listing.length > 0
      ? preferenceOf(listing.map((entry) => entry.account))
      : preferenceOf(
          servers.flatMap((server) => lookup(server.account.id) ?? []),
          free ? "free" : undefined,
        )
  return {
    ...(reasoning === undefined ? {} : { reasoning }),
    id,
    owner: head.account.provider,
    resolvedModel: listed?.resolvedModel ?? (free && selection.ok ? head.upstreamModel : null),
    contextTokens: smallest(sizes.map((model) => model?.contextTokens)),
    maxOutputTokens: smallest(sizes.map((model) => model?.maxOutputTokens)),
    ...billing,
    ...(wire === undefined ? {} : { preferredDialect: wire.dialect }),
  }
}

/** `billing` where it is not the accounts' own: `free` is given away in the selection's order. */
function preferenceOf(
  accounts: readonly RoutableAccount[],
  billing?: AccountBilling,
): DialectPreference | undefined {
  return accounts.reduce<DialectPreference | undefined>(
    (current, account) => foldDialect(current, dialectOffered(account, billing)),
    undefined,
  )
}

/** An account that would serve the id, and the name it would send upstream. */
interface Server {
  readonly account: AccountSnapshot
  readonly upstreamModel: string
}

/**
 * What the warm catalog says about the id under one account: its listed row, or — a passthrough
 * account serves ids it never advertised — what its upstream's own listing said of the one asked for.
 */
function knownOf(server: Server, id: string, models: ReachableModelsCatalog) {
  const { account, upstreamModel } = server
  const listed = listableModels(account, models?.modelsOf(account.id) ?? []).find(
    (model) => model.id === id,
  )
  return { listed, said: listed ?? models?.describe(account.id, upstreamModel) }
}

/** Turned away for one of these, an account needs a human or a client change, not a clock. */
const NOT_WAITING: ReadonlySet<FilterReason> = new Set<FilterReason>([
  "disabled",
  "needs-reauth",
  "exhausted",
  "model-unsupported",
])

/**
 * The accounts a selection turned away only for a clock. The filter checks the model before
 * any clock (`routing/filter.ts`), so a clock reason is also proof the account serves the id.
 */
function waitingOn(
  snapshot: ReturnType<typeof buildSnapshot>,
  decision: SelectionResult["decision"],
  id: string,
): Server[] {
  const byId = new Map(snapshot.accounts.map((account) => [account.id, account]))
  return decision.rejected.flatMap((entry) => {
    const account = byId.get(entry.accountId)
    if (account === undefined || NOT_WAITING.has(entry.reason)) return []
    return [{ account, upstreamModel: resolveModel(account, id).upstreamModel }]
  })
}

/**
 * The row of each in-scope account that lists `id` and is not under a standing
 * block — the same accounts {@link reachableModels} folds for that id, cooling ones included.
 */
function listingAccounts(
  catalog: RoutingCatalog,
  snapshot: ReturnType<typeof buildSnapshot>,
  key: VerifiedKey,
  id: string,
  models: ReachableModelsCatalog,
  overCeiling: OverCeiling | undefined,
): { readonly account: RoutableAccount; readonly model: ListedModel }[] {
  const { groups } = resolveScope(snapshot, { sessionKey: "", model: "", keyScope: key.scope })
  const inScope = namedServers(groups)
  const live = new Map(snapshot.accounts.map((account) => [account.id, account]))
  return catalog.accounts().flatMap((account) => {
    if (!inScope.has(account.id)) return []
    if (isStandingBlock((live.get(account.id) ?? account.snapshot).status)) return []
    const { upstreamModel } = resolveModel(account.snapshot, id)
    if (overCeiling?.(account.driver.provider, upstreamModel) === true) return []
    const model = listableModels(account.snapshot, models?.modelsOf(account.id) ?? []).find(
      (row) => row.id === id,
    )
    return model === undefined ? [] : [{ account, model }]
  })
}
