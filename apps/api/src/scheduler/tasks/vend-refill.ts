import type { AccountRow, VendAccountRepository } from "@multi-ai-router/db"
import type { BalanceProbe } from "../../services/leases/refill"
import {
  type ExhaustedRetestSchedule,
  type ExhaustedWatch,
  stepExhaustedWatch,
} from "../../services/routing/exhausted-retest"
import type { ScheduledTask } from "../types"

/**
 * `vend_refill` (key vending, plan 101): the exit from a vend account's `exhausted`.
 *
 * - **With a balance profile**: one GET of the platform's balance per tick. A balance above
 *   `VEND_REFILL_MIN_BALANCE` puts the account back to `ready`, which apps hear as
 *   `account.ready` and the operator as an alert line. A probe never spends credit.
 * - **Without one**: the bounded exhausted re-test ladder of rule 7 (`stepExhaustedWatch`), the
 *   same clock `cooldown_recheck` keeps for inference accounts. A re-test of a vend account is
 *   "ready again": no inference probe exists for it, and the next app to hit the wall reports it.
 *   The ladder lives in this process (vend accounts are not in the routing catalog
 *   `cooldown_recheck` walks); a restart starts it over at the first, shortest wait — the cheap
 *   direction, since a re-test spends nothing.
 *
 * Every re-test and every refill is a `warn` line: an exhausted account is capacity a human may
 * have to restore.
 */

export interface VendRefillPorts {
  readonly vendAccounts: Pick<VendAccountRepository, "listAll">
  readonly probe: (row: AccountRow, signal: AbortSignal) => Promise<BalanceProbe>
  /** Each account's last stored balance reading (`account_balances.fetched_at`). */
  readonly lastReadAt: () => Promise<ReadonlyMap<string, Date>>
  /**
   * `exhausted` → `active`, announced, while the account still holds the key `row` was read with.
   * `false`: nothing moved (an operator got there first).
   */
  readonly markReady: (row: AccountRow, cause: "refill" | "retest") => Promise<boolean>
}

export interface VendRefillDeps extends VendRefillPorts {
  readonly intervalMs: number
  /** `VEND_REFILL_BATCH_SIZE`: balance GETs per tick; the rest wait, longest-unprobed first. */
  readonly batchSize: number
  /** `VEND_REFILL_MIN_BALANCE`: strictly above this is refilled. */
  readonly minBalance: number
  readonly schedule: ExhaustedRetestSchedule
}

export function createVendRefillTasks(
  ports: VendRefillPorts | undefined,
  options: Omit<VendRefillDeps, keyof VendRefillPorts>,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createVendRefillTask({ ...ports, ...options })]
}

export function createVendRefillTask(deps: VendRefillDeps): ScheduledTask {
  const watches = new Map<string, ExhaustedWatch>()
  // A failed probe stores no reading, so this process remembers its own looks too.
  const lastLookAt = new Map<string, number>()

  return {
    name: "vend_refill",
    intervalMs: deps.intervalMs,
    run: async ({ now, logger, signal }) => {
      const rows = await deps.vendAccounts.listAll()
      const known = new Set(rows.map((row) => row.id))
      for (const id of watches.keys()) if (!known.has(id)) watches.delete(id)
      for (const id of lastLookAt.keys()) if (!known.has(id)) lastLookAt.delete(id)
      const tally = { refilled: 0, retested: 0, low: 0, failed: 0, backlog: 0 }
      const due = await dueForProbe(rows, lastLookAt, deps)
      tally.backlog = Math.max(due.length - deps.batchSize, 0)
      const batch = new Set(due.slice(0, deps.batchSize))

      for (const row of rows) {
        if (signal.aborted) return { outcome: "partial", itemsProcessed: tally.refilled }
        const exhausted = row.status === "exhausted"
        if (row.vendProfile?.balance === undefined) {
          // Stepped while healthy too: a re-tested account that drains again inside `maxMs`
          // resumes the doubling instead of starting over (`stepExhaustedWatch`).
          const step = stepExhaustedWatch(
            watches.get(row.id),
            exhausted,
            now.getTime(),
            deps.schedule,
          )
          if (step.watch === undefined) watches.delete(row.id)
          else watches.set(row.id, step.watch)
          if (!step.retest || step.watch === undefined) continue
          if (await deps.markReady(row, "retest")) {
            tally.retested += 1
            logger.warn("exhausted vend account re-tested", {
              accountId: row.id,
              label: row.label,
              retest: step.watch.retests,
              nextRetestAt: new Date(step.watch.dueAt).toISOString(),
            })
          }
          continue
        }

        watches.delete(row.id)
        if (!batch.has(row.id)) continue
        lastLookAt.set(row.id, now.getTime())
        const probe = await deps.probe(row, signal)
        if (probe.kind !== "read") {
          tally.failed += 1
          logger.warn("vend refill probe failed", { accountId: row.id, reason: probe.reason })
          continue
        }
        if (probe.balance <= deps.minBalance) {
          tally.low += 1
          continue
        }
        if (await deps.markReady(row, "refill")) {
          tally.refilled += 1
          logger.warn("exhausted vend account refilled", {
            accountId: row.id,
            label: row.label,
            balance: probe.balance,
          })
        }
      }

      logger.info("vend refill", tally)
      return {
        outcome: tally.failed > 0 ? "partial" : "success",
        itemsProcessed: tally.refilled + tally.retested,
      }
    },
  }
}

/** Exhausted accounts with a balance profile, never-probed first, then the longest unprobed. */
async function dueForProbe(
  rows: readonly AccountRow[],
  lastLookAt: ReadonlyMap<string, number>,
  deps: Pick<VendRefillPorts, "lastReadAt">,
): Promise<string[]> {
  const probeable = rows.filter(
    (row) => row.status === "exhausted" && row.vendProfile?.balance !== undefined,
  )
  if (probeable.length === 0) return []
  const read = await deps.lastReadAt()
  const lookedAt = (id: string): number =>
    Math.max(
      lastLookAt.get(id) ?? Number.NEGATIVE_INFINITY,
      read.get(id)?.getTime() ?? Number.NEGATIVE_INFINITY,
    )
  return probeable
    .map((row) => ({ id: row.id, at: lookedAt(row.id) }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map((entry) => entry.id)
}
