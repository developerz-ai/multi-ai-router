import { describe, expect, test } from "bun:test"
import {
  createScheduledTaskRepository,
  type ScheduledTaskName,
} from "../../src/repositories/scheduled-task-repository"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

/**
 * `latestPerTask` replaces two queries per task on the tasks screen. It must answer exactly what
 * `lastRun` / `lastSuccess` answer per task — including a failure streak after the last success,
 * a run still open, and a task that never ran.
 */
const fixture = ownDatabaseFixture("task_latest")
const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 12, minute))

describe.skipIf(ownDatabaseUrl === "")("latestPerTask", () => {
  test("matches per-task lastRun and lastSuccess", async () => {
    const repo = createScheduledTaskRepository(fixture.db())
    const finished = async (
      task: ScheduledTaskName,
      minute: number,
      outcome: "success" | "failed",
    ) => {
      const id = await repo.begin(task, at(minute))
      await repo.finish(id, { outcome, itemsProcessed: minute }, at(minute + 1))
    }
    await finished("janitor_sweep", 0, "success")
    await finished("janitor_sweep", 5, "success")
    await finished("janitor_sweep", 10, "failed")
    await finished("janitor_sweep", 15, "failed")
    await finished("usage_rollup", 3, "failed")
    await finished("cooldown_recheck", 1, "success")
    await repo.begin("cooldown_recheck", at(20))

    const latest = await repo.latestPerTask()
    const ran: ScheduledTaskName[] = ["janitor_sweep", "usage_rollup", "cooldown_recheck"]
    for (const task of ran) {
      expect(latest.lastRun.get(task)).toEqual(await repo.lastRun(task))
      expect(latest.lastSuccess.get(task)).toEqual(await repo.lastSuccess(task))
    }
    expect(latest.lastRun.get("janitor_sweep")?.startedAt).toEqual(at(15))
    expect(latest.lastSuccess.get("janitor_sweep")?.startedAt).toEqual(at(5))
    expect(latest.lastSuccess.has("usage_rollup")).toBe(false)
    expect(latest.lastRun.get("cooldown_recheck")?.finishedAt).toBeNull()
    expect([...latest.lastRun.keys()].sort()).toEqual([...ran].sort())
  })

  test("runs sharing a startedAt resolve to the last inserted run", async () => {
    const repo = createScheduledTaskRepository(fixture.db())
    const shared = at(30)
    // Insert more than two so a random UUID tie-break cannot pass by luck: with four distinct
    // ids the chance the last inserted one wins every read by chance is negligible. Only the last
    // run succeeds, so lastSuccess has one candidate and cannot hide a wrong tie-break.
    const ids: string[] = []
    for (const minute of [0, 1, 2, 3]) {
      const id = await repo.begin("janitor_sweep", shared)
      ids.push(id)
      await repo.finish(
        id,
        { outcome: minute === 3 ? "success" : "failed", itemsProcessed: minute },
        at(31),
      )
    }
    const newestId = ids.at(-1)
    if (newestId === undefined) throw new Error("no runs inserted")
    const newestRun = await repo.lastRun("janitor_sweep")
    expect(newestRun?.id).toBe(newestId)

    // Repeated reads, not one lucky observation: both single-task queries and both bulk maps
    // must agree on the same row even though all four runs share the same start time.
    for (let read = 0; read < 5; read++) {
      expect((await repo.lastRun("janitor_sweep"))?.id).toBe(newestId)
      expect((await repo.lastSuccess("janitor_sweep"))?.id).toBe(newestId)
      const latest = await repo.latestPerTask()
      expect(latest.lastRun.get("janitor_sweep")).toEqual(newestRun)
      expect(latest.lastSuccess.get("janitor_sweep")).toEqual(newestRun)
    }
  })
})
