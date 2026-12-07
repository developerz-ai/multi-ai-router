import {
  CreditsExhaustedError,
  LeaseAccountUnavailableError,
  NoHealthyAccountError,
  QuotaExhaustedError,
  ScopeViolationError,
} from "@multi-ai-router/core"
import type { PoolRow } from "@multi-ai-router/db"
import { AUDIT_KINDS, AUDIT_SUBJECTS } from "../admin/audit"
import type { VerifiedKey } from "../dataplane"
import { recordLeaseAudit } from "./audit"
import { scopedPool } from "./pool-access"
import type { IssueLeaseBody } from "./schemas"
import { selectLeaseAccount } from "./select"
import { toCandidates, type VendMember, vendMembers } from "./snapshot"
import { leaseExpiry, secondsUntil } from "./state"
import type { LeaseGrant, LeaseServiceDeps } from "./types"

/**
 * `POST /v1/leases`: pick a vend account of the pool (or the pinned one), write the lease, and hand
 * the app the raw key. The 201 body built here is the one place the key is ever rendered; nothing
 * in this function logs, audits or throws it.
 */
export async function issueLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  body: IssueLeaseBody,
): Promise<LeaseGrant> {
  const pool = await scopedPool(deps, key, body.pool)
  const now = deps.now()
  const members = await vendMembers(deps, pool, now)
  const chosen =
    body.accountId === undefined
      ? rotate(deps, pool, members, now)
      : pinned(pool, members, body.accountId)

  const { row } = chosen
  const profile = row.vendProfile
  if (profile === null || row.baseUrl === null || row.authMaterial === null)
    throw new NoHealthyAccountError(
      `vend account "${row.label}" has no profile, base URL or key; an operator must complete it`,
      { wall: "human" },
    )
  const credential = deps.cipher.decrypt(row.authMaterial)

  const lease = await deps.leases.issue({
    poolId: pool.id,
    accountId: row.id,
    routerKeyId: key.id,
    issuedAt: now,
    expiresAt: leaseExpiry(now, body.ttlSeconds, deps.config),
  })
  await recordLeaseAudit(deps, key, {
    kind: AUDIT_KINDS.leaseIssued,
    subjectType: AUDIT_SUBJECTS.lease,
    subjectId: lease.id,
    detail: {
      pool: pool.name,
      accountId: row.id,
      label: row.label,
      pinned: body.accountId !== undefined,
      expiresAt: lease.expiresAt.toISOString(),
    },
  })
  deps.logger.info("lease issued", {
    component: "key-vending",
    leaseId: lease.id,
    pool: pool.name,
    accountId: row.id,
    keyId: key.id,
    pinned: body.accountId !== undefined,
  })

  return {
    leaseId: lease.id,
    pool: pool.name,
    accountId: row.id,
    accountLabel: row.label,
    service: profile.service,
    baseUrl: row.baseUrl,
    credential,
    authHeader: profile.authHeader,
    authScheme: profile.authScheme,
    issuedAt: lease.issuedAt.toISOString(),
    expiresAt: lease.expiresAt.toISOString(),
  }
}

/** The rotation's pick, or the specific refusal for why nothing is ready. */
function rotate(
  deps: Pick<LeaseServiceDeps, "rotation">,
  pool: PoolRow,
  members: readonly VendMember[],
  now: Date,
): VendMember {
  const selection = selectLeaseAccount(toCandidates(members), deps.rotation.current(pool.id))
  switch (selection.kind) {
    case "selected": {
      const member = members.find((candidate) => candidate.row.id === selection.accountId)
      if (member === undefined) throw new Error("selected a lease account outside the snapshot")
      deps.rotation.advance(pool.id)
      return member
    }
    case "cooling":
      throw new QuotaExhaustedError(
        `every vend account of pool "${pool.name}" is rate limited; the first is ready again at ${selection.retryAt.toISOString()}`,
        { retryAfterSeconds: secondsUntil(selection.retryAt, now), resetsAt: selection.retryAt },
      )
    case "exhausted":
      throw new CreditsExhaustedError(
        `every vend account of pool "${pool.name}" is out of credit; it needs a top-up`,
      )
    case "unavailable":
      throw new NoHealthyAccountError(
        `no vend account of pool "${pool.name}" holds a usable key; an operator must re-key or enable one`,
        { wall: "human" },
      )
    case "empty":
      throw new ScopeViolationError(`pool "${pool.name}" holds no vend account to lease`)
  }
}

/**
 * A pinned lease: the app's async job lives on that key. Cooling and exhausted are allowed —
 * reading an existing job's status spends nothing — but a dead or withdrawn key is not.
 */
function pinned(pool: PoolRow, members: readonly VendMember[], accountId: string): VendMember {
  const member = members.find((candidate) => candidate.row.id === accountId)
  if (member === undefined)
    throw new ScopeViolationError(
      `account ${accountId} is not a vend account of pool "${pool.name}"`,
    )
  if (member.state === "needs_reauth" || member.state === "disabled")
    throw new LeaseAccountUnavailableError(
      `vend account "${member.row.label}" is ${member.state}; its key cannot be leased until an operator acts`,
    )
  return member
}
