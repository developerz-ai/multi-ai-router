import type { FailureClassification, RateLimitSignal, UpstreamFailureKind } from "../../providers"
import { type AttemptFailure, classifyStatus, type FailureKind } from "../routing"
import { redactAttemptText } from "./error-body"

/** An attempt's verdict in failover's vocabulary: split from `attempt.ts`, which sends it. */

/**
 * The `errorClass` of a response that stopped short: the upstream said so, or it ended with no ending
 * at all, before the client got a byte (here) or after (`relay-terminal.ts`).
 */
export const UPSTREAM_INCOMPLETE = "upstream_incomplete"

/**
 * The driver's vocabulary mapped onto failover's. `unknown` falls back to what the status says.
 *
 * `busy-session` and `subprocess-crash` land on `server-error` deliberately: by the time either
 * reaches the failover chain the SDK transport has already spent its own recovery — the waits, the
 * fork — so what is left is one account that could not serve, which is what `server-error` means.
 * `stale-session` is the exception the planner reads by name, because its recovery is a replay on
 * that same account (docs/idea/11-anthropic-agent-sdk.md §9).
 */
const FAILURE_KINDS: Readonly<Record<UpstreamFailureKind, FailureKind | null>> = {
  "rate-limited": "rate-limited",
  "credits-exhausted": "credits-exhausted",
  auth: "auth",
  "invalid-request": "client-error",
  "model-unsupported": "model-unsupported",
  "server-error": "server-error",
  // Its own kind on this side too: retryable, but never held against the account (`breaker.ts`).
  overloaded: "overloaded",
  "stale-session": "stale-session",
  // Not `server-error`: it is retryable — the SDK transport already spent its in-place fork — but
  // it is a fact about the conversation's session rather than about this account, so it must not
  // strike the breaker (`routing/breaker.ts`).
  "busy-session": "busy-session",
  "subprocess-crash": "server-error",
  unknown: null,
}

/** Shared with the Agent-SDK transport, which classifies prose into the same vocabulary. */
export function failoverKind(kind: UpstreamFailureKind | null, status: number): FailureKind {
  const mapped = kind === null ? null : FAILURE_KINDS[kind]
  return mapped ?? classifyStatus(status) ?? "server-error"
}

export function toAttemptFailure(
  status: number,
  classification: FailureClassification | null,
  rateLimit: RateLimitSignal | null,
): AttemptFailure {
  const kind = failoverKind(classification?.kind ?? null, status)
  const signal = classification?.rateLimit ?? rateLimit

  return {
    kind,
    status,
    resetsAt: signal?.resetsAt,
    retryAfterSeconds: signal?.retryAfterSeconds,
    resetSource: signal?.resetSource,
    message: classification?.signal ?? `upstream returned ${status}`,
    // The request itself is refused wherever it goes (05.14): counted toward a request wall.
    ...(classification?.requestAttributable === true ? { requestAttributable: true } : {}),
    ...(classification?.permanentForRequest === true ? { permanentForRequest: true } : {}),
    ...(classification?.modelScoped === true ? { modelScoped: true } : {}),
    ...(classification?.providerScoped === true ? { providerScoped: true } : {}),
    ...(classification?.accountScoped === true ? { accountScoped: true } : {}),
    ...(classification?.keyCap === true ? { keyCap: true } : {}),
    ...(classification?.namesBalance === true ? { namesBalance: true } : {}),
  }
}

/** The statuses a proxy answers itself when the server behind it did not. */
const GATEWAY_STATUSES: ReadonlySet<number | undefined> = new Set([502, 503, 504])

/**
 * Stamps how long a gateway's own `502`/`503`/`504` took to its headers, which is what tells a lost
 * connection from a deadline that was waited out (`routing/failover-progress.ts`,
 * `connectionDropped`). `upstream` is the status on the wire: a wall read out of a `2xx` is the
 * provider's verdict, never a gateway's.
 */
export function withGatewayTime(
  failure: AttemptFailure,
  upstream: number | undefined,
  tookMs: number,
): AttemptFailure {
  return GATEWAY_STATUSES.has(upstream) ? { ...failure, gatewayMs: tookMs } : failure
}

/**
 * The reading an attempt carries forward. A `429` is `limited: true` to the stock header parser, but
 * an `overloaded` one (OpenCode Go's `[overloaded]`) is the provider's shared backend, not this
 * account's limiter: carried unlimited, so no path that folds it — the chain, Test now, the idle and
 * recovery probes — cools the account. Its stated wait still reaches the `Retry-After`.
 */
export function attemptReading(
  classification: FailureClassification | null,
  rateLimit: RateLimitSignal | null,
): RateLimitSignal | null {
  const signal = classification?.rateLimit ?? rateLimit
  if (signal === null || classification?.kind !== "overloaded" || !signal.limited) return signal
  return { ...signal, limited: false }
}

export function redactClassification(
  classified: FailureClassification,
  secrets: readonly string[],
): FailureClassification {
  return {
    ...classified,
    ...(classified.message === undefined
      ? {}
      : { message: redactAttemptText(classified.message, secrets) }),
    signal: redactAttemptText(classified.signal, secrets),
  }
}

export function transportFailure(error: unknown): AttemptFailure {
  const name = error instanceof Error ? error.name : ""
  const timedOut = name === "TimeoutError" || name === "AbortError"
  return {
    kind: timedOut ? "timeout" : "connection",
    message: timedOut
      ? "upstream did not answer within its deadline"
      : "upstream connection failed",
  }
}

/**
 * A `2xx` whose body ended with no answer in it (`success-wall.ts`): a connection that closed before
 * any output, whether or not it closed politely, so it takes the same strike, the same second ask of
 * a lone account, and the same `503` when nobody is left. The row keeps the upstream's own status.
 */
export function unansweredFailure(status: number, rateLimit: RateLimitSignal | null) {
  return {
    kind: "failure" as const,
    failure: {
      kind: "connection" as const,
      message: "upstream ended its answer before any output",
    },
    classification: null,
    rateLimit,
    upstream: null,
    errorClass: UPSTREAM_INCOMPLETE,
    answeredStatus: status,
  }
}

/** A class name is a bounded label; anything else a throw carries is not. */
const ERROR_CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/**
 * An attempt whose upstream was contacted, and then the router threw reading the answer — a driver
 * hook meeting a header or body shape it did not expect. The upstream may have billed it, so it is
 * an attempt like any other: attributed, struck on the breaker, and failed over (plan 101, 02.7).
 */
export function thrownAttemptFailure(error: unknown) {
  const name = error instanceof Error ? error.name : ""
  return {
    kind: "failure" as const,
    failure: {
      kind: "server-error" as const,
      message: "the router could not read the upstream's answer",
    },
    classification: null,
    rateLimit: null,
    upstream: null,
    errorClass: ERROR_CLASS_NAME.test(name) ? name : "router_error",
  }
}
