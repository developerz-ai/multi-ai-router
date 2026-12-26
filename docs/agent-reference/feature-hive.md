# /feature: working as a hive

`.claude/commands/feature.md` says when to read this. The rules every agent follows are in [`specialist.md`](specialist.md).

## Whether to hive

Two things justify it: a **search** broad enough that you want conclusions and not file dumps, and **independent,
path-separable work** that would take hours in series. A single-file fix, one bug with one home, a change you already
understand: do it yourself. Briefing and reading reports cost more than a two-file change is worth, and you pay in the
one context that must survive to the merge.

## One checkout, many hands

**Never git worktrees,** and no `isolation: worktree`. Each would need its own install, `.env`, `ENCRYPTION_KEY`,
Postgres and `CLAUDE_CONFIG_DIR`, while the ports and the compose stack stay shared, and half-finished work would hide
from the gate.

- **You coordinate, you do not code.** You own git, the ledger and the merge. Spend your context on routing, not on
  files an agent will report back.
- **The file set is the lock.** An agent that needs a file it does not own stops and reports it. You hand the change to
  the owner or re-cut the boundary; agents never settle it between themselves.
- **Slice by the Code ownership table** in `CLAUDE.md`: each layer has one reason to change, so its slice is disjoint.
  `packages/db/` and `packages/core/` are contested: one owner each, or nobody. **Only one agent may generate a
  migration.**
- **Agents are long-lived.** New work in an area somebody holds goes to them with `SendMessage`. A second agent on the
  same paths is two writers and a lost fix.
- **Work in waves.** What the first finds decides the second. Do not plan the third before the first reports.
- **Keep a visible ledger** (`TaskCreate`, `TaskUpdate`), so ownership survives a handoff.
- **Expect to be contradicted.** "Premise H1 is false, here is the line" is a good report: drop H1.

## Who runs which checks

| | Agent, on its own files | You, once at the end |
|---|---|---|
| lint | `bunx biome check <files>` | `bin/check`, in the background |
| tests | `bun test <its test files>` | the same run |
| typecheck | `bun run typecheck`, once when done (tsc is project-wide) | the same run |
| overhead | never | `bin/bench`, when the request path moved |

- **A skipped suite looks like a pass.** The live-Postgres suites skip without a `DATABASE_URL`, so an agent's "tests
  green" without one proves less than it says. `bin/check` refuses to run without one.
- **Never a bare `bun test` at the root:** it is the whole suite on one database.
- **Give each agent a database of its own,** or let one at a time run integration tests: two on one database truncate
  each other's tables, and fail in tables the suite never writes.
  `bin/db psql -c 'create database router_hive_<slice>'`, then `DATABASE_URL` with that name.

## What only you can do

- **Dispatch every slice you name.** Briefs tell agents who holds which paths, so a slice that was named and never
  launched makes them leave work to somebody who does not exist.
- **Keep an "unowned" bucket and assign from it at once.** The real fix often lands where no slice reaches: the error
  map in `packages/core`, a Zod schema, the log redactor, a `bin/` script, the compose file, `docs/idea/`.
- **Ask "does A explain B?" across all reports.** One wrong health or quota state shows up as a routing symptom in one
  area and as a wrong HTTP code in another, and neither agent can see that one state machine explains both.

## Every brief

Fix the boundaries **before you launch anyone.** Two agents that must edit one file are one slice. For a sweep across
several surfaces, land the shared primitive first (an error class and its HTTP code, a repository method), then let
each surface adopt it. The second real implementation earns the abstraction, not the first.

1. **Its exclusive file set,** by layer, and "read `docs/agent-reference/specialist.md` first".
2. **Who else is live, on which paths,** and who may generate a migration.
3. **Each finding** with `file:line`, the defect and the concrete failure, and leave to **drop any the code
   contradicts.**
4. **Evidence first, then your hypothesis,** labelled unverified: the symptom, the real request and response, the
   failing input. A confident diagnosis sends an agent to the wrong file.
5. **The non-negotiables that bind its area, quoted** and not paraphrased: several are security gates.
6. **Its tests, failure case first.** Pure logic: unit tests with injected snapshots. On the wire: an integration test
   with mocked upstreams that asserts the `UsageRecord` row, failures included. Never a real provider. The test that
   rejects a host tool is never skipped or relaxed.
7. **Its checks,** from the table above, on its own files.
8. **No git at all.** Work is left uncommitted.
9. **Never "ask me": it cannot reach the user.** Two legal moves: decide and flag the assumption, or stop and report
   with the evidence. You take the question to the user.
