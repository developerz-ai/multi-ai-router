import type { RecoveryOutcome } from "../recovery"
import type { AttemptOutcome } from "./attempt"
import type { AttemptClock, AttemptRelay } from "./chain-relay"
import { recordHungAttempt } from "./hung-attempt"
import type { ServableCandidate } from "./plan"
import { attemptRecord } from "./records"

/** Provider 4xx responses are client errors too, but their known verdict is not cancellation. */
export function isCancelledOutcome(outcome: AttemptOutcome): boolean {
  return (
    outcome.kind === "failure" &&
    outcome.failure.kind === "client-error" &&
    outcome.failure.status === 499 &&
    outcome.upstream === null
  )
}

/** For an attempt that never started, once it has given back everything it held. */
export function assertUnstartedCancellation(outcome: AttemptOutcome, signal: AbortSignal): void {
  if (isCancelledOutcome(outcome)) signal.throwIfAborted()
}

/** How a designated attempt that ended without a verdict settles: whose doing the ending was. */
export function unprovenRecovery(signal: AbortSignal): RecoveryOutcome["state"] {
  return signal.aborted ? "abandoned" : "uncertain"
}

/**
 * A caller cancellation before relay still retains any upstream status already received. One with no
 * body byte, after a long wait, is what a hung model looks like from here: the client's patience is
 * shorter than any deadline of ours, so without this nothing ever counted it.
 */
export function cancelledBeforeRelay(
  ctx: Pick<AttemptRelay, "runtime" | "log">,
  servable: ServableCandidate,
  attempt: number,
  outcome: Exclude<AttemptOutcome, { readonly kind: "admission-refused" }>,
  at: AttemptClock,
): Response {
  const { runtime } = ctx
  try {
    // Headers and then nothing is the same silence: a streaming client sees neither.
    if (isCancelledOutcome(outcome) || (outcome.kind === "success" && outcome.silent === true)) {
      const waitedMs = runtime.clock.elapsed() - at.started
      recordHungAttempt(ctx, servable, { waitedMs }, at.startedAt)
    }
    if (outcome.kind === "success") void outcome.response.body?.cancel().catch(() => {})
    ;(runtime.recordTerminal ?? runtime.record)(
      attemptRecord({
        ...runtime.attribution(attempt, servable),
        priced: runtime.operation !== "count-tokens",
        timing: runtime.timing(at.startedAt, at.started, at.upstreamMs),
        outcome: "client_error",
        streamed: false,
        httpStatus:
          outcome.kind === "success" ? outcome.response.status : (outcome.upstream?.status ?? null),
        responseStatus: 499,
        errorClass: "client_cancelled",
      }),
    )
    return new Response(null, { status: 499 })
  } finally {
    runtime.activeRequest?.release()
  }
}
