# /feature: working as a hive

Moved out of `.claude/commands/feature.md`, which says when to read it.

## Work as a hive mind, in one checkout

**You decide whether to hive at all — a judgement call, not a ritual.** Two things justify it: **searching** (a broad sweep where you want conclusions, not file dumps) and **scale** (independent, path-separable work that would take hours serially). Nothing else. A single-file fix, one bug with one obvious home, a change you already understand — do it yourself: briefing, collision management and report-reading cost more than a two-file change is worth, and you pay it in the one context that must survive to the merge.

When you do hive, a big task is not one agent doing more; it is a **team sharing one working tree** with you coordinating. **Never use git worktrees** — no `isolation: worktree`, no per-agent directories, ever. They fragment the tree and hide half-finished work from the gate, and here every agent would need its own `bun install`, its own `.env` with its own `ENCRYPTION_KEY`, its own dev Postgres and its own `CLAUDE_CONFIG_DIR` layout — while the dev database, the ports and the compose stack stay shared anyway. One checkout, many hands; the file set is the only lock.

- **You coordinate; you do not code.** You own git, the ledger and the merge, and are the only participant who must survive to the end — spend that context on routing, not on reading files an agent will report back. Editing app code yourself means you took a slice from someone who had room for it.
- **The file set is the lock.** Every brief names that agent's exclusive paths *and* what every other live agent holds. An agent needing a file it does not own **stops and reports the collision** — never edits across the line, never negotiates peer-to-peer. You mediate: hand the change to the owner, or re-cut the boundary. **The Layers table is your slicing tool** — transport / auth / routing / providers / claude-sdk / translate / usage / cost / scheduler / db / config / web already have one reason to change each, so a slice per layer is disjoint by construction. `packages/db/` (schema + migrations) and `packages/core/` (env schema, shared types and errors) are the contested sets: one owner each, or nobody, and **only one agent may generate a migration** — two interleaved migration files are a merge you cannot untangle.
- **Agents are long-lived teammates.** New work in an area someone holds goes to them via `SendMessage`, keeping their context and their file lock. A second agent on the same paths = two writers, a lost fix.
- **Work in waves; each wave re-tasks the next.** Wave 1's findings decide wave 2's slices. Don't plan wave 3 before wave 1 reports; it will be wrong.
- **Keep a visible ledger** (`TaskCreate`/`TaskUpdate`) so ownership survives a context handoff.
- **Expect the hive to contradict you.** A good agent reports "premise H1 is false, here is the line." Drop it. Findings that survive several independent readers are the ones worth shipping — and in a repo whose own rule is *"never claim something is implemented"*, that is the normal case, not the exception.

### Who runs which checks

| | Agent (per iteration) | Coordinator (once, at the end) |
|---|---|---|
| lint | `bunx biome check <only the files it edited>` | `bin/lint` |
| tests | `bun test <its own test files, named explicitly>` | `bin/test` / `bin/check`, in the **background** |
| typecheck | `bun run typecheck` (`tsc --build`), **once when otherwise done** — tsc is project-wide by nature, so this is the floor | covered by `bin/check` |
| overhead | — | `bin/bench` whenever anything on the request path moved |

An agent owns *its own files and its own tests*; whole-repo green is the coordinator's job and nobody else's. Never let an agent run `bin/check`, `bin/test` or `bin/bench` — and never run the full gate N times. Three repo-specific traps:

- **A skipped suite looks exactly like a passing one.** The live-Postgres suites gate themselves on `DATABASE_URL` and `bun test` folds their skips into the same green summary. `bin/check` refuses to run without a `DATABASE_URL` precisely so the gate can never pass on fewer tests than CI — so **the coordinator's final gate is `bin/check`, with a database**, and an agent reporting "tests green" without one has proved less than it thinks. Read `bin/test`'s skipped-suites warning rather than the summary line.
- **Never run a bare `bun test` from the root.** `tmp/` holds cloned upstream repos read for provider research; `bunfig.toml` excludes them, but a bare run is still the whole suite on one database. Name your own test files, or use `bin/test`.
- **Integration tests boot a real server against one dev Postgres.** Two agents running them concurrently contend on the port and truncate under each other, producing wandering failures that name tables the suite never writes. One participant runs integration at a time — normally you, in the final gate. And per house rule, **no test ever hits a real provider**: upstreams are mocked and the Agent SDK is stubbed at the `query()` boundary.

### Two things only the coordinator can do

- **Every slice you NAME, you must dispatch.** Briefs tell agents which teammates hold which paths, so a named-but-unlaunched slice makes them defer work to someone who does not exist — and it vanishes. Keep roster and dispatched set as one list; reconcile before reading reports.
- **Reserve an "unowned" bucket and expect to fill it mid-run.** The real fix often lands where no slice covers — `packages/core`'s error map, a Zod boundary schema, the log redactor, a `bin/` wrapper, the compose file, or `docs/idea/`. A homeless finding is the one most likely to be quietly dropped: assign it immediately, don't file it.
- **Look for causal chains across reports.** Only you see all of them. Findings compound here in a specific way: a mis-set health or quota state (`cooling_down` treated as `exhausted`, or the reverse) surfaces as a routing symptom in one agent's area and as a wrong HTTP code in another's, and neither can see that one state machine explains both. One pass of "does A explain B?" changes what you fix and what you can drop.

## Every brief

Fix slice boundaries **before launching anyone**; each file set is disjoint from every other's. Two agents that must edit one file are ONE slice — combining them is honest, splitting them invents a boundary that doesn't exist. For a multi-surface sweep, land one reusable primitive first (a `packages/core` error class + its HTTP mapping, a repository method, a provider-interface change) and then let every surface adopt it — but remember **no premature abstraction: the second real implementation earns the interface**.

Every brief carries all nine of these; omitting one is how a run goes wrong:
- **its exclusive file set** (name the layer), and never edit outside it;
- **which other agents are live on which paths**, so a collision is *reported*, not silently resolved — and only one agent may generate a migration;
- each finding with `file:line`, the defect and the concrete failure scenario — plus permission to **drop any finding the code contradicts** (that is the agent working correctly);
- **evidence first, diagnosis second**: symptom, the real request/response fingerprint, the failing input — *then* your hypothesis, explicitly labelled unverified, to confirm or kill *before* building. Confident briefs send agents to the wrong file;
- the house constraints binding its area — quote the relevant Non-negotiables verbatim rather than paraphrasing, because several are security gates: no `any`, custom error classes mapping to one stable HTTP code, Zod at every boundary, thin routes / fat services, repositories own SQL, files ≤300 LOC, structured JSON logs with a request id and **no `console.log`**, a new provider touches exactly **one** file in `providers/`, retention windows and intervals are config not constants, and nothing blocking goes on the request-critical path;
- **tests ship with the code, failure case first** — pure logic gets unit tests with injected snapshots (no mocks, no clock, no network); anything on the wire gets an integration test with mocked upstreams asserting the `UsageRecord` row, failures included. **Never hit a real provider.** The test asserting a host-tool invocation is rejected is a **security regression gate**: never skip, quarantine or relax it;
- **checks narrowed to its OWN files** (see the table): `bunx biome check <its files>`, `bun test <its own test files>`. Never `bin/check`, never `bin/test`, never a bare root `bun test`;
- **no git operations at all** — no branch, commit, checkout or stash; the coordinator owns all git, work is left uncommitted;
- **never tell an agent to "ask me" — it cannot.** A subagent has no channel to the user, so a question either blocks or guesses. Give it the two legal moves: **decide and flag it** (act on the most defensible reading, state the assumption, mark the artifact so you can overwrite it) or **stop and report** with the evidence. Then *you* take the question to the user and re-task with `SendMessage`.
