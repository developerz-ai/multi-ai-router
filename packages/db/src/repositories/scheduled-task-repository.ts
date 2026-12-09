import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm"
import type { Database } from "../client"
import type { scheduledTask, scheduledTaskOutcome } from "../schema/enums"
import { type ScheduledTaskRunRow, scheduledTaskRuns } from "../schema/scheduled-task-runs"
import { deleteOldestBatch } from "./bounded-delete"

/**
 * The scheduler's last-run record. Repositories own SQL; this file is the only
 * place that knows `scheduled_task_runs` is a table.
 *
 * Two statements, deliberately: {@link ScheduledTaskRepository.begin} writes the
 * row when the advisory lock is taken and
 * {@link ScheduledTaskRepository.finish} closes it when the work is done. A
 * single row written at the end would be indistinguishable from no run at all
 * whenever a task wedges or the process dies mid-sweep, which is precisely the
 * case an operator needs to see (docs/idea/09-deployment.md: a stale `startedAt`
 * with a NULL `finishedAt` means killed halfway or still holding the lock).
 *
 * A replica that loses the lock race writes nothing — it never calls `begin`, so
 * there is one row per *tick that ran*, not one per replica per tick.
 */
export interface ScheduledTaskRepository {
  /** Opens a run and returns its id. Call only after the advisory lock is held. */
  begin(task: ScheduledTaskName, now: Date): Promise<string>
  /** Distinct historical task names with unfinished runs older than cutoff. */
  listInterruptedTasks(
    cutoff: Date,
    limit: number,
    afterTask?: ScheduledTaskName,
  ): Promise<readonly ScheduledTaskName[]>
  /** Same-task lock must be held; call before begin of the replacement run. */
  listInterruptedRunIds(
    task: ScheduledTaskName,
    before: Date,
    limit: number,
  ): Promise<readonly string[]>
  markInterruptedRunIds(ids: readonly string[], now: Date): Promise<number>
  /**
   * Closes the run. `undefined` when no run has that id, which means someone
   * deleted the row underneath a live task rather than that the work failed.
   */
  finish(
    id: string,
    result: FinishScheduledTaskInput,
    now: Date,
  ): Promise<ScheduledTaskRunRow | undefined>
  /**
   * The most recent run of a task, finished or not — the health read behind the
   * admin surface, and the way a resumable task learns where it stopped.
   *
   * Deliberately *not* filtered to successful runs: "the last sweep failed" and
   * "the last sweep is still running" are the two answers worth having, and both
   * disappear if the query only ever returns a success.
   */
  lastRun(task: ScheduledTaskName): Promise<ScheduledTaskRunRow | undefined>
  /**
   * The most recent run that actually *completed successfully*, or `undefined`
   * when a task has never had one.
   *
   * The cursor a catch-up task resumes from, and deliberately not
   * {@link ScheduledTaskRepository.lastRun}: the row `begin` opens for the tick
   * currently executing is itself the newest row, so a task reading `lastRun`
   * from inside its own `run` reads *itself* and concludes no time has passed.
   * Filtering on `success` excludes that row — it has no outcome yet — along
   * with every run that failed without writing anything.
   *
   * `startedAt`, not `finishedAt`, is the cursor worth taking: a row written
   * while that run was executing may or may not have been included in it, and
   * the conservative bound covers both.
   */
  lastSuccess(task: ScheduledTaskName): Promise<ScheduledTaskRunRow | undefined>
  /**
   * {@link ScheduledTaskRepository.lastRun} and {@link ScheduledTaskRepository.lastSuccess} for
   * every task at once, in two statements — the tasks screen used to issue two per task. A task
   * that never ran (or never succeeded) is absent from the matching map.
   */
  latestPerTask(): Promise<ScheduledTaskLatest>
  /**
   * Deletes one bounded batch of *finished* runs older than `cutoff`, oldest
   * first, and returns how many went.
   *
   * Six tasks on cadences from five minutes to six hours write on the order of a
   * thousand rows a day between them, forever, so this table grows without bound
   * for exactly the reason the four the janitor already sweeps do — it was simply
   * never on the list. `RETENTION_TASK_RUNS_DAYS` is how far back an operator can
   * still ask "when did this last fail, and how often".
   *
   * **A run with no `finishedAt` is never swept, however old it is.** That row is
   * the only evidence a task wedged or a process died holding the lock
   * (docs/idea/09-deployment.md), and a sweep that deleted it would turn the one
   * visible failure mode into silence. It also has no measurable end, which is
   * the same rule the revoked-key sweep applies to a key with no revocation
   * stamp.
   */
  deleteOlderThan(cutoff: Date, limit: number): Promise<number>
}

export interface ScheduledTaskLatest {
  readonly lastRun: ReadonlyMap<ScheduledTaskName, ScheduledTaskRunRow>
  readonly lastSuccess: ReadonlyMap<ScheduledTaskName, ScheduledTaskRunRow>
}

/** The periodic tasks, from the `scheduled_task` Postgres enum. */
export type ScheduledTaskName = (typeof scheduledTask.enumValues)[number]

/** `partial` means the batch limit was hit and the next run continues. */
export type ScheduledTaskOutcome = (typeof scheduledTaskOutcome.enumValues)[number]

export interface FinishScheduledTaskInput {
  readonly outcome: ScheduledTaskOutcome
  /** Rows deleted or aggregated, in the task's own unit. Absent leaves the 0 `begin` wrote. */
  readonly itemsProcessed?: number
  /**
   * Message only, already redacted by the caller. Never a stack, never a query,
   * never credential material — this column is read straight onto an admin
   * screen.
   */
  readonly error?: string | null
}

export function createScheduledTaskRepository(db: Database): ScheduledTaskRepository {
  return {
    listInterruptedTasks: async (cutoff, limit, afterTask) => {
      const rows = await db
        .selectDistinct({ task: scheduledTaskRuns.task })
        .from(scheduledTaskRuns)
        .where(
          and(
            isNull(scheduledTaskRuns.finishedAt),
            lt(scheduledTaskRuns.startedAt, cutoff),
            afterTask === undefined ? undefined : gt(scheduledTaskRuns.task, afterTask),
          ),
        )
        .orderBy(asc(scheduledTaskRuns.task))
        .limit(limit)
      return rows.map((row) => row.task)
    },
    listInterruptedRunIds: async (task, before, limit) => {
      const rows = await db
        .select({ id: scheduledTaskRuns.id })
        .from(scheduledTaskRuns)
        .where(
          and(
            eq(scheduledTaskRuns.task, task),
            isNull(scheduledTaskRuns.finishedAt),
            lt(scheduledTaskRuns.startedAt, before),
          ),
        )
        .orderBy(asc(scheduledTaskRuns.startedAt), asc(scheduledTaskRuns.id))
        .limit(limit)
      return rows.map((row) => row.id)
    },
    markInterruptedRunIds: async (ids, now) => {
      if (ids.length === 0) return 0
      const rows = await db
        .update(scheduledTaskRuns)
        .set({
          finishedAt: now,
          outcome: "failed",
          error: "previous task owner ended without a recorded outcome",
        })
        .where(and(inArray(scheduledTaskRuns.id, [...ids]), isNull(scheduledTaskRuns.finishedAt)))
        .returning({ id: scheduledTaskRuns.id })
      return rows.length
    },
    begin: async (task, now) => {
      const rows = await db
        .insert(scheduledTaskRuns)
        .values({ task, startedAt: now })
        .returning({ id: scheduledTaskRuns.id })
      const row = rows[0]
      if (row === undefined) {
        // An `insert ... returning` always yields its row; nothing here is a
        // request outcome, so this is a plain Error rather than a `RouterError`.
        throw new Error("scheduledTaskRepository.begin: statement returned no row")
      }
      return row.id
    },

    finish: async (id, result, now) => {
      const rows = await db
        .update(scheduledTaskRuns)
        .set({
          outcome: result.outcome,
          finishedAt: now,
          ...(result.itemsProcessed === undefined ? {} : { itemsProcessed: result.itemsProcessed }),
          ...(result.error === undefined ? {} : { error: result.error }),
        })
        .where(eq(scheduledTaskRuns.id, id))
        .returning()
      return rows[0]
    },

    lastRun: async (task) => {
      const rows = await db
        .select()
        .from(scheduledTaskRuns)
        .where(eq(scheduledTaskRuns.task, task))
        // `id` is a random UUID: breaking a `started_at` tie by it makes "latest" a coin flip
        // between two runs opened with the same tick. `ctid` is physical insertion order on this
        // append-only table, so the run written last wins every time.
        .orderBy(desc(scheduledTaskRuns.startedAt), desc(sql`ctid`))
        .limit(1)
      return rows[0]
    },

    lastSuccess: async (task) => {
      const rows = await db
        .select()
        .from(scheduledTaskRuns)
        .where(and(eq(scheduledTaskRuns.task, task), eq(scheduledTaskRuns.outcome, "success")))
        .orderBy(desc(scheduledTaskRuns.startedAt), desc(sql`ctid`))
        .limit(1)
      return rows[0]
    },

    latestPerTask: async () => {
      const [runs, successes] = await Promise.all([latestRows(db, false), latestRows(db, true)])
      return { lastRun: byTask(runs), lastSuccess: byTask(successes) }
    },

    deleteOlderThan: (cutoff, limit) =>
      deleteOldestBatch({
        db,
        table: scheduledTaskRuns,
        id: scheduledTaskRuns.id,
        agedBy: scheduledTaskRuns.startedAt,
        cutoff,
        limit,
        narrowedBy: isNotNull(scheduledTaskRuns.finishedAt),
      }),
  }
}

/**
 * One row per enum value, each a `limit 1` probe of `(task, started_at)` walked backwards — a
 * `distinct on (task)` would read every row of the retained history to keep fourteen. The lateral
 * picks ids; the outer select is the typed row read. Ties on `started_at` are broken by `ctid`,
 * insertion order, never by the random `id` — the same rule `lastRun` / `lastSuccess` use.
 */
function latestRows(db: Database, successOnly: boolean): Promise<ScheduledTaskRunRow[]> {
  const success = successOnly ? sql`and r.outcome = 'success'` : sql``
  const latestIds = sql`(
    select latest.id
    from unnest(enum_range(null::scheduled_task)) as t(task)
    cross join lateral (
      select r.id from scheduled_task_runs r
      where r.task = t.task ${success}
      order by r.started_at desc, r.ctid desc
      limit 1
    ) latest
  )`
  return db.select().from(scheduledTaskRuns).where(sql`${scheduledTaskRuns.id} in ${latestIds}`)
}

function byTask(rows: readonly ScheduledTaskRunRow[]): Map<ScheduledTaskName, ScheduledTaskRunRow> {
  return new Map(rows.map((row) => [row.task, row]))
}
