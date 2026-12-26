import type { AttemptFailure, SelectionOptions, UnansweredAttempt } from "../routing"
import type { AttemptRelay } from "./chain-relay-types"
import type { ServableCandidate } from "./plan"
import type { DispatchRuntime } from "./runtime"
import type { UpstreamOperation } from "./types"

/**
 * Whether how this attempt ends says anything about its model: an inference call over HTTP. A token
 * count or an embedding is another endpoint. A Claude subscription's silence is its own process or
 * session, which the account's breaker judges and a bound conversation has to wait for.
 */
export function judgesModel(
  runtime: Pick<DispatchRuntime, "operation">,
  servable: Pick<ServableCandidate, "kind">,
): boolean {
  return servable.kind === "http" && runtime.operation === "messages"
}

/** The selection half of {@link judgesModel}: a model that hangs may still count tokens or embed. */
export function selectionFor(
  operation: UpstreamOperation,
  options: SelectionOptions | undefined,
): SelectionOptions | undefined {
  return operation === "messages" ? options : { ...options, ignoreHungModels: true }
}

/**
 * How a failure with no response byte ended, or `null` when the upstream did answer. A gateway's own
 * `504` is its server's silence in a status line: NVIDIA sends one after 302 s.
 */
export function unansweredBy(failure: AttemptFailure): UnansweredAttempt | null {
  if (failure.kind === "timeout") return "deadline"
  if (failure.kind !== "server-error" || failure.status !== 504) return null
  return failure.gatewayMs === undefined ? null : { waitedMs: failure.gatewayMs }
}

/** Counts it against the (account, model) pair. False: it was not a hang, and nothing was counted. */
export function recordHungAttempt(
  ctx: Pick<AttemptRelay, "runtime" | "log">,
  servable: ServableCandidate,
  ending: UnansweredAttempt | null,
  startedAt: Date,
): boolean {
  if (ending === null || !judgesModel(ctx.runtime, servable)) return false
  const { account, upstreamModel } = servable
  const { health, clock } = ctx.runtime
  const hung = health.modelUnanswered(account.id, upstreamModel, ending, startedAt, clock.now())
  if (hung === null) return false
  if (hung.heldUntil !== undefined)
    ctx.log?.warn("model held off its account: it takes requests and does not answer", {
      event: "model_hung",
      accountId: account.id,
      provider: account.driver.provider,
      upstreamModel,
      strikes: hung.strikes,
      heldUntil: hung.heldUntil.toISOString(),
    })
  return true
}
