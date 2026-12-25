import { NoHealthyAccountError } from "@multi-ai-router/core"
import { FREE_MODEL_RANKING } from "../models"
import {
  type RoutingSnapshot,
  type SelectionOptions,
  type SelectionRequest,
  type SelectionResult,
  selectAccounts,
} from "../routing"
import type { AccountOwners } from "./dispatcher-config"
import { isFreeRequest, selectFree } from "./free-select"
import type { HealthStore } from "./health"
import type { RecoveryAccess } from "./recovery-access"
import { hintRecoveryRejections } from "./recovery-hints"
import type { RotationCounters } from "./rotation"
import { buildSnapshot } from "./snapshot"
import type { DataPlaneClock, RoutingCatalog } from "./types"

/**
 * One request's selection, re-runnable while it waits out a recovery hold. The request places
 * once: re-selections and chain retries do not stride the rotation (plan 101, 03.2).
 *
 * While the subscription accounts are on their way from the process before this one, a request that
 * would have had one is told to wait instead of being given an account of another kind, which may
 * bill by the token. `last` says it has waited as long as it may: then any account that can serve.
 */
export function requestSelector(deps: {
  readonly accountOwners?: AccountOwners | undefined
  readonly catalog: RoutingCatalog
  readonly health: HealthStore
  readonly recovery: RecoveryAccess | undefined
  readonly clock: DataPlaneClock
  readonly rotation: RotationCounters
  readonly selection: SelectionOptions | undefined
  readonly request: Omit<SelectionRequest, "rotationCounter">
}): (last?: boolean) => SelectionResult {
  let placed = false
  return (last = false) => {
    const { clock, rotation } = deps
    const snapshot = buildSnapshot(deps.catalog, deps.health, clock.now(), rotation)
    const foreign = new Set(
      snapshot.accounts
        .filter(
          (account) => account.carriesSession && deps.accountOwners?.eligible(account.id) === false,
        )
        .map((account) => account.id),
    )
    const request = { ...deps.request, rotationCounter: rotation.current(null) }
    const choose = (from: RoutingSnapshot, asked: SelectionRequest) =>
      isFreeRequest(from, asked)
        ? selectFree(from, asked, deps.selection, FREE_MODEL_RANKING)
        : selectAccounts(from, asked, deps.selection)
    const original = choose(snapshot, request)
    const bound = deps.request.binding?.accountId
    if (bound !== undefined && foreign.has(bound))
      return {
        ok: false,
        decision: original.decision,
        error: new NoHealthyAccountError(
          "session is bound to an account owned by another replica",
          {
            detail: { signal: "session-owner-unavailable" },
          },
        ),
      }
    let selection =
      foreign.size === 0
        ? original
        : choose(
            {
              ...snapshot,
              accounts: snapshot.accounts.filter((account) => !foreign.has(account.id)),
            },
            { ...deps.request, rotationCounter: rotation.current(null) },
          )
    const wanted = original.ok ? original.candidates[0]?.account : undefined
    const instead = selection.ok ? selection.candidates[0]?.account : undefined
    const awaited =
      !last &&
      wanted !== undefined &&
      foreign.has(wanted.id) &&
      instead?.carriesSession !== true &&
      deps.accountOwners?.arriving() === true
    // Keep catalog scope/model facts when omission leaves no local candidate.
    if (foreign.size > 0 && (!selection.ok || awaited))
      selection = original.ok
        ? {
            ok: false,
            decision: original.decision,
            error: new NoHealthyAccountError("account replica ownership temporarily unavailable", {
              detail: { signal: "account-owner-unavailable" },
            }),
          }
        : original
    // Advanced in the read's synchronous step, or concurrent requests share one counter — and only
    // for the group whose policy placed the head: another pool's rotation is not this one's.
    const head = selection.ok ? selection.candidates[0] : undefined
    if (!placed && head !== undefined && selection.decision.binding.state !== "honored") {
      rotation.advance(head.poolId)
      placed = true
    }
    hintRecoveryRejections(
      selection.decision.rejected,
      deps.recovery,
      deps.request.model,
      clock.now(),
    )
    return selection
  }
}
