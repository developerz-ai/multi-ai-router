import type { AccountStatus, ProviderId, RoutingPolicy } from "@multi-ai-router/core"
import type { AccountSummaryRow, PoolMemberRow, PoolRow } from "@multi-ai-router/db"
import { revisionOf } from "./revision"

/**
 * What the console renders for a pool.
 *
 * Members carry their account's label, provider, and status alongside the
 * membership's own weight and priority, because the operator's question is
 * "which accounts are in this pool and are they up" — answering it should not
 * cost the SPA a second round trip per member. Nothing here touches credential
 * material: `AccountRow.authMaterial` is never read.
 */
export interface PoolMemberView {
  readonly accountId: string
  readonly label: string
  readonly provider: ProviderId
  readonly status: AccountStatus
  /** The membership's own weight, which overrides the account's for this pool. */
  readonly weight: number
  readonly priority: number
}

export interface PoolView {
  readonly id: string
  readonly name: string
  readonly policy: RoutingPolicy
  /** `vend` for vend-only pools, `inference` for inference-capable pools. */
  readonly kind?: "inference" | "vend"
  readonly overflowAccountId: string | null
  /** `cost-tier` only: free-billed members serve a named model, last. Off unless turned on. */
  readonly freeTail: boolean
  readonly members: readonly PoolMemberView[]
  readonly createdAt: string
  readonly updatedAt: string
  /** Send back on a `PATCH` to refuse it if another write landed since this read. */
  readonly revision: string
}

export function toPoolView(
  pool: PoolRow,
  members: readonly PoolMemberRow[],
  accounts: ReadonlyMap<string, AccountSummaryRow>,
): PoolView {
  return {
    id: pool.id,
    name: pool.name,
    policy: pool.policy,
    ...(pool.kind === undefined || (pool.kind !== "inference" && pool.kind !== "vend")
      ? {}
      : { kind: pool.kind }),
    overflowAccountId: pool.overflowAccountId,
    freeTail: pool.freeTail,
    members: members.flatMap((member) =>
      member.poolId === pool.id ? toMemberView(member, accounts.get(member.accountId)) : [],
    ),
    createdAt: pool.createdAt.toISOString(),
    updatedAt: pool.updatedAt.toISOString(),
    revision: revisionOf(pool),
  }
}

/**
 * `pool_members.account_id` is `ON DELETE CASCADE`, so a membership without its
 * account cannot exist. If one ever does, the pool is rendered without it rather
 * than with an invented label — a fabricated provider on a fabricated row is
 * worse than a missing one.
 */
function toMemberView(
  member: PoolMemberRow,
  account: AccountSummaryRow | undefined,
): PoolMemberView[] {
  if (account === undefined) return []
  return [
    {
      accountId: member.accountId,
      label: account.label,
      provider: account.provider,
      status: account.status,
      weight: member.weight,
      priority: member.priority,
    },
  ]
}
