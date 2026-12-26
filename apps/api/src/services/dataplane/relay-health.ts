import type { UnansweredAttempt } from "../routing"
import { modelThrottle } from "./chain-recovery"
import type { AttemptRelay, SuccessClock } from "./chain-relay-types"
import { breakerOptionsFor } from "./health"
import { judgesModel, recordHungAttempt, unansweredBy } from "./hung-attempt"
import type { ServableCandidate } from "./plan"
import type { RelayVerdict } from "./relay-terminal"

/**
 * What one relayed answer does to its account's health, in two steps.
 *
 * A recovering account is proved by its first model output, not by the end of the stream: the
 * designated request held the account's one permit, and every other request was refused, for as long
 * as that generation ran (minutes). So a probe settles at that point and the account rejoins the
 * rotation. How the stream ends still reaches the breaker.
 */
export function createRelayHealth(
  ctx: Pick<AttemptRelay, "runtime" | "log">,
  servable: ServableCandidate,
  at: SuccessClock,
) {
  const { health, clock } = ctx.runtime
  const accountId = servable.account.id
  const probing = servable.candidate.halfOpen || at.recovery?.designated === true
  let committed = false
  const rateLimited = (): boolean => at.isRateLimited?.() ?? at.rateLimited ?? false
  let answered = false
  /** Once: a stream that ends minutes after its first output says nothing new about the model. */
  const noteAnswer = (): void => {
    if (answered || !judgesModel(ctx.runtime, servable)) return
    answered = true
    health.modelAnswered(accountId, servable.upstreamModel)
  }
  /** How a body with no byte in it ended: a client that left the open stream waited as long as one before. */
  const silence = ({ failure, errorClass }: RelayVerdict): UnansweredAttempt | null => {
    if (failure !== null) return unansweredBy(failure)
    return errorClass === "client_cancelled" ? { waitedMs: clock.elapsed() - at.started } : null
  }
  return {
    /** The first model output is on its way to the client. */
    firstOutput(): void {
      noteAnswer()
      if (!probing || committed || rateLimited()) return
      committed = true
      at.recovery?.finish("succeeded")
      health.recordSuccess(accountId, at.observation)
      at.releaseProbe?.()
    },
    /** `heard`: the upstream sent a body byte. Committed headers alone are no answer. */
    settle(verdict: RelayVerdict, heard = true): void {
      const limited = rateLimited()
      if (verdict.failure === null && verdict.recovery === "succeeded") noteAnswer()
      // The model's silence, not the account's, unless the account is the one on trial.
      const modelOnly =
        !heard && recordHungAttempt(ctx, servable, silence(verdict), at.startedAt) && !probing
      // A throttle on this model alone holds the model and says nothing about the account, as before
      // the first byte (`chain-recovery.ts`).
      const throttled = verdict.failure !== null && modelThrottle(servable, verdict.failure)
      if (!committed)
        at.recovery?.finish(limited ? "failed" : throttled ? "uncertain" : verdict.recovery)
      if (verdict.failure !== null && throttled) {
        health.throttleModel(
          accountId,
          servable.upstreamModel,
          verdict.failure,
          clock.now(),
          breakerOptionsFor(servable.driver.authKind),
        )
      } else if (verdict.failure !== null && verdict.recovery !== "succeeded" && !modelOnly) {
        const observation =
          committed && at.observation !== undefined
            ? (health.followAttempt?.(accountId, at.observation) ?? at.observation)
            : at.observation
        health.recordFailure(
          accountId,
          { ...verdict.failure, message: "upstream response stream failed" },
          clock.now(),
          {
            ...breakerOptionsFor(servable.driver.authKind),
            recoveryProbe: !committed && at.recovery?.designated === true,
          },
          observation,
        )
      } else if (verdict.recovery === "succeeded" && !limited && !committed) {
        // A clean finish, a client cancel after the model already produced output, or a refusal of
        // the request itself.
        health.recordSuccess(accountId, at.observation)
      }
      if (verdict.failure?.kind === "model-unsupported")
        health.refuseModel(accountId, servable.upstreamModel, clock.now())
    },
  }
}
