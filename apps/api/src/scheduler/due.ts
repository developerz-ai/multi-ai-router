import type { ScheduledTaskRepository } from "@multi-ai-router/db"
import type { ScheduledTask } from "./types"

/** When a task is due, read off its last persisted run: that is what every replica shares. */

/** The first gap after `start()`: what is left of the interval the last run opened. */
export async function firstDelayMs(
  task: ScheduledTask,
  repo: Pick<ScheduledTaskRepository, "lastRun">,
  now: () => Date,
  overdueSpread: () => number,
): Promise<number> {
  const last = await repo.lastRun(task.name)
  if (last === undefined) return task.startupDelayMs ?? task.intervalMs
  const remaining = task.intervalMs - (now().getTime() - last.startedAt.getTime())
  // Overdue after a restart: spread over the jitter band instead of `jitter(0)` (1 ms), which
  // fired every overdue task on every replica in the same millisecond.
  return remaining > 0 ? remaining : Math.round(overdueSpread() * task.intervalMs)
}

/**
 * How long a `oncePerInterval` task still has to wait because a run on any replica already covered
 * this interval; `0` when it is due. Ask under the task's lock, so that run is on record.
 *
 * A failed or unfinished run covers nothing. The bound is the earliest a replica's own timer can
 * fire, so one replica alone is never held back, and a clock far ahead of ours holds nobody.
 */
export async function coveredForMs(
  task: ScheduledTask,
  repo: Pick<ScheduledTaskRepository, "lastRun">,
  now: Date,
  jitterFraction: number,
): Promise<number> {
  if (task.oncePerInterval !== true) return 0
  const last = await repo.lastRun(task.name)
  if (last === undefined || last.finishedAt === null || last.outcome === "failed") return 0
  const elapsed = now.getTime() - last.startedAt.getTime()
  if (Math.abs(elapsed) >= task.intervalMs * (1 - jitterFraction)) return 0
  return Math.min(task.intervalMs - elapsed, task.intervalMs)
}
