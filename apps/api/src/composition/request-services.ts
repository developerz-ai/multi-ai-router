import { createSdkInvoker, createSdkModelLister, createSdkUsageGaugeProbe } from "../providers"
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
  repositoryCandidateLoader,
  sessionStoreFromEnv,
  stampLastUsed,
} from "../services/dataplane"
import { createActiveRequestRegistry } from "../services/dataplane/active-requests"
import { billingRuleFor } from "../services/dataplane/billing-rule"
import type { CeilingKey } from "../services/dataplane/price-ceiling"
import {
  type CatalogRefreshDeps,
  createSubscriptionModelRefresh,
  refreshAccountCatalog,
} from "../services/models"
import { DEFAULT_QUOTA_SPENT_THRESHOLD } from "../services/routing"
import { createWarmBackgroundStartGuard } from "./background-admission"
import type { createCliResources } from "./cli-resources"
import { createClientReleaseLookupFromEnv } from "./client-release"
import { generationOwnedCredentials } from "./credential-ownership"
import { createDirectoryTurns } from "./directory-turns"
import { dispatchOptionsFromEnv } from "./dispatch-options"
import { announceFastProfile } from "./fast-profile"
import { createKeyAdmission } from "./key-admission"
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

  // Standalone admission and its key-revocation forget hook stay local.
  const limiter = createRateLimiter({ maxKeys: env.dataPlane.keyCacheMax })
  const { keyRights, startKeyRights } = createKeyAdmission(env.dataPlane, keys, now)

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

  // Which turns still need an Account's directory, read by the hand-over of a leaving process.
  const directoryTurns = createDirectoryTurns()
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
    { turns: directoryTurns },
  )
  const fastProfile = announceFastProfile(env, logger)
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
  const fastInvoker =
    fastProfile === "verified"
      ? createFastInvoker({
          ...(env.claudeFastOnly ? {} : { sdk: invokeSdk }),
          concurrency: sdkConcurrency,
          errorMaxBytes: env.failover.upstreamErrorMaxBytes,
          now: () => now().getTime(),
          credential: (accountId, configDir) => {
            if (configDir !== cli.configDirs.pathFor(accountId))
              throw new UpstreamAdmissionRefused()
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
    ? ownedInvoker(cli.replicaLease, fastInvoker, {
        turns: directoryTurns,
        until: "upstream-start",
      })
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
  const clientRelease = createClientReleaseLookupFromEnv(env, logger, metrics, now)
  // One refresh for both transports, built once so the sweep and the login-completion hook can
  // never disagree about what a refresh is. Free, off the request path, and it writes
  // `model_catalog` alone — the sweep's add-only `supported_models` step is separate.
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
  // One tested mapping from parsed env to dispatcher behavior — see `dispatch-options.ts`.
  const dispatchOptions = dispatchOptionsFromEnv(env)
  const dispatcher = createDispatcher({
    accountOwners: cli.replicaLease,
    modelMetadata: modelCatalogStore,
    // Derived once from ENCRYPTION_KEY under its own HKDF label; never the encryption key itself.
    reasoningSealer: createReasoningSealer(env.encryptionKey),
    billingRules: warm.billingRules,
    activeRequests,
    recovery: recoveryComponents.access,
    catalog,
    health,
    cipher,
    usage,
    limiter,
    ...(keyRights === undefined ? {} : { sharedKeyRateCheck: keyRights.check }),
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
    options: dispatchOptions,
  })

  return {
    claudeTransport: {
      fastMode: env.claudeFastMode,
      fastOnly: env.claudeFastOnly,
      profile: fastProfile,
    } as const,
    verifier,
    limiter,
    keyRights,
    startKeyRights,
    sessionStore,
    backgroundStartGuard,
    cooldownRecheckGuard,
    invokeSdk,
    directoryTurns,
    usageGaugeProbe,
    catalogRefreshDeps,
    clientRelease,
    refreshSubscriptionModels,
    activeRequests,
    dispatcher,
    // The dispatcher's own rules, so a listing and a request agree.
    billingRule: (key: CeilingKey) => billingRuleFor(warm.billingRules, key),
    egressCheckNudge,
    closeBackgroundAdmission: () => {
      backgroundAdmissionOpen = false
    },
  }
}
