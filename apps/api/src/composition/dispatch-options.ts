import type { Env } from "../config/env"
import type { DispatchOptions } from "../services/dataplane"
import { createThinkingDefaultMatcher } from "../services/translate"

/**
 * The one place parsed env becomes dispatcher behavior.
 *
 * Extracted from `createRuntime` so the mapping is unit-testable without a database or a booted
 * server: `ROUTING_BOUND_ACCOUNT_COOLING_DOWN` and its siblings were parsed at boot and consumed
 * only inside the full production wiring, which no test exercised — the exact shape of the
 * `ROUTING_FAILURE_THRESHOLD` bug (`services/dataplane/health.ts`, `HealthStoreOptions`).
 */

/**
 * `FailoverConfig` fields this file reads ahead of the env schema shipping them. Optional and
 * absent-tolerant on purpose: the routing layer holds the default, so the mapping compiles and
 * behaves correctly before the key lands, and starts honoring it the moment it does — with no
 * second edit here to forget.
 */
type PendingFailoverEnv = Env["failover"] & {
  /** `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` — see `routing/no-candidates.ts`. */
  readonly unknownResetRetryAfterSeconds?: number
}

export function dispatchOptionsFromEnv(env: Env): DispatchOptions {
  const failover: PendingFailoverEnv = env.failover
  return {
    // Absent stays absent: the routing layer reads "no ceiling" as "every eligible account", which
    // is a bound only it can compute (`routing/failover.ts`, `maxAttempts`). Writing a number here
    // would be this file inventing a pool size.
    failover: {
      ...(failover.maxAttempts === undefined ? {} : { maxAttempts: failover.maxAttempts }),
      overloadRetries: failover.overloadRetries,
      overloadRetryBaseMs: failover.overloadRetryBaseMs,
      connectionRetries: failover.connectionRetries,
      connectionRetryMs: failover.connectionRetryMs,
      gatewayRetryWithinMs: failover.gatewayRetryWithinMs,
      modelThrottleWaitMs: failover.modelThrottleWaitMs,
    },
    selection: {
      boundAccountCoolingDown: failover.boundAccountCoolingDown,
      // Waiting on a bound account only protects a transcript the carry would move anyway.
      carryBoundSessions: env.claudeSdkSessionCarry.enabled,
      ...(failover.unknownResetRetryAfterSeconds === undefined
        ? {}
        : { unknownResetRetryAfterSeconds: failover.unknownResetRetryAfterSeconds }),
    },
    // A request held only by the router's own recovery bookkeeping waits for the permit instead of
    // answering 429 (`dataplane/recovery-wait.ts`); polled on the coordinator's own tick.
    recoveryWait: {
      budgetMs: env.recovery.requestWaitMs,
      probeBudgetMs: env.recovery.probeWaitMs,
      modelThrottleBudgetMs: failover.modelThrottleWaitMs,
      ownerBudgetMs: env.cliOwnership.replicaLease.ownerWaitMs,
      intervalMs: env.recovery.intervalMs,
    },
    bufferedBodyMaxBytes: env.upstreamBufferedBodyMaxBytes,
    maxTranslationSseFrameBytes: env.translation.maxSseFrameBytes,
    translationDropLogWindowMs: env.translation.dropLogWindowSeconds * 1_000,
    upstreamTimeoutMs: failover.upstreamTimeoutMs,
    claudeQueueWaitMs: env.claudeSdkQueueWaitMs,
    // A streamed attempt's clocks: failover on a hung upstream, an honest error on a stalled stream,
    // and a total sized for long generations rather than for hangs (`dataplane/upstream-deadline.ts`).
    upstreamStream: env.upstreamStream,
    upstreamErrorMaxBytes: failover.upstreamErrorMaxBytes,
    maxReportedResetSeconds: env.routingLimits.maxReportedResetSeconds,
    responseObservationMaxBytes: failover.responseObservationMaxBytes,
    upstreamStreamCapMinMs: env.upstreamStreamCapMinSeconds * 1_000,
    translation: {
      defaultMaxTokens: env.translation.defaultMaxTokens,
      maximumPendingBytes: env.translation.maximumPendingBytes,
      // Built once here, not per request: the roster is config and the matcher is a pure closure.
      thinkingDefaultModels: createThinkingDefaultMatcher(env.translation.thinkingDefaultModels),
      ...(env.translation.reuseMaxBytes === 0
        ? {}
        : {
            reuse: {
              maxBytes: env.translation.reuseMaxBytes,
              idleMs: env.translation.reuseIdleSeconds * 1_000,
            },
          }),
    },
    // The one limit an unauthenticated-shaped mistake can spend memory on before anything else
    // runs, so it is the operator's to set rather than the reader's to assume.
    body: {
      maxBytes: env.dataPlane.maxRequestBodyBytes,
      maximumJsonDepth: env.dataPlane.maximumJsonDepth,
    },
    // The same ceiling every other quoted `reason` in the process obeys, so the failed-attempt log
    // line cannot become the one line an operator cannot read.
    log: { reasonMaxChars: env.logReasonMaxChars },
    // A `Set` built once: each request asks it one `has` for its key id.
    ...(env.openRouterPriceCeiling === null
      ? {}
      : {
          priceCeiling: {
            keyIds: new Set(env.openRouterPriceCeiling.keyIds),
            ceiling: env.openRouterPriceCeiling.ceiling,
          },
        }),
  }
}
