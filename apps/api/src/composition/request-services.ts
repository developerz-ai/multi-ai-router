import {
  createSdkInvoker,
  createSdkModelLister,
  createSdkUsageGaugeProbe,
  HTTP_DRIVERS,
} from "../providers"
import { fastProfileState } from "../providers/claude-fast/availability"
import { readFastCredential } from "../providers/claude-fast/credential"
import { createFastCredentialCache } from "../providers/claude-fast/credential-cache"
import { fastUnavailable } from "../providers/claude-fast/fallback"
import { createFastInvoker } from "../providers/claude-fast/invoker"
import { UpstreamAdmissionRefused } from "../providers/upstream-admission"
import { createEgressCheckNudge } from "../services/accounts/egress/nudge"
import type { createCredentialCipherFromEnv } from "../services/crypto/fromEnv"
import { createReasoningSealer } from "../services/crypto/reasoning-seal"
import {
  createDispatcher,
  createRateLimiter,
  createRouterKeyVerifier,
  sessionStoreFromEnv,
  stampLastUsed,
} from "../services/dataplane"
import { createActiveRequestRegistry } from "../services/dataplane/active-requests"
import { repositoryCandidateLoader } from "../services/dataplane/auth/scope"
import {
  type CatalogRefreshDeps,
  createClientReleaseLookup,
  createSubscriptionModelRefresh,
  refreshAccountCatalog,
} from "../services/models"
import { DEFAULT_QUOTA_SPENT_THRESHOLD } from "../services/routing"
import { createWarmBackgroundStartGuard } from "./background-admission"
import type { createCliResources } from "./cli-resources"
import { generationOwnedCredentials } from "./credential-ownership"
import { dispatchOptionsFromEnv } from "./dispatch-options"
import { ownedInvoker } from "./owned-invoker"
import type { createRuntimeRepositories } from "./runtime-repositories"
import type { createRuntimeTelemetry } from "./runtime-telemetry"
import type { RuntimeDeps } from "./runtime-types"
import type { createWarmState } from "./warm-state"

export function createRequestServices(
  deps: RuntimeDeps,
  repositories: ReturnType<typeof createRuntimeRepositories>,
  warm: ReturnType<typeof createWarmState>,
  cli: ReturnType<typeof createCliResources>,
  telemetry: ReturnType<typeof createRuntimeTelemetry>,
  cipher: ReturnType<typeof createCredentialCipherFromEnv>,
  now: () => Date,
) {
  const { env, logger } = deps
  const { accounts, keys, sessions, modelCatalog } = repositories
  const { recoveryComponents, catalog, health, sdkQuota, prices, modelCatalogStore } = warm
  const { ownership, sdkConcurrency, credentialFreshness } = cli
  const { usageGauge, usage, metrics } = telemetry
  // --- data plane -----------------------------------------------------------
  const verifier = createRouterKeyVerifier({
    // Prefix row and scope targets in one statement: a miss is one indexed query, scoped or not.
    loadCandidates: repositoryCandidateLoader(keys),
    cipher,
    cache: {
      maxEntries: env.dataPlane.keyCacheMax,
      ttlMs: env.dataPlane.keyCacheTtlSeconds * 1_000,
      negativeTtlMs: env.dataPlane.keyCacheNegativeTtlSeconds * 1_000,
      negativeMaxEntries: env.keyVerification.negativeCacheMax,
      maxPendingLoads: env.keyVerification.maxPendingLoads,
      staleOnErrorMs: env.keyVerification.staleOnErrorSeconds * 1_000,
    },
    // Fired, never awaited: `lastUsedAt` is reporting, and a request must not wait on it.
    onVerified: stampLastUsed(keys, logger, now),
  })

  // Per replica by design (`limits.ts`); sized off the key cache — one window per verified key.
  const limiter = createRateLimiter({ maxKeys: env.dataPlane.keyCacheMax })

  // Postgres is the truth, the LRU pair in front of it is the cache. A binding says where a
  // conversation physically lives upstream, so no policy may overrule it and no hash recomputes it.
  const sessionStore = sessionStoreFromEnv({
    env,
    repository: sessions,
    logger,
    now,
    ...(cli.sessionCarrier === undefined ? {} : { carrier: cli.sessionCarrier }),
    // Without the fleet-wide gate each replica's local claim is invisible to the others: a resume
    // landing off its owner would quietly start a cold session. The refusal is logged by the store.
    claimLock: repositories.sdkSessionClaimLock,
  })
  let backgroundAdmissionOpen = true
  const backgroundAdmission = {
    accounts,
    catalog,
    access: recoveryComponents.access,
    now,
    quotaSpentThreshold: DEFAULT_QUOTA_SPENT_THRESHOLD,
    logger,
    accepting: () => backgroundAdmissionOpen,
  }
  const backgroundStartGuard = (
    expected: Parameters<typeof createWarmBackgroundStartGuard>[1],
    signal?: AbortSignal,
  ) => createWarmBackgroundStartGuard(backgroundAdmission, expected, signal)
  const cooldownRecheckGuard = (expected: Parameters<typeof createWarmBackgroundStartGuard>[1]) =>
    createWarmBackgroundStartGuard({ ...backgroundAdmission, admitCooling: true }, expected)

  // The Claude subscription transport, over the semaphore pair above. Its quota store is built
  // with the rest of the warm state, since `HealthStore.reset` has to be able to clear it.
  const invokeSdk = ownedInvoker(
    cli.replicaLease,
    createSdkInvoker({
      ownerLaunch: ownership.ownerLaunch,
      concurrency: sdkConcurrency,
      freshness: credentialFreshness,
      cliPathOverride: env.claudeCliPath,
      usageGauge,
      pacing: {
        idleMs: env.claudeSdkPacing.streamIdleMs,
        heartbeatMs: env.claudeSdkPacing.streamHeartbeatMs,
      },
      denyHoldMs: env.claudeSdkPacing.denyHoldMs,
      teardownMs: env.claudeSdkPacing.teardownMs,
      onIgnoredOption: (detail) =>
        logger.debug("subscription request option dropped", {
          component: "claude-sdk",
          field: detail.field,
          value: detail.value,
        }),
    }),
  )
  const fastRequested = env.claudeFastMode || env.claudeFastOnly
  const fastProfile = fastRequested ? fastProfileState(env.claudeCliPath) : "disabled"
  const fastEnabled = fastProfile === "verified"
  if (fastRequested && !fastEnabled)
    logger.warn("Claude fast mode profile is unverified for this CLI/runtime", {
      sdkFallback: !env.claudeFastOnly,
      component: "claude-fast",
      reason: fastProfile,
    })
  if (fastEnabled)
    logger.info("Claude subscription inference uses direct HTTP", {
      component: "claude-fast",
      profile: fastProfile,
    })
  // The fenced read spawns two processes; it runs only when `.credentials.json` changed (05.2).
  const fastCredentials = generationOwnedCredentials(
    createFastCredentialCache({
      read: (accountId, configDir) =>
        ownership.withMetadataOwner(accountId, () => readFastCredential(configDir)),
      now: () => now().getTime(),
      admitted: (accountId) => ownership.isRevoked?.(accountId) !== true,
    }),
    cli.replicaLease,
  )
  const fastInvoker = fastEnabled
    ? createFastInvoker({
        ...(env.claudeFastOnly ? {} : { sdk: invokeSdk }),
        concurrency: sdkConcurrency,
        errorMaxBytes: env.failover.upstreamErrorMaxBytes,
        now: () => now().getTime(),
        credential: (accountId, configDir) => {
          if (configDir !== cli.configDirs.pathFor(accountId)) throw new UpstreamAdmissionRefused()
          return fastCredentials.read(accountId, configDir)
        },
        forgetCredential: (accountId) => fastCredentials.forget(accountId),
        nativeSchemaTimeoutMs: env.claudeSdkPacing.fastNativeSchemaTimeoutMs,
        nativeSchemaMemoSize: env.claudeSdkPacing.fastNativeSchemaMemoSize,
        dropLogWindowMs: env.translation.dropLogWindowSeconds * 1_000,
        logger,
        resolveModel: (accountId, model) => {
          if (model.startsWith("claude-")) return model
          const tag = model.endsWith("[1m]") ? "[1m]" : ""
          const alias = tag ? model.slice(0, -4) : model
          const descriptor = modelCatalogStore.describe(accountId, alias)
          return descriptor?.listingSource === "live" && descriptor.resolvedModel
            ? `${descriptor.resolvedModel}${tag}`
            : null
        },
        // Counted; the invoker itself warns once per account and reason (05.12).
        onFallback: (reason) => metrics.observeFastFallback(reason),
      })
    : undefined
  const invokeSubscription = fastInvoker
    ? ownedInvoker(cli.replicaLease, fastInvoker)
    : env.claudeFastOnly
      ? async () => fastUnavailable("profile")
      : invokeSdk
  const usageGaugeProbe = createSdkUsageGaugeProbe({
    ownerLaunch: ownership.ownerLaunch,
    gauge: usageGauge,
    concurrency: sdkConcurrency,
    freshness: credentialFreshness,
    cliPathOverride: env.claudeCliPath,
    // The handshake bound the model lister uses too: a subprocess start, not a model's answer.
    timeoutMs: env.failover.upstreamTimeoutMs,
  })

  // What a Claude subscription can be asked for, read from the Agent SDK's handshake over the same
  // subprocess gate — a subscription has no HTTP listing, and without this a pool of them answers
  // `GET /v1/models` with `data: []` (`providers/claude-sdk/model-list.ts`).
  const sdkModelLister = createSdkModelLister({
    ownerLaunch: ownership.ownerLaunch,
    concurrency: sdkConcurrency,
    freshness: credentialFreshness,
    cliPathOverride: env.claudeCliPath,
    onUnavailable: (reason, detail) =>
      logger.info("subscription model listing unavailable", {
        component: "model-catalog",
        reason,
        ...(detail === "" ? {} : { detail }),
      }),
  })
  // One refresh for both transports, built once so the sweep and the login-completion hook can
  // never disagree about what a refresh is. Free, off the request path, and it writes
  // `model_catalog` alone — the sweep's add-only `supported_models` step is separate.
  // One per process, shared with "Discover models" (`admin.ts`): the Codex CLI release its listing
  // is gated on, looked up instead of pinned (`services/models/client-release.ts`).
  // Each release's failed series exists at 0 from boot, so the first failure is an increase.
  metrics.seedClientReleaseLookups(
    HTTP_DRIVERS.flatMap((driver) => driver.modelListing?.clientRelease?.name ?? []),
  )
  const clientRelease = createClientReleaseLookup({
    fetch: (url, init) => fetch(url, init),
    timeoutMs: env.clientReleaseTimeoutSeconds * 1_000,
    maxResponseBytes: env.modelListingMaxBytes,
    refreshMs: env.clientReleaseRefreshMinutes * 60_000,
    reasonMaxChars: env.logReasonMaxChars,
    now,
    logger: logger.child({ component: "model-catalog" }),
    observe: (release, outcome) => metrics.observeClientReleaseLookup(release, outcome),
  })
  const catalogRefreshDeps: CatalogRefreshDeps = {
    catalog: modelCatalog,
    cipher,
    timeoutMs: env.failover.upstreamTimeoutMs,
    maxResponseBytes: env.modelListingMaxBytes,
    clientRelease,
    fetch: (request, init) => fetch(request, init),
    subscription: {
      lister: sdkModelLister,
      timeoutMs: env.failover.upstreamTimeoutMs,
      logger: logger.child({ component: "model-catalog" }),
    },
  }
  // For the moment a login completes: refresh that account now and warm the store, so the console
  // and the pool's clients see its models before the sweep's next tick.
  const refreshSubscriptionModels = createSubscriptionModelRefresh({
    accounts,
    refresh: (account, at) => refreshAccountCatalog(catalogRefreshDeps, account, at),
    onRefreshed: () => modelCatalogStore.refreshAfterMutation(),
    logger: logger.child({ component: "model-catalog" }),
    now,
  })

  const activeRequests = createActiveRequestRegistry(env.relayLifetimes)
  // Fed by the data plane, drained by `egress_proxy_check`; the scheduler attaches itself once built.
  const egressCheckNudge = createEgressCheckNudge({
    delayMs: env.egressProxy.nudgeDelayMs,
    minGapMs: env.egressProxy.nudgeMinGapSeconds * 1_000,
    logger,
  })
  const dispatcher = createDispatcher({
    accountEligible: cli.replicaLease.eligible,
    modelMetadata: modelCatalogStore,
    // Derived once from ENCRYPTION_KEY under its own HKDF label; never the encryption key itself.
    reasoningSealer: createReasoningSealer(env.encryptionKey),
    ...(warm.openRouterPriceStore === undefined
      ? {}
      : { openRouterPrices: warm.openRouterPriceStore }),
    activeRequests,
    recovery: recoveryComponents.access,
    catalog,
    health,
    cipher,
    usage,
    limiter,
    invokeSdk: invokeSubscription,
    sdkIsHttp: fastInvoker !== undefined || env.claudeFastOnly,
    quota: sdkQuota,
    // With `sdkIsHttp` the store is read only for a turn that falls back to the SDK: a direct turn
    // carries its full history and resolves no plan, claim or binding (`sdk-deferred-turn.ts`).
    sessions: sessionStore,
    // Synchronous, warm, and the whole reason the book exists: an attempt is priced on the request
    // path, so a lookup that could await a query would put Postgres on it.
    prices: prices.lookup,
    logger,
    onRequest: (sample) => metrics.observeRequest(sample),
    onBindingWait: (milliseconds) => metrics.observeBindingWait(milliseconds),
    onProxyUnanswered: (accountId) => egressCheckNudge.nudge(accountId),
    // One tested mapping from parsed env to dispatcher behavior — see `dispatch-options.ts`.
    options: dispatchOptionsFromEnv(env),
  })

  return {
    verifier,
    limiter,
    sessionStore,
    backgroundStartGuard,
    cooldownRecheckGuard,
    invokeSdk,
    usageGaugeProbe,
    catalogRefreshDeps,
    clientRelease,
    refreshSubscriptionModels,
    activeRequests,
    dispatcher,
    egressCheckNudge,
    closeBackgroundAdmission: () => {
      backgroundAdmissionOpen = false
    },
  }
}
