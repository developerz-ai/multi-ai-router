import type { AccountStatus, QuotaWindowState } from "@multi-ai-router/core"
import type { BreakerOptions, BreakerState } from "../routing"
import type { HealthObservation } from "./health-observation"

export interface HealthStoreOptions {
  readonly onBreaker?: (accountId: string, breaker: BreakerState, facts: HealthObservation) => void
  /**
   * A probe hold taken or released on the request path, published off-path so every replica honours
   * it. `null` releases. Absent: holds stay per process.
   */
  readonly onProbeHold?: (
    accountId: string,
    heldUntil: Date | null,
    facts: HealthObservation,
    /** The holds a release drops, so that it leaves another replica's later one alone. */
    released?: readonly Date[],
  ) => void
  /**
   * `MAX_REPORTED_RESET_SECONDS`: a provider-reported reset further out than this is bounded, on a
   * failure and on a limiter reading alike (04.2). Absent: no ceiling.
   */
  readonly maxReportedResetSeconds?: number
  /** `MODEL_REFUSAL_TTL_SECONDS` in ms: how long a `model-unsupported` answer keeps that upstream
   * model off the account (10.16). Absent: refusals are not remembered. */
  readonly modelRefusalTtlMs?: number
  /**
   * `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP`: successes in a row on a throttled (account, model)
   * that step its hold down one strike. Absent: three.
   */
  readonly modelThrottleSuccessesPerStep?: number
  /**
   * `ROUTING_MODEL_THROTTLE_WAIT_MS` when above zero: the longest estimated model throttle hold, so
   * a request can always wait one out. Absent: `maxBackoffMs`.
   */
  readonly modelThrottleMaxHoldMs?: number
  /** `ROUTING_HUNG_MODEL_*`: when a silent attempt counts, and how long the pair is then held. */
  readonly hungModelAfterMs?: number
  readonly hungModelHoldMs?: number
  readonly hungModelMaxHoldMs?: number
  /** The longest an attempt may go without a byte: a probe that never reports keeps its turn this long. */
  readonly hungModelProbeMs?: number
  readonly failureThreshold?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly authFailureCooldownMs?: number
  readonly authFailureMaxCooldownMs?: number
  readonly jitter?: () => number
  readonly probeHoldMs?: number
  /** `LEAST_USED_TOKEN_WINDOW_SECONDS` in ms (02.10). Absent keeps the since-boot total. */
  readonly tokenWindowMs?: number
  /** Monotonic ms the token window rotates on; injected so a test drives it. */
  readonly elapsed?: () => number
  /**
   * How old a plan reading may be and still lend its reset to a reset-less limit refusal
   * (`routing/plan-reset.ts`). Absent: no reading lends, the breaker's own backoff stands.
   */
  readonly planReadingMaxAgeMs?: number
  readonly onQuotaWindows?: (
    accountId: string,
    windows: readonly QuotaWindowState[],
    observation?: HealthObservation,
  ) => void
  readonly onBlocked?: (
    accountId: string,
    status: AccountStatus,
    observation?: HealthObservation,
    quotaWindows?: readonly QuotaWindowState[],
  ) => void
  readonly onReset?: (accountId: string) => void
}

/** The breaker options the store's own configuration fixes, before a caller's per-call overrides. */
export function configuredBreaker(options: HealthStoreOptions): BreakerOptions {
  return {
    ...(options.failureThreshold === undefined
      ? {}
      : { failureThreshold: options.failureThreshold }),
    ...(options.baseBackoffMs === undefined ? {} : { baseBackoffMs: options.baseBackoffMs }),
    ...(options.maxBackoffMs === undefined ? {} : { maxBackoffMs: options.maxBackoffMs }),
    ...(options.authFailureCooldownMs === undefined
      ? {}
      : { authFailureCooldownMs: options.authFailureCooldownMs }),
    ...(options.authFailureMaxCooldownMs === undefined
      ? {}
      : { authFailureMaxCooldownMs: options.authFailureMaxCooldownMs }),
    ...(options.maxReportedResetSeconds === undefined
      ? {}
      : { maxReportedResetSeconds: options.maxReportedResetSeconds }),
  }
}
