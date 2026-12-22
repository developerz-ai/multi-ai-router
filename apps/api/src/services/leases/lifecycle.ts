import { LeaseExpiredError, LeaseNotFoundError } from "@multi-ai-router/core"
import type { AccountRow, KeyLeaseRow } from "@multi-ai-router/db"
import { redactValue } from "../../logging/redact"
import { AUDIT_KINDS, AUDIT_SUBJECTS } from "../admin/audit"
import type { VerifiedKey } from "../dataplane"
import { recordLeaseAudit } from "./audit"
import type { RenewLeaseBody, ReportLeaseBody } from "./schemas"
import { leaseExpiry, reportVerdict } from "./state"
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

const leaseEnded = (leaseId: string) =>
  new LeaseExpiredError(`lease ${leaseId} has expired or was released; take a new one`)

function requireActive(lease: KeyLeaseRow, now: Date): void {
  if (lease.releasedAt !== null || lease.expiresAt.getTime() <= now.getTime())
    throw leaseEnded(lease.id)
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
  throw leaseEnded(leaseId)
}

/** Idempotent: releasing an ended lease is a no-op, not an error. */
export async function releaseLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  leaseId: string,
): Promise<void> {
  const { accountId } = await requireLease(deps, key, leaseId)
  await deps.transitions.endLease(accountId, () =>
    deps.leases.release({ id: leaseId, routerKeyId: key.id, now: deps.now() }),
  )
}

/**
 * The app's word on the key: the account is parked **first** — durably and in process — and only
 * then is the lease ended with the report on it, so no issue racing this call can hand out the key
 * between the two. A lease that ran out between the check and the write still parked its account:
 * the report was made in time. One released or re-keyed first parks nothing.
 */
export async function reportLease(
  deps: LeaseServiceDeps,
  key: VerifiedKey,
  leaseId: string,
  body: ReportLeaseBody,
): Promise<ReportOutcome> {
  const now = deps.now()
  const held = await requireLease(deps, key, leaseId)
  requireActive(held, now)

  const { account, after } = await deps.transitions.endLease(
    held.accountId,
    async (applyReport) => {
      // Again, now that no release or re-key can end it. Read together: an active lease vouches that
      // this account still holds the key it handed out.
      const leased = await deps.leases.findLeasedAccount(leaseId, key.id)
      if (leased === undefined) throw new LeaseNotFoundError(`no lease ${leaseId} for this key`)
      requireActive(leased.lease, now)
      const { account } = leased
      const verdict = reportVerdict(
        body.state,
        body.retryAfterSeconds,
        deps.config.rateLimitCooldownSeconds,
        // From here, not from the report's arrival: a short one could be over before its turn.
        deps.now(),
      )
      const after = await applyReport(account, verdict)
      if (after === undefined) throw leaseEnded(leaseId)
      await deps.leases.report(
        { id: leaseId, routerKeyId: key.id, now },
        body.state,
        body.detail === undefined ? null : scrubDetail(deps, account, body.detail),
      )
      return { account, after }
    },
  )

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

/**
 * An app's free text is shown in the console's lease list, and an app quoting the platform's error
 * may quote the key back. The account's own key is cut out by exact match first — it has no shape
 * a pattern could know — then every log-redactor value pattern runs over what is left.
 */
function scrubDetail(
  deps: Pick<LeaseServiceDeps, "cipher">,
  account: AccountRow,
  detail: string,
): string {
  const own = account.authMaterial === null ? "" : deps.cipher.decrypt(account.authMaterial)
  return redactValue(own === "" ? detail : detail.replaceAll(own, "[redacted]"))
}
