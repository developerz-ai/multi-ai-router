import type { PoolRow } from "@multi-ai-router/db"
import type { VerifiedKey } from "../dataplane"
import { issueLease } from "./issue"
import { releaseLease, renewLease, reportLease } from "./lifecycle"
import { scopedPool } from "./pool-access"
import type { IssueLeaseBody, RenewLeaseBody, ReportLeaseBody } from "./schemas"
import { toPoolStatus, vendMembers } from "./snapshot"
import type {
  LeaseGrant,
  LeaseServiceDeps,
  LeaseView,
  PoolVendStatus,
  ReportOutcome,
} from "./types"

/**
 * Key vending's data-plane and console service (docs/plans/2026/12/06/101-key-vending/overview.md).
 * Thin routes call one method each; the state machine lives in `transitions.ts`, selection in
 * `select.ts`, and every SQL statement in the repositories.
 */
export interface LeaseService {
  issue(key: VerifiedKey, body: IssueLeaseBody): Promise<LeaseGrant>
  renew(
    key: VerifiedKey,
    leaseId: string,
    body: RenewLeaseBody,
  ): Promise<{ readonly leaseId: string; readonly expiresAt: string }>
  release(key: VerifiedKey, leaseId: string): Promise<void>
  report(key: VerifiedKey, leaseId: string, body: ReportLeaseBody): Promise<ReportOutcome>
  /** `GET /v1/pools/:pool/status`, for a key scoped to that pool. */
  status(key: VerifiedKey, pool: string): Promise<PoolVendStatus>
  /** The pool an SSE subscription may follow, once the key is known to hold it. */
  subscribable(key: VerifiedKey, pool: string): Promise<PoolRow>
  /** Console: the same status body, for a pool by id. `undefined`: no such pool. */
  poolStatus(poolId: string): Promise<PoolVendStatus | undefined>
  /** Console: recent leases of a pool, newest first. `undefined`: no such pool. */
  recentLeases(poolId: string, limit: number): Promise<readonly LeaseView[] | undefined>
}

export function createLeaseService(deps: LeaseServiceDeps): LeaseService {
  return {
    issue: (key, body) => issueLease(deps, key, body),
    renew: (key, leaseId, body) => renewLease(deps, key, leaseId, body),
    release: (key, leaseId) => releaseLease(deps, key, leaseId),
    report: (key, leaseId, body) => reportLease(deps, key, leaseId, body),
    status: async (key, reference) => {
      const pool = await scopedPool(deps, key, reference)
      return toPoolStatus(pool, await vendMembers(deps, pool, deps.now()))
    },
    subscribable: (key, reference) => scopedPool(deps, key, reference),
    poolStatus: async (poolId) => {
      const pool = await deps.pools.findById(poolId)
      if (pool === undefined) return undefined
      return toPoolStatus(pool, await vendMembers(deps, pool, deps.now()))
    },
    recentLeases: async (poolId, limit) => {
      if ((await deps.pools.findById(poolId)) === undefined) return undefined
      const now = deps.now()
      const rows = await deps.leases.listForPool(poolId, limit)
      return rows.map((row) => ({
        id: row.id,
        accountId: row.accountId,
        accountLabel: row.accountLabel,
        routerKeyName: row.routerKeyName,
        issuedAt: row.issuedAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        releasedAt: row.releasedAt?.toISOString() ?? null,
        reportedState: row.reportedState,
        reportedAt: row.reportedAt?.toISOString() ?? null,
        detail: row.detail,
        active: row.releasedAt === null && row.expiresAt.getTime() > now.getTime(),
      }))
    },
  }
}
