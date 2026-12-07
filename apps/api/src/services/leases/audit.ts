import { describeError } from "@multi-ai-router/core"
import { type AuditEventInput, createAuditRecorder } from "../admin/audit"
import { runWithAuditContext } from "../admin/audit-context"
import type { VerifiedKey } from "../dataplane"
import type { LeaseServiceDeps } from "./types"

/**
 * `lease.issued` / `lease.reported`, attributed to the presenting router key by name. Ids and names
 * only: the leased key is in no audit row, and the recorder's redactor runs over `detail` anyway.
 *
 * Bookkeeping never fails the lease it records: the lease row is already written and the app holds
 * a key, so a failed append is an error line, not an error response.
 */
export async function recordLeaseAudit(
  deps: Pick<LeaseServiceDeps, "audit" | "logger">,
  key: VerifiedKey,
  event: AuditEventInput,
): Promise<void> {
  const recorder = createAuditRecorder(deps.audit, deps.logger)
  try {
    await runWithAuditContext(
      {
        actor: key.name,
        actorKind: "router_key",
        says: key.prefix,
        clientIp: null,
        userAgent: null,
        requestId: null,
      },
      () => recorder.record(event),
    )
  } catch (error) {
    deps.logger.error("lease audit append failed", {
      component: "key-vending",
      kind: event.kind,
      subjectId: event.subjectId,
      error: describeError(error, Number.POSITIVE_INFINITY),
    })
  }
}
