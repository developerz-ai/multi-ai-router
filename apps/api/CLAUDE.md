# developerz-ai/multi-ai-router — apps/api

> Workspace brain — established by the developerz.ai maintainer agent for the maintainers of this repository from this workspace, then owned by
> its maintainers. Correct it in place; setup never overwrites a brain that exists.

Hono API and server-side services for the router; depends on @multi-ai-router/core and @multi-ai-router/db, consumed by no other workspace.

The gate is the repo root’s: `bin/check` (see the root `CLAUDE.md`).

## Structure

src/main.ts (boots env, migrations, listener) vs src/app.ts (side-effect-free factory); src/routes/, src/middleware/, src/services/<domain>/, src/providers/ (drivers + claude-sdk/ + claude-fast/), src/scheduler/, src/composition/, src/config/ (Zod env), src/errors/. Tests: test/unit (pure), test/integration (HTTP + mocked upstreams), test/support (DB gate, fixtures), smoke/, bench/, advisory/. tsconfig.tests.json typechecks all of these.

## Conventions

bun --watch apps/api/src/main.ts is dev; migrations run at boot and are idempotent. Thin routes parse-validate-call-render; services own logic; Zod at every boundary; custom RouterError subclasses. Test support enforces DATABASE_URL from inside the process. Never hit a real provider or real claude CLI in tests. bin/test <pattern> for one file; bin/check for the whole gate.
