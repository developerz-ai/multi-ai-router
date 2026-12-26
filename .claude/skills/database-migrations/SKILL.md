---
description: Change the database schema — edit the Drizzle schema, generate a forward-only migration, apply it to the dev database. Use for a new or altered table, column, index or enum, or when bin/db or a migration fails.
applies: [typescript, javascript, bun]
---

1. **Check the dev database answers:** `bin/doctor`. If it does not, `bin/setup` starts it.
2. **Edit `packages/db/src/schema/`.** One reason to change per file. Never assume one Account per Provider.
3. **Generate:** `bin/db generate`. Read the SQL. Never edit a migration that has been applied.
4. **Check the journal:** `bin/db check`.
5. **Apply:** `bin/db migrate`, and look with `bin/db psql`. The same migrations run at boot, so they must be idempotent.
6. **Update `docs/idea/02-domain-model.md` and `docs/changelog/unreleased.md`** in the same change. Never the version.
7. **Run `bin/check`.**

Only one person or agent at a time generates a migration: two interleaved ones cannot be untangled.
`bin/db reset` destroys the dev data.
