import { createExhaustedWatchRepository } from "@multi-ai-router/db"
import type { RosterDriftSeries } from "../observability/metric-types"
import { IDLE_PROBE_MODELS, schedulerFromEnv } from "../scheduler"
import { createModelAutoAdder, type SupportedModelsWriter } from "../services/accounts"
import { createLastLoginLookup } from "../services/accounts/last-login"
import { describeProvider } from "../services/accounts/providers"
import { billingRuleFor } from "../services/dataplane/billing-rule"
import { readBalance, readPlanQuota, refreshAccountCatalog } from "../services/models"
import { fetchOpenRouterPrices } from "../services/openrouter-prices"
import { DEFAULT_QUOTA_SPENT_THRESHOLD } from "../services/routing"
import type { AdminServices } from "../types"
import type { createCliResources } from "./cli-resources"
import { recoveryProbeSender } from "./recovery"
import type { createRequestServices } from "./request-services"
import type { createRuntimeRepositories } from "./runtime-repositories"
import type { createRuntimeTelemetry } from "./runtime-telemetry"
import type { RuntimeDeps } from "./runtime-types"
import type { VendPlane } from "./vend"
import type { createWarmState } from "./warm-state"
export function createRuntimeScheduler(
  deps: RuntimeDeps,
  repositories: ReturnType<typeof createRuntimeRepositories>,
  warm: ReturnType<typeof createWarmState>,
  cli: ReturnType<typeof createCliResources>,
  telemetry: ReturnType<typeof createRuntimeTelemetry>,
  request: ReturnType<typeof createRequestServices>,
  admin: AdminServices,
  supportedModels: SupportedModelsWriter,
  vend: Pick<VendPlane, "leaseSweep" | "vendRefill">,
  now: () => Date,
) {
  const { env, logger } = deps
  const {
    sessions,
    usageRecords,
    auditEvents,
    keyTombstones,
    oauthStates,
    usageHistory,
    usageReports,
    accounts,
    scheduledTasks,
    modelCatalog,
    modelTries,
    schedulerLock,
    balances,
  } = repositories
  const { health, catalog, recoveryComponents, modelCatalogStore } = warm
  const { configDirs, transcripts, credentialFreshness, credentialReader } = cli
  const { adminSessions, metrics } = telemetry
  const {
    usageGaugeProbe,
    backgroundStartGuard,
    cooldownRecheckGuard,
    catalogRefreshDeps,
    egressCheckNudge,
  } = request
  // Built AFTER the admin plane, not before: the keepalive sweep spends the admin plane's own
  // "Test now" rather than a second probe of its own, so a scheduled probe and an operator's button
  // press share one cooldown, one subprocess gate, and one audit kind. Nothing between the two
  // needed the scheduler, so this is an ordering, not an indirection.
  const scheduler = schedulerFromEnv({
    sessions,
    usageRecords,
    auditEvents,
    keyTombstones,
    usageReportRows: usageReports,
    // The same service the admin endpoints use, so a stored report and a preview share a builder.
    usageReports: admin.usageReports,
    // The same delivery instance the re-send route uses: one claim path, one cap, one audit kind.
    usageReportDelivery: admin.usageReportDelivery,
    oauthStates,
    history: usageHistory,
    accounts,
    scheduledTasks,
    health,
    configDirs,
    transcripts,
    adminSessions,
    testAccount: async (accountId, model, expectedAccount) => {
      const result = await admin.testNow.test(accountId, {
        model,
        confirmed: true,
        backgroundExpectedAccount: expectedAccount,
      })
      // A refusal (`ok: false`) is a validation outcome — an unknown id, a provider with no
      // implementation. Reported as "not tested" rather than as a failed account, because nothing
      // was sent and the account said nothing about itself.
      return result.ok ? result.value : { tested: false }
    },
    // Free, and asked before anything is billed: a credential that is already dead fails the
    // test for a reason only a human can fix.
    ...(admin.authProbe === undefined ? {} : { authProbe: admin.authProbe }),
    // The free half's usage read: a turn-free query per logged-in subscription, so an account
    // nothing routed to today still shows real percentages. Bounded by the same semaphore.
    usageProbe: (account) =>
      usageGaugeProbe.read({
        accountId: account.id,
        configDir: configDirs.pathFor(account.id),
        beforeBackgroundUpstreamStart: backgroundStartGuard(account),
      }),
    probeModels: IDLE_PROBE_MODELS,
    // Metadata, never a token: one boolean per account, from the same gate every spawn site asks.
    // It is what lets the sweep warm a cold credential with a real turn *before* its turn-free
    // gauge read, instead of ending a subprocess mid-refresh.
    credentialCold: async (account) =>
      describeProvider(account.provider).requiresConfigDir
        ? credentialFreshness.wouldRefresh(account.id)
        : false,
    // The same ownership-guarded reader the freshness gate uses: timestamps and a presence flag,
    // never a token. Feeds the access-token keepalive and the daily login-lifetime warn line.
    credentialMetadata: (account) => credentialReader.read(configDirs.pathFor(account.id)),
    lastLogins: createLastLoginLookup(auditEvents),
    modelCatalog,
    // Hourly and free: a listing costs no tokens and spends no quota window. It writes
    // `model_catalog`, which routing never reads, and extends a non-empty `supported_models`
    // add-only, through the admin plane's own writer (one row lock, one audit kind).
    refreshCatalog: (account, at) => refreshAccountCatalog(catalogRefreshDeps, account, at),
    autoAddModels: createModelAutoAdder(
      supportedModels,
      billingRuleFor(warm.billingRules, null, { unknownPrice: "refuse" }),
    ),
    // A model newer than the image, on an account with no listing: "Test now" again, behind the same
    // start guard as the idle sweep, so a cooling, spent or signed-out account is never asked.
    modelDiscovery: {
      catalog: modelCatalog,
      tries: modelTries,
      ask: async (account, model) => {
        const result = await admin.testNow.test(account.id, {
          model,
          confirmed: true,
          backgroundExpectedAccount: account,
          backgroundTrigger: "model_discovery",
        })
        return result.ok ? result.value : { tested: false }
      },
      onChanged: () => modelCatalogStore.refreshAfterMutation(),
      now,
    },
    // The same two seams the rest of the router's looks go through: "Test now" for a real request,
    // and the turn-free gauge for a subscription. Only the start guard is its own.
    cooldownRecheck: {
      accounts: () => catalog.accounts(),
      snapshot: (id) => recoveryComponents.access.currentSnapshot(id),
      rows: accounts,
      // The exhausted re-test ladder survives a restart (07.6).
      exhaustedWatches: createExhaustedWatchRepository(deps.database),
      health,
      send: recoveryProbeSender(admin.testNow),
      startGuard: cooldownRecheckGuard,
      usage: (account) =>
        usageGaugeProbe.read({
          accountId: account.id,
          configDir: configDirs.pathFor(account.id),
          beforeBackgroundUpstreamStart: cooldownRecheckGuard(account),
        }),
      models: IDLE_PROBE_MODELS,
      billingRule: billingRuleFor(warm.billingRules, null),
      quotaSpentThreshold: DEFAULT_QUOTA_SPENT_THRESHOLD,
      // The operator's "Re-check now", pressed on the bounded clock rule 7 gives `exhausted`. A
      // claim not taken (an operator's check holds it, or the cooldown runs) and an account deleted
      // since the tick read the catalog are no re-test and no failure of the task.
      recheckExhausted: async (accountId) => {
        const result = await admin.recheck.recheck(accountId, "exhausted_recheck")
        if (result.ok) return result.value.rechecked ? "rechecked" : "refused"
        if (result.failure.status === 404) return "refused"
        throw new Error(
          `exhausted re-test of account ${accountId} was refused: ${result.failure.code} — ${result.failure.message}`,
        )
      },
    },
    // One free GET per account, through the catalog sweep's own credential and fetch seams.
    planQuotaRead: {
      accounts: () => catalog.accounts(),
      read: (account) => readPlanQuota({ ...catalogRefreshDeps, health, now }, account),
    },
    // One free GET per account, the same seams again; its snapshot is a display fact only.
    balanceRead: {
      accounts: () => catalog.accounts(),
      balances,
      read: (account, signal) =>
        readBalance({ ...catalogRefreshDeps, balances, now }, account, signal),
    },
    egressProxyCheck: {
      // Accounts a request found unanswered through their proxy are checked first (`nudge.ts`).
      sweep: (ctx) => admin.egressProxies.sweep({ ...ctx, nudged: egressCheckNudge.take() }),
      intervalMs: env.egressProxy.checkIntervalMinutes * 60_000,
    },
    poolReap: { pools: repositories.pools, reaper: admin.poolReaper },
    // Only with a billing rule: nothing else reads the list. A free, unauthenticated GET.
    ...(!env.readsOpenRouterPrices
      ? {}
      : {
          openRouterPriceRefresh: {
            fetchPrices: (signal: AbortSignal) =>
              fetchOpenRouterPrices(
                {
                  fetch: (url, init) => fetch(url, init),
                  timeoutMs: env.failover.upstreamTimeoutMs,
                  maxResponseBytes: env.modelListingMaxBytes,
                },
                signal,
              ),
            prices: repositories.openRouterPrices,
            intervalMs: env.openRouterPriceRefreshHours * 3_600_000,
          },
        }),
    leaseSweep: vend.leaseSweep,
    vendRefill: vend.vendRefill,
    // Only when a roster is configured: the key is omitted entirely otherwise, so the registry sees
    // `undefined` and builds no `pool_roster_check` task. `listSummaries` is the ciphertext-free
    // read, so a drift check never loads an account's credential to learn its label.
    ...(env.poolRoster === null
      ? {}
      : {
          poolRosterCheck: {
            roster: env.poolRoster,
            pools: repositories.pools,
            accounts,
            recordDrift: (items: readonly RosterDriftSeries[]) => metrics.setRosterDrift(items),
          },
        }),
    env,
    schedulerLock,
    logger,
    now,
    onConfiguredTasks: (tasks) => metrics.seedTaskFailures(tasks),
    onTick: (result) => metrics.observeTask(result),
  })

  // The early run is the task's own tick: same advisory lock, same run record, never two at once.
  egressCheckNudge.attach(async () => {
    const result = await scheduler.runNow("egress_proxy_check")
    return result.status === "success" || result.status === "partial"
  })

  return { scheduler }
}
