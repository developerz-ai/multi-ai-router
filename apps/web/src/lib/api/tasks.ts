import { formatRelative } from "../format"
import { request } from "./client"

// `/api/admin/tasks` — the latest run of every scheduled task.
//
// Background work is in-process jittered timers coordinated by Postgres advisory
// locks, so **a task that silently stops running is the failure this endpoint
// exists to catch** (docs/idea/08-observability.md#scheduled-task-visibility).
// Everything below turns a run row into the sentence the console prints, and
// takes `nowMs` from the caller rather than reading a clock.
//
// Nothing here predicts the *next* run. Intervals are jittered and only the
// replica holding the lock runs a task, so a countdown would be a guess dressed
// as a fact.

export type TaskHealth = "ok" | "running" | "stale" | "failing" | "never_run"
export type TaskOutcome = "success" | "partial" | "failed"

export interface TaskRun {
  readonly startedAt: string
  /** Null while the run is still in flight. */
  readonly finishedAt: string | null
  readonly outcome: TaskOutcome | null
  readonly itemsProcessed: number
  /** The failure's own words when the last run failed. Never a stack trace. */
  readonly error: string | null
}

export interface TaskHealthRow {
  /** The scheduler's name for the task. A string, not a union: the task list is a db enum. */
  readonly task: string
  readonly intervalMinutes: number
  readonly health: TaskHealth
  readonly lastRun: TaskRun | null
  readonly lastSuccessAt: string | null
}

/** The `scheduled_task` Postgres enum, spelled for a human. Adding a task adds a key here. */
const TASK_LABELS: Readonly<Record<string, string>> = {
  janitor_sweep: "Janitor",
  usage_rollup: "Usage rollup",
  oauth_state_purge: "OAuth state purge",
  quota_floor_refresh: "Quota floor refresh",
  plan_quota_read: "Plan quota read",
  balance_read: "Provider balance read",
  config_dir_reap: "Orphaned config directory reap",
  pool_reap: "Empty pool reap",
  admin_session_purge: "Admin session purge",
  idle_account_probe: "Idle account probe",
  model_catalog_refresh: "Model catalog refresh",
  sdk_transcript_sweep: "SDK transcript sweep",
  credential_keepalive: "Subscription credential keepalive",
  login_lifetime_watch: "Subscription login lifetime watch",
  usage_weekly_report: "Weekly usage report",
  cooldown_recheck: "Cooldown recheck",
  pool_roster_check: "Pool roster check",
  egress_proxy_check: "Egress proxy check",
  openrouter_price_refresh: "OpenRouter price refresh",
}

/** An unknown name is humanised, never dropped — a task added upstream must still render. */
export function taskLabel(task: string): string {
  const known = TASK_LABELS[task]
  if (known !== undefined) return known
  const words = task.replace(/[_-]+/g, " ").trim()
  return words.length === 0 ? "Unnamed task" : `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

const TASK_ITEMS: Readonly<Record<string, string>> = {
  janitor_sweep: "rows deleted",
  usage_rollup: "records rolled up",
  oauth_state_purge: "rows deleted",
  quota_floor_refresh: "accounts refreshed",
  config_dir_reap: "directories removed",
  admin_session_purge: "sessions removed",
  idle_account_probe: "accounts checked or probed",
  model_catalog_refresh: "accounts refreshed",
  sdk_transcript_sweep: "transcript files removed",
  credential_keepalive: "keepalive turns spent",
  login_lifetime_watch: "renewals warned about",
  usage_weekly_report: "reports generated",
  cooldown_recheck: "accounts rechecked",
  pool_roster_check: "roster differences found",
  egress_proxy_check: "proxies checked",
  openrouter_price_refresh: "model prices read",
}

/** What this task's `itemsProcessed` counts, so the sentence reads like English. */
export function taskItemsLabel(task: string, count?: number): string {
  const label = TASK_ITEMS[task] ?? "items processed"
  if (count !== 1) return label
  // Every label's first plural is its noun: "rows deleted", "directories removed".
  return label.replace(/(ie)?s\b/, (plural) => (plural === "ies" ? "y" : ""))
}

/** "every 15 min", "every 6 h", "every 7 d": the largest unit that divides the interval evenly. */
export function describeInterval(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return `every ${minutes / 1440} d`
  if (minutes >= 60 && minutes % 60 === 0) return `every ${minutes / 60} h`
  return `every ${minutes} min`
}

export function taskHealthLabel(health: TaskHealth): string {
  switch (health) {
    case "ok":
      return "Running on schedule"
    case "running":
      return "Running right now"
    case "stale":
      return "No successful run in longer than its interval — it may have stopped"
    case "failing":
      return "The last run failed"
    case "never_run":
      return "Has not run since this router started"
  }
}

export type TaskTone = "ok" | "accent" | "warn" | "danger"

export function taskHealthTone(health: TaskHealth): TaskTone {
  switch (health) {
    case "ok":
      return "ok"
    case "running":
      return "accent"
    case "stale":
    case "never_run":
      return "warn"
    case "failing":
      return "danger"
  }
}

/** The three states worth interrupting an operator for. `running` is not one of them. */
export function needsAttention(health: TaskHealth): boolean {
  return health === "stale" || health === "failing" || health === "never_run"
}

/**
 * The plain-language line the spec asks for — *"Janitor last ran 4 min ago, 812
 * rows deleted"*. A task that has never run says exactly that: no relative time,
 * no timestamp, nothing shaped like an observation nobody made.
 */
export function describeTaskRun(row: TaskHealthRow, nowMs: number): string {
  const name = taskLabel(row.task)
  const run = row.lastRun
  if (run === null) return `${name} has not run yet.`

  const when = formatRelative(run.startedAt, nowMs)
  if (run.finishedAt === null) return `${name} started ${when} and is still running.`

  const items = `${run.itemsProcessed} ${taskItemsLabel(row.task, run.itemsProcessed)}`
  if (run.outcome === "failed") return `${name} last ran ${when} and failed after ${items}.`
  if (run.outcome === "partial") return `${name} last ran ${when} and stopped part-way, ${items}.`
  return `${name} last ran ${when}, ${items}.`
}

export async function fetchTasks(): Promise<readonly TaskHealthRow[]> {
  const body = await request<{ readonly tasks: readonly TaskHealthRow[] }>({
    method: "GET",
    path: "/tasks",
  })
  return body.tasks
}
