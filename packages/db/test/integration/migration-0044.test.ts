import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { runMigrations } from "../../src/migrate"
import { migrationsThrough, ownDatabaseUrl } from "./own-database-fixture"

/**
 * 0044 is hand-ordered and guarded statement by statement. Replaying it over a schema that
 * already has it must change nothing and fail on nothing. Migration 73 is the last boundary
 * with receipt tables, so the historical replay must stop there.
 */
let admin: DatabaseHandle | undefined
let handle: DatabaseHandle
let folder: string | undefined
const name = `migration_0044_${crypto.randomUUID().replaceAll("-", "")}`

const DROPPED = [
  "accounts_provider_idx",
  "accounts_status_idx",
  "accounts_last_used_at_idx",
  "model_catalog_model_id_idx",
  "quota_windows_resets_at_idx",
  "usage_contributions_source_idx",
]

async function statements(): Promise<string[]> {
  const file = await Bun.file(
    new URL("../../migrations/0044_index_hygiene.sql", import.meta.url),
  ).text()
  return file
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

describe.skipIf(ownDatabaseUrl === "")("migration 0044", () => {
  beforeAll(async () => {
    admin = createDatabase({ url: ownDatabaseUrl, maxConnections: 1 })
    await admin.sql.unsafe(`create database "${name}"`)
    const uri = new URL(ownDatabaseUrl)
    uri.pathname = `/${name}`
    folder = await migrationsThrough(73)
    await runMigrations({ url: uri.toString(), migrationsFolder: folder })
    handle = createDatabase({ url: uri.toString(), maxConnections: 1 })
  }, 60_000)
  afterAll(async () => {
    try {
      await handle?.close()
    } finally {
      try {
        await admin?.sql.unsafe(`drop database if exists "${name}" with (force)`)
      } finally {
        await admin?.close()
        if (folder !== undefined) await rm(folder, { recursive: true, force: true })
      }
    }
  }, 30_000)

  test("leaves the promised indexes and constraints, and replays as a no-op", async () => {
    const sql = handle.sql
    const snapshot = async () =>
      sql<{ indexname: string; indexdef: string }[]>`
        select indexname, indexdef from pg_indexes where schemaname = 'public' order by indexname`
    const before = await snapshot()
    const names = before.map((row) => row.indexname)
    for (const dropped of DROPPED) expect(names).not.toContain(dropped)
    const def = (name: string) => before.find((row) => row.indexname === name)?.indexdef
    expect(def("usage_records_account_created_idx")).toContain(
      "(account_id, created_at) INCLUDE (tokens_in, tokens_out, cache_read_tokens, cache_write_tokens)",
    )
    expect(def("usage_contributions_legacy_day_idx")).toContain("WHERE (source <> 'live'::text)")
    expect(def("scheduled_task_runs_open_idx")).toContain("WHERE (finished_at IS NULL)")
    // Kept for the kind-filtered activity feed.
    expect(def("audit_events_kind_created_idx")).toContain("(kind, created_at)")

    for (const statement of await statements()) await sql.unsafe(statement)
    expect(await snapshot()).toEqual(before)
  })

  test("closed-set CHECKs refuse an out-of-set value on write", async () => {
    const sql = handle.sql
    const refused = await sql`
      insert into usage_attempt_daily_v2 (day, basis) values ('2026-11-10', 'made_up')`.catch(
      (error: unknown) => error,
    )
    expect(Reflect.get(refused as object, "code")).toBe("23514")
  })
})
