# @multi-ai-router/db

Drizzle schema, migrations, the Postgres connection factory, and the repositories that own every
query in the router.

## What it owns

| Owns | Does not own |
|---|---|
| The Drizzle schema — tables, enums, indexes, row types | Business logic. Selection, quota math, and cost estimation are pure functions elsewhere |
| Migrations: generation, and applying them at boot | HTTP. Nothing here knows about requests, headers, or status codes |
| The connection factory and pool settings | Routing decisions — this package never chooses an account — and encryption: ciphertext arrives and leaves as ciphertext |
| Repositories — the only place SQL is written | |

**Repositories own SQL; services never inline a query** (CLAUDE.md, Conventions). A service calls a
repository method; if it needs a new query, the method is added here. `src/repositories/` is the
only place `select`, `insert`, `update`, or `delete` may appear.

Nothing in this package belongs on the request-critical path. Key verification, account selection,
and health are served from warm in-memory caches; usage rows are enqueued and batch-written off-path.

## Layout

```
src/
  index.ts            explicit public API barrel
  client.ts           createDatabase() — postgres.js pool + Drizzle instance, server-side timeouts
  migrate.ts          runMigrations() + a runnable entry point
  advisory-lock.ts    advisoryLockKey() — FNV-1a name → lock key
  scheduler-lock.ts / credential-refresh-lock.ts
                      dedicated session advisory-lock pools, built on
  session-advisory-lock.ts (+ -types, -lease, -query)
  pool-metrics.ts     router_db_pool_connections sampling
  schema/
    index.ts          re-exports every table
    enums.ts          pgEnums, built from @multi-ai-router/core's Zod .options
    <domain>.ts       one file per table family (see Schema below)
  repositories/       one module per aggregate or concern; all SQL lives here —
                      accounts (+ lifecycle, recovery, authorization, quota windows,
                      exhausted watches), api keys (+ tombstones), pools, sessions,
                      admin sessions/credentials, audit, model catalog, oauth state,
                      price overrides, scheduled tasks, usage (admission, history,
                      raw reads, recent feed, reports, export)
migrations/           generated SQL, committed, applied at boot
test/unit/            schema-shape assertions, no database
test/integration/     needs a live Postgres, skips cleanly without one
```

## Schema

| Table | Purpose |
|---|---|
| `accounts` | One credential to one provider. Many per provider is the normal case |
| `quota_windows` | One row per account per window: utilization, reset, and how trustworthy each is |
| `pools` | A named set of accounts with a routing policy, plus an optional overflow account — which must be one of the pool's own members |
| `pool_members` | Account ↔ pool membership, carrying that membership's weight and priority |
| `api_keys` | Router-issued `mar_live_…` keys — encrypted, retrievable, never hashed |
| `api_key_pools` / `api_key_accounts` | A key's scope targets |
| `sessions` | Conversation identity, and on the SDK path the authoritative account binding |
| `usage_records` | One row per upstream **attempt**, joined by `correlation_id` |
| `usage_attempt_daily_v2` / `usage_request_daily_v2` | Totals per UTC day × key × account × pool × model, added to by the statement that stores the raw row. Basis `legacy` is a day counted before 2.16 |
| `usage_request_terminals` | One row per client request's terminal outcome |
| `usage_history_state` | One row: the first day whose raw rows are all still stored, and the first day unpriced attempts were measured |
| `usage_reports` | Weekly usage reports, one per UTC week |
| `audit_events` | Append-only admin-plane mutations. Never credential material |
| `scheduled_task_runs` | One row per periodic-task run — how anyone knows a sweep happened |
| `api_key_tombstones` | What a purged or deleted key leaves behind: id, name, display prefix, owner, owner kind, tool, purge time. Never the value. Read only by the usage label loader; swept on `RETENTION_USAGE_DAILY_DAYS` + 1 day |
| `oauth_states` | One-shot OAuth `state` + PKCE verifier, short TTL; `initiated_by` names who started an account connect |
| `account_recoveries` / `account_operator_checks` | Recovery generations and probe permits per account; the operator "Re-check now" claim |
| `account_exhausted_watches` | Rule 7's persisted re-test ladder for `exhausted` accounts (`0044`) |
| `admin_sessions` / `admin_credentials` | Durable admin console sessions (hashed id) and the local admin credential |
| `model_catalog` / `model_catalog_attempts` | Per-account model listing, and the refresh sweep's failed-attempt bookkeeping |
| `price_overrides` | Operator price overrides, global or per account |

Modeling decisions worth knowing:

| Decision | Why |
|---|---|
| Scope targets are join tables, not a JSONB array | Scope is enforced as an intersection on every request. A join keeps that a query, and a deleted pool cannot leave a dangling id behind |
| `usage_records.api_key_id` / `account_id` are nullable and carry **no foreign key** (dropped in `0030`) | A purged key or deleted account must not erase or null its historical rows; the id stays on every usage row and `api_key_tombstones` keeps a purged key's name. An attempt that failed before selection has no account at all |
| The daily usage tables carry **no** foreign keys | Raw rows expire on the retention window; the totals do not. A lifetime total has to outlive the key that earned it |
| `cost_metered` and `cost_notional` are separate columns | A subscription is a flat fee, so its per-request cost is an attribution, not a charge. The docs forbid summing the two |
| `sessions.account_id` is `ON DELETE SET NULL` | A binding is *invalidated*, never migrated: another account cannot resume an SDK session id. The FK is the backstop; the service clears `sdk_session_id` and lineage with it |
| `pools.overflow_account_id` is `ON DELETE SET NULL`, while `pool_members` **cascades** | Deleting the overflow account must drop the pool's fallback, never the pool and every key bound to it. A `pool_members` row is the opposite case — it has no meaning without both ends |
| "the overflow is one of the pool's members" is enforced in `services/pools` and `services/routing/scope.ts`, not by a constraint | Candidates are `pool_members ∩ key_scope` and nothing widens that, so the rule is real — but a composite FK cannot express it: `replaceMembers` empties the membership mid transaction, and a dropped membership needs `set null` on one column of a two-column reference. Migration `0010` backfills the rows written before the rule |
| Closed sets are `pgEnum`; open labels are `text` typed against core | An unknown `account_status` is a bug worth a migration to change. A new quota window kind or `RouterError` code is a core-only change |

Enum values are built from `@multi-ai-router/core`'s Zod `.options`, so the Postgres type and the
validated domain type cannot drift.

## Migrations

`bin/db` is the interface — it points at the dev database from `docker-compose.dev.yml`, so nothing
here needs a `DATABASE_URL` exported by hand.

| Step | Command / entry |
|---|---|
| Generate SQL after a schema change | `bin/db generate` (drizzle-kit; reads `src/schema` only, needs no database) |
| Apply to the dev database | `bin/db migrate` |
| Destroy and re-migrate the dev database | `bin/db reset` |
| Interactive shell | `bin/db psql` |
| Verify the generated set | `bin/db check` |
| Apply in production | `runMigrations({ url })`, called at boot before the listener opens |

Generated SQL is committed. drizzle-kit never runs in the container.

`runMigrations()` pins one connection and takes a session-scoped `pg_advisory_lock`, so two
replicas starting against the same database converge instead of racing the same DDL (a replica that
has to wait says so first). Re-running is a no-op: drizzle's journal skips already-applied files —
that, not the SQL, is the idempotency. From `0044` on every statement is additionally guarded
(`IF NOT EXISTS`, `DROP … IF EXISTS` before `ADD CONSTRAINT`). Historical replay tests use the schema
boundary where the objects a migration needs still exist, not the latest schema after those objects
have been retired. `test/unit/migration-guards.test.ts` checks statement guards and requires a
previous-release compatibility comment for destructive SQL; it does not prove runtime compatibility.

Migration `0074`, the successor to released 2.104.0, removes the obsolete usage accounting tables,
compatibility triggers and functions, and unused columns. Retained usage stays in raw rows and v2 daily
counters, with `raw_before_day` unchanged. **2.104.0 is the supported rollback floor. Do not start
2.103.0 against the successor schema.** Its writes require the retired objects. Before this upgrade,
fully upgrade every replica to 2.104.0, or stop every 2.103.0 replica, including those still draining:
their usage writes require the removed `usage_contributions` table. See the
[usage upgrade explanation](../../docs/idea/08-observability.md#usage-upgrades-and-rollback).

drizzle applies **all pending files in one transaction**, so every lock a migration takes is held
until the whole upgrade commits. Order DDL so `CREATE INDEX` (SHARE) comes before `DROP INDEX` /
`ADD CONSTRAINT` (ACCESS EXCLUSIVE). After the advisory lock is held, `lock_timeout` (10 s, or
`lockTimeoutMs`) bounds each DDL's lock wait: a DDL stuck behind a long read fails the boot with
`MigrationLockTimeoutError` instead of queueing every later query on the table. No
`statement_timeout` applies to the migration connection.

A migration whose precondition the data breaks raises SQLSTATE `MR001` with a message naming the
fix (e.g. duplicate key names before `0045`'s unique index); `runMigrations` surfaces it as
`MigrationPreconditionError` and nothing is applied.

A failure **fails the boot, loudly** — the entry point writes one structured line naming the
migrations folder and the error, then exits non-zero. A router answering requests against a schema
it does not understand is worse than one that is down.

## Connecting

```ts
import { createDatabase } from "@multi-ai-router/db"

const { db, sql, close } = createDatabase({ url: env.DATABASE_URL, maxConnections: 10 })
```

Every pooled session carries server-side bounds as startup parameters: `statementTimeoutMs`
(default 60 000), `lockTimeoutMs` (30 000) and `idleInTransactionTimeoutMs` (60 000), each `0` to
disable — `DATABASE_POOL_DEFAULTS`, wired from `DB_STATEMENT_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS` and
`DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`. Nothing else cancels a statement whose caller has gone.

A factory, not a singleton, and this module has **no side effects at import time**: a module-level
connection would dial a database on import — including in unit tests that never touch one — and
leave nobody responsible for draining it. The server, the migration runner, and each test own a
handle and close it. `sql` is exposed for advisory locks and the migrator; everything else goes
through `db` and a repository.

Failures here throw plain `Error`s rather than `RouterError`s: every subclass in core is a request
outcome with a fixed HTTP status, and a missing `DATABASE_URL` has no client to answer.

## Testing

`bin/test packages/db` — the unit suites need no database.

| Suite | Asserts |
|---|---|
| `test/unit/enums.test.ts` | Shared enums equal core's `.options` in order; `account_status` is exactly the five documented states including `exhausted`; the routing policies; open-vs-closed set split |
| `test/unit/schema-shape.test.ts` | Every table exposes exactly its documented columns; uuid PKs with database-side defaults; every timestamp carries a time zone; `sessions` has both `account_id` and `sdk_session_id`; `usage_records` has `correlation_id`, cache tokens, and router overhead |
| `test/unit/indexes.test.ts` | The indexes the access patterns need, by column — key display-prefix lookup, per-account usage, session lookup, the grain of the day totals — and the absence of the ones nothing reads (no key/session-led usage index; the six dropped in `0044`) |
| `test/unit/stored-content.test.ts` | Every column that can hold text is listed under what it holds. A new one fails until it is reviewed: the router stores no request content |
| `test/unit/migration-guards.test.ts` | Statement guards from `0044` on, previous-release comments for destructive SQL, and `0044` building indexes before it takes ACCESS EXCLUSIVE locks. Not behavioral compatibility proof |
| `test/integration/migrations.test.ts` | Migrations apply, are idempotent when run twice, and produce every expected table. Skips cleanly when `DATABASE_URL` is unset or no SQL has been generated |
| `test/integration/migration-0044.test.ts` / `migration-0073.test.ts` | Historical replay and data-preservation assertions at their own schema boundaries, before later migrations retire objects they use |
| `test/integration/` successor usage upgrade regression | Upgrade from `0072` through `0073` and `0074` preserves retained totals and the raw horizon, removes obsolete objects, and permits replay of `0074`. Unchanged 2.104.0 repository operations cover admission, duplicate admission, reads and both retentions on the predecessor and successor schemas |

## See also

- [`docs/idea/02-domain-model.md`](../../docs/idea/02-domain-model.md) — the entity field tables this
  schema implements
- [`docs/idea/09-deployment.md`](../../docs/idea/09-deployment.md) — boot-time migrations, retention
  windows, and the operator's environment
