import type { ModelListingSource } from "@multi-ai-router/core"
import type { AccountRow, ModelCatalogRepository } from "@multi-ai-router/db"
import { httpDriver, providerCatalogSweep, providerRoutingVariants } from "../../providers"
import { describeProvider } from "../accounts/providers"
import { routingVariantBase } from "../routing"
import { catalogEntry } from "./entries"
import { listUpstreamModels, type UpstreamListingDeps, type UpstreamModelEntry } from "./listing"
import type { ListedAt } from "./model-line"
import { refreshSubscriptionCatalog, type SubscriptionListingDeps } from "./subscription-refresh"

/**
 * Refresh one Account's catalog. The unit the hourly sweep repeats and the whole of what it does.
 *
 * A service rather than logic inside the task, for the reason every other sweep here is built that
 * way: the task owns the *loop* — batching, abort, tallying, the run record — and this owns the
 * work, so the interesting half is testable without a scheduler and the scheduler is testable
 * without a provider.
 *
 * Two transports, one entry point. An HTTP provider is asked through its own model listing; a
 * Claude subscription is asked through the Agent SDK's handshake (`subscription-refresh.ts`). The
 * caller sees one outcome shape either way.
 */

export interface CatalogRefreshDeps extends UpstreamListingDeps {
  readonly catalog: Pick<ModelCatalogRepository, "replaceForAccount">
  /**
   * How a Claude subscription is asked. Optional so a runtime built without an SDK (a test, a
   * deployment that serves no subscriptions) still refreshes every HTTP account; a subscription
   * under such a runtime is skipped, never failed.
   */
  readonly subscription?: SubscriptionListingDeps
}

export type CatalogRefreshOutcome =
  | {
      readonly kind: "refreshed"
      readonly models: number
      /** Which voice the rows came from. Stated by the subscription path, where it can vary. */
      readonly source?: ModelListingSource
      /** Set when the upstream said its listing continues past the page asked for. */
      readonly detail?: string
      /**
       * The upstream-side ids an HTTP listing carried, for the sweep's add-only auto-add into
       * `supported_models`. Absent on the subscription path, which the auto-add never touches.
       */
      readonly listed?: readonly string[]
      /**
       * When the upstream published each of them. Absent when it dates none. Read for a `declared`
       * provider, whose accounts gain newer versions of what they name and nothing else, and to tell
       * a new line of models from an old one (`discovery-candidates.ts`).
       */
      readonly listedAt?: ListedAt
    }
  /** Nothing was asked: this Account has no listing to read right now. Not a failure. */
  | { readonly kind: "skipped"; readonly reason: string; readonly detail?: string }
  | {
      readonly kind: "failed"
      /** The stable code — what a dashboard groups by. */
      readonly reason: string
      /**
       * What actually went wrong, in the listing's own words (`could not read the model listing:
       * http-status:401`). Without it every failure logs as the same `discovery_failed` and an
       * operator cannot tell a dead credential from a wrong base URL. Never credential material:
       * it is a failure classification signal or an endpoint-resolution error, not a response body.
       */
      readonly detail?: string
    }

type SweptAccount = Pick<AccountRow, "provider" | "status" | "supportedModels" | "modelAliases">

/**
 * The upstream ids whose rows are kept; null keeps the whole listing. For a `declared` provider (an
 * aggregator such as OpenRouter) they are the models the account names, so its listing is what the
 * operator chose rather than a copy of someone else's. An account that declares **no** model set
 * serves every one of them, and only these rows can say so (`GET /v1/catalog`): through 2.100.0 it
 * was skipped, and its models were on no listing at all. An alias map declares no set: it renames.
 * A routing variant (`x:floor`) is never listed itself, so it keeps its base's row.
 */
function keptModels(account: SweptAccount): ReadonlySet<string> | null {
  if (providerCatalogSweep(account.provider) !== "declared") return null
  const declared = account.supportedModels ?? []
  if (declared.length === 0) return null
  const variants = { routingVariants: providerRoutingVariants(account.provider) }
  return new Set(
    [...declared, ...Object.values(account.modelAliases ?? {})].map(
      (id) => routingVariantBase(variants, id) ?? id,
    ),
  )
}

/**
 * Whether this Account is one the sweep asks at all.
 *
 * The exclusions, each for its own reason:
 *
 * - **`disabled`** is the operator's own switch. Refreshing a description of an Account they turned
 *   off is work nobody asked for. Every other status is included for an HTTP account — `exhausted`
 *   and `needs_reauth` accounts still have a catalog, and a listing costs no tokens and spends no
 *   quota window, so there is nothing to save by skipping them and a recovered credential shows up
 *   sooner.
 * - **A `needs_reauth` subscription** is excluded where a `needs_reauth` HTTP account is not,
 *   because asking it is not free: it spawns the `claude` CLI against a directory whose credential
 *   is already known to be dead, to be told so again. The catalog it has stands until a human
 *   reconnects it, and the reconnect refreshes it on the spot.
 */
export function isRefreshable(account: SweptAccount): boolean {
  if (account.status === "disabled") return false
  const { transport } = describeProvider(account.provider)
  if (transport === "agent-sdk") return account.status !== "needs_reauth"
  return transport === "http"
}

/**
 * The statuses that mean **the endpoint has no model listing**, as opposed to the listing failing.
 *
 * `404` and `405` are how an OpenAI-compatible endpoint that implements only `/chat/completions`
 * answers a GET on `/models` — common behind an operator-supplied base URL. That is a property of
 * the endpoint, not an incident: asking again in an hour gets the same answer, and warning about it
 * hourly buries the failures worth reading. So it is a skip, with the detail kept for whoever does
 * look — a mistyped base URL answers `404` too, and the reason names the status so that reading is
 * still available.
 *
 * Every other status stays a failure. `401`/`403` are a credential the health path should hear
 * about, and a `5xx` is an upstream that may well answer next tick.
 */
const NO_LISTING_STATUSES: ReadonlySet<number> = new Set([404, 405])

export async function refreshAccountCatalog(
  deps: CatalogRefreshDeps,
  account: AccountRow,
  now: Date,
): Promise<CatalogRefreshOutcome> {
  if (!isRefreshable(account)) return { kind: "skipped", reason: skipReason(account) }

  if (describeProvider(account.provider).transport === "agent-sdk") {
    if (deps.subscription === undefined) return { kind: "skipped", reason: "agent-sdk:no-lister" }
    return refreshSubscriptionCatalog(
      { catalog: deps.catalog, subscription: deps.subscription },
      account,
      now,
    )
  }

  // A login nobody finished (`accounts/service.ts` writes the row first): nothing to ask with.
  if (account.authMaterial === null && httpDriver(account.provider)?.authKind !== "none")
    return { kind: "skipped", reason: "http:no-credential" }

  const listed = await listUpstreamModels(deps, account)
  if (!listed.ok) {
    if (listed.status !== undefined && NO_LISTING_STATUSES.has(listed.status)) {
      return { kind: "skipped", reason: "http:no-model-listing", detail: listed.message }
    }
    return { kind: "failed", reason: listed.code, detail: listed.message }
  }

  // An empty listing is written, unlike on the discover button. There, `[]` would mean "this
  // account serves nothing" to routing and is refused for it; here the table only describes, so an
  // upstream that now lists nothing is a fact worth recording rather than one to suppress.
  const kept = keptModels(account)
  const entries = listed.entries
    .filter((entry) => kept === null || kept.has(entry.id))
    .map((entry) => catalogEntry(account.provider, entry))
  await deps.catalog.replaceForAccount(account.id, entries, now)

  return {
    kind: "refreshed",
    models: entries.length,
    listed: listed.entries.map((entry) => entry.id),
    ...listedAtOf(listed.entries),
    ...(listed.truncated === true ? { detail: "listing truncated at one page" } : {}),
  }
}

function listedAtOf(entries: readonly UpstreamModelEntry[]): { readonly listedAt?: ListedAt } {
  const listedAt = new Map(
    entries.flatMap(({ id, listedAt }): [string, number][] =>
      listedAt === undefined ? [] : [[id, listedAt]],
    ),
  )
  return listedAt.size === 0 ? {} : { listedAt }
}

/** In the same order {@link isRefreshable} checks, so the reason names the rule that actually fired. */
function skipReason(account: SweptAccount): string {
  if (account.status === "disabled") return "account:disabled"
  const { transport } = describeProvider(account.provider)
  if (transport === "agent-sdk") return "agent-sdk:needs-reauth"
  return `${transport}:no-driver`
}
