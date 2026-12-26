/**
 * Step 5's decision half: what a failed attempt means and where the next one goes. The dispatch
 * itself is I/O and lives above this module; everything here is pure.
 *
 * | Condition | Action |
 * |---|---|
 * | `429` | Retry the next candidate; the account cools down until its reset. |
 * | `402` / out-of-credits body | Retry the next candidate; the account becomes `exhausted`. |
 * | `5xx`, connection failure, timeout | Retry the next candidate; counts toward the failure streak. |
 * | other `4xx` | **Do not retry.** A bad request is bad at every account. |
 * | a `4xx` about this account's own settings, what its model wrote this time, or the provider's deployment of it being down (`accountScoped`) | Retry the next candidate, the same provider's included. No strike, no hold. With none left, stop as `provider-wall`: the upstream's own `4xx` is the answer, unless another account's failure outranks it (`dataplane/chain-error.ts`). |
 * | a `4xx` about the vendor's wire (`providerScoped`) | Skip that **provider's** remaining candidates and retry the next one of another provider. No strike, no hold. With none left, stop as `provider-wall`: the upstream's own `4xx` is the answer. |
 * | model not served (driver-classified) | Retry the next candidate. No breaker strike: the account answered, about a name it never served. |
 * | `401` / `403` | Retry the next candidate. The account is parked `needs_reauth`, where a refreshable credential earns one off-path refresh, or cools `credential-rejected`; a rejected credential is *this account's* problem, not the request's. |
 *
 * Three rules dominate the table:
 *
 * - **Once bytes have been streamed to the client, nothing is retried.** Replaying a partially
 *   delivered stream produces a response the client cannot reconcile — duplicated tokens, a
 *   second `message_start`, a tool call emitted twice. Hard rule, not a tunable. Kept by the chain,
 *   which returns on its first success and never plans again (`dataplane/chain.ts`).
 * - **Attempts are bounded by the pool**: the chain walks to the next account, and the next, until
 *   one serves or every eligible account has been tried. An operator who wants to fail sooner than
 *   that sets `ROUTING_MAX_ATTEMPTS`; nothing raises the bound past the candidates that exist.
 * - **Each attempt is a distinct account.** Never retry the same account inside one request —
 *   except the one in-place replay a stale SDK session earns, which is recovery on the *same*
 *   account and explicitly not a failover, and the waits once the walk ran out: an `overloaded`
 *   backend (`waitOutOverload`), a dropped connection (`retryAfterReset`) and a model hold lapsing
 *   (`waitOutThrottle`).
 */

import { replayInPlace, waitOutOverload } from "./failover-progress"
import { type AttemptFailure, isRetryable } from "./failure-kind"
import type { Candidate } from "./types"

/** A stale SDK session earns exactly one replay in place. */
export const DEFAULT_MAX_IN_PLACE_RETRIES = 1

export interface FailoverOptions {
  /**
   * Operator ceiling on distinct accounts tried for one request. Absent means the pool itself is
   * the ceiling — see {@link maxAttempts}.
   */
  readonly maxAttempts?: number
  readonly maxInPlaceRetries?: number
  /**
   * `ROUTING_OVERLOAD_RETRIES`: once every candidate answered `overloaded`, how many more times the
   * last one is asked, each after a doubling wait. Absent or `0`: none.
   */
  readonly overloadRetries?: number
  /** `ROUTING_OVERLOAD_RETRY_BASE_MS`: the first of those waits. */
  readonly overloadRetryBaseMs?: number
  /** `ROUTING_CONNECTION_RETRIES` / `_MS`: asks of the last account after a reset ({@link retryAfterReset}). */
  readonly connectionRetries?: number
  readonly connectionRetryMs?: number
  /** `ROUTING_GATEWAY_RETRY_WITHIN_MS`: a gateway's `5xx` sooner than this is a reset too. */
  readonly gatewayRetryWithinMs?: number
  /** `ROUTING_MODEL_THROTTLE_WAIT_MS`: this chain's total wait on model holds. Absent: none. */
  readonly modelThrottleWaitMs?: number
  /** The account this session is bound to, when it has a binding. */
  readonly boundAccountId?: string
  /** Request-attributable refusals in one chain that end it as a request wall. Default 2. */
  readonly requestWallAfter?: number
}

/**
 * Two accounts refusing the same request for the request's own content is the request's fault:
 * walking the rest of the pool would only spend more turns on the same refusal.
 */
export const REQUEST_WALL_AFTER = 2

export interface FailoverProgress {
  /** In attempt order. Its length is the attempt count that lands in the `UsageRecord`. */
  readonly attemptedAccountIds: readonly string[]
  /**
   * The account of the last attempt, an in-place retry included, so whose the last failure is. The
   * last of `attemptedAccountIds` is only the last one walked to: an overload wait goes back.
   */
  readonly lastAskedId?: string
  /** Stale-session replays on the same account ({@link replayInPlace}). */
  readonly inPlaceRetries: number
  /**
   * Waits on a busy provider ({@link waitOutOverload}). Its own budget: a replay earlier in the
   * request must not spend `ROUTING_OVERLOAD_RETRIES`, nor an overload wait the replay.
   */
  readonly overloadRetries: number
  /** Same-account asks after a connection reset ({@link retryAfterReset}). Absent: none. */
  readonly connectionRetries?: number
  /**
   * The account that last answered `overloaded` and has answered nothing else since
   * ({@link noteOverload}). Once the walk runs out it is the one waited out, whatever the last
   * account said: a later seat's own limit must not decide whether a busy one is asked again.
   * Not waited out when its provider is in `gateRefusedProviders` ({@link waitOutOverload}).
   */
  readonly overloadedAccountId?: string
  /** Request-attributable refusals so far ({@link noteRequestAttributable}). Absent: none. */
  readonly requestAttributable?: number
  /**
   * Providers whose untried candidates the planner skips for the rest of this chain: a wire refusal
   * ({@link noteProviderScoped}) or this router's own full gate ({@link noteGateFull}). Absent: none.
   */
  readonly refusedProviders?: readonly string[]
  /** The gate-full subset of `refusedProviders` ({@link noteGateFull}): only it stops an overload wait. */
  readonly gateRefusedProviders?: readonly string[]
  /** The account whose last answer held the model off it, and that hold's remaining run. */
  readonly throttled?: { readonly accountId: string; readonly delayMs: number }
  /** Time this chain has already waited out model holds. Absent: none. */
  readonly throttleWaitedMs?: number
}

export const NO_ATTEMPTS: FailoverProgress = {
  attemptedAccountIds: [],
  inPlaceRetries: 0,
  overloadRetries: 0,
}

export type FailoverStopReason =
  | "not-retryable"
  | "attempts-exhausted"
  | "candidates-exhausted"
  /** The request itself is refused wherever it goes ({@link AttemptFailure.requestAttributable}). */
  | "request-wall"
  /**
   * The last answer was a `4xx` the chain walks past — about the vendor's wire
   * ({@link AttemptFailure.providerScoped}) or about that account's own settings
   * ({@link AttemptFailure.accountScoped}) — and no candidate that could answer differently is
   * left: that upstream `4xx` is the client's answer, as it is for `not-retryable`.
   */
  | "provider-wall"

export type FailoverDecision =
  | {
      readonly action: "attempt"
      readonly candidate: Candidate
      /** 1-based position in the failover chain. */
      readonly attempt: number
      /** The chain is leaving the bound account; the attempt carries the session or restarts it. */
      readonly invalidateBinding: boolean
      /**
       * Client-visible truth on the SDK path: a fresh upstream session starts and prior turns
       * are gone. Surfaced, never hidden behind a truncated context or a flattened replay.
       */
      readonly sessionRestart: boolean
    }
  | {
      readonly action: "retry-in-place"
      readonly candidate: Candidate
      readonly attempt: number
      /** Wait this long before sending: set only on an `overloaded` or model-throttle retry. */
      readonly delayMs?: number
      /** The wait is a model hold lapsing ({@link waitOutThrottle}), not an overloaded backend. */
      readonly throttle?: true
      /** The ask follows a dropped connection (`retryAfterReset`), not an overloaded backend. */
      readonly reset?: true
    }
  | { readonly action: "stop"; readonly reason: FailoverStopReason }

export function planNextAttempt(
  ordered: readonly Candidate[],
  progress: FailoverProgress,
  lastFailure: AttemptFailure | null,
  options: FailoverOptions = {},
): FailoverDecision {
  if (lastFailure === null) return firstAttempt(ordered, progress)

  if (lastFailure.kind === "stale-session") return replayInPlace(ordered, progress, options)
  // The two refusals of a request that are not the request's fault everywhere: another vendor, or
  // just another account, serves the same body.
  const walkedPast = lastFailure.providerScoped === true || lastFailure.accountScoped === true
  if (!walkedPast && !isRetryable(lastFailure.kind))
    return { action: "stop", reason: "not-retryable" }
  if (lastFailure.requestAttributable === true && walled(ordered, progress, lastFailure, options))
    return { action: "stop", reason: "request-wall" }
  // Nothing waits out a vendor's wire or an account's settings: the same body draws the same
  // refusal after any pause. Only another account that said `overloaded` earlier in the chain is
  // still worth asking again, and not one whose provider is in `gateRefusedProviders` (the router's
  // own full gate): that is not waited out either. A wire-scoped refusal does not stop the wait.
  const stop = (exhausted: FailoverStopReason): FailoverDecision =>
    walkedPast && progress.overloadedAccountId === undefined
      ? { action: "stop", reason: "provider-wall" }
      : waitOutOverload(ordered, progress, lastFailure, options, exhausted)

  if (
    progress.attemptedAccountIds.length >= attemptCeiling(plannedCount(ordered, progress), options)
  ) {
    return stop("attempts-exhausted")
  }

  const attempted = new Set(progress.attemptedAccountIds)
  const refused = progress.refusedProviders ?? []
  const next = ordered.find(
    (candidate) =>
      !attempted.has(candidate.account.id) && !refused.includes(candidate.account.provider),
  )
  if (next === undefined) return stop("candidates-exhausted")

  return attemptOn(next, ordered, progress, options)
}

/**
 * The request wall: {@link REQUEST_WALL_AFTER} request-attributable refusals in one chain, or, for a
 * refusal no clock clears ({@link AttemptFailure.permanentForRequest}), every attempt refused that
 * way with no untried candidate left. The second clause is the one-account pool (developerz.ai plan
 * 101 slice 09, R1): structured output the Agent SDK cannot carry never succeeds there, so it ends as
 * the typed `400`, never a capacity `503`.
 *
 * `claude-sdk:extra-usage-gated` carries the flag too, since 2.77.0. It was read as clearing with
 * time and kept a held `429` on a one-account pool; prod 2026-11-23 falsified that: one session's
 * body was refused 873 times over seven hours, each retry a fresh upstream turn recorded as
 * `quota_exhausted`, because the `429` told the client to try again. The body's harness
 * fingerprint is what is refused, on any clock. With siblings in the pool the first refusal still
 * fails over; a second ends the walk by the count.
 */
function walled(
  ordered: readonly Candidate[],
  progress: FailoverProgress,
  lastFailure: AttemptFailure,
  options: FailoverOptions,
): boolean {
  const refusals = progress.requestAttributable ?? 0
  if (refusals >= (options.requestWallAfter ?? REQUEST_WALL_AFTER)) return true
  if (lastFailure.permanentForRequest !== true) return false
  const attempted = new Set(progress.attemptedAccountIds)
  return (
    refusals === attempted.size && ordered.every((candidate) => attempted.has(candidate.account.id))
  )
}

/**
 * How many distinct accounts one request may be tried on: **every eligible one**, unless an
 * operator set a lower ceiling.
 *
 * There is deliberately no default number here any more. A fixed cap of three meant a pool of six
 * subscriptions stopped after two failures with four healthy accounts unasked — the client got an
 * honest-sounding error about capacity that was simply untrue, and the request the operator paid
 * for a deep pool to survive failed anyway. The pool *is* the bound: each attempt is a distinct
 * account (`planNextAttempt` never re-offers one), the candidate list is already filtered to
 * accounts that could serve, and the attempt deadline still governs the whole chain — so the walk
 * terminates in at most `ordered.length` attempts however large the pool grows.
 *
 * `ROUTING_MAX_ATTEMPTS` remains for the operator who wants to fail faster than their pool allows;
 * it can only ever lower this, never raise it past the candidates that exist.
 */
export function maxAttempts(ordered: readonly Candidate[], options: FailoverOptions = {}): number {
  return attemptCeiling(ordered.length, options)
}

function attemptCeiling(planned: number, options: FailoverOptions): number {
  if (options.maxAttempts === undefined) return planned
  const configured = Math.max(1, Math.trunc(options.maxAttempts))
  return Math.min(configured, planned)
}

/**
 * How many candidates this request was planned with: those still offered plus those already tried.
 * The chain drops a designated recovery probe that failed from `ordered` while its attempt stays
 * counted, so bounding on `ordered` alone stopped the walk one healthy account short per dropped
 * probe. An unattempted candidate the chain dropped (a refused probe) is in neither, which is right:
 * it will not be tried.
 */
function plannedCount(ordered: readonly Candidate[], progress: FailoverProgress): number {
  const offered = new Set(ordered.map((candidate) => candidate.account.id))
  const dropped = new Set(progress.attemptedAccountIds.filter((id) => !offered.has(id)))
  return ordered.length + dropped.size
}

function firstAttempt(ordered: readonly Candidate[], progress: FailoverProgress): FailoverDecision {
  const head = ordered[0]
  if (head === undefined) return { action: "stop", reason: "candidates-exhausted" }
  return {
    action: "attempt",
    candidate: head,
    attempt: progress.attemptedAccountIds.length + 1,
    invalidateBinding: false,
    sessionRestart: false,
  }
}

function attemptOn(
  next: Candidate,
  ordered: readonly Candidate[],
  progress: FailoverProgress,
  options: FailoverOptions,
): FailoverDecision {
  const boundId = options.boundAccountId
  const leavingBound =
    boundId !== undefined &&
    boundId !== next.account.id &&
    progress.attemptedAccountIds.includes(boundId)
  const bound = ordered.find((candidate) => candidate.account.id === boundId)

  return {
    action: "attempt",
    candidate: next,
    attempt: progress.attemptedAccountIds.length + 1,
    invalidateBinding: leavingBound,
    sessionRestart: leavingBound && bound?.account.carriesSession === true,
  }
}
