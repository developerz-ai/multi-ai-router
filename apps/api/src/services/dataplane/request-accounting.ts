import type { WalledAccount } from "@multi-ai-router/core"
import { toErrorResponse } from "../../errors/render"
import type { UsageRecord, UsageRequestTerminal } from "../usage"
import type { UsageRequestIdentity } from "../usage/request-identity"
import { RequestAdmissionUnavailableError, RouterShutdownError } from "./active-requests"
import { isAwaitingRecoveryPermit } from "./chain-refusals"
import type { DispatchInput } from "./dispatcher-config"
import type { RequestProgress } from "./observe"
import { outcomeForResponse } from "./observe"
import { attemptRecord, errorClassOf, outcomeOf } from "./records"
import { ClientCancelledError } from "./relay-cancellation"
import type { DataPlaneClock } from "./types"

/** The class of an end the request met from outside its attempts, or null. */
function endingOf(error: unknown): "router_shutdown" | "client_cancelled" | null {
  if (error instanceof RouterShutdownError) return "router_shutdown"
  return error instanceof ClientCancelledError ? "client_cancelled" : null
}

/** One pending event permits final response attribution without mutating queued facts. */
export function createRequestAccounting(
  input: DispatchInput & { readonly identity: UsageRequestIdentity },
  progress: RequestProgress,
  clock: DataPlaneClock,
  write: (record: UsageRecord) => void,
  onTerminal?: (record: UsageRecord) => void,
  persistTerminal?: (terminal: UsageRequestTerminal) => void,
) {
  const identity = input.identity
  const ingress = input.ingress
  const apiKeyId = input.key.id
  let pending: UsageRecord | undefined
  let recorded = false
  let responseStatus: number | undefined
  let latest: UsageRecord | undefined
  let winner: UsageRecord | undefined
  let winnerSelected = false
  let finalized = false
  // Upstream attempts so far, and each attempted account's provider and latest outcome:
  // `error.router`'s `attempts` and its fallback `accounts` (`errors/router-object.ts`). No label:
  // the sentence of a failed attempt does not say whose it was.
  let attempts = 0
  let attemptsMs = 0
  /** Where a row of the router's own starts: the request, or the end of the attempt before it. */
  let lastSettled = { at: progress.startedAt, elapsed: progress.requestStarted }
  const attempted = new Map<string, WalledAccount>()
  const finalize = (event: UsageRecord | undefined) => {
    if (finalized || event === undefined) return
    finalized = true
    onTerminal?.(event)
    persistTerminal?.({
      correlationId: identity.correlationId,
      winnerEventId: event.accountId === null ? null : event.eventId,
      apiKeyId,
      accountId: event.accountId,
      poolId: event.poolId,
      provider: event.provider,
      model: event.model,
      upstreamModel: event.upstreamModel,
      outcome: event.outcome,
      errorClass: event.errorClass,
      responseStatus: event.responseStatus,
      httpStatus: event.httpStatus,
      startedAt: progress.startedAt,
      settledAt: clock.now(),
      attributionKind:
        event.accountId === null
          ? "unstarted"
          : event.errorClass === "router_shutdown" || event.errorClass === "client_cancelled"
            ? "abandoned"
            : "winning-attempt",
    })
  }
  const flush = (status: number | null) => {
    if (pending === undefined) return
    write({
      ...pending,
      responseStatus:
        winnerSelected && pending.accountId !== null && pending.eventId !== winner?.eventId
          ? null
          : status,
    })
    pending = undefined
  }
  const terminalEvent = () =>
    winnerSelected
      ? (winner ??
        (latest === undefined
          ? undefined
          : {
              ...latest,
              accountId: null,
              poolId: null,
              provider: null,
              upstreamModel: null,
              httpStatus: null,
            }))
      : latest
  const record = (event: UsageRecord) => {
    latest = event
    lastSettled = { at: event.finishedAt, elapsed: clock.elapsed() }
    if (event.accountId !== null) {
      attempts += 1
      attemptsMs += event.latencyMs
      attempted.delete(event.accountId)
      attempted.set(event.accountId, {
        accountId: event.accountId,
        ...(event.provider === null ? {} : { provider: event.provider }),
        state: event.outcome,
      })
    }
    recorded = true
    flush(null)
    if (responseStatus !== undefined) write({ ...event, responseStatus })
    else pending = event
  }
  /**
   * The router answered for itself after attempts that failed: the last chain it ran sent nothing
   * and is still owed a recovery permit. None of those rows is the answer, so it writes its own.
   */
  const ownRefusal = (error: unknown): boolean =>
    winnerSelected &&
    winner === undefined &&
    latest?.accountId !== null &&
    isAwaitingRecoveryPermit(error)
  return {
    record,
    facts: () => ({ attempts, accounts: [...attempted.values()] }),
    /**
     * Upstream attempts behind an answer about to leave. A success settles its usage row when its
     * body ends — after its headers — so an unsettled `2xx` counts the attempt it is still relaying.
     */
    answeredAttempts: (response: Response) => attempts + (response.ok && !finalized ? 1 : 0),
    selectTerminal(event: UsageRecord | undefined) {
      winner = event
      winnerSelected = true
    },
    recordTerminal(event: UsageRecord) {
      // A later leg's answer (`chain-legs.ts`) outranks the failure an earlier one selected.
      if (winnerSelected) winner = event
      record(event)
      finalize(event)
    },
    abandon() {
      // No attempt was in flight to settle: every row is written, and the shutdown ends the request.
      if (latest?.errorClass !== "router_shutdown" && !finalized)
        return this.fail(new RouterShutdownError())
      flush(responseStatus ?? pending?.responseStatus ?? null)
      finalize(latest)
    },
    respond(response: Response) {
      responseStatus = response.status
      // A prior failed attempt is intermediate when a new successful relay is returned.
      // An already-set status identifies a synchronous final relay event (e.g. an empty body).
      flush(response.ok ? (pending?.responseStatus ?? null) : response.status)
      const event = terminalEvent()
      if (!response.ok && event !== undefined)
        finalize({
          ...event,
          outcome: outcomeForResponse(response),
          responseStatus: response.status,
        })
    },
    fail(error: unknown) {
      const status = toErrorResponse(error, ingress).status
      // Between attempts, a shutdown or a client leaving is no attempt's answer: none of them won.
      const ending = endingOf(error)
      if (ending !== null && latest?.errorClass !== ending) this.selectTerminal(undefined)
      if (!recorded || ownRefusal(error)) {
        const finished = clock.elapsed()
        const elapsed = Math.max(0, finished - progress.requestStarted)
        const bodyReadMs =
          progress.bodyReadMs +
          (progress.bodyReadWaitingSince === undefined
            ? 0
            : Math.max(0, finished - progress.bodyReadWaitingSince))
        record(
          attemptRecord({
            ...identity,
            attempt: (latest?.attempt ?? 0) + 1,
            apiKeyId,
            accountId: null,
            poolId: null,
            provider: null,
            sessionKey: null,
            model: progress.model,
            upstreamModel: null,
            ingressDialect: ingress,
            egressMode: null,
            priced: false,
            timing: {
              startedAt: lastSettled.at,
              finishedAt: clock.now(),
              latencyMs: finished - lastSettled.elapsed,
              totalMs: elapsed,
              upstreamMs: attemptsMs,
              bodyReadMs,
              recoveryWaitMs: progress.recoveryWaitMs,
            },
            outcome: error instanceof ClientCancelledError ? "client_error" : outcomeOf(error),
            streamed: false,
            httpStatus: null,
            responseStatus: status,
            errorClass:
              ending ??
              (error instanceof RequestAdmissionUnavailableError
                ? "request_admission_unavailable"
                : errorClassOf(error)),
          }),
        )
      }
      responseStatus = status
      flush(status)
      const event = terminalEvent()
      if (event !== undefined)
        finalize({
          ...event,
          outcome: error instanceof ClientCancelledError ? "client_error" : outcomeOf(error),
          errorClass: ending ?? errorClassOf(error),
          responseStatus: status,
        })
    },
  }
}

export type RequestAccounting = ReturnType<typeof createRequestAccounting>
