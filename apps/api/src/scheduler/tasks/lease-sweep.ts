import type { KeyLeaseRepository } from "@multi-ai-router/db"
import type { ScheduledTask } from "../types"

/**
 * `lease_sweep` (key vending, plan 101): a lease past its TTL auto-returns — `released_at` is
 * stamped at its `expires_at` — and ended leases older than `VEND_LEASE_RETENTION_DAYS` are deleted.
 * Selection already ignores an expired lease by its clock; this makes the row say so, and keeps the
 * table bounded. Bounded batches, idempotent, resumable: a second run finds nothing left to do.
 */

export interface LeaseSweepPorts {
  readonly leases: Pick<KeyLeaseRepository, "releaseExpired" | "deleteEndedBefore">
}

export interface LeaseSweepDeps extends LeaseSweepPorts {
  readonly intervalMs: number
  readonly retentionMs: number
  readonly batchSize: number
}

export function createLeaseSweepTasks(
  ports: LeaseSweepPorts | undefined,
  options: Omit<LeaseSweepDeps, keyof LeaseSweepPorts>,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createLeaseSweepTask({ ...ports, ...options })]
}

export function createLeaseSweepTask(deps: LeaseSweepDeps): ScheduledTask {
  return {
    name: "lease_sweep",
    intervalMs: deps.intervalMs,
    run: async ({ now, logger }) => {
      const returned = await deps.leases.releaseExpired(now, deps.batchSize)
      const cutoff = new Date(now.getTime() - deps.retentionMs)
      const deleted = await deps.leases.deleteEndedBefore(cutoff, deps.batchSize)
      const more = returned >= deps.batchSize || deleted >= deps.batchSize
      logger.info("lease sweep", { returned, deleted, more })
      return { outcome: more ? "partial" : "success", itemsProcessed: returned + deleted }
    },
  }
}
