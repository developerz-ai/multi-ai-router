import type { Dialect } from "@multi-ai-router/core"
import type { SelectionDecision } from "../routing"
import { resolveEgress } from "./egress/mode"
import type { CandidatePlan } from "./plan"
import {
  accountLookup,
  type RoutableAccount,
  type RoutingCatalog,
  type UpstreamOperation,
} from "./types"
import { type UnservableOutcome, unservableOutcome } from "./unservable"

/**
 * Whether an account **could have served** this request's operation, health aside.
 *
 * This is the question the empty chain asks about an account selection held back: its verdict is
 * the answer only if the account would have served the request had it been healthy. An account
 * that states no counting endpoint never could — the estimate that answers for it addresses no
 * account — so its cooldown says nothing about a count.
 */
function couldHaveServed(input: {
  readonly account: RoutableAccount
  readonly operation: UpstreamOperation
  readonly ingress: Dialect
}): boolean {
  const mode = resolveEgress(input.ingress, input.account, input.operation).mode
  return mode !== "rejected" && mode !== "estimate"
}

/**
 * The empty chain's answer: selection found candidates, planning could serve none of them. Off the
 * served path — this second catalog read happens only once the chain is empty.
 */
export function emptyChainOutcome(input: {
  readonly plan: CandidatePlan
  readonly decision: SelectionDecision
  readonly catalog: RoutingCatalog
  readonly operation: UpstreamOperation
  readonly ingress: Dialect
  readonly now: Date
}): UnservableOutcome {
  const accountOf = accountLookup(input.catalog)
  return unservableOutcome({
    plan: input.plan,
    decision: input.decision,
    capable: (accountId) => {
      const account = accountOf(accountId)
      if (account === undefined) return false
      return couldHaveServed({ account, operation: input.operation, ingress: input.ingress })
    },
    now: input.now,
  })
}
