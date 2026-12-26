---
name: postgres-migrations
description: packages/db and the scheduler — Drizzle schema, forward-only migrations, repositories, advisory locks, retention and scheduled sweeps. Use for a schema or query change, a new migration, or a background task that is wedged, late or runs twice.
---

**First read [`docs/agent-reference/specialist.md`](../../docs/agent-reference/specialist.md)**: how you work, the shared checkout, and your report.

- **`packages/db/src/schema/` is the authority** over `docs/idea/02-domain-model.md`. Never assume one Account per Provider.
- **Migrations are forward-only and idempotent,** in `packages/db/migrations/`; they also run at boot. Never edit an applied one. The steps are in the `database-migrations` skill.
- **Repositories own SQL.** A service never writes a query inline.
- **Background work is in process:** jittered timers, `pg_try_advisory_lock` per task and a `ScheduledTaskRun` row. Never a broker or a worker container.
- **Every retention window, TTL and interval is config,** not a constant.
- **Every blocking state has a named exit and a cap.**
- Test against the dev Postgres from `bin/setup`.
