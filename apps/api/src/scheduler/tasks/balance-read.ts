import type { AccountBalanceRepository } from "@multi-ai-router/db"
import type { RoutableAccount } from "../../services/dataplane"
import {
  type BalanceReadOutcome,
  isBalanceReadable,
  selectForPlanQuotaRead,
} from "../../services/models"
import type { ScheduledTask } from "../types"

/**
 * Keeps the console's prepaid-balance line current for the providers that state a balance on an
 * endpoint of their own. Free: a balance read spends no tokens and no quota window.
 *
 * **Bounded, idempotent, resumable.** One batch per tick, longest-unread first, abort checked
 * between accounts; a second run re-reads the same balance and the fresher clock wins. A failed
 * read writes nothing, and nothing it writes is read by routing: this task can never take an
 * account out of rotation.
 */

export interface BalanceReadPorts {
  /** The warm catalog. Nothing here reads Postgres for the account list. */
  readonly accounts: () => readonly RoutableAccount[]
  /** One Account's read, handed in so the task owns the loop and the service owns the work. */
  readonly read: (account: RoutableAccount) => Promise<BalanceReadOutcome>
  /** The durable stamp of each Account's last reading, on whichever replica took it. */
  readonly balances: Pick<AccountBalanceRepository, "listForAccounts">
}

export interface BalanceReadDeps extends BalanceReadPorts {
  /** `BALANCE_READ_INTERVAL_MINUTES`, in milliseconds. The runner jitters it. */
  readonly intervalMs: number
  /** `BALANCE_READ_BATCH_SIZE`. Each item is one outbound GET. */
  readonly batchSize: number
}

/** Nothing wired means no task, like every other sweep with nothing to ask. */
export function createBalanceReadTasks(
  ports: BalanceReadPorts | undefined,
  options: Pick<BalanceReadDeps, "intervalMs" | "batchSize">,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createBalanceReadTask({ ...ports, ...options })]
}

export function createBalanceReadTask(deps: BalanceReadDeps): ScheduledTask {
  // Per account, so bounded by the account count. Pruned below as accounts leave.
  const lastLookAt = new Map<string, Date>()

  return {
    name: "balance_read",
    intervalMs: deps.intervalMs,

    run: async ({ now, logger, signal }) => {
      const accounts = deps.accounts().filter(isBalanceReadable)
      const known = new Set(accounts.map((account) => account.id))
      for (const id of lastLookAt.keys()) if (!known.has(id)) lastLookAt.delete(id)

      // Every currency row of one snapshot carries the same stamp.
      const rows = await deps.balances.listForAccounts([...known])
      const lastReadAt = new Map(rows.map((row) => [row.accountId, row.fetchedAt] as const))

      // Half an interval, as `plan_quota_read` does: a jittered tick landing early must not find
      // every account still fresh and skip a whole round.
      const due = selectForPlanQuotaRead(accounts, lastReadAt, lastLookAt, now, deps.intervalMs / 2)
      const tally = { read: 0, skipped: 0, failed: 0 }

      for (const account of due.slice(0, deps.batchSize)) {
        if (signal.aborted) {
          logger.info("balance read", { outcome: "partial", due: due.length, ...tally })
          return { outcome: "partial", itemsProcessed: tally.read }
        }
        lastLookAt.set(account.id, now)
        const outcome = await deps.read(account)
        tally[outcome.kind] += 1
        if (outcome.kind === "read") continue

        const fields = {
          accountId: account.id,
          provider: account.snapshot.provider,
          reason: outcome.reason,
        }
        // Info for a skip: an answer naming no currency says so every tick.
        if (outcome.kind === "skipped") logger.info("balance read skipped an account", fields)
        else logger.warn("balance read failed for an account", fields)
      }

      const outcome = tally.failed > 0 || due.length > deps.batchSize ? "partial" : "success"
      logger.info("balance read", { outcome, due: due.length, ...tally })
      return { outcome, itemsProcessed: tally.read }
    },
  }
}
