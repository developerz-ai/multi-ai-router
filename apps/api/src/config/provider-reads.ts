import type { SchedulerConfig } from "./env-scheduler-types"
import type { ParsedEnv } from "./env-schema"

/** The cadence and batch of the two provider-owned reads, `plan_quota_read` and `balance_read`. */
export function readProviderReadsEnv(
  raw: ParsedEnv,
): Pick<
  SchedulerConfig,
  | "planQuotaReadIntervalMinutes"
  | "planQuotaReadBatchSize"
  | "balanceReadIntervalMinutes"
  | "balanceReadBatchSize"
> {
  return {
    // A quarter hour: a five-hour window moves little in that, and each read is one free GET.
    planQuotaReadIntervalMinutes: raw.PLAN_QUOTA_READ_INTERVAL_MINUTES ?? 15,
    planQuotaReadBatchSize: raw.PLAN_QUOTA_READ_BATCH_SIZE ?? 25,
    // Half an hour: a prepaid balance moves with spend, and the console marks it stale past two.
    balanceReadIntervalMinutes: raw.BALANCE_READ_INTERVAL_MINUTES ?? 30,
    balanceReadBatchSize: raw.BALANCE_READ_BATCH_SIZE ?? 25,
  }
}
