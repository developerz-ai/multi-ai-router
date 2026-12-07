import type { AccountStatus, ProviderId, RoutingPolicy } from "@multi-ai-router/core"

// Pool views as the admin API sends them, split from `types.ts` to keep it under the size cap.

/** `services/pools/view.ts` — `PoolMemberView`. */
export interface PoolMemberView {
  readonly accountId: string
  readonly label: string
  readonly provider: ProviderId
  readonly status: AccountStatus
  readonly weight: number
  readonly priority: number
}

export interface PoolView {
  readonly id: string
  readonly name: string
  readonly policy: RoutingPolicy
  /** `vend` for vend-only pools (keys are leased), `inference` for inference-capable pools. */
  readonly kind?: "inference" | "vend"
  readonly overflowAccountId: string | null
  /**
   * `cost-tier` only: free-billed members serve a named model, last. Optional only so hand-built
   * fixtures predating it still type; the API always sends it.
   */
  readonly freeTail?: boolean
  readonly members: readonly PoolMemberView[]
  readonly createdAt: string
  readonly updatedAt: string
  /**
   * Sent back on a `PATCH` so a write built from a stale read is refused (multi-ai-router#580).
   * Optional only so hand-built fixtures predating it still type; the API always sends it.
   */
  readonly revision?: string
}
