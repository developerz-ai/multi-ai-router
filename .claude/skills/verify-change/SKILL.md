---
description: Prove a change in this repository — which check to run when, and what a red, a refused or a skipped one means. Use before every commit or pull request, and when bin/check or bin/test fails, refuses to run or skips suites.
applies: [typescript, javascript, bun]
---

# Verify a change

Something refuses to run? `bin/doctor` names what is wrong with the machine and the command that fixes it.

| When | Command | What it proves |
|---|---|---|
| after an edit | `bin/test <pattern>` · `bunx biome check <files>` | the files you touched |
| while working | `bin/check --fast` | lint, typecheck, the tests the change reaches. Not the gate |
| once, before the commit | `bin/check` | the gate: frozen install, lint, typecheck, full suite, build |
| the request path moved | `bin/bench` | the overhead budget, against `bench/baseline.json` |
| the console moved | `bin/ui-geometry` · `bin/shots <screen>` | the layout gate, and what it looks like |
| you want it running | `bin/dev`, in the background | `bin/stop` leaves the shared database up, on purpose |

CI also runs `bin/advisory`, `bin/ui-geometry`, `bin/bench` (a report) and the image build. `bin/check` does not.

## Rules

- **Red is not a pull request.** Fix the cause. Never silence the gate.
- **The failing test comes first.** A green run that never went red proves nothing.
- **A dependency changed?** `bin/setup` first, or you are proving a stale tree.
- **One full gate at a time on a machine.** Several exhaust its memory.
- **In a shared checkout** each agent checks its own paths, never `bin/check`. The gate runs once, at the end, by
  whoever spawned them.
- **A skipped suite looks like a pass.** Without a `DATABASE_URL` the live-Postgres suites skip, and `bin/check`
  refuses to run. `bin/lib/database-url` prints the URL the tests really use.

## Exit codes of `bin/check`

The platform acts on these, so a change to `bin/check` keeps them.

| Exit | Means |
|---|---|
| 0 | the change passes |
| 75 | not graded: this machine lacks something the gate needs. Never the change's fault |
| 79 | reserved, not used here: all that ran passed, but only CI can grade the rest. Never when anything failed |
| other | the change is red |
