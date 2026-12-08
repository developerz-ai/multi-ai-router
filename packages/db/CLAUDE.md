# developerz-ai/multi-ai-router — packages/db

> Workspace brain — established by the developerz.ai maintainer agent for the maintainers of this repository from this workspace, then owned by
> its maintainers. Correct it in place; setup never overwrites a brain that exists.

Drizzle schema, repositories, migrations and advisory-lock primitives; depended on by apps/api.

The gate is the repo root’s: `bin/check` (see the root `CLAUDE.md`).

## Structure

src/schema/ is the schema authority; src/repositories/ owns all SQL; src/client.ts, src/migrate.ts, src/advisory-lock.ts, src/scheduler-lock.ts, src/credential-refresh-lock.ts, src/session-advisory-*.ts. migrations/ is forward-only (the folder is the count, never restate it). tsconfig.tests.json covers db tests.

## Conventions

Migrations run at boot and via `bun run --cwd packages/db migrate`; idempotent, fail loudly. Repositories own SQL, services never write inline queries. Advisory locks: one per scheduled task, one per credential refresh generation, one per SDK session claim, distinct namespaces. Never hard-code retention windows or intervals. Run bin/db psql / migrate / reset for dev database work.
