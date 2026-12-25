import type { RouterError } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import type { RejectedCandidate, SelectionDecision, SelectionResult } from "../routing"
import { isAwaitingRecoveryPermit, owesRefusalRecord } from "./chain-refusals"
import type { RecoveryWaitOptions } from "./dispatcher-config"
import { awaitsModelHold } from "./model-hold-wait"
import type { RecoveryAccess } from "./recovery-access"
import type { DataPlaneClock } from "./types"

/**
 * The bounded in-request wait for the router's **own** recovery hold.
 *
 * `probe-in-flight` with an `estimated` reset is not a provider verdict: it is a recovery awaiting
 * its permit from the coordinator, or another request's half-open probe, and either settles within
 * a coordinator tick or one request. Answering `429` there sent the client away from an account
 * that was about to be good (prod, 2026-10-06 23:15). The rule instead: the request may take
 * longer, but it lands on a good account — re-select on the coordinator's cadence for at most
 * `RECOVERY_REQUEST_WAIT_MS`, then fail honestly with the last selection's own error.
 *
 * Only ever entered after a selection (or a chain) already failed, so the served path pays nothing.
 */

type Hold = Pick<RejectedCandidate, "reason" | "resetsAt" | "resetSource">

/** A router-owned hold that may release before `deadline` — the only thing worth waiting for. */
function isRouterHold(entry: Hold, deadline: Date): boolean {
  return (
    entry.reason === "probe-in-flight" &&
    entry.resetSource === "estimated" &&
    (entry.resetsAt === undefined || entry.resetsAt.getTime() <= deadline.getTime())
  )
}

/**
 * Whether waiting until `deadline` could turn this failed selection into a served request.
 *
 * A blocked binding names the one account the request may use, so only its own hold counts.
 * Otherwise every in-scope account was rejected, and one router-held account is enough: the
 * spent, exhausted, or unauthenticated ones beside it cannot serve inside the budget either way,
 * while the held one may within a tick. A hold released only after `deadline` (a failed recovery's
 * `nextAllowedAt`) is not waited for — that `429` is already the honest answer.
 */
export function awaitsRouterRecovery(decision: SelectionDecision, deadline: Date): boolean {
  const binding = decision.binding
  if (binding.state === "blocked") return isRouterHold(binding, deadline)
  return decision.rejected.some((entry) => isRouterHold(entry, deadline))
}

export type Sleep = (milliseconds: number, signal: AbortSignal) => Promise<void>

/** A timer that rejects with the signal's reason the moment the client goes away. */
export const sleepUnlessAborted: Sleep = (milliseconds, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener("abort", onAbort, { once: true })
  })

export interface RecoveryWaiter {
  /**
   * Whether a permit given back now can still reach this request: it returns on the coordinator's
   * next ticks, so a request on its last look, or one that never waits, cuts no probe short.
   */
  canAwaitPermit(): boolean
  /** Wall-clock instant the remaining budget reaches, read from `now`. */
  deadline(now: Date): Date
  /** Sleeps one interval within the budget; false, without sleeping, once it is spent. */
  pause(): Promise<boolean>
  /**
   * Past the budget, sleeps one more interval while a probe on the wire may still settle; false,
   * without sleeping, once `probeBudgetMs` since the first pause is spent.
   */
  pauseForProbe(): Promise<boolean>
  /**
   * Sleeps one interval while another process owns the account; false once its own budget is spent.
   * It takes nothing from the recovery budget: an account that changed owner may want a permit next.
   */
  pauseForOwner(): Promise<boolean>
  /** Wall-clock instant the model-throttle budget reaches, read from `now`. */
  modelDeadline(now: Date): Date
  /** Sleeps one interval within the model-throttle budget; false, without sleeping, once spent. */
  pauseForModel(): Promise<boolean>
}

/** One budget per request, shared by every re-selection and chain retry it makes. */
export function createRecoveryWaiter(deps: {
  readonly options: RecoveryWaitOptions | undefined
  readonly clock: DataPlaneClock
  readonly sleep: Sleep
  readonly signal: AbortSignal
  readonly log?: Logger | undefined
  /** Accumulates the time spent asleep, so overhead accounting can leave it out (12.4). */
  readonly onWaited?: (milliseconds: number) => void
}): RecoveryWaiter {
  const budgetMs = deps.options?.budgetMs ?? 0
  const modelBudgetMs = deps.options?.modelThrottleBudgetMs ?? 0
  let modelWaitedMs = 0
  const probeBudgetMs = Math.max(budgetMs, deps.options?.probeBudgetMs ?? 0)
  const ownerBudgetMs = Math.max(budgetMs, deps.options?.ownerBudgetMs ?? 0)
  let ownerWaitedMs = 0
  const intervalMs = Math.max(1, deps.options?.intervalMs ?? 250)
  let started: number | undefined
  const left = (total: number) =>
    started === undefined ? total : Math.max(0, total - (deps.clock.elapsed() - started))
  const logged = new Set<string>()
  /** Sleeps, logged once per kind, and answers how long it took. */
  const sleepFor = async (ms: number, message: string, budget: number): Promise<number> => {
    if (!logged.has(message)) {
      logged.add(message)
      deps.log?.info(message, { budgetMs: budget })
    }
    const before = deps.clock.elapsed()
    const took = () => Math.max(0, deps.clock.elapsed() - before)
    try {
      await deps.sleep(ms, deps.signal)
    } finally {
      deps.onWaited?.(took())
    }
    return took()
  }
  /** One interval inside `total`, measured from the request's first pause. */
  const sleepWithin = async (total: number, message: string): Promise<boolean> => {
    const remaining = left(total)
    if (remaining <= 0) return false
    started ??= deps.clock.elapsed()
    await sleepFor(Math.min(intervalMs, remaining), message, total)
    return true
  }
  return {
    canAwaitPermit: () => left(probeBudgetMs) > intervalMs,
    deadline: (now) => new Date(now.getTime() + left(budgetMs)),
    pause: () => sleepWithin(budgetMs, "waiting for a recovery permit"),
    pauseForProbe: () => sleepWithin(probeBudgetMs, "riding a recovery probe in flight"),
    pauseForOwner: async () => {
      const interval = Math.min(intervalMs, ownerBudgetMs - ownerWaitedMs)
      if (interval <= 0) return false
      const message = "waiting for an account another process owns"
      const took = await sleepFor(interval, message, ownerBudgetMs)
      // Never less than the interval asked for, so the loop ends on any clock.
      ownerWaitedMs += Math.max(interval, took)
      if (started !== undefined) started += took
      return true
    },
    // Its own budget, measured in time asleep, so a recovery wait before it does not spend it.
    modelDeadline: (now) => new Date(now.getTime() + Math.max(0, modelBudgetMs - modelWaitedMs)),
    pauseForModel: async () => {
      const remaining = modelBudgetMs - modelWaitedMs
      if (remaining <= 0) return false
      const interval = Math.min(intervalMs, remaining)
      // Spent by the interval asked for, not the clock read, so the loop ends on any clock.
      modelWaitedMs += interval
      await sleepFor(interval, "waiting out a model throttle hold", modelBudgetMs)
      return true
    },
  }
}

/** The accounts a probe holds from this request; a blocked binding names the one it may use. */
function heldByProbe({ binding, rejected }: SelectionDecision): readonly string[] {
  if (binding.state === "blocked")
    return binding.reason === "probe-in-flight" ? [binding.accountId] : []
  return rejected.filter(({ reason }) => reason === "probe-in-flight").map((one) => one.accountId)
}

/**
 * Re-select while the only obstacle is a router-owned hold the budget can outlast — and past the
 * budget, while that hold is a probe already on the wire, ride its outcome (12.5). When that probe is
 * the router's own it gives way instead, once per request: one permit is all a request can use.
 */
export async function selectThroughRecovery(
  select: (last?: boolean) => SelectionResult,
  waiter: RecoveryWaiter,
  now: () => Date,
  probing?: (accountId: string) => boolean,
  yieldProbe?: (accountId: string) => boolean,
): Promise<SelectionResult> {
  let gaveWay: string | undefined
  for (;;) {
    const selection = select()
    if (selection.ok) return selection
    if (
      selection.error.detail.signal === "account-owner-unavailable" ||
      selection.error.detail.signal === "session-owner-unavailable"
    ) {
      if (await waiter.pauseForOwner()) continue
      return select(true)
    }
    const held = heldByProbe(selection.decision)
    if (waiter.canAwaitPermit()) gaveWay ??= held.find((id) => yieldProbe?.(id) === true)
    if (awaitsRouterRecovery(selection.decision, waiter.deadline(now()))) {
      if (await waiter.pause()) continue
    }
    if (awaitsModelHold(selection.decision, waiter.modelDeadline(now()))) {
      if (await waiter.pauseForModel()) continue
    }
    const rides = held.some((id) => id === gaveWay || probing?.(id) === true)
    if (!rides || !(await waiter.pauseForProbe())) return selection
  }
}

/**
 * Runs one chain. A refusal that only awaits a permit is retried by the caller (`"retry"`) while
 * the budget lasts; on give-up `fail` writes its single `UsageRecord` when no attempt did.
 */
export async function runChainThroughRecovery(
  run: () => Promise<Response>,
  waiter: RecoveryWaiter,
  fail: (error: RouterError) => never,
  rows: { attempted: boolean },
  ridingProbe: () => boolean = () => false,
): Promise<Response | "retry"> {
  try {
    return await run()
  } catch (error) {
    if (!isAwaitingRecoveryPermit(error)) throw error
    // Rows are per request: once any chain's attempt wrote one, no later refusal owes its own.
    rows.attempted ||= !owesRefusalRecord(error)
    if ((await waiter.pause()) || (ridingProbe() && (await waiter.pauseForProbe()))) return "retry"
    // An attempt already wrote this request's rows; the refusal only names the answer.
    if (rows.attempted) throw error
    return fail(error)
  }
}

/** Everything one request needs to wait out a recovery: one budget, one count of its rows. */
export function createRequestRecovery(deps: {
  readonly options: RecoveryWaitOptions | undefined
  readonly clock: DataPlaneClock
  readonly sleep: Sleep | undefined
  readonly signal: AbortSignal
  readonly log: Logger | undefined
  readonly probes?: Pick<RecoveryAccess, "probing" | "yieldProbe"> | undefined
  readonly onWaited?: (milliseconds: number) => void
}) {
  const waiter = createRecoveryWaiter({ ...deps, sleep: deps.sleep ?? sleepUnlessAborted })
  const rows = { attempted: false }
  const probing = (accountId: string) => deps.probes?.probing?.(accountId) ?? false
  return {
    select: (select: (last?: boolean) => SelectionResult) =>
      selectThroughRecovery(select, waiter, deps.clock.now, probing, deps.probes?.yieldProbe),
    /** `accountIds`: the chain's candidates — a refusal rides a probe only on one of them. */
    chain: (
      run: () => Promise<Response>,
      fail: (error: RouterError) => never,
      accountIds: readonly string[] = [],
    ) => runChainThroughRecovery(run, waiter, fail, rows, () => accountIds.some(probing)),
  }
}
