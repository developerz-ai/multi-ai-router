import { createUsageHistoryRepository } from "@multi-ai-router/db"
import { parkedRefreshLogger, refreshErrorLogger } from "../services/accounts"
import { createCredentialCipherFromEnv } from "../services/crypto/fromEnv"
import { createKeyDayReader } from "../services/usage-read"
import { createAdminPlane } from "./admin"
import { createCliResources } from "./cli-resources"
import { recoveryProbeSender } from "./recovery"
import { createRequestServices } from "./request-services"
import { assembleRuntimeLifecycle } from "./runtime-lifecycle"
import { createRuntimeRepositories } from "./runtime-repositories"
import { createRuntimeScheduler } from "./runtime-scheduler"
import { createRuntimeTelemetry } from "./runtime-telemetry"
import type { Runtime, RuntimeDeps } from "./runtime-types"
import { createVendPlane } from "./vend"
import { createWarmState } from "./warm-state"

export { dataPlaneDeps } from "./data-plane"
export type { Runtime, RuntimeDeps } from "./runtime-types"

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { env, database, logger } = deps
  const cipher = createCredentialCipherFromEnv(env)
  const now = (): Date => new Date()
  const repositories = createRuntimeRepositories(deps)
  const warm = createWarmState(deps, repositories, now)
  const cli = createCliResources(deps, now, repositories.refreshLock)
  const telemetry = createRuntimeTelemetry(deps, repositories, warm, cli, now)
  const request = createRequestServices(deps, repositories, warm, cli, telemetry, cipher, now)
  // Key vending: its own service over the shared repositories, never the routing catalog.
  const vend = createVendPlane({ env, repositories, cipher, logger, now })
  const {
    accounts,
    refreshLock,
    keys,
    keyTombstones,
    pools,
    auditEvents,
    oauthStates,
    adminCredentials,
    scheduledTasks,
    priceOverrides,
  } = repositories
  const {
    catalog,
    health,
    prices,
    recoveryComponents,
    sdkQuota,
    quotaWriter,
    statusWriter,
    modelCatalogStore,
  } = warm
  const { ownership, ownershipConfig, sdkConcurrency, credentialFreshness, configDirs } = cli
  const { usageGauge, adminSessions, metrics } = telemetry
  const {
    backgroundStartGuard,
    sessionStore,
    refreshSubscriptionModels,
    clientRelease,
    verifier,
    limiter,
    activeRequests,
    dispatcher,
  } = request
  // --- admin plane ----------------------------------------------------------
  // Assembled next door, in `composition/admin.ts`: this file owns the process, that one owns the
  // console's API surface. The two things it needs from here are the warm state a console write
  // must invalidate, and the price book a price edit must refresh.
  const {
    services: admin,
    refresher,
    supportedModels,
  } = createAdminPlane({
    claudeTransport: request.claudeTransport,
    vend,
    backgroundStartGuard,
    ownership: { manager: ownership, config: ownershipConfig },
    replicaLease: cli.replicaLease,
    accountDeletionCommitted: async (id) => {
      health.reset(id)
      const results = await Promise.allSettled([
        sessionStore.invalidateAccount(id),
        catalog.refreshAfterMutation(),
      ])
      for (const result of results) if (result.status === "rejected") throw result.reason
    },
    env,
    logger,
    now,
    database,
    accounts,
    refreshLock,
    recovery: recoveryComponents,
    keys,
    keyTombstones,
    pools,
    auditEvents,
    oauthStates,
    adminCredentials,
    scheduledTasks,
    priceOverrides,
    cipher,
    catalog,
    health,
    prices,
    sdkConcurrency,
    // The same refresh-window gate the dispatch path takes: "Test now" spawns against the same
    // config dir, so it has to queue behind a refresh exactly as a real turn does.
    credentialFreshness,
    // The same instance the dispatch path ingests into, so "Test now" and a real request write one
    // account's quota state to one place.
    sdkQuota,
    // The same gauge the dispatch path reads, so a "Test now" turn also answers "how full".
    usageGauge,
    configDirs,
    // The connect flow's login-completion hook: a subscription lists its models the moment it is
    // connected, through the same refresh the hourly sweep runs.
    refreshSubscriptionModels,
    clientRelease,
    billingRules: warm.billingRules,
    sessionStore: adminSessions,
    coherence: {
      refreshCatalog: () => catalog.refreshAfterMutation(),
      // Editing authorization does not reset a key's already-spent rate-limit window.
      invalidateKey: (keyId: string) => verifier.invalidate(keyId),
      forgetKey: (keyId: string) => {
        verifier.invalidate(keyId)
        limiter.forget(keyId)
      },
    },
  })

  // The recovery probe's transport is the admin plane's "Test now", built just above; until this
  // line no permit can issue (the coordinator starts with the lifecycle), so nothing waits on it.
  recoveryComponents.probe.attach(recoveryProbeSender(admin.testNow))

  // A credential the provider refused may only have needed refreshing, whatever its stored expiry
  // says (prod, 2026-11-06). Off the request path: the writer's own flush, then a detached refresh.
  const refreshFailed = refreshErrorLogger(logger)
  const notRefreshed = parkedRefreshLogger(logger)
  statusWriter.attachParked((accountId) => {
    refresher
      .refreshNow(accountId)
      .then((outcome) => notRefreshed(accountId, outcome))
      .catch((error) => refreshFailed("refresh of a parked account raised", error, accountId))
  })

  const { scheduler } = createRuntimeScheduler(
    deps,
    repositories,
    warm,
    cli,
    telemetry,
    request,
    admin,
    supportedModels,
    vend,
    now,
  )
  const { lifecycle, handOver } = assembleRuntimeLifecycle(
    deps,
    repositories,
    warm,
    cli,
    telemetry,
    request,
    admin,
    refresher,
    scheduler,
  )
  return {
    admin,
    verifier,
    dispatcher,
    catalog,
    health,
    sdkQuota,
    quotaWriter,
    statusWriter,
    models: modelCatalogStore,
    prices,
    billingRule: request.billingRule,
    keyUsage: createKeyDayReader({
      history: createUsageHistoryRepository(database, {
        snapshotStatementTimeoutMs: env.usageRead.keyDayTimeoutMs,
      }),
      catalog,
      now,
      cacheMs: env.usageRead.summaryCacheMs,
      timeoutMs: env.usageRead.keyDayTimeoutMs,
      logger,
    }),
    scheduler,
    metrics,
    vend,
    ownershipReadiness: async () => {
      cli.replicaLease.trackStartupAccounts(
        catalog
          .accounts()
          .filter((account) => account.configDir !== null)
          .map((account) => account.id),
      )
      return cli.replicaLease.startupOwnership()
    },
    start: lifecycle.start,
    endEventStreams: () => vend.events.close(),
    handOver: () => {
      // A recovery probe begun here could no longer reach a Claude account.
      recoveryComponents.closeIssuance()
      return handOver()
    },
    closeAdmission: () => {
      activeRequests.closeAdmission()
      recoveryComponents.closeIssuance()
    },
    stop: async () => {
      vend.stop()
      await lifecycle.stop()
    },
  }
}
