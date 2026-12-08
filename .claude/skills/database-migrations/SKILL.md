---
description: Add and apply a Drizzle migration and check the dev database and full gate. Use for migration, drizzle, schema change, db generate, db migrate, reset database.
applies: [typescript, javascript, bun]
---

> House skill — established by the developerz.ai maintainer agent for the maintainers of this repository from this repo's own evidence, then owned by its maintainers. Correct it in place; setup never overwrites a skill that exists.

1. Confirm the dev database: `docker compose -f docker-compose.dev.yml ps --services --status running` should list postgres; if not, `bin/setup` (with `DEV_DB_PORT` from `.env` if 5433 is taken). 2. Edit the Drizzle schema in `packages/db/src/schema/`; keep one reason to change per file and never assume one Account per Provider. 3. Generate the forward-only migration with `bin/db generate` (wrapper over `bun run --cwd packages/db db:generate`); never edit an already-applied migration. 4. Check migration consistency with `bun run --cwd packages/db db:check`. 5. Apply on the dev database with `bin/db migrate` and verify with `bin/db psql` if needed. 6. `bin/check` (requires `DATABASE_URL` in `.env`; refuses otherwise). 7. Update `docs/idea/02-domain-model.md` and `docs/changelog/unreleased.md` in the same change; do not bump the version.
