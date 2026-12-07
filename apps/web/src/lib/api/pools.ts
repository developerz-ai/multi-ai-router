import type { RoutingPolicy } from "@multi-ai-router/core"
import { request } from "./client"
import type { DeletedView, PoolView } from "./types"

// `/api/admin/pools`. Request shapes mirror `services/pools/schemas.ts`.
//
// Two ways to change membership (multi-ai-router#580). `PATCH` with `members`
// **replaces** the whole set, so it carries the `revision` the set was built
// from and a stale one is refused (`409 pool_revision_conflict`) rather than
// dropping or restoring another operator's change. Removing one member goes
// through `removePoolMember`, which never sends the set at all.

export interface PoolMemberInput {
  readonly accountId: string
  /** Overrides the account's own weight, within this pool only. */
  readonly weight?: number
  readonly priority?: number
}

export interface CreatePoolInput {
  readonly name: string
  readonly policy?: RoutingPolicy
  readonly members?: readonly PoolMemberInput[]
  /** Must be one of `members`. `null` is the same as absent: no overflow. */
  readonly overflowAccountId?: string | null
  /** `cost-tier` only. Absent is off. */
  readonly freeTail?: boolean
  /** `vend` for vend-only pools, `inference` for inference-capable pools. */
  readonly kind?: "inference" | "vend"
}

export interface UpdatePoolInput {
  readonly name?: string
  readonly policy?: RoutingPolicy
  /** `vend` for vend-only pools, `inference` for inference-capable pools. */
  readonly kind?: "inference" | "vend"
  /** Replaces the membership set. Absent leaves it alone; `[]` empties it. */
  readonly members?: readonly PoolMemberInput[]
  /** `null` clears the overflow account. */
  readonly overflowAccountId?: string | null
  readonly freeTail?: boolean
  /** The `PoolView.revision` this edit was built from. */
  readonly revision?: string
}

export function listPools(): Promise<readonly PoolView[]> {
  return request<readonly PoolView[]>({ method: "GET", path: "/pools" })
}

export function createPool(input: CreatePoolInput): Promise<PoolView> {
  return request<PoolView>({ method: "POST", path: "/pools", body: input })
}

export function updatePool(args: {
  readonly id: string
  readonly patch: UpdatePoolInput
}): Promise<PoolView> {
  return request<PoolView>({ method: "PATCH", path: `/pools/${args.id}`, body: args.patch })
}

/** One member out, the rest untouched. Clears the overflow if it named that account. */
export function removePoolMember(args: {
  readonly poolId: string
  readonly accountId: string
}): Promise<PoolView> {
  return request<PoolView>({
    method: "DELETE",
    path: `/pools/${args.poolId}/members/${args.accountId}`,
  })
}

/** 409s naming every key scoped to this pool — deleting it would narrow them silently. */
export function deletePool(id: string): Promise<DeletedView> {
  return request<DeletedView>({ method: "DELETE", path: `/pools/${id}` })
}
