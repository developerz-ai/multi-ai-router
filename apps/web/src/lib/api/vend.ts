import type { LeaseReportState, VendAccountState, VendProfile } from "@multi-ai-router/core"
import { request } from "./client"

export type { VendProfile }

// Key vending (`docs/plans/2026/12/06/101-key-vending/overview.md`): a `generic-key` account holds a
// plain API key for a non-LLM platform that the router *leases* to apps, never proxies.
//
// The admin plane sees the vend profile, the per-account state and the lease ledger. It never sees
// the leased key: no shape in this file has a field that could carry one.
//
// Provenance: `apps/api/src/providers/drivers/generic-key.ts` (profile, presets) and
// `apps/api/src/routes/admin/pools.ts` (vend status, leases). Blast radius if the API changes a
// field: this file plus `lib/vend-status.ts` and `routes/pools/VendSection.tsx`.

/** A preset the add form prefills from. Shipped in the provider's one file, exposed on `/providers`. */
export interface VendPreset {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly profile: VendProfile
}

/** One vend account's state, core's vocabulary: `ready` is the only state a lease is issued from. */
export type VendState = VendAccountState

export interface VendAccountStatus {
  readonly accountId: string
  readonly label: string
  readonly state: VendState
  /** ISO instant, sent only while `cooling_down`. */
  readonly resetAt?: string
  readonly activeLeases: number
  /** The last balance read, in the platform's own unit. Absent: never read, or no balance probe. */
  readonly balance?: number
}

export interface VendStatusView {
  readonly pool: string
  readonly accounts: readonly VendAccountStatus[]
  readonly ready: number
}

export interface LeaseView {
  readonly id: string
  readonly accountId: string
  readonly accountLabel: string
  readonly routerKeyName: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly releasedAt: string | null
  /**
   * Core's `LeaseReportState`, but the API types the column as a plain string, so a value this
   * build does not know must still render (`leaseReportedLabel` falls back to it verbatim).
   */
  readonly reportedState: LeaseReportState | (string & {}) | null
  readonly reportedAt: string | null
  readonly detail: string | null
  readonly active: boolean
}

/**
 * How many leases the pool card lists: recent enough to read at a glance, not a ledger. Sent
 * explicitly — the API's own default is 100 (max 500), more than a card should hold.
 */
export const RECENT_LEASES_LIMIT = 20

export function getVendStatus(poolId: string): Promise<VendStatusView> {
  return request<VendStatusView>({ method: "GET", path: `/pools/${poolId}/vend-status` })
}

export function listLeases(
  poolId: string,
  limit = RECENT_LEASES_LIMIT,
): Promise<readonly LeaseView[]> {
  return request<readonly LeaseView[]>({
    method: "GET",
    path: `/pools/${poolId}/leases`,
    query: { limit: String(limit) },
  })
}
