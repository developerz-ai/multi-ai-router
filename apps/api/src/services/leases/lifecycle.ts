import { LeaseExpiredError, LeaseNotFoundError } from "@multi-ai-router/core"
import { redactValue } from "../../logging/redact"
import { AUDIT_KINDS, AUDIT_SUBJECTS } from "../admin/audit"
import type { VerifiedKey } from "../dataplane"
import { recordLeaseAudit } from "./audit"
import type { RenewLeaseBody, ReportLeaseBody } from "./schemas"
import { leaseExpiry, reportVerdict } from "./state"
import { applyReport } from "./transitions"
import type { LeaseServiceDeps, ReportOutcome } from "./types"

/**
 * A lease after it is issued: renew, release, report. Every call is fenced to the router key that
 * took the lease — another key's lease reads as `404`, exactly like one that never existed — and
 * a lease that ran out or was released is `410`: take a new one.
 */

async function requireLease(deps: LeaseServiceDeps, key: VerifiedKey, leaseId: string) {
  const lease = await deps.leases.findForKey(leaseId, key.id)
  if (lease === undefined) throw new LeaseNotFoundError(`no lease ${leaseId} for this key`)
  return lease
}

export async function renewLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  leaseId: string,
  body: RenewLeaseBody,
): Promise<{ readonly leaseId: string; readonly expiresAt: string }> {
  const now = deps.now()
  const holder = { id: leaseId, routerKeyId: key.id, now }
  const renewed = await deps.leases.renew(holder, leaseExpiry(now, body.ttlSeconds, deps.config))
  if (renewed !== undefined) return { leaseId, expiresAt: renewed.expiresAt.toISOString() }
  await requireLease(deps, key, leaseId)
  throw new LeaseExpiredError(`lease ${leaseId} has expired or was released; take a new one`)
}

/** Idempotent: releasing an ended lease is a no-op, not an error. */
export async function releaseLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  leaseId: string,
): Promise<void> {
  await requireLease(deps, key, leaseId)
  await deps.leases.release({ id: leaseId, routerKeyId: key.id, now: deps.now() })
}

/** The app's word on the key: recorded, the lease ended, and the account moved. */
export async function reportLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  leaseId: string,
  body: ReportLeaseBody,
): Promise<ReportOutcome> {
  const now = deps.now()
  const detail = body.detail === undefined ? null : redactValue(body.detail)
  const reported = await deps.leases.report(
    { id: leaseId, routerKeyId: key.id, now },
    body.state,
    detail,
  )
  if (reported === undefined) {
    await requireLease(deps, key, leaseId)
    throw new LeaseExpiredError(`lease ${leaseId} has expired or was released; take a new one`)
  }
  const account = await deps.accounts.findById(reported.accountId)
  if (account === undefined) throw new LeaseNotFoundError(`lease ${leaseId}'s account is gone`)

  const verdict = reportVerdict(
    body.state,
    body.retryAfterSeconds,
    deps.config.rateLimitCooldownSeconds,
    now,
  )
  const after = await applyReport(deps, account, verdict)

  await recordLeaseAudit(deps, key, {
    kind: AUDIT_KINDS.leaseReported,
    subjectType: AUDIT_SUBJECTS.lease,
    subjectId: leaseId,
    detail: {
      accountId: account.id,
      label: account.label,
      // Not `state`: the audit redactor scrubs that field name (an OAuth `state` is a credential).
      reported: body.state,
      accountState: after.state,
      ...(body.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: body.retryAfterSeconds }),
    },
  })
  return {
    leaseId,
    accountId: account.id,
    label: account.label,
    state: after.state,
    ...(after.resetAt === undefined ? {} : { resetAt: after.resetAt.toISOString() }),
  }
}
