import { describe, expect, test } from "bun:test"
import type { Database, DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { createApiKeyRepository } from "../../src/repositories/api-key-repository"
import { createAuditRepository } from "../../src/repositories/audit-repository"
import { createModelCatalogRepository } from "../../src/repositories/model-catalog-repository"
import { createOauthStateRepository } from "../../src/repositories/oauth-state-repository"
import { createPriceOverrideRepository } from "../../src/repositories/price-override-repository"
import { createScheduledTaskRepository } from "../../src/repositories/scheduled-task-repository"
import { createSessionRepository } from "../../src/repositories/session-repository"
import { createUsageHistoryRepository } from "../../src/repositories/usage-history-repository"
import { createUsageRecordRepository } from "../../src/repositories/usage-repository"
import { usageHistoryFixture } from "./usage-history-fixture"

/**
 * Needs a real PostgreSQL 18. CI always sets `DATABASE_URL` and `bin/check`
 * refuses to run without one, so this can only skip on a deliberately
 * database-less `bin/test` — which names the gap on its way out. It never talks
 * to a provider, only to the database.
 *
 * The skip turns on `DATABASE_URL` and nothing else. An earlier version also
 * required `migrations/meta/_journal.json` to exist, which made a checkout that
 * had lost its generated SQL skip the very tests that would have caught it.
 * That file is committed: if it goes missing, `runMigrations` throws and this
 * run goes red, which is the point.
 */
const url = process.env.DATABASE_URL ?? ""
const fixture = usageHistoryFixture()
const runnable = url !== ""

let handle: DatabaseHandle | undefined
let db: Database

const accountIds: string[] = []
const apiKeyIds: string[] = []
const poolIds: string[] = []
const scheduledTaskRunIds: string[] = []

const EXPECTED_TABLES = [
  "accounts",
  "quota_windows",
  "pools",
  "pool_members",
  "api_keys",
  "api_key_pools",
  "api_key_accounts",
  "sessions",
  "usage_records",
  "usage_daily",
  "audit_events",
  "scheduled_task_runs",
  "oauth_states",
  "price_overrides",
  "model_catalog_attempts",
] as const

describe.skipIf(!runnable)("migrations against a live database", () => {
  test("apply cleanly and are idempotent when run twice", async () => {
    await runMigrations({ url: fixture.url(), migrationsFolder: defaultMigrationsFolder() })
    // A restart, a crash mid-upgrade, or two replicas racing must converge.
    await runMigrations({ url: fixture.url(), migrationsFolder: defaultMigrationsFolder() })

    handle = fixture.get()
    const rows = await handle.sql<{ table_name: string }[]>`
      select table_name from information_schema.tables where table_schema = 'public'
    `
    const tables = rows.map((row) => row.table_name)

    for (const expected of EXPECTED_TABLES) {
      expect(tables).toContain(expected)
    }
  })

  test("session round-trips through insert, lookup, and account clearing", async () => {
    db = (handle as DatabaseHandle).db
    const accountRepository = createAccountRepository(db)
    const apiKeyRepository = createApiKeyRepository(db)
    const sessionRepository = createSessionRepository(db)

    const account = await accountRepository.create({
      label: "test-migrations-acct",
      provider: "zai",
    })
    accountIds.push(account.id)
    const apiKey = await apiKeyRepository.create({
      name: "test-migrations-key",
      value: "envelope",
      prefix: "mar_live_zzzz",
    })
    apiKeyIds.push(apiKey.id)

    const lastUsedAt = new Date("2026-07-24T12:00:00.000Z")
    const created = await sessionRepository.upsert({
      apiKeyId: apiKey.id,
      key: "test-migrations-session",
      accountId: account.id,
      sdkSessionId: "sdk-session-1",
      lastUsedAt,
    })
    expect(created.accountId).toBe(account.id)

    const found = await sessionRepository.findByKey(apiKey.id, "test-migrations-session")
    expect(found?.sdkSessionId).toBe("sdk-session-1")

    const cleared = await sessionRepository.clearAccount(account.id)
    expect(cleared).toBe(1)
    const afterClear = await sessionRepository.findByKey(apiKey.id, "test-migrations-session")
    expect(afterClear?.accountId).toBeNull()
    expect(afterClear?.sdkSessionId).toBeNull()
  })

  test("oauth state round-trips through create and a one-shot consume", async () => {
    db = (handle as DatabaseHandle).db
    const repository = createOauthStateRepository(db)
    const now = new Date("2026-07-24T12:00:00.000Z")
    const expiresAt = new Date("2026-07-24T12:10:00.000Z")

    const created = await repository.create({
      state: "test-migrations-state",
      codeVerifier: "envelope",
      provider: "openai-oauth",
      expiresAt,
    })
    expect(created.consumedAt).toBeNull()

    const consumed = await repository.consume("test-migrations-state", now)
    expect(consumed?.id).toBe(created.id)

    // A second presentation of the same state must be rejected, not re-consumed.
    const replayed = await repository.consume("test-migrations-state", now)
    expect(replayed).toBeUndefined()
  })

  test("scheduled task run round-trips through begin and finish", async () => {
    db = (handle as DatabaseHandle).db
    const repository = createScheduledTaskRepository(db)
    // The isolated database starts with no other scheduler owners.

    const startedAt = new Date("2026-07-24T12:00:00.000Z")
    const finishedAt = new Date("2026-07-24T12:05:00.000Z")

    const id = await repository.begin("quota_floor_refresh", startedAt)
    scheduledTaskRunIds.push(id)

    const finished = await repository.finish(
      id,
      { outcome: "success", itemsProcessed: 3 },
      finishedAt,
    )
    expect(finished?.outcome).toBe("success")
    expect(finished?.itemsProcessed).toBe(3)

    const last = await repository.lastRun("quota_floor_refresh")
    expect(last?.id).toBe(id)
  })

  test("price overrides round-trip through replaceAll and list", async () => {
    db = (handle as DatabaseHandle).db
    const repository = createPriceOverrideRepository(db)
    const now = new Date("2026-07-24T12:00:00.000Z")

    const replaced = await repository.replaceAll(
      [
        {
          provider: "zai",
          model: "test-migrations-glm",
          inputPerMtok: 0.6,
          outputPerMtok: 2.2,
          cacheReadPerMtok: 0.11,
          cacheWritePerMtok: 0.75,
        },
        {
          provider: "anthropic-api",
          model: "test-migrations-sonnet",
          inputPerMtok: 3,
          outputPerMtok: 15,
          cacheReadPerMtok: 0.3,
          cacheWritePerMtok: 3.75,
        },
      ],
      now,
    )

    // Provider then model, and provider sorts in the enum's declared order — `anthropic-api`
    // is declared before `zai`, so the insert order is not the read order.
    expect(replaced.map((row) => row.model)).toEqual([
      "test-migrations-sonnet",
      "test-migrations-glm",
    ])
    // Numbers, not numeric strings: no caller should have to parse a price back out of the row.
    expect(replaced[0]?.inputPerMtok).toBe(3)
    expect(replaced[0]?.cacheWritePerMtok).toBe(3.75)
    expect(replaced[1]?.inputPerMtok).toBe(0.6)
    expect(replaced[0]?.createdAt.toISOString()).toBe(now.toISOString())

    const listed = await repository.list()
    expect(listed.map((row) => row.model)).toEqual(replaced.map((row) => row.model))
  })

  test("a duplicated model rolls the whole replace back", async () => {
    db = (handle as DatabaseHandle).db
    const repository = createPriceOverrideRepository(db)
    const duplicate = {
      provider: "openrouter",
      model: "test-migrations-dupe",
      inputPerMtok: 1,
      outputPerMtok: 1,
      cacheReadPerMtok: 1,
      cacheWritePerMtok: 1,
    } as const

    await expect(
      repository.replaceAll([duplicate, duplicate], new Date("2026-07-24T12:00:00.000Z")),
    ).rejects.toThrow()

    // The transaction is the point: a rejected edit leaves the previous table intact rather than
    // half of it, and a half-applied price table prices reports against rates nobody chose.
    const listed = await repository.list()
    expect(listed.map((row) => row.model)).toEqual([
      "test-migrations-sonnet",
      "test-migrations-glm",
    ])
  })

  test("an empty replace clears the table", async () => {
    db = (handle as DatabaseHandle).db
    const repository = createPriceOverrideRepository(db)

    expect(await repository.replaceAll([], new Date("2026-07-24T12:00:00.000Z"))).toEqual([])
    expect(await repository.list()).toEqual([])
  })

  /**
   * 0010 backfills the rule "the overflow account is one of the pool's members". Rows written
   * before it could name any account at all, which let a key scoped to that pool reach an account
   * the pool does not hold — so routing now ignores such a reference, and this migration is what
   * keeps an existing deployment's paid fallback working instead of quietly going inert.
   *
   * The shipped SQL is executed here rather than restated: a test that re-types the statement
   * proves only that the test is self-consistent. It is already applied by the run above, so a
   * fresh unbacked row exercises exactly the re-run path the file promises is a no-op.
   */
  test("0010 makes a pre-rule overflow a member, and running it again changes nothing", async () => {
    db = (handle as DatabaseHandle).db
    const live = handle as DatabaseHandle
    const backfill = await Bun.file(
      new URL("../../migrations/0010_overflow_is_a_member.sql", import.meta.url),
    ).text()

    const accountRepository = createAccountRepository(db)
    const member = await accountRepository.create({ label: "test-0010-member", provider: "zai" })
    const outsider = await accountRepository.create({ label: "test-0010-corp", provider: "zai" })
    accountIds.push(member.id, outsider.id)

    const [pool] = await live.sql<{ id: string }[]>`
      insert into pools (name, overflow_account_id)
      values ('test-0010-pool', ${outsider.id}::uuid)
      returning id
    `
    const poolId = (pool as { id: string }).id
    poolIds.push(poolId)
    await live.sql`insert into pool_members (pool_id, account_id) values (${poolId}::uuid, ${member.id}::uuid)`

    const memberIds = async (): Promise<string[]> => {
      const rows = await live.sql<{ account_id: string }[]>`
        select account_id from pool_members where pool_id = ${poolId}::uuid order by account_id
      `
      return rows.map((row) => row.account_id).sort()
    }

    expect(await memberIds()).toEqual([member.id].sort())

    await live.sql.unsafe(backfill)
    expect(await memberIds()).toEqual([member.id, outsider.id].sort())

    // Idempotent: a second replica, a restart mid-upgrade, or a re-run must converge.
    await live.sql.unsafe(backfill)
    expect(await memberIds()).toEqual([member.id, outsider.id].sort())
  })

  /**
   * 0039 adds the per-account catalog-refresh attempt bookkeeping — the timestamp the hourly
   * sweep rotates on, moved out of a per-replica map so rotation survives a restart and is
   * shared across replicas. The migration is additive-only, and the rollback it promises (pin
   * the previous image tag; old binaries ignore the extra table) must leave every `model_catalog`
   * row — and every recorded attempt — exactly where it was.
   *
   * The shipped SQL is executed here rather than restated, twice, over seeded catalog and attempt
   * rows: the guards (`CREATE TABLE IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`) exist so a
   * database that already carries the table converges instead of failing, and this is the re-run
   * path they promise is a no-op.
   */
  test("0039 seeds cleanly beside catalog rows, and running it again discards nothing", async () => {
    db = (handle as DatabaseHandle).db
    const live = handle as DatabaseHandle
    const migration = await Bun.file(
      new URL("../../migrations/0039_catalog_refresh_attempts.sql", import.meta.url),
    ).text()

    const accountRepository = createAccountRepository(db)
    const catalog = createModelCatalogRepository(db)
    const account = await accountRepository.create({ label: "test-0039-acct", provider: "zai" })
    accountIds.push(account.id)

    const attemptedAt = new Date("2026-07-24T12:00:00.000Z")
    await catalog.replaceForAccount(
      account.id,
      [
        {
          modelId: "test-0039-model",
          contextTokens: 204_800,
          maxOutputTokens: 131_072,
          contextSource: "shipped",
          listingSource: "upstream",
          resolvedModel: null,
        },
      ],
      attemptedAt,
    )
    await catalog.recordAttempt(account.id, attemptedAt)

    const seeded = async () => {
      const catalogRows = await live.sql<Record<string, unknown>[]>`
        select account_id, model_id, refreshed_at from model_catalog
        where account_id = ${account.id}::uuid
      `
      const attempts = await live.sql<Record<string, unknown>[]>`
        select account_id, last_attempted_at from model_catalog_attempts
        where account_id = ${account.id}::uuid
      `
      return { catalogRows, attempts }
    }
    const before = await seeded()

    await live.sql.unsafe(migration)
    expect(await seeded()).toEqual(before)

    // Idempotent: a second replica, a restart mid-upgrade, or a re-run must converge.
    await live.sql.unsafe(migration)
    expect(await seeded()).toEqual(before)
  })

  test("usage history round-trips immutable attempts and logical terminals", async () => {
    db = (handle as DatabaseHandle).db
    const account = await createAccountRepository(db).create({
      label: "test-migrations-usage-acct",
      provider: "zai",
    })
    accountIds.push(account.id)
    const key = await createApiKeyRepository(db).create({
      name: "test-migrations-usage-key",
      value: crypto.randomUUID(),
      prefix: "fixture",
    })
    apiKeyIds.push(key.id)
    const createdAt = new Date("2026-07-24T12:00:00Z")
    const row = {
      id: crypto.randomUUID(),
      correlationId: crypto.randomUUID(),
      apiKeyId: key.id,
      accountId: account.id,
      model: "test-migrations-model",
      outcome: "success" as const,
      createdAt,
      tokensIn: 11,
      cacheReadTokens: 33,
      costBasis: "metered" as const,
      costEstimate: "1.5",
    }
    const terminal = {
      correlationId: row.correlationId,
      winnerEventId: row.id,
      apiKeyId: key.id,
      accountId: account.id,
      model: row.model,
      outcome: "success" as const,
      responseStatus: 200,
      startedAt: createdAt,
      settledAt: createdAt,
      attributionKind: "winning-attempt" as const,
    }
    const usage = createUsageRecordRepository(db)
    await usage.insertBatch({ attempts: [row], terminals: [terminal] })
    const history = createUsageHistoryRepository(db)
    expect(await history.rollupDay(createdAt)).toBeGreaterThan(0)
    const window = { from: new Date("2026-07-24"), to: new Date("2026-07-25") }
    const breakdown = await history.breakdown(window, "accountId", undefined, {})
    expect(breakdown.find((item) => item.id === account.id)).toMatchObject({
      requests: 1,
      attempts: 1,
      errors: 0,
      tokensIn: 11,
      cacheReadTokens: 33,
    })
    const before = await history.totals(window, {})
    expect(await usage.insertBatch({ attempts: [row], terminals: [terminal] })).toEqual({
      insertedAttempts: 0,
      insertedTerminals: 0,
    })
    await history.rollupDay(createdAt)
    expect(await history.totals(window, {})).toEqual(before)
  })

  test("0048 makes usage counts nullable with no default and adds reasoning_tokens", async () => {
    const columns = await (handle as DatabaseHandle).sql<
      {
        column_name: string
        is_nullable: string
        column_default: string | null
        data_type: string
      }[]
    >`
      select column_name, is_nullable, column_default, data_type from information_schema.columns
      where table_schema = 'public' and table_name = 'usage_records'
        and column_name in ('tokens_in', 'tokens_out', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens')
      order by column_name
    `
    expect([...columns]).toEqual(
      [
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
        "tokens_in",
        "tokens_out",
      ].map((name) => ({
        column_name: name,
        is_nullable: "YES",
        column_default: null,
        data_type: "integer",
      })),
    )

    // A row whose usage was never read rolls up beside a measured one without poisoning the sum.
    db = (handle as DatabaseHandle).db
    const account = await createAccountRepository(db).create({
      label: "test-migrations-null-usage-acct",
      provider: "openai-oauth",
    })
    accountIds.push(account.id)
    const key = await createApiKeyRepository(db).create({
      name: "test-migrations-null-usage-key",
      value: crypto.randomUUID(),
      prefix: "fixture",
    })
    apiKeyIds.push(key.id)
    const createdAt = new Date("2026-07-26T12:00:00Z")
    const attempt = (counts: {
      tokensIn: number | null
      tokensOut: number | null
      reasoningTokens: number | null
    }) => ({
      id: crypto.randomUUID(),
      correlationId: crypto.randomUUID(),
      apiKeyId: key.id,
      accountId: account.id,
      model: "test-migrations-null-model",
      outcome: "success" as const,
      createdAt,
      ...counts,
      cacheReadTokens: counts.tokensIn === null ? null : 0,
      cacheWriteTokens: counts.tokensIn === null ? null : 0,
    })
    const measured = attempt({ tokensIn: 7, tokensOut: 50, reasoningTokens: 42 })
    const unread = attempt({ tokensIn: null, tokensOut: null, reasoningTokens: null })
    const terminal = (row: typeof measured) => ({
      correlationId: row.correlationId,
      winnerEventId: row.id,
      apiKeyId: key.id,
      accountId: account.id,
      model: row.model,
      outcome: "success" as const,
      responseStatus: 200,
      startedAt: createdAt,
      settledAt: createdAt,
      attributionKind: "winning-attempt" as const,
    })
    await createUsageRecordRepository(db).insertBatch({
      attempts: [measured, unread],
      terminals: [terminal(measured), terminal(unread)],
    })
    const stored = await (handle as DatabaseHandle).sql<
      { id: string; tokens_in: number | null; reasoning_tokens: number | null }[]
    >`select id, tokens_in, reasoning_tokens from usage_records where id in (${measured.id}, ${unread.id})`
    expect(new Map(stored.map((row) => [row.id, row]))).toEqual(
      new Map([
        [measured.id, { id: measured.id, tokens_in: 7, reasoning_tokens: 42 }],
        [unread.id, { id: unread.id, tokens_in: null, reasoning_tokens: null }],
      ]),
    )
    const history = createUsageHistoryRepository(db)
    await history.rollupDay(createdAt)
    const breakdown = await history.breakdown(
      { from: new Date("2026-07-26"), to: new Date("2026-07-27") },
      "accountId",
      undefined,
      {},
    )
    expect(breakdown.find((item) => item.id === account.id)).toMatchObject({
      attempts: 2,
      tokensIn: 7,
      tokensOut: 50,
    })
  })

  test("0049 adds the nullable caller columns and the actor index to audit_events", async () => {
    const sql = (handle as DatabaseHandle).sql
    const columns = await sql<{ column_name: string; is_nullable: string; data_type: string }[]>`
      select column_name, is_nullable, data_type from information_schema.columns
      where table_schema = 'public' and table_name = 'audit_events'
        and column_name in ('actor', 'actor_kind', 'actor_says', 'client_ip', 'user_agent', 'request_id')
      order by column_name
    `
    expect([...columns]).toEqual(
      ["actor", "actor_kind", "actor_says", "client_ip", "request_id", "user_agent"].map(
        (name) => ({ column_name: name, is_nullable: "YES", data_type: "text" }),
      ),
    )
    const indexes = await sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'audit_events_actor_created_idx'
    `
    expect(indexes[0]?.indexdef).toContain("(actor, created_at)")

    // A row written the way an older image writes it — no caller at all — still inserts.
    const audit = createAuditRepository((handle as DatabaseHandle).db)
    const row = await audit.append({ kind: "test-migrations.0049", subjectId: "0049" })
    try {
      expect(row).toMatchObject({ actor: null, actorKind: null, clientIp: null, requestId: null })
    } finally {
      await sql`delete from audit_events where id = ${row.id}`
    }
  })

  test("0050 adds a nullable initiated_by jsonb to oauth_states that round-trips the starter", async () => {
    const sql = (handle as DatabaseHandle).sql
    const columns = await sql<{ is_nullable: string; data_type: string }[]>`
      select is_nullable, data_type from information_schema.columns
      where table_schema = 'public' and table_name = 'oauth_states' and column_name = 'initiated_by'
    `
    expect([...columns]).toEqual([{ is_nullable: "YES", data_type: "jsonb" }])

    db = (handle as DatabaseHandle).db
    const states = createOauthStateRepository(db)
    const now = new Date("2026-11-19T12:00:00.000Z")
    const expiresAt = new Date("2026-11-19T12:10:00.000Z")

    // A row minted the way an older image mints it names no starter.
    await states.create({
      state: "test-migrations-0050-old",
      codeVerifier: "envelope",
      provider: "openai-oauth",
      expiresAt,
    })
    expect((await states.consume("test-migrations-0050-old", now))?.initiatedBy).toBeNull()

    const account = await createAccountRepository(db).create({
      label: "test-migrations-0050",
      provider: "openai-oauth",
    })
    accountIds.push(account.id)
    const initiatedBy = {
      actor: "a@example.test",
      actorKind: "session" as const,
      says: "x",
      clientIp: "203.0.113.7",
      userAgent: "console/1.0",
      requestId: "req-1",
    }
    await createAccountRepository(db).beginAccountAuthorization({
      id: account.id,
      expectedProvider: "openai-oauth",
      attempt: {
        id: crypto.randomUUID(),
        state: "test-migrations-0050-new",
        codeVerifier: "envelope",
        redirectUri: "http://localhost:1455/auth/callback",
        expiresAt,
        initiatedBy,
      },
      now,
    })
    expect((await states.consume("test-migrations-0050-new", now))?.initiatedBy).toEqual(
      initiatedBy,
    )
  })
})
