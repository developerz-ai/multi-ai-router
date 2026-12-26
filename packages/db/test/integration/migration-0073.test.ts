import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { PgDialect } from "drizzle-orm/pg-core"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { runMigrations } from "../../src/migrate"
import { UsageHistoryExpired } from "../../src/repositories/usage-batch-mutation"
import { createUsageHistoryRepository } from "../../src/repositories/usage-history-repository"
import { historySource } from "../../src/repositories/usage-history-source"
import { createUsageRecordRepository } from "../../src/repositories/usage-repository"
import { migrationsThrough, ownDatabaseUrl } from "./own-database-fixture"
import {
  type Attempt,
  admit,
  adopt,
  bankAll,
  factsSql,
  insertRaw,
  purgeHistory,
  purgeRaw,
  type Sql,
  type Terminal,
} from "./release-2-103"

/**
 * 0073 empties `usage_contributions` and moves `usage_daily`, on databases of any age. What was
 * counted stays counted, once: through the upgrade, a replay of the file, a redelivery, and 2.103.0
 * running on the new schema, beside this release or after a rollback.
 */
const KEY = crypto.randomUUID()
const ACCOUNT = crypto.randomUUID()
const POOL = crypto.randomUUID()
const attempt = (createdAt: string, over: Partial<Attempt> = {}): Attempt => ({
  id: crypto.randomUUID(),
  correlationId: crypto.randomUUID(),
  createdAt,
  model: "m",
  keyId: KEY,
  accountId: ACCOUNT,
  poolId: POOL,
  outcome: "success",
  basis: "metered",
  tokens: 3,
  ...over,
})
const settled = (of: Attempt, settledAt: string): Terminal => ({ of, settledAt })

let admin: DatabaseHandle
const folders = new Map<number, string>()
const through = async (idx: number) => {
  const folder = folders.get(idx) ?? (await migrationsThrough(idx))
  folders.set(idx, folder)
  return folder
}

/** A database as 2.103.0 left it, handed to the test with the way to upgrade it. */
async function on2103(
  run: (db: {
    sql: Sql
    handle: DatabaseHandle
    upgrade: (idx?: number) => Promise<void>
  }) => Promise<void>,
): Promise<void> {
  const name = `migration_0073_${crypto.randomUUID().replaceAll("-", "")}`
  await admin.sql.unsafe(`create database "${name}"`)
  const uri = new URL(ownDatabaseUrl)
  uri.pathname = `/${name}`
  const url = uri.toString()
  try {
    await runMigrations({ url, migrationsFolder: await through(72) })
    const handle = createDatabase({ url, maxConnections: 1 })
    try {
      await handle.sql`update usage_history_state set unpriced_since = '2026-10-16'`
      await run({
        sql: handle.sql,
        handle,
        upgrade: async (idx) =>
          runMigrations({
            url,
            ...(idx === undefined ? {} : { migrationsFolder: await through(idx) }),
          }),
      })
    } finally {
      await handle.close()
    }
  } finally {
    await admin.sql.unsafe(`drop database if exists "${name}" with (force)`)
  }
}

/** A pre-2.16 day, as the old hourly rollup wrote it. */
async function sealDay(
  sql: Sql,
  day: string,
  over: { attempts?: number; pool?: string | null } = {},
) {
  await sql.unsafe("alter table usage_daily disable trigger usage_history_baseline_seal")
  await sql`insert into usage_daily (day, api_key_id, account_id, pool_id, model, requests, attempts, errors, tokens_in, cost_notional)
    values (${day}, ${KEY}, ${ACCOUNT}, ${over.pool === undefined ? POOL : over.pool}, 'm', 7, ${over.attempts ?? 9}, 2, 700, 0.5)`
  await sql.unsafe("alter table usage_daily enable trigger usage_history_baseline_seal")
}

/** The facts of a window folded on everything a read can group by, so equal rows are equal reads. */
const folded = (facts: string) => `
  select to_char(event_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as at, api_key_id, account_id, pool_id, model,
    sum(requests)::text as requests, sum(attempts)::text as attempts, sum(errors)::text as errors,
    sum(tokens_in)::text as tokens_in, sum(tokens_out)::text as tokens_out,
    sum(cost_metered)::numeric(24,6)::text as metered, sum(cost_notional)::numeric(24,6)::text as notional,
    coalesce(sum(unpriced_attempts), 0)::text as unpriced
  from (${facts}) facts group by 1, 2, 3, 4, 5 order by 1, 2, 3, 4, 5`
type Window = { readonly from: string; readonly to: string }
const readBy2103 = async (sql: Sql, window: Window, hourly: boolean) => [
  ...(await sql.unsafe(folded(factsSql(window, hourly)))),
]
const read = async (sql: Sql, window: Window, hourly: boolean) => {
  const query = new PgDialect().sqlToQuery(
    historySource({ from: new Date(window.from), to: new Date(window.to) }, hourly, {}),
  )
  return [...(await sql.unsafe(folded(query.sql), query.params as never[]))]
}

const LIFETIME = { from: "2026-09-01T00:00:00Z", to: "2026-12-27T00:00:00Z" }
const WINDOWS: readonly (readonly [string, Window])[] = [
  ["lifetime", LIFETIME],
  ["lifetime until now", { ...LIFETIME, to: "2026-12-26T12:00:00Z" }],
  ["sealed days", { from: "2026-10-01T00:00:00Z", to: "2026-10-03T00:00:00Z" }],
  ["an unbanked day, cut", { from: "2026-10-03T12:00:00Z", to: "2026-10-04T12:45:00Z" }],
  ["live days, cut on both sides", { from: "2026-12-01T12:00:00Z", to: "2026-12-25T01:00:00Z" }],
  ["inside one day", { from: "2026-12-01T21:00:00Z", to: "2026-12-01T22:00:00Z" }],
]

/** Every way a row of any release can be stored and counted when 0073 meets it. */
async function seedEveryEra(sql: Sql): Promise<readonly Attempt[]> {
  // One whose raw rows an older release deleted, and one that still has all of them.
  await sealDay(sql, "2026-10-01")
  await sealDay(sql, "2026-10-02", { attempts: 2 })
  await sealDay(sql, "2026-10-02", { pool: null, attempts: 1 })
  const sealed = [
    attempt("2026-10-02T10:00:00Z"),
    attempt("2026-10-02T11:00:00Z"),
    attempt("2026-10-02T11:30:00Z", { poolId: null }),
  ]
  const unbanked = [
    attempt("2026-10-03T10:00:00Z"),
    attempt("2026-10-03T14:00:00Z", { basis: "unknown", outcome: "upstream_error" }),
  ]
  // An old writer after migration 0030, on a day of its own and on a sealed day's own grain.
  const overlap = [
    attempt("2026-10-04T12:30:00Z", { basis: "unknown" }),
    attempt("2026-10-02T13:00:00Z", { basis: "unknown" }),
  ]
  for (const row of [...sealed, ...unbanked]) await insertRaw(sql, row, false)
  for (const row of overlap) await insertRaw(sql, row, true)
  expect(await adopt(sql, [...sealed, ...unbanked, ...overlap], { fullScan: false })).toBe(7)
  await bankAll(sql)
  const live = [
    "2026-10-04T13:00:00Z",
    "2026-12-01T09:30:00Z",
    "2026-12-01T21:15:00Z",
    "2026-12-24T23:59:00Z",
    "2026-12-25T00:10:00Z",
  ]
  const written: Attempt[] = []
  for (const at of live) {
    const first = attempt(at, { outcome: "upstream_error", basis: "notional" })
    const second = attempt(at, { correlationId: first.correlationId, basis: "unknown" })
    written.push(first, second)
    // Settled two minutes later: past midnight for one of them.
    const after = new Date(Date.parse(at) + 120_000).toISOString()
    await admit(sql, { attempts: [first, second], terminals: [settled(second, after)] })
  }
  return [...sealed, ...unbanked, ...overlap, ...written]
}

/** The first day whose raw rows are all still there, or null when none was ever deleted. */
const rawBefore = async (sql: Sql) =>
  (
    await sql<{ day: string | null }[]>`select raw_before_day::text as day from usage_history_state`
  )[0]?.day

/** A pre-2.16 row redelivered to 2.103.0, which left counting it to its next sweep. */
const insertPending = async (sql: Sql, row: Attempt) => {
  await insertRaw(sql, row, false)
  await sql`insert into usage_contributions (id, kind, day, source, payload_hash, payload)
    values (${row.id}, 'attempt', ${row.createdAt.slice(0, 10)}, 'legacy_pending', 'hash', '{}')`
}

describe.skipIf(ownDatabaseUrl === "")("migration 0073: usage without receipts", () => {
  beforeAll(() => {
    admin = createDatabase({ url: ownDatabaseUrl, maxConnections: 1 })
  })
  afterAll(async () => {
    await admin?.close()
    for (const folder of folders.values()) await rm(folder, { recursive: true, force: true })
  })

  test("every read answers what 2.103.0 answered, whatever wrote the rows", async () => {
    await on2103(async ({ sql, handle, upgrade }) => {
      const known = await seedEveryEra(sql)
      // Written after the last hourly sweep: 2.103.0 would adopt it at the next one.
      const late = attempt("2026-12-25T18:00:00Z", { basis: "unknown" })
      await insertRaw(sql, late, true)
      const before = new Map<string, unknown>()
      await sql
        .begin(async (tx) => {
          expect(await adopt(tx as unknown as Sql, [...known, late], { fullScan: false })).toBe(1)
          for (const [name, window] of WINDOWS)
            for (const hourly of [false, true])
              before.set(
                `${name} ${hourly}`,
                await readBy2103(tx as unknown as Sql, window, hourly),
              )
          throw new Error("only looking")
        })
        .catch((error: Error) => expect(error.message).toBe("only looking"))

      await upgrade()

      for (const [name, window] of WINDOWS)
        expect({ name, rows: await read(sql, window, false) }).toEqual({
          name,
          rows: before.get(`${name} false`) as never,
        })
      // An hourly read of a sealed day used to show nothing: its raw rows were counted in the day
      // alone. They are read from the rows now, so those attempts have hours at last, and a day
      // whose rows are gone is shown whole.
      const sealedHours = /^2026-10-0(1 00|2 1[01])/
      const hours = async (window: Window) =>
        (await read(sql, window, true)) as unknown as { at: string }[]
      for (const [name, window] of WINDOWS)
        expect({
          name,
          rows: (await hours(window)).filter(({ at }) => !sealedHours.test(at)),
        }).toEqual({ name, rows: before.get(`${name} true`) as never })
      expect((await hours(LIFETIME)).filter(({ at }) => sealedHours.test(at))).toMatchObject([
        { at: "2026-10-01 00:00", attempts: "9", requests: "7" },
        { at: "2026-10-02 10:00", attempts: "1", requests: "0" },
        { at: "2026-10-02 11:00", attempts: "1", requests: "0" },
        { at: "2026-10-02 11:30", attempts: "1", requests: "0" },
      ])

      const history = createUsageHistoryRepository(handle.db)
      const range = (window: Window) => ({ from: new Date(window.from), to: new Date(window.to) })
      expect(await history.totals(range(LIFETIME), {})).toMatchObject({
        // 3 sealed days of 7 + 5 live; 9 + 2 + 1 sealed + 4 adopted + 10 live + the late one.
        requests: 26,
        attempts: 27,
        unpriced: { attempts: 5 },
      })
      expect((await history.coverage(range(WINDOWS[2]?.[1] as Window))).legacy).toBe(true)
      expect((await history.coverage(range(WINDOWS[5]?.[1] as Window))).legacy).toBe(false)
      expect((await history.clock()).earliestAt).toEqual(new Date("2026-10-01"))
      const [left] = await sql<{ receipts: number; sealed: number; bytes: number }[]>`
        select (select count(*)::int from usage_contributions) as receipts,
          (select count(*)::int from usage_daily) as sealed,
          pg_relation_size('usage_contributions')::int as bytes`
      expect(left).toEqual({ receipts: 0, sealed: 0, bytes: 0 })
    })
  }, 60_000)

  test("sealed days keep unpriced unmeasured, and join a legacy row of the same grain", async () => {
    await on2103(async ({ sql, upgrade }) => {
      await seedEveryEra(sql)
      // Not adopted yet, and on the grain of a row that is.
      await insertRaw(sql, attempt("2026-10-04T15:00:00Z", { basis: "unknown" }), true)
      await upgrade(73)
      const rows = await sql`
        select day::text, pool_id is null as pool_less, requests::int, attempts::int, unpriced_attempts::int
        from usage_attempt_daily_v2 where basis = 'legacy' order by day, attempts`
      expect([...rows]).toEqual([
        { day: "2026-10-01", pool_less: false, requests: 7, attempts: 9, unpriced_attempts: null },
        { day: "2026-10-02", pool_less: true, requests: 7, attempts: 1, unpriced_attempts: null },
        // The adopted attempt measured itself; the sealed day adds nothing to that count.
        { day: "2026-10-02", pool_less: false, requests: 7, attempts: 3, unpriced_attempts: 1 },
        { day: "2026-10-03", pool_less: false, requests: 0, attempts: 2, unpriced_attempts: 1 },
        { day: "2026-10-04", pool_less: false, requests: 0, attempts: 2, unpriced_attempts: 2 },
      ])
    })
  }, 60_000)

  test("straight from before 2.16, with no receipt and no watermark, every row is counted once", async () => {
    await on2103(async ({ sql, upgrade }) => {
      await sealDay(sql, "2026-10-02")
      await insertRaw(sql, attempt("2026-10-02T10:00:00Z"), false)
      await insertRaw(sql, attempt("2026-10-03T10:00:00Z"), false)
      await insertRaw(sql, attempt("2026-10-04T10:00:00Z"), true)
      await upgrade()
      expect(await read(sql, LIFETIME, false)).toMatchObject([
        { at: "2026-10-02 00:00", requests: "7", attempts: "9" },
        { at: "2026-10-03 00:00", attempts: "1" },
        { at: "2026-10-04 00:00", attempts: "1" },
      ])
      // No receipt says so, but the sealed day counted nine attempts and has one row left.
      const evening = { from: "2026-10-02T20:00:00Z", to: "2026-10-03T00:00:00Z" }
      expect(await read(sql, evening, false)).toMatchObject([
        { at: "2026-10-02 00:00", requests: "7", attempts: "9" },
      ])
    })
  }, 60_000)

  test("only rows above the watermark are looked at", async () => {
    await on2103(async ({ sql, upgrade }) => {
      const below = attempt("2026-12-01T10:00:00Z")
      await insertRaw(sql, below, true)
      await insertRaw(sql, attempt("2026-12-02T10:00:00Z"), true)
      await bankAll(sql)
      await insertRaw(sql, attempt("2026-12-03T10:00:00Z"), true)
      await upgrade()
      expect(await read(sql, LIFETIME, false)).toMatchObject([
        { at: "2026-12-03 00:00", attempts: "1" },
      ])
    })
  }, 60_000)

  test("the file replayed over a database that has run it changes nothing", async () => {
    await on2103(async ({ sql, upgrade }) => {
      await seedEveryEra(sql)
      await upgrade(73)
      // Written since, without a receipt, above the old watermark: what a second run could recount.
      const fresh = attempt("2026-12-26T09:00:00Z")
      await admit(sql, { attempts: [fresh], terminals: [settled(fresh, "2026-12-26T09:01:00Z")] })
      await sql`truncate usage_contributions`
      const before = await read(sql, LIFETIME, false)
      const state = await sql`select * from usage_history_state`
      const file = await Bun.file(
        new URL("../../migrations/0073_usage_without_receipts.sql", import.meta.url),
      ).text()
      for (const statement of file.split("--> statement-breakpoint")) await sql.unsafe(statement)
      expect(await read(sql, LIFETIME, false)).toEqual(before)
      expect([...(await sql`select * from usage_history_state`)]).toEqual([...state])
    })
  }, 60_000)

  describe("the first day with all its raw rows", () => {
    const days = ["2026-12-01T09:00:00Z", "2026-12-01T21:00:00Z", "2026-12-02T10:00:00Z"]
    const seed = async (sql: Sql) => {
      const rows = days.map((at) => attempt(at))
      await admit(sql, {
        attempts: rows,
        terminals: rows.map((row) => settled(row, row.createdAt)),
      })
      await bankAll(sql)
    }
    test("is unset while retention has deleted nothing", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await seed(sql)
        await upgrade(73)
        expect(await rawBefore(sql)).toBeNull()
      })
    }, 60_000)

    test("is not moved by a row timed to the microsecond, whose receipt holds milliseconds", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await seed(sql)
        await sql`update usage_records set created_at = created_at + interval '456 microseconds'`
        await upgrade(73)
        expect(await rawBefore(sql)).toBeNull()
      })
    }, 60_000)

    test("skips a day retention had half deleted: it is read whole, not short", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await seed(sql)
        await purgeRaw(sql, "2026-12-01T12:00:00Z")
        await upgrade()
        expect(await rawBefore(sql)).toBe("2026-12-02")
        const evening = { from: "2026-12-01T20:00:00Z", to: "2026-12-02T12:00:00Z" }
        expect(await read(sql, evening, false)).toMatchObject([
          { at: "2026-12-01 00:00", requests: "2", attempts: "2" },
          { at: "2026-12-02 10:00", requests: "1", attempts: "1" },
        ])
      })
    }, 60_000)

    test("sees rows of either kind missing, be it one of two of the same millisecond", async () => {
      for (const [kind, table] of [
        ["attempts", "usage_records"],
        ["requests", "usage_request_terminals"],
      ] as const)
        for (const gone of [1, 2])
          await on2103(async ({ sql, upgrade }) => {
            const twins = [attempt("2026-12-01T09:00:00Z"), attempt("2026-12-01T09:00:00Z")]
            const after = attempt("2026-12-02T10:00:00Z")
            await admit(sql, {
              attempts: [...twins, after],
              terminals: [...twins, after].map((row) => settled(row, row.createdAt)),
            })
            await bankAll(sql)
            for (const row of twins.slice(0, gone))
              await sql`delete from ${sql(table)} where correlation_id = ${row.correlationId}`
            await upgrade()
            expect(await rawBefore(sql)).toBe("2026-12-02")
            const morning = { from: "2026-12-01T08:00:00Z", to: "2026-12-01T10:00:00Z" }
            expect(await read(sql, morning, false)).toMatchObject([
              { at: "2026-12-01 00:00", [kind]: "2" },
            ])
          })
    }, 60_000)

    test("sees a missing row that one the old rollup never counted would hide", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await sealDay(sql, "2026-10-02", { attempts: 2 })
        const counted = [attempt("2026-10-02T09:00:00Z"), attempt("2026-10-02T21:00:00Z")]
        // Written after the last hourly rollup of a 2.15 release, on the day it was replaced.
        const late = attempt("2026-10-02T21:30:00Z")
        for (const row of [...counted, late]) await insertRaw(sql, row, false)
        await adopt(sql, [...counted, late], { fullScan: false })
        await bankAll(sql)
        expect(await purgeRaw(sql, "2026-10-02T12:00:00Z")).toBe(1)
        await upgrade(73)
        expect(await rawBefore(sql)).toBe("2026-10-03")
      })
    }, 60_000)

    test("sees the rows missing behind an older one that 2.103.0 could not delete", async () => {
      for (const [purge, gone] of [
        ["2026-12-04T12:00:00Z", 1],
        ["2026-12-05T00:00:00Z", 2],
      ] as const)
        await on2103(async ({ sql, upgrade }) => {
          // Its retention deletes only an attempt with a settled receipt, so it leaves these two and
          // deletes newer ones.
          await insertRaw(sql, attempt("2026-12-01T11:00:00Z"), true)
          await insertPending(sql, attempt("2026-12-01T12:00:00Z"))
          const rows = ["2026-12-04T09:00:00Z", "2026-12-04T21:00:00Z", "2026-12-05T10:00:00Z"]
          const [morning, ...later] = rows.map((at) => attempt(at)) as [Attempt, ...Attempt[]]
          await admit(sql, { attempts: [morning, ...later], terminals: [] })
          expect(await purgeRaw(sql, purge)).toBe(gone)
          await upgrade(73)
          expect(await rawBefore(sql)).toBe("2026-12-05")
          const before = await read(sql, LIFETIME, false)
          expect(before).toMatchObject([{ attempts: "2" }, { attempts: "2" }, { attempts: "1" }])
          await admit(sql, { attempts: [morning], terminals: [] })
          expect(await read(sql, LIFETIME, false)).toEqual(before)
          const evening = { from: "2026-12-04T20:00:00Z", to: "2026-12-05T00:00:00Z" }
          expect(await read(sql, evening, false)).toMatchObject([
            { at: "2026-12-04 00:00", attempts: "2" },
          ])
        })
    }, 60_000)

    test("is not moved by old rows that still wait for their receipt", async () => {
      await on2103(async ({ sql, upgrade }) => {
        // Upgraded from before 2.16 minutes ago: only what 2.103.0 wrote itself has one.
        for (const at of days) await insertRaw(sql, attempt(at), false)
        await insertPending(sql, attempt("2026-12-01T12:00:00Z"))
        await admit(sql, { attempts: [attempt("2026-12-03T10:00:00Z")], terminals: [] })
        await upgrade(73)
        expect(await rawBefore(sql)).toBeNull()
      })
    }, 60_000)

    test("skips a counted day that has no raw row at all, and no receipt", async () => {
      await on2103(async ({ sql, handle, upgrade }) => {
        await sealDay(sql, "2026-10-01")
        await seed(sql)
        await upgrade()
        const noon = { from: "2026-10-01T11:00:00Z", to: "2026-10-01T13:00:00Z" }
        for (const hourly of [false, true])
          expect(await read(sql, noon, hourly)).toMatchObject([
            { at: "2026-10-01 00:00", requests: "7", attempts: "9" },
          ])
        // What `coverage.wholeDays` is decided on.
        expect((await createUsageHistoryRepository(handle.db).clock()).detailFrom).toEqual(
          new Date("2026-10-02"),
        )
      })
    }, 60_000)

    test("follows the last counted day when every row is gone, and is never later than today", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await seed(sql)
        await purgeRaw(sql, "2027-01-01T00:00:00Z")
        await upgrade(73)
        expect(await rawBefore(sql)).toBe("2026-12-03")
      })
      await on2103(async ({ sql, upgrade }) => {
        const [now] = await sql<{ at: Date; today: string }[]>`
          select now() as at, (now() at time zone 'UTC')::date::text as today`
        const row = attempt(new Date(now?.at as Date).toISOString())
        await admit(sql, { attempts: [row], terminals: [] })
        await purgeRaw(sql, "2099-01-01T00:00:00Z")
        await upgrade(73)
        expect(await rawBefore(sql)).toBe(now?.today as string)
      })
    }, 60_000)
  })

  // Beside this release while a rolling update hands over, and after a rollback.
  describe("2.103.0 on the new schema", () => {
    test("counts its own requests, and no row it finds a second time", async () => {
      await on2103(async ({ sql, upgrade }) => {
        const known = [...(await seedEveryEra(sql))]
        await upgrade(73)
        const before = await read(sql, LIFETIME, false)

        // One insert carrying a new row beside two the new schema holds without receipts.
        const mine = attempt("2026-12-26T10:00:00Z")
        const again = known.filter((row) => row.createdAt.startsWith("2026-12-01T09"))
        known.push(mine)
        await admit(sql, {
          attempts: [mine, ...again],
          terminals: [
            settled(mine, "2026-12-26T10:01:00Z"),
            settled(again[1] as Attempt, "2026-12-01T09:32:00Z"),
          ],
        })
        const live = await read(sql, LIFETIME, false)
        expect(live).toHaveLength(before.length + 1)
        expect(live.slice(0, -1)).toEqual(before)
        expect(live.at(-1)).toMatchObject({ at: "2026-12-26 00:00", requests: "1", attempts: "1" })
        const [receipts] = await sql`select count(*)::int as n from usage_contributions`
        expect(receipts).toEqual({ n: 2 })

        // Its hourly sweep, then its daily full scan: every row but its own looks unadopted.
        expect(await adopt(sql, known, { fullScan: false })).toBe(10)
        expect(await adopt(sql, known, { fullScan: true })).toBe(17)
        expect(await read(sql, LIFETIME, false)).toEqual(live)
        // And it reads the same history back, day by day.
        expect(await readBy2103(sql, LIFETIME, false)).toEqual(live)
      })
    }, 60_000)

    const morning = attempt("2026-12-01T09:00:00Z")
    const night = attempt("2026-12-01T21:00:00Z", { outcome: "upstream_error" })
    const next = attempt("2026-12-02T10:00:00Z")
    const batch = (...rows: Attempt[]) => ({
      attempts: rows,
      terminals: rows.map((row) => settled(row, row.createdAt)),
    })
    // Cuts both days: the 1st, its rows gone, is read whole, and the 2nd from its row.
    const cut = { from: "2026-12-01T20:00:00Z", to: "2026-12-02T12:00:00Z" }
    const cutOf = (days: Awaited<ReturnType<typeof read>>) =>
      days.map((day, index) => (index === 1 ? { ...day, at: "2026-12-02 10:00" } : day))

    test("does not count an event again whose rows went before the upgrade", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await admit(sql, batch(morning, night, next))
        await bankAll(sql)
        expect(await purgeRaw(sql, "2026-12-01T12:00:00Z")).toBe(2)
        await upgrade(73)
        const before = await read(sql, LIFETIME, false)
        expect(before).toMatchObject([{ attempts: "2" }, { attempts: "1" }])

        await admit(sql, batch(morning))
        expect(await read(sql, LIFETIME, false)).toEqual(before)
        expect(await readBy2103(sql, LIFETIME, false)).toEqual(before)
        // Its row is stored again. The day is read from its counters, so it adds nothing there.
        await upgrade()
        expect(await read(sql, cut, false)).toEqual(cutOf(before))
      })
    }, 60_000)

    test("deletes raw rows with its own retention, and neither release counts or misses one", async () => {
      await on2103(async ({ sql, handle, upgrade }) => {
        // One day written before the upgrade, one by the release that was rolled back to.
        await admit(sql, batch(morning))
        await upgrade(73)
        await admit(sql, batch(night, next))
        const before = await read(sql, LIFETIME, false)
        expect(await rawBefore(sql)).toBeNull()

        // It has no receipt for the first attempt, so only that request row goes.
        expect(await purgeRaw(sql, "2026-12-01T12:00:00Z")).toBe(1)
        expect(await rawBefore(sql)).toBe("2026-12-02")
        // Then its own rows of that evening, both kinds.
        expect(await purgeRaw(sql, "2026-12-01T23:00:00Z")).toBe(2)
        await admit(sql, batch(morning, night))
        expect(await read(sql, LIFETIME, false)).toEqual(before)

        await upgrade()
        expect(await read(sql, LIFETIME, false)).toEqual(before)
        expect(await read(sql, cut, false)).toEqual(cutOf(before))
        await expect(
          createUsageRecordRepository(handle.db).insertBatch({
            attempts: [{ ...morning, outcome: "success", createdAt: new Date(morning.createdAt) }],
            terminals: [],
          }),
        ).rejects.toBeInstanceOf(UsageHistoryExpired)
      })
    }, 60_000)

    test("deletes counters with its own retention, and no hour outlives its day", async () => {
      const both = batch(morning, next)
      for (const [when, rows] of [
        ["before the upgrade", both],
        ["after it", { attempts: both.attempts, terminals: [] }],
        ["after it", { attempts: [], terminals: both.terminals }],
      ] as const)
        await on2103(async ({ sql, upgrade }) => {
          if (when === "after it") await upgrade()
          await admit(sql, rows)
          await purgeHistory(sql, "2026-12-02")
          if (when !== "after it") await upgrade()
          expect(await rawBefore(sql)).toBe("2026-12-02")
          for (const hourly of [false, true])
            expect(await read(sql, LIFETIME, hourly)).toMatchObject([
              { at: hourly ? "2026-12-02 10:00" : "2026-12-02 00:00" },
            ])
        })
    }, 60_000)

    test("a delete by hand never closes today", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await upgrade()
        const [now] = await sql<{ at: string; today: string }[]>`
          select now()::text as at, (now() at time zone 'UTC')::date::text as today`
        const row = attempt(new Date(now?.at as string).toISOString())
        await admit(sql, batch(row))
        await sql`delete from usage_records`
        expect(await rawBefore(sql)).toBe(now?.today as string)
        await sql`delete from usage_request_terminals where false`
        expect(await rawBefore(sql)).toBe(now?.today as string)
      })
    }, 60_000)

    test("reads a day cut by the window from its own receipts alone", async () => {
      await on2103(async ({ sql, upgrade }) => {
        await seedEveryEra(sql)
        await upgrade(73)
        const today = { from: "2026-12-25T00:00:00Z", to: "2026-12-25T12:00:00Z" }
        expect(await readBy2103(sql, today, false)).toEqual([])
        expect(await read(sql, today, false)).not.toEqual([])
      })
    }, 60_000)
  })
})
