/**
 * The free tail of a `cost-tier` pool: whether its `free`-billed members may serve a **named** model.
 *
 * A client that names a model is paying for that model's quality, and one that orders its own
 * fallbacks by cost (developerz.ai walks subscription -> metered -> free itself, and enters the free
 * rung by asking for the `free` model name) must never be handed a free account ahead of a paid rung
 * it has not tried yet. So in a `cost-tier` pool a free member serves a named model only when the
 * pool opted in (`PoolSnapshot.freeTail`), and then last. Off by default.
 *
 * Every other policy is untouched: it never read billing before `cost-tier` existed and does not
 * now. The `free` model name is untouched too — a client that asked for free gets free accounts
 * with or without a tail. A pool's designated overflow is its own opt-in and is never withheld here.
 */

import type { RejectedCandidate } from "./result"
import type { AccountSnapshot, ScopedAccount, ScopeGroup, SelectionRequest } from "./types"

/** True when `account` may serve a named model in `group`. */
export function servesNamedModel(
  group: Pick<ScopeGroup, "policy" | "freeTail">,
  account: AccountSnapshot,
): boolean {
  return group.policy !== "cost-tier" || group.freeTail || account.billing !== "free"
}

export interface FreeTailSplit {
  readonly admitted: readonly ScopedAccount[]
  /** Free members held back, as `model-unsupported` naming the free tail as the cause. */
  readonly withheld: readonly RejectedCandidate[]
}

export function splitFreeTail(
  group: Pick<ScopeGroup, "policy" | "freeTail" | "members">,
  request: Pick<SelectionRequest, "freeWalk">,
): FreeTailSplit {
  if (request.freeWalk === true) return { admitted: group.members, withheld: [] }
  const admitted: ScopedAccount[] = []
  const withheld: RejectedCandidate[] = []
  for (const member of group.members) {
    if (servesNamedModel(group, member.account)) {
      admitted.push(member)
      continue
    }
    withheld.push({
      accountId: member.account.id,
      label: member.account.label,
      provider: member.account.provider,
      reason: "model-unsupported",
      freeTailOff: true,
    })
  }
  return { admitted, withheld }
}
