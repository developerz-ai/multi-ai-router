import type { UsageOutcome } from "@multi-ai-router/core"
import type { RecoveryOutcome } from "../recovery"
import type { AttemptFailure, FailureKind } from "../routing"
import { TranslationStreamError } from "../translate/shared/stream-error"
import type { ResponseObservationFacts } from "../usage/response-observer-types"
import { RouterShutdownError } from "./active-requests"
import { failoverKind, UPSTREAM_INCOMPLETE } from "./attempt-failure"
import { failureOutcome } from "./records"
import { ClientCancelledError } from "./relay-cancellation"
import { cleanEndFault } from "./relay-clean-end"
import { UNNAMED_ERROR } from "./success-wall-classify"

export interface RelayVerdict {
  readonly outcome: UsageOutcome
  readonly errorClass: string | null
  readonly failure: AttemptFailure | null
  readonly recovery: RecoveryOutcome["state"]
}
const success: RelayVerdict = {
  outcome: "success",
  errorClass: null,
  failure: null,
  recovery: "succeeded",
}

/**
 * The shape every hook signal has (`<driver>:<rule>-<listed value>`). `errorClass` is the
 * `error_class` metric label; this bounds its charset and length and turns an upstream sentence into
 * the protocol default. It is not an allowlist: label cardinality rests on each hook building its
 * signal from a closed list, as both current hooks do.
 */
export const HOOK_SIGNAL = /^[a-z0-9-]+:[a-z0-9_:-]{1,64}$/

/** The protocol-default `error_class` for an upstream that broke its dialect's contract. */
const UPSTREAM_PROTOCOL_ERROR = "upstream_protocol_error"

/**
 * A response that stopped short with no word from the upstream, or a `200` body that answered
 * nothing. Neither is proof about the account's health: no breaker failure, no recovery settled.
 */
const unanswered = (errorClass: string): RelayVerdict => ({
  outcome: "upstream_error",
  errorClass,
  failure: null,
  recovery: "uncertain",
})

/** The closed signal of the driver's hook or rule that read the error, else the protocol default. */
function explicitErrorClass(facts: ResponseObservationFacts): string {
  const signal = facts.provider?.signal
  return signal !== undefined && signal !== UNNAMED_ERROR && HOOK_SIGNAL.test(signal)
    ? signal
    : UPSTREAM_PROTOCOL_ERROR
}

/** What an in-stream failure proves about the account: the same reading as `chain-recovery.ts`. */
function streamRecovery(kind: FailureKind): RelayVerdict["recovery"] {
  // The upstream judged the request, so the account answered.
  if (kind === "client-error" || kind === "model-unsupported") return "succeeded"
  // Its shared backend was busy: nothing about this account either way.
  return kind === "overloaded" ? "uncertain" : "failed"
}

/**
 * The upstream's stream ended cleanly with no ending of its own. The translator already told the
 * client so (`translate/shared/stream-truncated.ts`); this is what the row records instead of a
 * success nobody received.
 */
export class UpstreamTruncatedError extends Error {
  constructor() {
    super("upstream stream ended before its final event")
    this.name = "UpstreamTruncatedError"
  }
}

/**
 * First observed causal evidence wins; mutable abort state never rewrites a verdict.
 *
 * `cleanEnd`: an inference response, with the `content-type` its body was observed as. A relay that
 * reaches {@link finish} with no verdict ended cleanly — every other ending reports an `error`
 * first — so its body alone says whether it was a whole answer (`relay-clean-end.ts`, #742).
 */
export function createRelayTerminal(cleanEnd?: { readonly contentType: string | null }) {
  let first: RelayVerdict | undefined
  const capture = (verdict: RelayVerdict) => {
    first ??= verdict
  }
  return {
    observe(facts: ResponseObservationFacts) {
      if (
        facts.failure !== null ||
        facts.terminal === "explicit_error" ||
        facts.terminal === "explicit_incomplete"
      ) {
        const errorClass =
          facts.terminal === "explicit_error" ? explicitErrorClass(facts) : UPSTREAM_INCOMPLETE
        const kind =
          facts.failure === null ? null : failoverKind(facts.failure.kind, facts.failure.status)
        const reset = facts.provider?.rateLimit
        capture({
          outcome: kind === null ? "upstream_error" : failureOutcome(kind),
          errorClass,
          failure:
            facts.failure === null || kind === null
              ? null
              : {
                  kind,
                  status: facts.failure.status,
                  message: "upstream protocol failure",
                  resetsAt: reset?.resetsAt,
                  retryAfterSeconds: reset?.retryAfterSeconds,
                  resetSource: reset?.resetSource,
                  ...(facts.provider?.modelScoped === true ? { modelScoped: true } : {}),
                },
          recovery: kind === null ? "uncertain" : streamRecovery(kind),
        })
      }
    },
    /**
     * `modelOutput`: the upstream already streamed model content. A client that cancels after that
     * has proof the account served, so recovery settles `succeeded` — holding a demonstrably healthy
     * account behind another probe would be the router's fault, not the account's. A cancel before
     * any model output proves nothing either way: `abandoned`, so the next request may probe at once.
     */
    error(error: unknown, modelOutput = false, transportClass?: string) {
      if (error instanceof TranslationStreamError) {
        capture({
          outcome: "router_error",
          errorClass: error.errorClass,
          failure: null,
          recovery: "uncertain",
        })
      } else if (error instanceof UpstreamTruncatedError) {
        capture(unanswered(UPSTREAM_INCOMPLETE))
      } else if (error instanceof RouterShutdownError) {
        capture({
          outcome: "router_error",
          errorClass: "router_shutdown",
          failure: null,
          recovery: "uncertain",
        })
      } else if (error instanceof ClientCancelledError) {
        capture({
          outcome: "client_error",
          errorClass: "client_cancelled",
          failure: null,
          recovery: modelOutput ? "succeeded" : "abandoned",
        })
      } else {
        const timedOut = error instanceof Error && error.name === "TimeoutError"
        capture({
          outcome: timedOut ? "upstream_timeout" : "upstream_error",
          // A driver's stream-cap signal names an upstream-dropped stream (`stream-cap.ts`).
          errorClass: timedOut ? "upstream_timeout" : (transportClass ?? "upstream_error"),
          failure: {
            kind: timedOut ? "timeout" : "connection",
            message: "upstream transport failure",
          },
          recovery: "failed",
        })
      }
    },
    finish(facts: ResponseObservationFacts): RelayVerdict {
      this.observe(facts)
      const fault =
        first === undefined && cleanEnd ? cleanEndFault(facts, cleanEnd.contentType) : null
      if (fault !== null)
        capture(unanswered(fault === "truncated" ? UPSTREAM_INCOMPLETE : UPSTREAM_PROTOCOL_ERROR))
      return first ?? success
    },
  }
}
