import { expect, test } from "bun:test"
import { taskHealthIntervals } from "../../../src/composition/task-health-intervals"
import { parseEnv } from "../../../src/config/env"
import { createMetrics } from "../../../src/observability/metrics"
import { createScheduledTasks, createScheduler } from "../../../src/scheduler"
import { createInterruptedRunMaintenance } from "../../../src/scheduler/orphan-runs"
import { alwaysFree, memoryTaskRepository, NOW, silentLogger } from "./fixtures"

/**
 * `usage_rollup` is gone, and its past runs stay in `scheduled_task_runs` for
 * `RETENTION_TASK_RUNS_DAYS`. An operator alerts on the age of a task's last success and on its
 * consecutive failures, so a series for a task nothing runs any more would page them for ever.
 */
const env = parseEnv({
  DATABASE_URL: "postgres://router:router@localhost:5432/router",
  ADMIN_OIDC_ISSUER_URL: "https://sso.test",
  ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
  ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
  ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
})

test("no removed task is registered, and every registered one has a cadence to be judged by", () => {
  // Building the registry only captures its ports; nothing here ticks.
  const names = createScheduledTasks({ env } as never).map((task) => task.name)
  expect(names).toContain("janitor_sweep")
  expect(names).not.toContain("usage_rollup")
  const cadences = Object.keys(taskHealthIntervals(env))
  expect(names.filter((name) => !cadences.includes(name))).toEqual([])
  expect(cadences).not.toContain("usage_rollup")
})

test("its old runs feed no router_task_* series, not even when an interrupted one is closed", async () => {
  const repo = memoryTaskRepository()
  const finished = await repo.begin("usage_rollup", new Date(NOW.getTime() - 60_000))
  await repo.finish(finished, { outcome: "failed", error: "gone" }, NOW)
  const interrupted = await repo.begin("usage_rollup", new Date(0))
  const metrics = createMetrics()
  const lock = alwaysFree()
  const scheduler = createScheduler({
    tasks: [
      {
        name: "janitor_sweep",
        intervalMs: 60_000,
        run: async () => ({ outcome: "success", itemsProcessed: 1 }),
      },
    ],
    repo,
    lock,
    beforeTick: createInterruptedRunMaintenance({
      repo,
      lock,
      cutoffAgeMs: 1_000,
      batchSize: 10,
      now: () => NOW,
    }),
    logger: silentLogger(),
    jitterFraction: 0,
    now: () => NOW,
    onTick: (result) => metrics.observeTask(result),
  })
  await scheduler.runNow("janitor_sweep")
  expect(repo.rows.find((row) => row.id === interrupted)?.outcome).toBe("failed")
  const body = metrics.expose()
  expect(body).toContain('router_task_last_success_timestamp_seconds{task="janitor_sweep"}')
  expect(body).not.toContain("usage_rollup")
})
