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
import { historyAttempt, historyTerminal } from "./usage-history-fixture"

/**
 * Historical SQL seeds migration 72 only. 0073 must preserve every era of usage before 0074
 * retires compatibility objects. The supported predecessor is 2.104.0, not 2.103.0.
 */
type Sql = DatabaseHandle["sql"]
interface Attempt {
  readonly id: string
  readonly correlationId: string
  readonly createdAt: string
  readonly model: string
  readonly keyId: string
  readonly accountId: string
  readonly poolId: string | null
  readonly outcome: "success" | "upstream_error"
  readonly basis: "metered" | "notional" | "unknown"
  readonly tokens: number
}
interface Terminal {
  readonly of: Attempt
  readonly settledAt: string
}
const cost = "0.250000"
const subjects = (row: Attempt) => ({
  model: row.model,
  apiKeyId: row.keyId,
  accountId: row.accountId,
  poolId: row.poolId,
  correlationId: row.correlationId,
})
const attemptPayload = (row: Attempt) => ({
  ...subjects(row),
  eventAt: row.createdAt,
  requests: 0,
  attempts: 1,
  errors: row.outcome === "success" ? 0 : 1,
  tokensIn: row.tokens,
  tokensOut: row.tokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: row.basis === "metered" ? cost : "0",
  costNotional: row.basis === "notional" ? cost : "0",
  unpricedAttempts: row.basis === "unknown" && row.tokens > 0 ? 1 : 0,
})

async function insertRaw(sql: Sql, row: Attempt, ingested: boolean): Promise<boolean> {
  const inserted = await sql`
    insert into usage_records (id, correlation_id, created_at, model, api_key_id, account_id, pool_id,
      outcome, cost_basis, cost_estimate, tokens_in, tokens_out, ingested_at)
    values (${row.id}, ${row.correlationId}, ${row.createdAt}, ${row.model}, ${row.keyId}, ${row.accountId},
      ${row.poolId}, ${row.outcome}, ${row.basis}, ${row.basis === "unknown" ? null : cost}, ${row.tokens},
      ${row.tokens}, ${ingested ? row.createdAt : null})
    on conflict (id) do nothing returning id`
  return inserted.length === 1
}

/** Pre-upgrade receipts count only the sources the historical writer admitted. */
async function receipt(
  sql: Sql,
  id: string,
  kind: "attempt" | "terminal",
  at: string,
  source: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const stored = await sql`
    insert into usage_contributions (id, kind, day, source, payload_hash, payload)
    values (${id}, ${kind}, ${at.slice(0, 10)}, ${source}, 'hash', ${JSON.stringify(payload)}::text::jsonb)
    on conflict (kind, id) do update set source = excluded.source
      where usage_contributions.source = 'legacy_pending'
    returning id`
  if (stored.length === 0 || !["live", "legacy_unbanked", "legacy_overlap"].includes(source)) return
  const table = kind === "attempt" ? "usage_attempt_daily_v2" : "usage_request_daily_v2"
  const measures = [
    ["requests", "requests"],
    ["attempts", "attempts"],
    ["errors", "errors"],
    ["tokens_in", "tokensIn"],
    ["tokens_out", "tokensOut"],
    ["cache_read_tokens", "cacheReadTokens"],
    ["cache_write_tokens", "cacheWriteTokens"],
    ["cost_metered", "costMetered"],
    ["cost_notional", "costNotional"],
    ...(kind === "attempt" ? [["unpriced_attempts", "unpricedAttempts"] as const] : []),
  ] as const
  await sql.unsafe(
    `insert into ${table} (day, api_key_id, account_id, pool_id, model, basis, ${measures.map(([column]) => column).join(",")})
      select $1::date, (p->>'apiKeyId')::uuid, (p->>'accountId')::uuid, (p->>'poolId')::uuid, p->>'model', $2,
        ${measures.map(([, field]) => `(p->>'${field}')::numeric`).join(",")}
      from (select $3::text::jsonb as p) input
      on conflict (day, api_key_id, account_id, pool_id, model, basis) do update set
        ${measures.map(([column]) => `${column} = coalesce(${table}.${column}, 0) + excluded.${column}`).join(",")}`,
    [at.slice(0, 10), source === "live" ? "live" : "legacy", JSON.stringify(payload)],
  )
}

async function admit(
  sql: Sql,
  batch: { readonly attempts: readonly Attempt[]; readonly terminals: readonly Terminal[] },
): Promise<void> {
  for (const row of batch.attempts) {
    const fresh = await insertRaw(sql, row, true)
    await receipt(
      sql,
      row.id,
      "attempt",
      row.createdAt,
      fresh ? "live" : "legacy_overlap",
      attemptPayload(row),
    )
  }
  for (const { of, settledAt } of batch.terminals) {
    const inserted = await sql`
      insert into usage_request_terminals (correlation_id, winner_event_id, api_key_id, account_id,
        pool_id, model, outcome, attribution_kind, started_at, settled_at, ingested_at)
      values (${of.correlationId}, ${of.id}, ${of.keyId}, ${of.accountId}, ${of.poolId}, ${of.model},
        'success', 'winning-attempt', ${of.createdAt}, ${settledAt}, clock_timestamp())
      on conflict (correlation_id) do nothing returning correlation_id`
    if (inserted.length === 0) continue
    await receipt(sql, of.correlationId, "terminal", settledAt, "live", {
      ...subjects(of),
      eventAt: settledAt,
      requests: 1,
      attempts: 0,
      errors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMetered: "0",
      costNotional: "0",
    })
  }
}

async function adopt(
  sql: Sql,
  known: readonly Attempt[],
  { fullScan }: { readonly fullScan: boolean },
): Promise<number> {
  const rows = await sql<{ id: string; ingested: boolean; baseline: boolean }[]>`
    select id, ingested_at is not null as ingested,
      exists (select 1 from usage_daily b where b.day = (created_at at time zone 'UTC')::date) as baseline
    from usage_records, (select banked_through_at as at, banked_through_id as banked from usage_history_state where id = 'v2') w
    where not exists (select 1 from usage_contributions c where c.kind = 'attempt' and c.id = usage_records.id and c.source <> 'legacy_pending')
      and (${fullScan} or w.at is null or (created_at, id) > (w.at, w.banked))
    order by created_at, id`
  for (const { id, ingested, baseline } of rows) {
    const row = known.find((candidate) => candidate.id === id)
    if (row === undefined) throw new Error("the historical seed does not know this row")
    const source = ingested ? "legacy_overlap" : baseline ? "legacy_baseline" : "legacy_unbanked"
    await receipt(sql, id, "attempt", row.createdAt, source, attemptPayload(row))
  }
  return rows.length
}

async function bankAll(sql: Sql): Promise<void> {
  await sql`update usage_history_state set (banked_through_at, banked_through_id) =
    (select created_at, id from usage_records order by created_at desc, id desc limit 1) where id = 'v2'`
}

async function purgeRaw(sql: Sql, before: string): Promise<number> {
  return sql.begin(async (tx) => {
    const attempts = await tx`
      delete from usage_records where created_at < ${before} and (
        exists (select 1 from usage_contributions c where c.kind = 'attempt' and c.id = usage_records.id and c.source <> 'legacy_pending')
        or created_at < (select retention_before_day from usage_history_state where id = 'v2')::timestamp at time zone 'UTC')`
    const terminals = await tx`delete from usage_request_terminals where settled_at < ${before}`
    return attempts.count + terminals.count
  })
}

/** Historical reads, only before migration 73, for the data-preservation comparison. */
function factsSql(window: { from: string; to: string }, hourly: boolean): string {
  const dayMs = 86_400_000
  const iso = (at: number) => new Date(at).toISOString().slice(0, 10)
  const first = iso(Math.ceil(Date.parse(window.from) / dayMs) * dayMs)
  const end = iso(Math.floor(Date.parse(window.to) / dayMs) * dayMs)
  const columns =
    "requests,attempts,errors,tokens_in,tokens_out,cache_read_tokens,cache_write_tokens,cost_metered,cost_notional"
  const since =
    "coalesce((select unpriced_since from usage_history_state where id = 'v2'), 'infinity'::date)"
  const horizon =
    "coalesce((select retention_before_day from usage_history_state where id = 'v2'), '-infinity'::date)"
  const daily = (table: string, unpriced: string) =>
    `select day::timestamp at time zone 'UTC' as event_at, api_key_id, account_id, pool_id, model, ${columns}, ${unpriced} as unpriced_attempts
      from ${table} where day >= '${first}' and day < '${end}' and day >= ${horizon}`
  const fields =
    "requests,attempts,errors,tokensIn,tokensOut,cacheReadTokens,cacheWriteTokens,costMetered,costNotional".split(
      ",",
    )
  const receipts = `select (payload->>'eventAt')::timestamptz as event_at, (payload->>'apiKeyId')::uuid as api_key_id,
    (payload->>'accountId')::uuid as account_id, (payload->>'poolId')::uuid as pool_id, payload->>'model' as model,
    ${columns
      .split(",")
      .map((column, index) => `(payload->>'${fields[index]}')::numeric as ${column}`)
      .join(",")},
    case when day >= ${since} then (payload->>'unpricedAttempts')::numeric end as unpriced_attempts
    from usage_contributions where source in ('live','legacy_unbanked','legacy_overlap') and day >= ${horizon}
      and (payload->>'eventAt')::timestamptz >= '${window.from}' and (payload->>'eventAt')::timestamptz < '${window.to}'
      ${hourly ? "" : `and (day < '${first}' or day >= '${end}')`}`
  return [
    ...(hourly
      ? []
      : [
          daily("usage_daily", "null::numeric"),
          daily("usage_request_daily_v2", "null::numeric"),
          daily("usage_attempt_daily_v2", `case when day >= ${since} then unpriced_attempts end`),
        ]),
    receipts,
  ].join(" union all ")
}

const currentAttempt = (row: Attempt) =>
  historyAttempt({
    id: row.id,
    correlationId: row.correlationId,
    createdAt: new Date(row.createdAt),
    model: row.model,
    apiKeyId: row.keyId,
    accountId: row.accountId,
    poolId: row.poolId,
    outcome: row.outcome,
    costBasis: row.basis,
    costEstimate: row.basis === "unknown" ? null : cost,
    tokensIn: row.tokens,
    tokensOut: row.tokens,
  })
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

      await upgrade(73)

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
      await upgrade(73)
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
      await upgrade(73)
      expect(await read(sql, LIFETIME, false)).toMatchObject([
        { at: "2026-12-03 00:00", attempts: "1" },
      ])
    })
  }, 60_000)

  test("the file replayed over a database that has run it changes nothing", async () => {
    await on2103(async ({ sql, handle, upgrade }) => {
      await seedEveryEra(sql)
      await upgrade(73)
      // Written since, without a receipt, above the old watermark: what a second run could recount.
      const fresh = attempt("2026-12-26T09:00:00Z")
      const row = currentAttempt(fresh)
      await createUsageRecordRepository(handle.db).insertBatch({
        attempts: [row],
        terminals: [historyTerminal(row, { settledAt: new Date("2026-12-26T09:01:00Z") })],
      })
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
        await upgrade(73)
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
            await upgrade(73)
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
        await on2103(async ({ sql, handle, upgrade }) => {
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
          await expect(
            createUsageRecordRepository(handle.db).insertBatch({
              attempts: [currentAttempt(morning)],
              terminals: [],
            }),
          ).rejects.toBeInstanceOf(UsageHistoryExpired)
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
        await upgrade(73)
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

  test("0074 preserves retained facts and retires every compatibility object, including on replay", async () => {
    await on2103(async ({ sql, handle, upgrade }) => {
      await seedEveryEra(sql)
      await upgrade(73)
      const window = { from: new Date(LIFETIME.from), to: new Date(LIFETIME.to) }
      const history = createUsageHistoryRepository(handle.db)
      const snapshot = async () => ({
        totals: await history.totals(window, {}),
        days: await read(sql, LIFETIME, false),
        hours: await read(sql, LIFETIME, true),
        horizon: await rawBefore(sql),
        attempts: [...(await sql`select * from usage_attempt_daily_v2 order by id`)],
        requests: [...(await sql`select * from usage_request_daily_v2 order by id`)],
        raw: [
          ...(await sql`select id, created_at, tokens_in, tokens_out, cost_estimate from usage_records order by id`),
        ],
        terminals: [
          ...(await sql`select correlation_id, settled_at from usage_request_terminals order by correlation_id`),
        ],
      })
      const before = await snapshot()
      expect(before.horizon).toBe("2026-10-02")
      expect(before.days[0]).toMatchObject({ at: "2026-10-01 00:00", requests: "7", attempts: "9" })
      expect(before.raw).not.toHaveLength(0)
      await upgrade()
      const retired = async () => {
        const [tables] = await sql`select to_regclass('public.usage_contributions') as receipts,
          to_regclass('public.usage_daily') as sealed`
        expect(tables).toEqual({ receipts: null, sealed: null })
        expect([
          ...(await sql`select tgname from pg_trigger where not tgisinternal
          and tgname = 'usage_horizon_follow' and tgrelid in
          ('usage_records'::regclass, 'usage_request_terminals'::regclass,
           'usage_attempt_daily_v2'::regclass, 'usage_request_daily_v2'::regclass)`),
        ]).toEqual([])
        const [functions] =
          await sql`select to_regprocedure('public.usage_horizon_follow()') as horizon,
          to_regprocedure('public.usage_receipts_skip()') as receipts,
          to_regprocedure('public.usage_history_seal_baseline()') as baseline`
        expect(functions).toEqual({ horizon: null, receipts: null, baseline: null })
        expect([
          ...(await sql`select table_name, column_name from information_schema.columns
          where table_schema = 'public' and ((table_name = 'usage_history_state' and column_name in
          ('revision', 'retention_before_day', 'banked_through_at', 'banked_through_id'))
          or (table_name in ('usage_records', 'usage_request_terminals') and column_name = 'ingested_at'))`),
        ]).toEqual([])
      }
      await retired()
      expect(await snapshot()).toEqual(before)
      const schema = async () => ({
        columns: [
          ...(await sql`select table_name, column_name, data_type from information_schema.columns
          where table_schema = 'public' order by table_name, ordinal_position`),
        ],
        indexes: [
          ...(await sql`select indexname, indexdef from pg_indexes where schemaname = 'public' order by indexname`),
        ],
      })
      const active = await schema()
      const file = await Bun.file(
        new URL("../../migrations/0074_retire_legacy_usage.sql", import.meta.url),
      ).text()
      for (let replay = 0; replay < 2; replay++) {
        for (const statement of file.split("--> statement-breakpoint"))
          if (statement.trim()) await sql.unsafe(statement)
        await retired()
        expect(await snapshot()).toEqual(before)
        expect(await schema()).toEqual(active)
      }
    })
  }, 60_000)

  for (const boundary of [73, 74])
    test(`2.104.0 operations work at migration ${boundary}: admission, reads and both retentions`, async () => {
      await on2103(async ({ sql, handle, upgrade }) => {
        await seedEveryEra(sql)
        await upgrade(73)
        if (boundary === 74) await upgrade()
        const usage = createUsageRecordRepository(handle.db)
        const history = createUsageHistoryRepository(handle.db)
        const window = { from: new Date("2026-12-02"), to: new Date("2026-12-03") }
        const before = await history.totals(window, {})
        const row = currentAttempt(attempt("2026-12-02T10:00:00Z"))
        const terminal = historyTerminal(row, { settledAt: new Date("2026-12-02T10:01:00Z") })
        const batch = { attempts: [row], terminals: [terminal] }
        expect(await usage.insertBatch(batch)).toEqual({
          insertedAttempts: 1,
          insertedTerminals: 1,
        })
        expect(await usage.insertBatch(batch)).toEqual({
          insertedAttempts: 0,
          insertedTerminals: 0,
        })
        const counted = await history.totals(window, {})
        expect(counted.attempts).toBe(before.attempts + 1)
        expect(counted.requests).toBe(before.requests + 1)
        const keepingFrom = async (day: string) => {
          const [days] = await sql<
            { n: number }[]
          >`select (clock_timestamp() at time zone 'UTC')::date - ${day}::date as n`
          if (days === undefined) throw new Error("database clock missing")
          return days.n
        }
        const retentionDays = await keepingFrom("2026-12-02")
        expect(await usage.deleteRetainedBatch({ retentionDays, limit: 1000 })).toBeGreaterThan(0)
        expect(await rawBefore(sql)).toBe("2026-12-02")
        expect(await history.totals(window, {})).toEqual(counted)
        expect([
          ...(await sql`select id from usage_records where created_at < '2026-12-02'`),
        ]).toEqual([])
        expect([
          ...(await sql`select correlation_id from usage_request_terminals where settled_at < '2026-12-02'`),
        ]).toEqual([])
        const expired = currentAttempt(attempt("2026-12-01T23:59:59Z"))
        for (const input of [
          { attempts: [expired], terminals: [] },
          { attempts: [], terminals: [historyTerminal(expired, { settledAt: expired.createdAt })] },
        ])
          await expect(usage.insertBatch(input)).rejects.toBeInstanceOf(UsageHistoryExpired)
        const kept = currentAttempt(attempt("2026-12-02T00:00:00Z"))
        expect(
          (await usage.insertBatch({ attempts: [kept], terminals: [] })).insertedAttempts,
        ).toBe(1)
        // A shorter history window must not discard days whose raw rows are still readable.
        expect(
          await history.deleteRetainedHistory({
            retentionDays: await keepingFrom("2026-12-03"),
            limit: 1000,
          }),
        ).toBeGreaterThan(0)
        for (const table of ["usage_attempt_daily_v2", "usage_request_daily_v2"])
          expect([...(await sql`select day from ${sql(table)} where day < '2026-12-02'`)]).toEqual(
            [],
          )
        expect(await history.totals(window, {})).toMatchObject({ requests: 1, attempts: 2 })
        expect(await history.series(window, "hour", undefined, {})).toHaveLength(2)
      })
    }, 60_000)
})
