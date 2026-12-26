import type { ProviderId, QuotaWindowState } from "@multi-ai-router/core"
import type { MetricInventory } from "../config/metric-inventory"
import type { TickResult } from "../scheduler"
import type { RequestSample } from "../services/dataplane"
import type { RoutingSnapshot, SelectionOptions } from "../services/routing"
import type { UsageRecord } from "../services/usage"
import type { RegistryOptions } from "./registry"
import type { ProcessSample } from "./self-metrics"

export interface AccountMetric {
  readonly id: string
  /** The operator's own name for the account. */
  readonly label: string
  readonly provider: ProviderId
  /** Health-overlaid, not the stored row: what the router currently believes. */
  readonly status: string
  readonly quotaWindows?: readonly QuotaWindowState[]
  /** The breaker's own `phase()` — `closed`, `open`, `half-open`, or `blocked`. */
  readonly breakerPhase: string
  /** Cooling down because the provider refused the credential (`cooldownReason`). */
  readonly credentialRejected: boolean
}

/** Cumulative admits/refusals off `HealthStore.probeStats()`, read once per scrape. */
export interface ProbeAdmissionSample {
  readonly admitted: number
  readonly refused: number
}

/** postgres.js connections by state — `packages/db/src/pool-metrics.ts` computes the sample. */
export interface DbPoolSample {
  readonly inUse: number
  readonly idle: number
  readonly waiting: number
}

export interface UsageQueueSample {
  readonly depth: number
  /** Cumulative shed count since boot. The delta is what reaches the counter. */
  readonly dropped: number
  /** Cumulative records the writer refused, both tries of a batch that failed twice included. */
  readonly writeFailures: number
  /** Cumulative records lost because their retry was refused too. A subset of the above. */
  readonly writeDiscarded: number
}

/** The subprocess gate's own two numbers, read per scrape — `providers/claude-sdk/concurrency.ts`. */
export interface SdkConcurrencySample {
  readonly inFlight: number
  readonly queued: number
}

/**
 * `modelKnown`: whether this deployment serves the requested model (`dataplane/served-models.ts`).
 * `false` labels the request series `model="other"`: a client-typed string is unbounded.
 * Optional so a producer that does not set it keeps the verbatim label.
 */
export type RequestMetricSample = RequestSample & { readonly modelKnown?: boolean }

/**
 * One drifted item on `router_pool_roster_drift`, from `scheduler/tasks/pool-roster-check.ts`.
 *
 * `poolId` is the pool's **name** for a `pool_missing` item — that pool has no id, and the name is
 * the only handle an operator has to go fix the roster. Every other kind carries the live pool id.
 */
export interface RosterDriftSeries {
  readonly poolId: string
  readonly kind: string
  readonly count: number
}

export interface RouterMetrics {
  /** One client request, at the point it ended. */
  observeRequest(sample: RequestMetricSample): void
  observeBindingWait(milliseconds: number): void
  observeUsageAdmission(milliseconds: number): void
  /** One upstream attempt. Fed from the usage recorder's drain, off the request path. */
  observeUsage(record: UsageRecord): void
  /** Reserves failure baselines for the tasks configured on this replica. */
  seedTaskFailures(tasks: readonly TickResult["task"][]): void
  observeTask(tick: TickResult): void
  /** Replaces the account and quota gauges wholesale. Called per scrape, never per request. */
  setInventory(snapshot: RoutingSnapshot): void
  setAccounts(accounts: readonly AccountMetric[]): void
  setUsageQueue(sample: UsageQueueSample): void
  /**
   * Occupancy of the `claude` subprocess ceiling. Per scrape, from the gate's own counters — a
   * semaphore that reported every acquire would put bookkeeping on the path it is bounding.
   */
  setSdkConcurrency(sample: SdkConcurrencySample): void
  /** Cumulative-to-delta off `HealthStore.probeStats()`, read per scrape like the two above. */
  setProbeAdmissions(sample: ProbeAdmissionSample): void
  /** Per scrape: resident memory and event-loop delay since the previous scrape. */
  setProcess(sample: ProcessSample): void
  /** Per scrape: Claude accounts another process still owns (`composition/unowned-accounts.ts`). */
  setClaudeAccountsUnowned(count: number): void
  /** One client release lookup for a gated model listing (`services/models/client-release.ts`). */
  observeClientReleaseLookup(release: string, outcome: "success" | "failed"): void
  /** Creates each release's series at 0, so an alert on `increase` sees the first failure. */
  seedClientReleaseLookups(releases: readonly string[]): void
  /** One Claude subscription request fast mode sent to the Agent SDK instead (05.12). */
  observeFastFallback(reason: string): void
  /** When a warm snapshot last loaded, from its store's own `loadedAt()` (04.5). */
  setSnapshotLoadedAt(store: "routing_catalog" | "model_catalog", at: Date | null): void
  /** Per scrape, from the pool wrapper's own in-flight count — see `DbPoolSample`. */
  setDbPool(sample: DbPoolSample): void
  /**
   * **Replaces every `router_pool_roster_drift` series**, from the roster check's own item list.
   * Not an increment: the check reports the whole of what is drifted right now, so a repaired
   * drift must stop appearing and a pool that vanished must stop reporting its last count. That
   * makes the gauge read `0`-absent for a clean roster, which is what the alert rule expects.
   */
  setRosterDrift(items: readonly RosterDriftSeries[]): void
  /**
   * When the operator's price overrides were last loaded, from the warm book's own `loadedAt()`.
   * `null` before the first successful load leaves the gauge absent rather than reporting the
   * epoch, which would read as "loaded in 1970" instead of "not loaded yet".
   */
  setPriceOverridesLoadedAt(at: Date | null): void
  /** Registers a per-scrape sampler — see `collectors.ts`. */
  onCollect(collect: () => void): void
  expose(): string
}

export interface MetricsOptions extends RegistryOptions {
  readonly metricInventory?: MetricInventory
  readonly inventorySelectionOptions?: SelectionOptions
  readonly now?: () => Date
  /**
   * The commit `router_build_info{revision}` reports. Defaults to `UNKNOWN_REVISION` so a build
   * nobody stamped says so, rather than inheriting some other build's sha.
   */
  readonly revision?: string
}
