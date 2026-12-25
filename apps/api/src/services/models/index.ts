/**
 * The model catalog — what this router can reach and how much fits in it.
 *
 * Callers import from here; nothing outside this directory reaches into a module inside it.
 *
 * Deliberately **not** `services/catalog/`, which is the warm *routing* catalog: the accounts,
 * pools and keys selection reads on every request. The two words mean different things and the
 * directories keep them apart. Everything here is on the describing side of that line —
 * `accounts.supported_models` decides where a request may land (the sweep only adds to it, through
 * `services/accounts/auto-add-models.ts`), while this
 * reads an upstream's listing (or a subscription's Agent SDK handshake), fills what it did not say
 * from a shipped table, and stores the result for a console and a public listing to render. Nothing
 * in selection imports this.
 */

export type { BalanceReadDeps, BalanceReadOutcome } from "./balance-read"
export { isBalanceReadable, readBalance } from "./balance-read"
export type {
  ClientReleaseLookup,
  ClientReleaseLookupDeps,
  ClientReleaseVersion,
} from "./client-release"
export { createClientReleaseLookup } from "./client-release"
export type {
  ModelDiscovery,
  ModelDiscoveryInput,
  ModelDiscoveryLimits,
  ModelDiscoveryPorts,
} from "./discovery"
export { createModelDiscovery } from "./discovery"
export type { NeighbourListing } from "./discovery-candidates"
export { catalogEntry } from "./entries"
export type { FreeModelRow } from "./free-ranking"
export { FREE_MODEL_RANKING, FREE_RANKING_AS_OF, ownsFreeId } from "./free-ranking"
export type { ListedModel } from "./listable"
export { listableModels, mergeResolution } from "./listable"
export type {
  ListingFailureCode,
  UpstreamListing,
  UpstreamListingDeps,
  UpstreamModelEntry,
} from "./listing"
export { listUpstreamModels, NOT_HTTP } from "./listing"
export type { ListedAt } from "./model-line"
export { newerVersions } from "./model-line"
export type { PlanQuotaDeps, PlanQuotaOutcome } from "./plan-quota"
export { isPlanQuotaReadable, readPlanQuota, selectForPlanQuotaRead } from "./plan-quota"
export type { CatalogRefreshDeps, CatalogRefreshOutcome } from "./refresh"
export { isRefreshable, refreshAccountCatalog } from "./refresh"
export type { RefreshSubscriptionModels, SubscriptionModelRefreshDeps } from "./refresher"
export { createSubscriptionModelRefresh } from "./refresher"
export type { RefreshAttempts } from "./select"
export { selectForRefresh } from "./select"
export type { ModelCatalogStore, ModelCatalogStoreDeps } from "./store"
export { createModelCatalogStore } from "./store"
export {
  shippedSubscriptionCatalog,
  shippedSubscriptionModels,
  subscriptionCatalog,
} from "./subscription"
export type { SubscriptionListingDeps, SubscriptionRefreshDeps } from "./subscription-refresh"
export { refreshSubscriptionCatalog } from "./subscription-refresh"
export { CONTEXT_TABLE_AS_OF, lookupContextWindow } from "./windows"
