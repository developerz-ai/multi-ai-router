import {
  CreditsExhaustedError,
  LeaseAccountUnavailableError,
  NoHealthyAccountError,
  QuotaExhaustedError,
  ScopeViolationError,
} from "@multi-ai-router/core"
import type { ExclusiveIssueScope, PoolRow } from "@multi-ai-router/db"
import { AUDIT_KINDS, AUDIT_SUBJECTS } from "../admin/audit"
import type { VerifiedKey } from "../dataplane"
import { recordLeaseAudit } from "./audit"
import { scopedPool } from "./pool-access"
import type { IssueLeaseBody } from "./schemas"
import { selectLeaseAccount } from "./select"
import { membersOf, toCandidates, type VendMember, type VendRows } from "./snapshot"
import { leaseExpiry, secondsUntil, vendStateOf } from "./state"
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

  // Every read that decides the lease — status, sealed key, counts, pin history — happens inside
  // the pool lock, so a report, disable or re-key committed before it is never handed out stale.
  const { lease, row, profile, baseUrl, authMaterial } = await deps.leases.issueExclusive(
    pool.id,
    async (scope) => {
      const rows: VendRows = { rows: await scope.vendMembers(), balances: new Map() }
      if (body.accountId !== undefined)
        await fencePin(deps, scope, key, pool, rows, body.accountId, now)
      const members = await membersOf(deps, rows, scope, now)
      const chosen =
        body.accountId === undefined
          ? rotate(deps, pool, members, now)
          : pinned(pool, members, body.accountId)
      const { row } = chosen
      if (row.vendProfile === null || row.baseUrl === null || row.authMaterial === null)
        throw new NoHealthyAccountError(
          `vend account "${row.label}" has no profile, base URL or key; an operator must complete it`,
          { wall: "human" },
        )
      const lease = await scope.issue({
        poolId: pool.id,
        accountId: row.id,
        routerKeyId: key.id,
        issuedAt: now,
        expiresAt: leaseExpiry(now, body.ttlSeconds, deps.config),
      })
      return {
        lease,
        row,
        profile: row.vendProfile,
        baseUrl: row.baseUrl,
        authMaterial: row.authMaterial,
      }
    },
  )
  const credential = deps.cipher.decrypt(authMaterial)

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
    baseUrl,
    credential,
    authHeader: profile.authHeader,
    authScheme: profile.authScheme,
    issuedAt: lease.issuedAt.toISOString(),
    expiresAt: lease.expiresAt.toISOString(),
  }
}

/**
 * A pin on an account that is not `ready` hands out a key nobody may otherwise lease — so only to
 * the router key that plausibly started the job it is polling: one that held a lease on that
 * account within `VEND_LEASE_RETENTION_DAYS`. A `ready` account is pinnable by any in-scope key.
 */
async function fencePin(
  deps: Pick<LeaseServiceDeps, "cooling" | "config">,
  scope: Pick<ExclusiveIssueScope, "heldSince">,
  key: VerifiedKey,
  pool: PoolRow,
  rows: VendRows,
  accountId: string,
  now: Date,
): Promise<void> {
  const row = rows.rows.find((candidate) => candidate.id === accountId)
  if (row === undefined) return // `pinned` refuses it, with the pool's name.
  const coolingUntil = deps.cooling.until(row.id, now)
  const state = vendStateOf(
    {
      status: row.status,
      hasCredential: row.authMaterial !== null,
      ...(coolingUntil === undefined ? {} : { coolingUntil }),
    },
    now,
  )
  if (state !== "cooling_down" && state !== "exhausted") return
  const since = new Date(now.getTime() - deps.config.leaseRetentionDays * 86_400_000)
  if (await scope.heldSince(key.id, row.id, since)) return
  throw new ScopeViolationError(
    `vend account "${row.label}" of pool "${pool.name}" is ${state}; only a router key that leased it in the last ${deps.config.leaseRetentionDays} days may pin it`,
  )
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
