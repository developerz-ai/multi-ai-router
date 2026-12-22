import { httpDriver, isModelLevelReading } from "../../providers"
import type { FailureKind } from "../routing"
import { failoverKind } from "./attempt"
import type { HealthStore } from "./health"
import type { HealthObservation } from "./health-observation"
import { strikeProbeFailure } from "./probe-verdict"
import type { RecoveryAttempt } from "./recovery-access"
import type { RecoveryProbeResult } from "./recovery-probe"
import type { FailedProbe, ProbeModel } from "./recovery-probe-model"
import type { RoutableAccount } from "./types"

/**
 * A failure that may be the asked model's alone, so another model could still answer: a timeout, a
 * broken or busy backend, a limit this provider keeps per model, or a refusal of the ping itself.
 * `null`: the account's own (a rejected key, a drained balance, its own limit), whatever was asked.
 */
export function modelFailure(
  provider: RoutableAccount["driver"]["provider"],
  model: string,
  kind: FailureKind,
): FailedProbe | null {
  if (kind === "client-error" || kind === "model-unsupported") return { model, refused: true }
  if (kind === "server-error" || kind === "overloaded") return { model, refused: false }
  const driver = kind === "rate-limited" ? httpDriver(provider) : null
  return driver !== null && isModelLevelReading({ driver, upstreamModel: model })
    ? { model, refused: false }
    : null
}

/**
 * The verdict first, as the client path records it; the caller folds the reading after.
 *
 * One model's failure is not the account's while another is untried: the permit goes back at once
 * (`yielded`), nothing is struck, and the next probe asks the next model. From the third model in a
 * row, or with none left, the evidence is the account's and each failure is one backoff step.
 *
 * Unlike a client's request (`chain-recovery.ts`, where a `client-error` proves the account served),
 * a refusal of the router's own ping proves only that the endpoint answered: never `succeeded`, and
 * never a strike. `unprobeable`: every model refused it, so asking again would only be refused again.
 *
 * `gave-way`: cut short for a waiting client, so the permit is that client's. The cut itself reads as a
 * broken call, so only an account-wide refusal, which no cut looks like, is still a verdict then.
 */
export function settleProbe(
  deps: {
    readonly health: Pick<
      HealthStore,
      "recordSuccess" | "recordFailure" | "completionAnswered" | "probeFailed"
    >
    readonly now: () => Date
  },
  account: RoutableAccount,
  attempt: RecoveryAttempt,
  observation: HealthObservation,
  choice: ProbeModel,
  result: RecoveryProbeResult | undefined,
  /** The router cut this probe short for a waiting client. */
  gaveWay: boolean,
): "settled" | "unprobeable" | "gave-way" {
  if (result?.kind === "answered" && result.ok) {
    attempt.finish("succeeded")
    deps.health.completionAnswered(account.id, choice.model)
    deps.health.recordSuccess(account.id, observation)
    return "settled"
  }
  const kind = result?.kind === "answered" ? failoverKind(result.failureKind ?? null, 0) : null
  const failed = kind === null ? null : modelFailure(account.driver.provider, choice.model, kind)
  if (gaveWay && (kind === null || failed !== null)) {
    attempt.finish("yielded")
    return "gave-way"
  }
  if (kind === null) {
    // Spent at the start guard with no verdict back: the call may have reached the provider.
    attempt.finish("uncertain")
    return "settled"
  }
  if (failed !== null) {
    deps.health.probeFailed(account.id, failed)
    if (choice.others === "untried") {
      attempt.finish("yielded")
      return "settled"
    }
    // The provider's shared backend was busy, or it refused our ping: no verdict on the account.
    if (failed.refused || kind === "overloaded") {
      attempt.finish("uncertain")
      return failed.refused && choice.others === "refused" ? "unprobeable" : "settled"
    }
  }
  attempt.finish("failed")
  strikeProbeFailure(
    deps.health,
    account,
    { kind, message: "router recovery probe failed" },
    deps.now(),
    observation,
  )
  return "settled"
}
