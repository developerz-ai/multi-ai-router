import {
  type BreakerObservation,
  createAccountBreakerRepository,
  createCatalogSnapshotRepository,
} from "@multi-ai-router/db"
import { captureException } from "../observability"
import { createSdkQuotaStore } from "../providers"
import { IDLE_PROBE_MODELS } from "../scheduler/tasks/idle-account-probe"
import { createRoutingCatalog, loadCatalog } from "../services/catalog"
import { createPriceBook } from "../services/cost"
import {
  createAccountStatusWriter,
  createHealthStore,
  createQuotaWindowWriter,
} from "../services/dataplane"
import { type BillingRules, billingRuleFor } from "../services/dataplane/billing-rule"
import { createBreakerWriter } from "../services/dataplane/breaker-writer"
import { accountHealthFacts } from "../services/dataplane/health-observation"
import { quotaCatalogReconciler } from "../services/dataplane/quota-catalog"
import { createModelCatalogStore } from "../services/models"
import { createOpenRouterPriceStore } from "../services/openrouter-prices"
import { billingRulesFromEnv } from "./billing-rules"
import { createRecoveryComponents } from "./recovery"

import type { createRuntimeRepositories } from "./runtime-repositories"
import type { RuntimeDeps } from "./runtime-types"
export function createWarmState(
  deps: RuntimeDeps,
  repositories: ReturnType<typeof createRuntimeRepositories>,
  now: () => Date,
) {
  const { env, database, logger } = deps
  const { accounts, keys, priceOverrides, modelCatalog } = repositories
  // --- warm state -----------------------------------------------------------
  // The Claude subscription transport's quota state: keyed by Account and living as long as this
  // runtime, because a `rate_limit_event` on one turn is what cools the account down on the next
  // (docs/idea/11-anthropic-agent-sdk.md §5) and a module-level one would bleed between runtimes
  // inside a single process.
  //
  // Built unconditionally: whether a deployment serves subscriptions is a question about its
  // accounts, not about its wiring, and an operator who connects one must not need a restart.
  const sdkQuota = createSdkQuotaStore()
  const reconcileSdkQuota = quotaCatalogReconciler(sdkQuota)
  // The durable half of quota state. A reading is observed by whichever replica served the request,
  // so it is written by that replica, off its request path — never by a scheduled task, whose
  // advisory lock would persist one replica's readings and silently drop everyone else's.
  const quotaWriter = createQuotaWindowWriter({
    accounts,
    logger,
    flushIntervalMs: env.dataPlane.quotaWriteIntervalMs,
    shutdownDrainMs: env.background.shutdownDrainMs,
  })
  // Parked statuses retain their existing authorized recovery path. Breaker clocks replicate off-path.
  const statusWriter = createAccountStatusWriter({
    accounts,
    logger,
    flushIntervalMs: env.dataPlane.accountStatusWriteIntervalMs,
    shutdownDrainMs: env.background.shutdownDrainMs,
    now,
  })
  // The breaker's numbers reach it from exactly one place: `breaker.ts` reads no configuration and
  // no randomness of its own, so a store built without them silently runs the module defaults and
  // returns every account tripped in the same second in the same millisecond. `probeHoldMs` is the
  // other half — the gate that admits one half-open probe onto a recovering account.
  const health = createHealthStore({
    onBreaker: (accountId, breaker, observation) => {
      const input: BreakerObservation = {
        accountId,
        expected: observation,
        observedRevision: observation.breaker?.revision ?? 0,
        ...breaker,
        cooldownSource: breaker.cooldownSource ?? "unknown",
      }
      pendingBreakers.set(accountId, { input, breaker })
      breakerWriter.record(input)
    },
    // A probe hold is the other half of the half-open gate: taken on one replica, honoured by every
    // other within one flush interval plus one catalog refresh (05-routing-and-failover.md).
    onProbeHold: (accountId, heldUntil, observation, released) =>
      breakerWriter.recordProbeHold({
        accountId,
        expected: observation,
        probeHeldUntil: heldUntil,
        ...(released === undefined ? {} : { releasedHolds: released }),
      }),
    failureThreshold: env.failover.failureThreshold,
    baseBackoffMs: env.failover.baseBackoffMs,
    maxBackoffMs: env.failover.maxBackoffMs,
    // A run of this many successes steps a model's throttle hold down one strike.
    modelThrottleSuccessesPerStep: env.failover.modelThrottleSuccessesPerStep,
    // An estimated model hold never outgrows the wait a request may spend on it.
    ...(env.failover.modelThrottleWaitMs > 0
      ? { modelThrottleMaxHoldMs: env.failover.modelThrottleWaitMs }
      : {}),
    hungModelAfterMs: env.failover.hungModelAfterMs,
    hungModelHoldMs: env.failover.hungModelHoldMs,
    hungModelMaxHoldMs: env.failover.hungModelMaxHoldMs,
    hungModelProbeMs: Math.max(env.failover.upstreamTimeoutMs, env.upstreamStream.totalMs),
    authFailureCooldownMs: env.failover.authFailureCooldownMs,
    authFailureMaxCooldownMs: env.failover.authFailureMaxCooldownMs,
    probeHoldMs: env.failover.halfOpenHoldMs,
    // `least-used` ranks recent output tokens, not lifetime totals (02.10).
    tokenWindowMs: env.routingLimits.leastUsedTokenWindowSeconds * 1_000,
    // A provider reset past this is bounded, on a failure and on a limiter reading alike (04.2).
    maxReportedResetSeconds: env.routingLimits.maxReportedResetSeconds,
    // A `model-unsupported` answer keeps that model off the account this long (10.16).
    modelRefusalTtlMs: env.routingLimits.modelRefusalTtlSeconds * 1_000,
    // Two read intervals: one missed `plan_quota_read` tick is tolerated, a dead endpoint is not.
    planReadingMaxAgeMs: 2 * env.scheduler.planQuotaReadIntervalMinutes * 60_000,
    // Both transports fold a reading in here and nowhere else, which is what makes one hook enough
    // to make every observed window durable.
    onQuotaWindows: (accountId, windows, observation) =>
      quotaWriter.record(accountId, windows, observation),
    // Every standing block the breaker forms is announced here and nowhere else, which is what
    // makes one hook enough to make every one of them durable. Which of them may be *stored* is
    // the writer's policy, not this file's.
    onBlocked: (accountId, status, observation, windows) => {
      if (observation !== undefined) statusWriter.record(accountId, status, observation, windows)
    },
    // "Re-check now" and account deletion clear this store; the SDK's own per-Account buckets are
    // the same request path's memory of the same fact and have to go with them, or the next
    // `rate_limit_event` re-publishes the window the operator just dismissed. A queued status
    // verdict goes for the same reason: landing after the operator's clear would undo a button
    // press with no visible cause.
    onReset: (accountId) => {
      sdkQuota.forget(accountId)
      statusWriter.forget(accountId)
      breakerWriter.forget(accountId)
      pendingBreakers.delete(accountId)
    },
  })
  const pendingBreakers = new Map<
    string,
    {
      input: BreakerObservation
      breaker: import("../services/routing").BreakerState
    }
  >()
  const breakerWriter = createBreakerWriter({
    repository: createAccountBreakerRepository(database),
    logger,
    flushIntervalMs: env.dataPlane.accountStatusWriteIntervalMs,
    shutdownDrainMs: env.background.shutdownDrainMs,
    acknowledge: (input, row) => {
      const pending = pendingBreakers.get(input.accountId)
      if (pending?.input === input) {
        pendingBreakers.delete(input.accountId)
        health.acknowledgeBreaker(input.accountId, pending.breaker, row)
      }
    },
  })
  // A failed periodic refresh keeps serving the last snapshot; it must say so (04.5).
  const refreshFailed = (store: string) => (error: unknown) => {
    logger.warn("warm snapshot refresh failed — serving the last one", {
      component: "warm-state",
      store,
      error,
    })
    captureException(error, { tags: { errorClass: "warm_refresh_failure", store } })
  }
  let catalogAccountIds = new Set<string>()
  let recoveryComponents: ReturnType<typeof createRecoveryComponents> | undefined
  const catalogSnapshots = createCatalogSnapshotRepository(database)
  const catalog = createRoutingCatalog({
    load: () =>
      loadCatalog(
        catalogSnapshots,
        {
          now,
          memoryMs: env.routingLimits.modelRemovalMemoryDays * 86_400_000,
        },
        {
          accountIds: new Set(env.openRouterPriceSort.accountIds),
          preferences: env.openRouterPriceSort.preferences,
        },
      ),
    onInstalled: (loaded) => {
      reconcileSdkQuota(loaded)
      recoveryComponents?.reconcile(loaded)
      const nextIds = new Set(loaded.map((account) => account.id))
      for (const id of new Set([...catalogAccountIds, ...health.entries().keys()])) {
        if (!nextIds.has(id)) health.reset(id)
      }
      catalogAccountIds = nextIds
      for (const account of loaded) {
        health.reconcile(account.id, accountHealthFacts(account))
        const pending = pendingBreakers.get(account.id)
        if (pending === undefined) continue
        const expected = pending.input.expected
        if (
          account.lifecycleVersion > expected.lifecycleVersion ||
          account.healthRecoveryVersion > expected.healthRecoveryVersion ||
          account.authRecoveryVersion > expected.authRecoveryVersion ||
          (account.lifecycleVersion === expected.lifecycleVersion &&
            (account.authMaterial !== expected.authMaterial ||
              account.snapshot.status === "disabled" ||
              account.snapshot.status === "exhausted" ||
              account.snapshot.status === "needs_reauth"))
        ) {
          pendingBreakers.delete(account.id)
          breakerWriter.forget(account.id)
        }
      }
    },
    refreshIntervalMs: env.dataPlane.catalogRefreshSeconds * 1_000,
    onRefreshError: refreshFailed("routing-catalog"),
    now,
  })
  // OpenRouter's listed prices, for the billing rule; only with a rule to read them.
  // The catalog's staleness bound brings another replica's read here; a price older than two refresh
  // intervals is not trusted (`services/openrouter-prices/store.ts`).
  const openRouterPriceStore = env.readsOpenRouterPrices
    ? createOpenRouterPriceStore({
        load: () => repositories.openRouterPrices.list(),
        refreshIntervalMs: env.dataPlane.catalogRefreshSeconds * 1_000,
        maxAgeMs: 2 * env.openRouterPriceRefreshHours * 3_600_000,
        onRefreshError: refreshFailed("openrouter-prices"),
        now,
      })
    : undefined
  const billingRules: BillingRules = { ...billingRulesFromEnv(env), prices: openRouterPriceStore }
  recoveryComponents = createRecoveryComponents({
    database,
    accounts,
    catalog,
    health,
    keys,
    reachTtlMs: env.dataPlane.catalogRefreshSeconds * 1_000,
    config: env.recovery,
    logger,
    now,
    probeModels: IDLE_PROBE_MODELS,
    billingRule: billingRuleFor(billingRules, null),
  })
  // The shipped price table plus the operator's overrides, held in memory for the same reason the
  // catalog is: every attempt is priced while the request is still being served. It shares the
  // catalog's staleness bound because it is the same kind of value — admin-edited configuration
  // another replica may have changed — and one knob for both is one fewer to explain.
  const prices = createPriceBook({
    load: () => priceOverrides.list(),
    refreshIntervalMs: env.dataPlane.catalogRefreshSeconds * 1_000,
    onRefreshError: refreshFailed("price-book"),
    now,
  })
  // What the hourly sweep discovered, held warm so `GET /v1/catalog` renders without a query per
  // model. It shares the catalog's staleness bound for the same reason the price book does: it is
  // the same kind of value — a table another replica may have rewritten — and one knob for all
  // three is one fewer to explain.
  const modelCatalogStore = createModelCatalogStore({
    ages: () => modelCatalog.lastRefreshedAt(),
    load: (accountId) => modelCatalog.listForAccount(accountId),
    refreshIntervalMs: env.dataPlane.catalogRefreshSeconds * 1_000,
    onRefreshError: refreshFailed("model-catalog"),
    now,
  })

  return {
    sdkQuota,
    quotaWriter,
    statusWriter,
    breakerWriter,
    health,
    catalog,
    recoveryComponents,
    prices,
    modelCatalogStore,
    openRouterPriceStore,
    billingRules,
  }
}
