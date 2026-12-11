import { describe, expect, test } from "bun:test"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import { createScheduledTaskRepository } from "../../src/repositories/scheduled-task-repository"
import { scheduledTask, scheduledTaskOutcome } from "../../src/schema/enums"
import type { ScheduledTaskRunRow } from "../../src/schema/scheduled-task-runs"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

const fresh = ownDatabaseFixture("pool_roster_task")
const startedAt = new Date("2026-11-19T12:00:00Z")

async function enumValues(handle: DatabaseHandle): Promise<string[]> {
  const rows = await handle.sql<{ value: string }[]>`
    select enumlabel as value from pg_enum
    where enumtypid = 'public.scheduled_task'::regtype order by enumsortorder`
  return rows.map((row) => row.value)
}

async function replay(handle: DatabaseHandle, url: string): Promise<void> {
  await runMigrations({ url })
  await runMigrations({ url })
  const sql = await Bun.file(
    new URL("../../migrations/0051_pool_roster_check.sql", import.meta.url),
  ).text()
  await handle.sql.unsafe(sql)
  await handle.sql.unsafe(sql)
  expect(await enumValues(handle)).toEqual(scheduledTask.enumValues)
}

async function roundTrip(handle: DatabaseHandle): Promise<void> {
  const repository = createScheduledTaskRepository(handle.db)
  for (const task of scheduledTask.enumValues) {
    let success: ScheduledTaskRunRow | undefined
    for (const [index, outcome] of scheduledTaskOutcome.enumValues.entries()) {
      const start = new Date(startedAt.getTime() + index * 60_000)
      const finish = new Date(start.getTime() + 1_000)
      const id = await repository.begin(task, start)
      expect(await repository.lastRun(task)).toMatchObject({
        id,
        task,
        startedAt: start,
        finishedAt: null,
        outcome: null,
        itemsProcessed: 0,
        error: null,
      })
      const error = outcome === "failed" ? "fixture failure" : null
      const row = await repository.finish(id, { outcome, itemsProcessed: index + 1, error }, finish)
      expect(row).toMatchObject({
        id,
        task,
        startedAt: start,
        finishedAt: finish,
        outcome,
        itemsProcessed: index + 1,
        error,
      })
      if (outcome === "success") success = row
      expect(await repository.lastRun(task)).toEqual(row)
      expect(await repository.lastSuccess(task)).toEqual(success)
      const latest = await repository.latestPerTask()
      expect(latest.lastRun.get(task)).toEqual(row)
      expect(latest.lastSuccess.get(task)).toEqual(success)
    }
  }
}

async function folderThrough50(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "mar-pool-roster-"))
  try {
    await cp(defaultMigrationsFolder(), folder, { recursive: true })
    const path = join(folder, "meta", "_journal.json")
    const journal = (await Bun.file(path).json()) as { entries: { idx: number }[] }
    journal.entries = journal.entries.filter((entry) => entry.idx <= 50)
    await writeFile(path, JSON.stringify(journal))
    return folder
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}

describe.skipIf(ownDatabaseUrl === "")("pool roster task persistence", () => {
  test("equal-time successes pick the later insertion, not the largest UUID", async () => {
    const handle = fresh.get()
    const repository = createScheduledTaskRepository(handle.db)
    const earlier = "ffffffff-ffff-4fff-8fff-ffffffffffff"
    const later = "00000000-0000-4000-8000-000000000001"
    await handle.sql`insert into scheduled_task_runs (id, task, started_at, finished_at, outcome)
      values (${earlier}, 'pool_roster_check', ${startedAt.toISOString()}, ${startedAt.toISOString()}, 'success')`
    await handle.sql`insert into scheduled_task_runs (id, task, started_at, finished_at, outcome)
      values (${later}, 'pool_roster_check', ${startedAt.toISOString()}, ${startedAt.toISOString()}, 'success')`
    expect((await repository.lastSuccess("pool_roster_check"))?.id).toBe(later)
    expect((await repository.latestPerTask()).lastSuccess.get("pool_roster_check")?.id).toBe(later)
    await handle.sql`delete from scheduled_task_runs where id in (${earlier}, ${later})`
  })

  test("0062 replayed over a stored balance and a balance_read run keeps both", async () => {
    const handle = fresh.get()
    const [account] = await handle.sql<{ id: string }[]>`
      insert into accounts (label, provider) values ('replay-0062', 'deepseek') returning id`
    if (account === undefined) throw new Error("no account")
    await handle.sql`
      insert into account_balances (account_id, currency, available, fetched_at)
      values (${account.id}, 'USD', 4.5, ${startedAt.toISOString()})`
    const run = await createScheduledTaskRepository(handle.db).begin("balance_read", startedAt)
    const sql = await Bun.file(
      new URL("../../migrations/0062_account_balances.sql", import.meta.url),
    ).text()
    await handle.sql.unsafe(sql)
    await handle.sql.unsafe(sql)
    const balances = await handle.sql`select currency, available from account_balances
      where account_id = ${account.id}`
    expect(balances.map((row) => ({ ...row }))).toEqual([{ currency: "USD", available: 4.5 }])
    const runs = await handle.sql`select id, task from scheduled_task_runs where id = ${run}`
    expect(runs.map((row) => ({ ...row }))).toEqual([{ id: run, task: "balance_read" }])
    // Keep the run: the next test begins its first balance_read run at the same startedAt. That
    // tie used to make lastRun a coin flip between random ids; insertion order must now resolve it.
    await handle.sql`delete from accounts where id = ${account.id}`
  }, 60_000)

  test("fresh migration, every task/outcome round-trip, and replay preserve rows", async () => {
    expect(await enumValues(fresh.get())).toEqual(scheduledTask.enumValues)
    await roundTrip(fresh.get())
    const before = await fresh.sql()`select * from scheduled_task_runs order by id`
    await replay(fresh.get(), fresh.url())
    expect(await fresh.sql()`select * from scheduled_task_runs order by id`).toEqual(before)
  }, 60_000)

  test("upgrade from 0050 appends the enum and preserves existing runs across replay", async () => {
    const admin = createDatabase({ url: ownDatabaseUrl, maxConnections: 1 })
    const name = `roster_upgrade_${crypto.randomUUID().replaceAll("-", "")}`
    const uri = new URL(ownDatabaseUrl)
    uri.pathname = `/${name}`
    const url = uri.toString()
    let beforeFolder: string | undefined
    try {
      beforeFolder = await folderThrough50()
      await admin.sql.unsafe(`create database "${name}"`)
      await runMigrations({ url, migrationsFolder: beforeFolder })
      const handle = createDatabase({ url, maxConnections: 1 })
      try {
        // The values the schema had at 0050: everything but the ones added since.
        const added = new Set([
          "pool_roster_check",
          "egress_proxy_check",
          "balance_read",
          "lease_sweep",
          "vend_refill",
          "openrouter_price_refresh",
        ])
        const oldNames = scheduledTask.enumValues.filter((task) => !added.has(task))
        expect(await enumValues(handle)).toEqual(oldNames)
        for (const task of oldNames) {
          await handle.sql`insert into scheduled_task_runs
            (task, started_at, finished_at, outcome, items_processed)
            values (${task}, ${"2026-11-18T12:00:00Z"}, ${startedAt.toISOString()}, 'success', 42)`
        }
        const before = await handle.sql`select * from scheduled_task_runs order by id`
        await replay(handle, url)
        expect(
          await handle.sql`select id, task, started_at, finished_at, outcome, items_processed, error
          from scheduled_task_runs order by id`,
        ).toEqual(before)
        await roundTrip(handle)
        const after = await handle.sql`select * from scheduled_task_runs order by id`
        await replay(handle, url)
        expect(await handle.sql`select * from scheduled_task_runs order by id`).toEqual(after)
      } finally {
        await handle.close()
      }
    } finally {
      try {
        await admin.sql.unsafe(`drop database if exists "${name}" with (force)`)
      } finally {
        await admin.close()
        if (beforeFolder !== undefined) await rm(beforeFolder, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
