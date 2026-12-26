import { setAccountMetrics } from "./account-metrics"
import type { MetricsOptions, RouterMetrics } from "./metric-types"

export type {
  AccountMetric,
  DbPoolSample,
  MetricsOptions,
  ProbeAdmissionSample,
  RequestMetricSample,
  RosterDriftSeries,
  RouterMetrics,
  SdkConcurrencySample,
  UsageQueueSample,
} from "./metric-types"

import { UNKNOWN_REVISION, UsageOutcome, VERSION } from "@multi-ai-router/core"
import { PRICE_TABLE_AS_OF } from "../services/cost"
import { createFailoverTracker } from "./failovers"
import { createInventoryMetrics } from "./inventory"
import { labelText } from "./label"
import { createSelfMetrics } from "./self-metrics"
import { createSeries } from "./series"
import { createUpstreamTtfb } from "./upstream-ttfb"
import { createUsageObservations } from "./usage-observations"

/**
 * The router's metrics, expressed as a mapping from things that already happen onto the series in
 * `series.ts`. Nothing here measures anything: every number arrives from a `UsageRecord`, a
 * dispatch that finished, a scheduler tick, or a snapshot read once per scrape.
 *
 * That is the point. Attempt-level series are fed from the usage recorder's **background drain**,
 * not from the dispatch loop, so a metric write can never sit between a client and its first
 * token (CLAUDE.md non-negotiable 8). The client-request series are fed once per request, at
 * the single place a request is known to have ended, because no attempt row can name which
 * attempt the client's answer came from.
 *
 * `router_failovers_total` is exact; `failovers.ts` holds the one piece of state that costs.
 */

export function createMetrics(options: MetricsOptions = {}): RouterMetrics {
  const now = options.now ?? (() => new Date())
  // Late-bound: the dropped counter lives in the registry whose refusals it counts.
  let countDropped: (metric: string) => void = () => {}
  const s = createSeries({
    ...options,
    onSeriesDropped: (metric) => {
      countDropped(metric)
      options.onSeriesDropped?.(metric)
    },
  })
  const inventory = createInventoryMetrics(
    s.registry,
    options.metricInventory ?? {},
    options.inventorySelectionOptions,
  )
  const requestOutcomes = s.registry.counter({
    name: "router_request_outcomes_total",
    help: "Terminal client requests by outcome, with a zero baseline for every outcome at boot.",
    labels: ["outcome"],
  })
  for (const outcome of UsageOutcome.options) requestOutcomes.seed({ outcome })
  const bindingWait = s.registry.histogram({
    name: "router_session_binding_wait_seconds",
    help: "Elapsed awaited session binding reads, including database pool queue, query and promise wait.",
    labels: [],
    buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
  })
  const usageAdmission = s.registry.histogram({
    name: "router_usage_admission_seconds",
    help: "Awaited usage admission duration including database lock, transaction and promise wait.",
    labels: [],
    buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 15],
  })
  const rosterDrift = s.registry.gauge({
    name: "router_pool_roster_drift",
    help: "Desired-versus-live pool roster drift items, by pool and kind.",
    labels: ["pool_id", "kind"],
  })
  const settleFailover = createFailoverTracker((hop) => s.failovers.inc(hop))
  const observeUsage = createUsageObservations(
    s,
    settleFailover,
    createUpstreamTtfb(s.registry, labelText),
  )
  const self = createSelfMetrics(s.registry)
  countDropped = self.seriesDropped
  self.seedSeriesDrops(s.registry.familyNames())
  s.usageRecordsDropped.seed({})
  s.usageWriteFailures.seed({ disposition: "retried" })
  s.usageWriteFailures.seed({ disposition: "discarded" })
  const consecutiveFailures = new Map<string, number>()
  let droppedSeen = 0
  let retriedSeen = 0
  let discardedSeen = 0
  let probeAdmittedSeen = 0
  let probeRefusedSeen = 0

  // Set once, here, rather than from a per-scrape collector: neither label can change while the
  // process runs, and `setAccounts` clears only the gauges it rebuilds, so this one survives.
  s.buildInfo.set({ version: VERSION, revision: options.revision ?? UNKNOWN_REVISION }, 1)
  // Likewise fixed for the life of the process: the shipped table's date is compiled into the
  // image. A parse that fails leaves the gauge absent, which reads as "undatable" rather than as
  // an epoch timestamp claiming the table was verified in 1970.
  const asOf = Date.parse(`${PRICE_TABLE_AS_OF}T00:00:00Z`)
  if (Number.isFinite(asOf)) s.priceTableAsOf.set({}, asOf / 1_000)

  return {
    setInventory: inventory.collect,
    observeBindingWait(milliseconds) {
      if (Number.isFinite(milliseconds) && milliseconds >= 0)
        bindingWait.observe({}, milliseconds / 1_000)
    },
    observeUsageAdmission(milliseconds) {
      if (Number.isFinite(milliseconds) && milliseconds >= 0)
        usageAdmission.observe({}, milliseconds / 1_000)
    },
    observeRequest(sample) {
      requestOutcomes.inc({ outcome: sample.outcome })
      inventory.observe(sample)
      const ingress_dialect = sample.ingressDialect
      // Unset means the producer predates the flag: label as before rather than fold every model.
      const model = sample.modelKnown === false ? "other" : labelText(sample.model ?? "unknown")
      s.requests.inc({ ingress_dialect, model, key_id: sample.keyId, outcome: sample.outcome })
      s.requestDuration.observe(
        { ingress_dialect, model, streamed: String(sample.streamed) },
        sample.durationMs / 1_000,
      )
    },

    observeUsage,

    seedTaskFailures(tasks) {
      for (const task of tasks) s.taskRuns.seed({ task, outcome: "failed" })
    },

    observeTask(tick) {
      const task = tick.task
      s.taskRuns.inc({ task, outcome: tick.status })
      // Remote contention or local capacity did not run: it has no duration, processed nothing,
      // and must not reset the failure streak the replica that *is* running has accumulated.
      if (tick.status === "skipped_locked" || tick.status === "skipped_capacity") return

      s.taskDuration.observe({ task }, tick.durationMs / 1_000)
      s.taskItems.inc({ task }, tick.itemsProcessed)
      if (tick.status === "failed") {
        const failures = (consecutiveFailures.get(task) ?? 0) + 1
        consecutiveFailures.set(task, failures)
        s.taskConsecutiveFailures.set({ task }, failures)
        return
      }
      // `partial` hit its batch limit with more to do — a bounded run that worked, not a failure.
      consecutiveFailures.set(task, 0)
      s.taskConsecutiveFailures.set({ task }, 0)
      s.taskLastSuccess.set({ task }, now().getTime() / 1_000)
    },

    setAccounts: (accounts) => setAccountMetrics(s, accounts, now),

    setUsageQueue(sample) {
      s.usageQueueDepth.set({}, sample.depth)
      droppedSeen = advance(droppedSeen, sample.dropped, (delta) =>
        s.usageRecordsDropped.inc({}, delta),
      )
      // Every refused record is one or the other, so the two dispositions sum to the failures the
      // recorder counted. `retried` is the remainder rather than a number of its own: the recorder
      // learns a batch was lost one flush *after* it learns the write failed.
      retriedSeen = advance(retriedSeen, sample.writeFailures - sample.writeDiscarded, (delta) =>
        s.usageWriteFailures.inc({ disposition: "retried" }, delta),
      )
      discardedSeen = advance(discardedSeen, sample.writeDiscarded, (delta) =>
        s.usageWriteFailures.inc({ disposition: "discarded" }, delta),
      )
    },

    setPriceOverridesLoadedAt(at) {
      if (at !== null) s.priceOverridesLoadedAt.set({}, at.getTime() / 1_000)
    },

    setSdkConcurrency(sample) {
      s.sdkSubprocesses.set({}, sample.inFlight)
      s.sdkSubprocessQueueDepth.set({}, sample.queued)
    },

    setProbeAdmissions(sample) {
      probeAdmittedSeen = advance(probeAdmittedSeen, sample.admitted, (delta) =>
        s.breakerProbeAdmissions.inc({ result: "admitted" }, delta),
      )
      probeRefusedSeen = advance(probeRefusedSeen, sample.refused, (delta) =>
        s.breakerProbeAdmissions.inc({ result: "refused" }, delta),
      )
    },

    setProcess: (sample) => self.setProcess(sample),
    setClaudeAccountsUnowned: (count) => self.claudeAccountsUnowned(count),
    observeFastFallback: (reason) => self.fastFallback(reason),
    observeClientReleaseLookup: (release, outcome) => self.clientReleaseLookup(release, outcome),
    seedClientReleaseLookups: (releases) => self.seedClientReleaseLookups(releases),
    setSnapshotLoadedAt: (store, at) => self.snapshotLoadedAt(store, at),

    setDbPool(sample) {
      s.dbPoolConnections.set({ state: "in_use" }, sample.inUse)
      s.dbPoolConnections.set({ state: "idle" }, sample.idle)
      s.dbPoolConnections.set({ state: "waiting" }, sample.waiting)
    },

    // `clear()` first, always: the check reports the current drift in full, so a repaired item must
    // stop being exported and a pool that went away must not keep its last count (registry.ts,
    // `Gauge.clear`). Clearing and re-setting in one call also means a scrape never sees the union
    // of two runs.
    setRosterDrift(items) {
      rosterDrift.clear()
      for (const item of items) {
        rosterDrift.set({ pool_id: item.poolId, kind: item.kind }, item.count)
      }
    },

    onCollect: (collect) => s.registry.onCollect(collect),
    expose: () => s.registry.expose(),
  }
}

/**
 * Cumulative-to-delta. The recorder counts running totals; a counter takes increments. Returns the
 * new watermark, and adds nothing when the total went backwards — which it does the moment a
 * process restarts, and a counter that fell would be read as a negative rate.
 */
function advance(seen: number, total: number, add: (delta: number) => void): number {
  if (total <= seen) return seen
  add(total - seen)
  return total
}
