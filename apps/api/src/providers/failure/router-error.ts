import {
  CreditsExhaustedError,
  DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS,
  InvalidRequestError,
  latestResetDeadline,
  QuotaExhaustedError,
  type RouterError,
  UpstreamAuthError,
  UpstreamOverloadedError,
} from "@multi-ai-router/core"
import type { FailureClassification, RateLimitSignal } from "../types"

/**
 * The classifications the router answers for itself, mapped onto the error hierarchy. Every
 * status comes from the class, never from a second table here (`packages/core` owns that).
 *
 * Three kinds have router semantics a passthrough cannot express: a `Retry-After` the client can
 * act on, a `402` saying a human must top up, and a `502` saying the *Account's* credential
 * failed — not the caller's. Answering that last one with the upstream's own `401` would tell a
 * developer their router key was rejected when the operator is the one who has to re-authenticate.
 *
 * `null` for the rest on purpose: a bad request is bad at every account, and returning the
 * upstream's own error unchanged is the honest answer (docs/idea/06-protocol-translation.md).
 *
 * Messages are router-authored. An upstream message can echo request content back, and no
 * client-facing error body carries anything we did not write ourselves.
 */

/**
 * What the attempt knew beside its classification.
 *
 * `signal` is the rate-limit reading that rode *beside* the classification, when the classification
 * itself carries none. The Agent-SDK transport is the case: its reset instant arrives as a
 * `rate_limit_event` inside the query stream, never on the throw, so `classifySdkFailure` pins
 * `classification.rateLimit` to null and the attempt's captured signal is the only source. `now`
 * is the attempt's clock reading, injected because the seconds a `Retry-After` counts are derived
 * from the reported instant — this module still reads no clock of its own.
 */
export interface FailureContext {
  readonly signal: RateLimitSignal | null
  readonly now: Date
  readonly unknownResetRetryAfterSeconds?: number
  /**
   * A verified, fresh, provider-reported key-cap reset (the same evidence the breaker uses). Only
   * set for a `credits-exhausted` classification that is really a resettable spend cap; absent for a
   * drained balance and for evidence too stale or ambiguous to support an instant.
   */
  readonly keyCapResetsAt?: Date
  /**
   * The router-authored sentence for this failure, when the transport had one that says more than
   * the class does (`SdkFailure.clientMessage`). Read for the `429` alone, because that is the one
   * verdict where the classes differ in remedy and not just in wording: a spent plan window and a
   * request Anthropic metered against Extra Usage are both `rate-limited`, and only the second has
   * somewhere for the operator to go. Router-authored by contract — an upstream's own words never
   * reach a client-facing body.
   */
  readonly clientMessage?: string
}

export function toRouterError(
  classification: FailureClassification,
  context?: FailureContext,
): RouterError | null {
  // One account's own answer, named by the classifier token that decided it.
  const detail = { scope: "account", signal: classification.signal } as const
  if (classification.kind === "rate-limited") {
    const signal = classification.rateLimit ?? context?.signal ?? null
    const resetsAt =
      context === undefined
        ? signal?.resetsAt
        : (latestResetDeadline(signal ?? {}, context.now) ?? undefined)
    const reportedSeconds = signal?.retryAfterSeconds
    const positiveSeconds =
      reportedSeconds !== undefined && Number.isFinite(reportedSeconds) && reportedSeconds > 0
        ? reportedSeconds
        : undefined
    const retryAfterSeconds =
      resetsAt !== undefined && context !== undefined
        ? secondsUntil(resetsAt, context.now)
        : ((context === undefined ? positiveSeconds : undefined) ??
          context?.unknownResetRetryAfterSeconds ??
          DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS)
    const stated = context?.clientMessage
    return new QuotaExhaustedError(
      stated === undefined
        ? `upstream rate limited (${classification.signal})`
        : `${stated} (${classification.signal})`,
      {
        retryAfterSeconds,
        resetsAt,
        detail: {
          ...detail,
          ...(resetsAt === undefined ? {} : { resetSource: signal?.resetSource ?? "unknown" }),
        },
      },
    )
  }

  // The provider's shared backend is busy. Never `quota_exhausted`: no account is out of anything,
  // and none was cooled for it. `503` with the upstream's own wait when it stated one.
  if (classification.kind === "overloaded") {
    const stated = (classification.rateLimit ?? context?.signal ?? null)?.retryAfterSeconds
    return new UpstreamOverloadedError(`upstream overloaded (${classification.signal})`, {
      retryAfterSeconds:
        stated !== undefined && Number.isFinite(stated) && stated > 0
          ? Math.ceil(stated)
          : (context?.unknownResetRetryAfterSeconds ?? DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS),
      detail,
    })
  }

  if (classification.kind === "invalid-request" && classification.status === 403) {
    return new InvalidRequestError(`upstream declined the request (${classification.signal})`, {
      detail,
    })
  }

  if (classification.kind === "credits-exhausted") {
    // A spent periodic key cap with a verified reset is a clock, not a drained balance. Keep the
    // developerz.ai sentence shape: it regex-matches the rate-limited wording. Without verified
    // evidence the frozen top-up sentence below is untouched.
    const keyCapReset = context?.keyCapResetsAt
    if (context !== undefined && keyCapReset !== undefined) {
      return new QuotaExhaustedError(`upstream rate limited (${classification.signal})`, {
        retryAfterSeconds: secondsUntil(keyCapReset, context.now),
        resetsAt: keyCapReset,
        detail: { ...detail, resetSource: "provider-reported" },
      })
    }
    return new CreditsExhaustedError(
      `upstream account is out of credits (${classification.signal}) — needs a top-up, no timer will fix it`,
      { detail },
    )
  }

  if (classification.kind === "auth") {
    return new UpstreamAuthError(
      `upstream rejected the account's credential (${classification.signal}) — the account needs re-authenticating, the presented router key was fine`,
      { detail },
    )
  }

  return null
}

/** At least one second: a `Retry-After: 0` invites an immediate retry into the same wall. */
function secondsUntil(resetsAt: Date, now: Date): number {
  return Math.max(1, Math.ceil((resetsAt.getTime() - now.getTime()) / 1000))
}
