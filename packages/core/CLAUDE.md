# developerz-ai/multi-ai-router — packages/core

> Workspace brain — established by the developerz.ai maintainer agent for the maintainers of this repository from this workspace, then owned by
> its maintainers. Correct it in place; setup never overwrites a brain that exists.

Shared Zod config, domain primitives, errors, IDs, version and wall clock; leaf workspace depended on by api, db and web.

The gate is the repo root’s: `bin/check` (see the root `CLAUDE.md`).

## Structure

src/index.ts is the export surface (types and default both resolve to source); src/domain/, src/errors-base.ts, src/errors-client.ts, src/errors-lease.ts, src/errors.ts, src/describe-error.ts, src/ids.ts, src/iso-datetime.ts, src/reset-deadline.ts, src/scrub-credentials.ts, src/version.ts, src/wall.ts. Own tsconfig.tests.json project.

## Conventions

No workspace imports (leaf). Zod validates at external boundaries; errors derive from a shared base and map to stable HTTP codes. Keep clocks and time helpers injectable so routing and quota math stay pure. Typechecked in bin/check via bun run typecheck.
