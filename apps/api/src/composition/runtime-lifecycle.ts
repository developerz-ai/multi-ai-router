import { describeError } from "@multi-ai-router/core"
import type { Scheduler } from "../scheduler"
import type { AdminServices } from "../types"
import type { createAdminPlane } from "./admin"
import type { createCliResources } from "./cli-resources"
import { createRuntimeLifecycle } from "./lifecycle"
import type { createRequestServices } from "./request-services"
import type { createRuntimeRepositories } from "./runtime-repositories"
import type { createRuntimeTelemetry } from "./runtime-telemetry"
import type { RuntimeDeps } from "./runtime-types"
import type { createWarmState } from "./warm-state"
export function assembleRuntimeLifecycle(
  deps: RuntimeDeps,
  repositories: ReturnType<typeof createRuntimeRepositories>,
  warm: ReturnType<typeof createWarmState>,
  cli: ReturnType<typeof createCliResources>,
  telemetry: ReturnType<typeof createRuntimeTelemetry>,
  request: ReturnType<typeof createRequestServices>,
  admin: AdminServices,
  refresher: ReturnType<typeof createAdminPlane>["refresher"],
  scheduler: Scheduler,
) {
  const { logger } = deps
  const { schedulerLock, refreshLock, sdkSessionClaimLock } = repositories
  const {
    catalog,
    prices,
    modelCatalogStore,
    openRouterPriceStore,
    recoveryComponents,
    quotaWriter,
    statusWriter,
    breakerWriter,
  } = warm
  const { ownership, replicaLease } = cli
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined
  let reconciling: Promise<void> | undefined
  let closing = false
  let drainUncertain = false
  const drain = async (task: () => Promise<void>) => {
    try {
      await task()
    } catch (error) {
      drainUncertain = true
      throw error
    }
  }
  const { usage, unownedAccounts } = telemetry
  const reconcile = async () => {
    const ids = catalog
      .accounts()
      .filter((account) => account.configDir !== null)
      .map((account) => account.id)
    // Before startup completes, track the current catalog; afterward readiness stays latched.
    replicaLease.trackStartupAccounts(ids)
    await replicaLease.reconcile(ids)
    unownedAccounts.check()
  }
  const scheduleReconcile = () => {
    if (closing) return
    reconcileTimer = setTimeout(() => {
      reconciling = reconcile()
        .catch((error: unknown) => {
          logger.warn("account ownership reconciliation failed", {
            component: "runtime",
            error: describeError(error, Number.POSITIVE_INFINITY),
          })
        })
        .finally(scheduleReconcile)
    }, deps.env.cliOwnership.replicaLease.heartbeatMs)
  }
  const { activeRequests, directoryTurns } = request
  const stopReconciling = () => {
    closing = true
    clearTimeout(reconcileTimer)
  }
  const stopScheduler = () => {
    request.egressCheckNudge.stop()
    return drain(() => scheduler.stop())
  }
  let handingOver: Promise<void> | undefined
  let handedOver = false
  /**
   * Gives the config-dir accounts to the process replacing this one, each as soon as no turn here
   * needs its directory, while the answers already streaming go on for as long as the HTTP drain
   * lets them. Without it the successor would serve no Claude account until the last stream here
   * had ended.
   *
   * Only for a process whose listener is closed: it owns nothing afterwards. Background work that
   * could spawn a CLI ends first, turns are waited for and never cut, and an Account whose work did
   * not end cleanly stays leased here until `stop`.
   */
  const handOver = () => {
    handingOver ??= (async () => {
      stopReconciling()
      request.closeBackgroundAdmission()
      await request.keyRights?.stop()
      await Promise.all([stopScheduler(), drain(() => admin.connect.stop()), reconciling])
      const kept = await ownership.handOver(directoryTurns)
      handedOver = kept.length === 0
      logger.info("claude accounts handed over; open responses go on", {
        component: "runtime",
        kept: kept.length,
      })
    })().catch((error: unknown) => {
      logger.error("claude accounts not handed over early; they are released at exit", {
        component: "runtime",
        error: describeError(error, Number.POSITIVE_INFINITY),
      })
    })
    return handingOver
  }
  const lifecycle = createRuntimeLifecycle({
    logger,
    start: async (assertStarting) => {
      // Awaited: an empty catalog would look exactly like a deployment with no accounts.
      await catalog.refresh()
      await request.startKeyRights()
      assertStarting()
      replicaLease.start()
      // Complete the initial snapshot in bounded batches before any background reader starts.
      const count = catalog.accounts().filter((account) => account.configDir !== null).length
      for (let offset = 0; offset < count; offset += deps.env.cliOwnership.replicaLease.batchSize) {
        reconciling = reconcile()
        await reconciling
        assertStarting()
      }
      scheduleReconcile()
      catalog.start()
      recoveryComponents?.coordinator.start()
      // Awaited for the weaker reason: an unloaded book prices off the shipped table, which is
      // wrong rather than absent, and a spend column that corrects itself a second later is worse
      // than one that was right from the first request.
      await prices.refresh()
      assertStarting()
      prices.start()
      // Not awaited, and the one warm store here that genuinely need not be: an unloaded model
      // catalog temporarily thins listings and uses the configured translation cap fallback.
      // Neither needs a boot failure while catalog metadata is unavailable.
      void modelCatalogStore.refresh().catch((error: unknown) => {
        logger.warn("model catalog did not load at boot", {
          component: "runtime",
          error: describeError(error, Number.POSITIVE_INFINITY),
        })
      })
      modelCatalogStore.start()
      // Not awaited either: without the list the billing rule knows no price, and `max_price`
      // still rides every capped request.
      void openRouterPriceStore?.refresh().catch((error: unknown) => {
        logger.warn("openrouter prices did not load at boot", {
          component: "runtime",
          error: describeError(error, Number.POSITIVE_INFINITY),
        })
      })
      openRouterPriceStore?.start()
      usage.start()
      quotaWriter.start()
      statusWriter.start()
      breakerWriter.start()
      // Synchronous by design: the first sweep is not a boot precondition.
      scheduler.start()
      // Awaited: rebuilt from `tokenExpiresAt`, so a token that expired during downtime is due now.
      await refresher.start()
      assertStarting()
      logger.info("runtime ready", {
        component: "runtime",
        accounts: catalog.accounts().length,
        pools: catalog.pools().length,
      })
    },
    phases: [
      [
        { name: "request-admission", run: () => activeRequests.closeAdmission() },
        { name: "key-rate-rights", run: () => request.keyRights?.stop() },
        {
          name: "replica-reconciliation",
          run: () => {
            stopReconciling()
            replicaLease.closeAdmission()
          },
        },
        {
          name: "background-admission",
          run: () => {
            request.closeBackgroundAdmission()
          },
        },
        { name: "account-connect-admission", run: () => admin.connect.closeAdmission() },
        { name: "cli-owner-admission", run: () => ownership.closeAdmission() },
        { name: "catalog-timers", run: () => catalog.stop() },
        { name: "price-timers", run: () => prices.stop() },
        { name: "model-catalog-timers", run: () => modelCatalogStore.stop() },
        { name: "openrouter-price-timers", run: () => openRouterPriceStore?.stop() },
      ],
      [
        { name: "active-requests", run: () => drain(() => activeRequests.stop()) },
        { name: "account-connect", run: () => drain(() => admin.connect.stop()) },
        {
          name: "recovery-coordinator",
          run: () => drain(() => recoveryComponents.coordinator.stop()),
        },
        { name: "scheduler", run: stopScheduler },
        { name: "credential-refresher", run: () => drain(() => refresher.stop()) },
      ],
      [
        {
          name: "cli-owners",
          run: async () => {
            if (handedOver) return
            if (drainUncertain) {
              await replicaLease.stop(async () => {
                throw new Error("runtime drain uncertain; lease release refused")
              })
              return
            }
            try {
              await reconciling
            } catch {
              await replicaLease.stop(async () => {
                throw new Error("ownership reconciliation uncertain")
              })
              return
            }
            await ownership.stop()
          },
        },
      ],
      [
        { name: "scheduler-lock-pool", run: () => schedulerLock.close() },
        { name: "refresh-lock-pool", run: () => refreshLock.close() },
        { name: "sdk-session-claim-lock-pool", run: () => sdkSessionClaimLock.close() },
      ],
      [
        { name: "usage-writer", run: () => usage.stop() },
        { name: "quota-writer", run: () => quotaWriter.stop() },
        { name: "status-writer", run: () => statusWriter.stop() },
        { name: "breaker-writer", run: () => breakerWriter.stop() },
      ],
    ],
  })

  return { lifecycle, handOver }
}
