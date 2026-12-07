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
  /** `exhausted` → `active`, announced. `false`: nothing moved (an operator got there first). */
  readonly markReady: (accountId: string, cause: "refill" | "retest") => Promise<boolean>
}

export interface VendRefillDeps extends VendRefillPorts {
  readonly intervalMs: number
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

  return {
    name: "vend_refill",
    intervalMs: deps.intervalMs,
    run: async ({ now, logger, signal }) => {
      const rows = await deps.vendAccounts.listAll()
      const known = new Set(rows.map((row) => row.id))
      for (const id of watches.keys()) if (!known.has(id)) watches.delete(id)
      const tally = { refilled: 0, retested: 0, low: 0, failed: 0 }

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
          if (await deps.markReady(row.id, "retest")) {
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
        if (!exhausted) continue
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
        if (await deps.markReady(row.id, "refill")) {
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
