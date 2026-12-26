import type { DatabaseHandle } from "../../src/client"

/**
 * What release 2.103.0 does to the usage tables, in the statements it really issues (logged from
 * its own `insertBatch`, `backfill` and `historySource`, then parameterised). It runs beside the new
 * release during a rolling update, and again after a rollback. Frozen: never brought in line with
 * `src/`. It goes with `usage_contributions`.
 */
export type Sql = DatabaseHandle["sql"]

export interface Attempt {
  readonly id: string
  readonly correlationId: string
  readonly createdAt: string
  readonly model: string
  readonly keyId: string
  readonly accountId: string
  readonly poolId: string | null
  readonly outcome: string
  readonly basis: "metered" | "notional" | "unknown"
  readonly tokens: number
}
export interface Terminal {
  readonly of: Attempt
  readonly settledAt: string
}
interface Receipt {
  readonly id: string
  readonly kind: "attempt" | "terminal"
  readonly day: string
  readonly source: string
  readonly payload: Record<string, unknown>
}

const cost = "0.250000"
const dayOf = (at: string) => at.slice(0, 10)
const subjects = (row: Attempt) => ({
  model: row.model,
  apiKeyId: row.keyId,
  accountId: row.accountId,
  poolId: row.poolId,
  correlationId: row.correlationId,
})
const attemptReceipt = (row: Attempt, source: string): Receipt => ({
  id: row.id,
  kind: "attempt",
  day: dayOf(row.createdAt),
  source,
  payload: {
    ...subjects(row),
    eventAt: row.createdAt,
    attempts: 1,
    requests: 0,
    errors: row.outcome === "success" ? 0 : 1,
    tokensIn: row.tokens,
    tokensOut: row.tokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMetered: row.basis === "metered" ? cost : "0",
    costNotional: row.basis === "notional" ? cost : "0",
    unpricedAttempts: row.basis === "unknown" && row.tokens > 0 ? 1 : 0,
  },
})

/** A raw row on its own: a pre-2.16 writer's. `ingested` false is one from before migration 0030. */
export async function insertRaw(sql: Sql, row: Attempt, ingested: boolean): Promise<boolean> {
  const inserted = await sql`
    insert into usage_records (id, correlation_id, created_at, model, api_key_id, account_id, pool_id,
      outcome, cost_basis, cost_estimate, tokens_in, tokens_out, ingested_at)
    values (${row.id}, ${row.correlationId}, ${row.createdAt}, ${row.model}, ${row.keyId}, ${row.accountId},
      ${row.poolId}, ${row.outcome}, ${row.basis}, ${row.basis === "unknown" ? null : cost}, ${row.tokens},
      ${row.tokens}, ${ingested ? row.createdAt : null})
    on conflict ("id") do nothing returning id`
  return inserted.length === 1
}

/** `applyUsageContributions`: only receipts the insert returned, and only these three sources. */
async function count(sql: Sql, receipts: readonly Receipt[]): Promise<void> {
  for (const [kind, table] of [
    ["attempt", "usage_attempt_daily_v2"],
    ["terminal", "usage_request_daily_v2"],
  ] as const) {
    const accepted = receipts.filter(
      (row) =>
        row.kind === kind && ["live", "legacy_unbanked", "legacy_overlap"].includes(row.source),
    )
    if (accepted.length === 0) continue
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
    const values = accepted.map((row) => ({
      ...row.payload,
      day: row.day,
      basis: row.source === "live" ? "live" : "legacy",
    }))
    await sql.unsafe(
      `insert into "${table}" (day, api_key_id, account_id, pool_id, model, basis, ${measures.map(([column]) => column).join(",")})
      select (p->>'day')::date, (p->>'apiKeyId')::uuid, (p->>'accountId')::uuid, (p->>'poolId')::uuid, p->>'model', p->>'basis',
        ${measures.map(([, field]) => `sum((p->>'${field}')::numeric)`).join(", ")}
      from (select p from jsonb_array_elements($1::text::jsonb) p) inputs
      group by 1,2,3,4,5,6
      on conflict (day, api_key_id, account_id, pool_id, model, basis) do update set
        ${measures.map(([column]) => `"${column}" = coalesce("${table}"."${column}", 0) + excluded."${column}"`).join(", ")}, updated_at = clock_timestamp()`,
      [JSON.stringify(values)],
    )
  }
}

/** `insertBatch`: rows, then one receipt each, then the counters of the receipts it got back. */
export async function admit(
  sql: Sql,
  batch: { readonly attempts: readonly Attempt[]; readonly terminals: readonly Terminal[] },
): Promise<void> {
  const receipts: Receipt[] = []
  const known = async (kind: string, id: string) =>
    (
      await sql`select "id", "source", "payload_hash" from "usage_contributions"
        where ("usage_contributions"."kind" = ${kind} and "usage_contributions"."id" in (${id}))`
    ).length > 0
  for (const row of batch.attempts) {
    if (await known("attempt", row.id)) continue
    const fresh = await insertRaw(sql, row, true)
    receipts.push(attemptReceipt(row, fresh ? "live" : "legacy_overlap"))
  }
  for (const { of, settledAt } of batch.terminals) {
    if (await known("terminal", of.correlationId)) continue
    const inserted = await sql`
      insert into "usage_request_terminals" ("correlation_id", "winner_event_id", "api_key_id", "account_id",
        "pool_id", "model", "outcome", "attribution_kind", "started_at", "settled_at", "ingested_at")
      values (${of.correlationId}, ${of.id}, ${of.keyId}, ${of.accountId}, ${of.poolId}, ${of.model}, 'success',
        'winning-attempt', ${of.createdAt}, ${settledAt}, clock_timestamp())
      on conflict ("correlation_id") do nothing returning "correlation_id"`
    if (inserted.length === 0) continue
    receipts.push({
      id: of.correlationId,
      kind: "terminal",
      day: dayOf(settledAt),
      source: "live",
      payload: { ...subjects(of), eventAt: settledAt, ...terminalMeasures },
    })
  }
  if (receipts.length === 0) return
  const cells = receipts.flatMap((row) => [
    row.id,
    row.kind,
    row.day,
    row.source,
    "hash",
    JSON.stringify(row.payload),
  ])
  const tuple = (at: number) =>
    `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5}, $${at + 6}::text::jsonb, default)`
  const stored = await sql.unsafe(
    `insert into "usage_contributions" ("id", "kind", "day", "source", "payload_hash", "payload", "ingested_at")
    values ${receipts.map((_, index) => tuple(index * 6)).join(", ")}
    on conflict ("kind","id") do nothing returning "id", "kind", "day"::text, "source", "payload_hash", "payload", "ingested_at"`,
    cells,
  )
  await count(sql, stored as unknown as Receipt[])
}
const terminalMeasures = {
  requests: 1,
  attempts: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: "0",
  costNotional: "0",
}

/**
 * `backfill`: adopts raw rows no receipt names, from its watermark or, for the daily full scan, from
 * the first row. Returns how many it chose; what it counts is what the insert returned.
 */
export async function adopt(
  sql: Sql,
  known: readonly Attempt[],
  { fullScan }: { readonly fullScan: boolean },
): Promise<number> {
  const rows = await sql<{ id: string; ingested: boolean; baseline: boolean }[]>`
    select "id", ingested_at is not null as ingested,
      exists (select 1 from usage_daily b where b.day = (created_at at time zone 'UTC')::date) as baseline
    from "usage_records", (select banked_through_at as at, banked_through_id as banked from usage_history_state where id = 'v2') w
    where not exists (select 1 from "usage_contributions" c where c.kind = 'attempt' and c.id = "usage_records"."id" and c.source <> 'legacy_pending')
      and (${fullScan} or w.at is null or (created_at, "id") > (w.at, w.banked))
    order by "usage_records"."created_at" asc, "usage_records"."id" asc`
  const inputs = rows.map(({ id, ingested, baseline }) => {
    const row = known.find((candidate) => candidate.id === id)
    if (row === undefined) throw new Error("the fixture does not know this row")
    const source = ingested ? "legacy_overlap" : baseline ? "legacy_baseline" : "legacy_unbanked"
    return { ...attemptReceipt(row, source), payloadHash: "hash" }
  })
  const stored = await sql.unsafe(
    `insert into "usage_contributions" (id,kind,day,source,payload_hash,payload)
        select (p->>'id')::uuid, p->>'kind', (p->>'day')::date, p->>'source', p->>'payloadHash', p->'payload'
        from jsonb_array_elements($1::text::jsonb) p
        on conflict (kind,id) do update set source = excluded.source where usage_contributions.source = 'legacy_pending'
        returning id,kind,day::text,source,payload_hash as "payloadHash",payload,ingested_at as "ingestedAt"`,
    [JSON.stringify(inputs)],
  )
  await count(sql, stored as unknown as Receipt[])
  return rows.length
}

/**
 * `deleteRetainedBatch`: attempts it holds a receipt for or has no day left for, and request rows by
 * age alone. Returns how many went.
 */
export async function purgeRaw(sql: Sql, before: string): Promise<number> {
  return sql.begin(async (tx) => {
    const [state] = await tx<{ day: string | null }[]>`
      select "retention_before_day"::text as day from "usage_history_state" where "usage_history_state"."id" = 'v2' for update`
    const attempts = await tx`
      delete from "usage_records" where "usage_records"."id" in (
        select "id" from "usage_records" where "usage_records"."created_at" < ${before}
          and (exists (select 1 from "usage_contributions" c where c.kind = 'attempt' and c.id = "usage_records"."id" and c.source <> 'legacy_pending')
            or (${state?.day ?? null}::date is not null and "usage_records"."created_at" < ${state?.day ?? null}::date)))`
    const terminals = await tx`
      delete from "usage_request_terminals" where "usage_request_terminals"."settled_at" < ${before}`
    return attempts.count + terminals.count
  })
}

/** `deleteRetainedHistory`: its own horizon first, then the counters and receipts below it. */
export async function purgeHistory(sql: Sql, beforeDay: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select * from "usage_history_state" where "usage_history_state"."id" = 'v2' for update`
    await tx`update "usage_history_state" set "retention_before_day" = ${beforeDay} where "usage_history_state"."id" = 'v2'`
    for (const table of ["usage_daily", "usage_attempt_daily_v2", "usage_request_daily_v2"])
      await tx`delete from ${tx(table)} where "day" < ${beforeDay}::date`
    await tx`delete from "usage_contributions" where day < ${beforeDay}::date`
  })
}

/** Moves the watermark to the newest raw row, as a sweep that found nothing left to adopt does. */
export async function bankAll(sql: Sql): Promise<void> {
  await sql`update usage_history_state set (banked_through_at, banked_through_id) =
    (select created_at, id from usage_records order by created_at desc, id desc limit 1) where id = 'v2'`
}

/**
 * `historySource`: every fact of a window. All reads of both releases sum this relation, so equal
 * facts are equal totals, breakdowns, series and exports.
 */
export function factsSql(window: { from: string; to: string }, hourly: boolean): string {
  const dayMs = 86_400_000
  const iso = (at: number) => new Date(at).toISOString().slice(0, 10)
  const [from, to] = [Date.parse(window.from), Date.parse(window.to)]
  const first = iso(Math.ceil(from / dayMs) * dayMs)
  const end = iso(Math.floor(to / dayMs) * dayMs)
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
        .join(", ")},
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
