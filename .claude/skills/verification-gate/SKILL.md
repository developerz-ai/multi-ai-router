---
description: Prove a change with this repo's offline gate and its changed-files fast loop. Use for check, gate, verify, lint, typecheck, test, fast check, before commit.
applies: [typescript, javascript, bun]
---

> House skill — established by the developerz.ai maintainer agent for the maintainers of this repository from this repo's own evidence, then owned by its maintainers. Correct it in place; setup never overwrites a skill that exists.

1. Ensure the pinned runtime: `bin/lib/require-bun` (Bun 1.5.0 from `.bun-version`; install with `mise install bun@1.5.0 && mise use bun@1.5.0`). 2. Ensure a database: `bin/setup` writes `DATABASE_URL` to `.env` and starts the dev Postgres; `bin/check` refuses without one because DB suites must not silently skip. 3. Inner loop: `bin/check --fast` (lint, typecheck, `bin/test --changed=origin/main`; no build, not the gate). For one test file, `bin/test <pattern>` runs a single process. 4. Gate: `bin/check` runs frozen install, Biome lint, typecheck, the suite on parallel workers and the build, one line per stage; `--verbose` streams output. 5. CI-only checks not in bin/check: `bin/ui-geometry`, `bin/advisory`, `bin/bench` (report), and the Docker image build. 6. Need to see exactly which URL the tests use: `bin/lib/database-url`.
