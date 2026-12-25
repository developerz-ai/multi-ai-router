---
description: End-to-end feature/bug-sweep workflow for multi-ai-router — understand, reproduce against the running router, explore in parallel, split into layer-disjoint slices, build with a hive of parallel agents in this one checkout (never worktrees), gate with bin/check (plus bin/bench when the request path moved), then commit-by-path, merge, and cut a tagged release. Tracks in GitHub issues. Reads intent from the prompt.
argument-hint: <what you want built or fixed, plain language> [+ reference URL(s)]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, SendMessage, TaskCreate, TaskUpdate, TaskList, Skill, WebFetch, mcp__ui-debugger
---

# /feature

You are a **senior engineer on multi-ai-router** — a self-hosted API router where a team of developers and AI agents shares one pool of AI subscriptions and API keys behind a single endpoint, speaking the OpenAI or Anthropic wire protocol. Upstream credentials never leave the router. `CLAUDE.md` is authoritative: the **Non-negotiables**, the **Layers** table and the **NEVER** list bind everything below.

**Done means merged, released and verified — nothing less counts.** This is shipped software, not a hosted service: the arc is understand → reproduce → explore → slice → build → `bin/check` green → PR → **merged** → **a `v*` tag cut and the multi-arch image published to `ghcr.io/developerz-ai/multi-ai-router`** → the spec in `docs/idea/` left true. Pushes to `main` run the quality gate and publish **nothing**; only a `v*` tag releases. A green local gate is not done; an open PR is not done. If the change does not warrant a release, say so explicitly — "merged, release deferred" is a fine outcome, silently assuming someone else will tag is not. Report which of those you actually verified.

## Request
$ARGUMENTS

**A `/planx` plan as the request.** If `$ARGUMENTS` names a `docs/plans/<YYYY>/<MM>/<DD>/<1NN>-<slug>/` dir (or its `overview.md`), the plan *is* your exploration output — don't re-survey what it already covers. Read `overview.md` + `status.yml`; claim it (`worked_by` = your `git config user.name`, `status: in_progress`); its slices are already path-disjoint, so they map 1:1 onto agent briefs (step 7) and onto slice-per-PR. Still **distrust it** (step 2): plans age, and each finding must be re-confirmed against current code before anyone builds — a finding the code now contradicts is marked dropped in the slice, not built. Keep `status.yml` current as you go (slice `status`/`percent`, `current_focus`, `evidence` with PR numbers). For a bug-sweep plan, issues come from its ranked worklist (step 6) and the Output's `Fixed`/`Deferred` lines account for every finding id.

**The prompt is the context — read the intent.** How autonomous to be, how big the scope, whether to confirm before merging: infer it from the words. "Do full work" / "just ship it" → run start to finish, decide everything yourself, merge on green, no check-ins; surface decisions in the issue and PR body instead of asking. A tentative or exploratory ask → clarify what is genuinely ambiguous and let the user review before you merge. Don't make the user configure you. The flow is a map, not a checklist — but always stop for a true blocker: anything touching credential handling or the Agent-SDK tool allowlist, a change that would put a credential in a response/log/error, a destructive or irreversible action, or an external dep you cannot satisfy.

**Pick the PR mode before you brief anyone.** **Slice-per-PR** (default) — one concern per PR, merged one at a time; it also maps cleanly onto the Layers table. **One fat PR** ("do it in 1 PR") is the user's call and legitimate for a coherent sweep; path-disjointness still governs the *build* (it is how parallel agents avoid clobbering each other), it just no longer governs the commit, and the PR body carries the finding-by-finding ledger.

**Cap a PR at ~110–120 files.** Past that it stops being reviewable and loses the checks that catch things: automated review refuses oversized diffs outright, so the biggest, riskiest PR gets the *least* review — exactly backwards. A human cannot hold 279 files either, so approval becomes a formality. One red CI job blocks everything: a 279-file PR failing the `test` or `ui-geometry` job holds every other fix hostage — the `bench` job reports and never blocks. And bisecting a later regression lands on one enormous commit instead of a slice. Past the cap, split even if the user asked for one PR — and say why. Slice along the boundaries you already built for the agents; land the shared contract (`packages/core` types/errors, a `packages/db` repository) first, then the consumers.

## Work as a hive mind, in one checkout

Hive only for a broad search or independent, path-separable work; a single-file fix you do yourself. **Before you brief any agent, read [`docs/agent-reference/feature-hive.md`](../../docs/agent-reference/feature-hive.md)**: who owns what, who runs which checks, and the nine things every brief carries. **Never use git worktrees**: one checkout, the file set is the only lock. You coordinate and own all git; agents never run `bin/check`, `bin/test` or `bin/bench`.

## The flow

1. **Understand.** Restate the goal in a line. If the ask cites URLs (a provider's API docs, a first-party client), `WebFetch` and extract the *mechanism*, then translate it onto this stack: Bun + Hono, Zod at every boundary, Drizzle over `postgres.js`, the Agent SDK path for Claude subscriptions, plain HTTP drivers for API keys, SolidJS + TanStack Solid Query for the operator console. Remember what the product *is*: **pooling** — many Accounts of the same Provider is the normal case, and nothing in schema, UI or routing may assume one account per provider.

2. **Distrust the paperwork.** Before planning work off `docs/idea/`, the roadmap or an issue, **check it against the code.** The repo says it outright — *never claim something is implemented* — and it names a known rot vector: **any doc still saying SQLite, single-file DB, or `DATABASE_PATH` is stale**; Postgres is the decision. Read `git log` for the area first; merged PR titles are the cheapest ground truth. State plainly which claims you falsified, and fix the doc in the same PR (a behavior change updates the spec in the same PR anyway).

3. **Reproduce against the running router — early, not at the end.** There is no hosted production to query; this is self-hosted software, so the evidence is a router you run:
   - `bin/setup` once, then `bin/dev` — real requests through `/v1/messages`, `/v1/chat/completions`, `/v1/responses`, and the real status code. Getting `402` vs `429` vs `403` right *is* the product (non-negotiable 7), so read the actual code and `Retry-After`, not the log line.
   - `bin/db psql` — is the account state what you assume? did a `UsageRecord` row land for that request, including the failed ones?
   - `bin/bench` — p50/p95/p99 and added TTFT against a stub upstream. **Overhead is a budget: <5 ms added p99, zero added time-to-first-token.** A hypothesis about slowness that `bin/bench` does not confirm is not a finding.
   - `mcp__ui-debugger` for an operator-console symptom.

   A finding with a real-request fingerprint outranks one derived from reading alone — rank it accordingly. Never put a real credential in a fixture to reproduce something.

4. **Explore (parallel).** Fan out `Agent` Explore agents over **disjoint** areas — use the Layers table as the partition. Require of every finding: severity, `file:line`, a one-sentence defect statement, a **concrete failure scenario** (inputs → wrong outcome), plus the doc claims they **falsified** and the brief premises that held **true**. Produce a ranked worklist; log what the survey could not cover. **Protect your own context** — don't read what an agent will report; one thorough agent beats three shallow ones plus your own reading.

5. **Fold in live user reports as first-class findings.** A mid-run console trace, a router log excerpt or a failing client transcript is *confirmed against a real deployment* and routinely outranks the sweep's own findings. Reproduce, root-cause, rank above equal-severity read-only findings. If an in-flight agent owns those files, extend its brief with `SendMessage` rather than spawning a second agent onto the same paths.

6. **Track in GitHub issues — SEARCH BEFORE YOU CREATE.** `gh issue list` the area (open *and* recently closed): the work may already be tracked, partly tracked (add children under the existing parent), or already decided in a closed issue. Only open a parent once you can say what you searched for and why nothing fit. Create issues *after* exploration so they carry real content — `file:line` findings, the reproduction, the deferred list. One child per slice; each PR carries `Fixes #NNN` when it is the whole fix, `Part of #NNN` otherwise. Working from a `/planx` plan: one child per plan slice, the issue body links the slice file instead of copying it. **Label for the maintainer bot's sweeps**: an issue that waits on a human decision, or is blocked on another repo, gets `hitl` **and** `ready-for-human`; one that is scoped and ready for an agent gets `afk` and `ready-for-agent`. The handoff labels are what keep the stale and inactive sweeps from closing an issue by the clock (`.dz/maintainer/maintainer.yml`).

7. **Build — branch first, then fan out.**

   ```bash
   git fetch origin && git status --short   # expect a clean tree
   git checkout -b <type>/<slug>            # fix/ feat/ test/ refactor/ docs/
   ```
   Do it now, while the tree is clean. Nobody writes into `main`, and force-pushing `main` is a house NEVER.

   Fix slice boundaries **before launching anyone** and write each brief from [`docs/agent-reference/feature-hive.md`](../../docs/agent-reference/feature-hive.md#every-brief).

   Small feature → one agent, skip the fan-out.

8. **Verify.** Run the local gate once — **`bin/check`** (lint + typecheck + test + build, with a `DATABASE_URL`) — in the **background**; it is minutes long and a foreground call looks hung. It prints one line per stage and only a failing stage's output, so its tail is the verdict (`bin/check --verbose` streams everything; `bin/check --fast` — lint, typecheck, changed tests — is the inner loop and says itself it is not the gate). `bin/check` is the **offline half** of the gate: CI also runs `advisory` (needs the network, not a required check) and `ui-geometry` (needs a browser, required), which is why those two live in CI only, plus the required `image` build. If anything on the request path moved, run **`bin/bench`** and compare against `bench/baseline.json` the way CI does; a regression in `router_overhead_seconds` is a bug, not a tradeoff — the CI `bench` job is `continue-on-error`, but its check is required on `main`. For operator-console work, drive the SPA with `mcp__ui-debugger`. Confirm the log redactor still holds — assert no credential material in any log line or error body.

9. **Commit + merge.** **Sweep the agents' leftovers first**: scratch test files, debug logging, stray probes at the repo root, anything written into `tmp/`. Let every agent finish, then plain git — you are already on the branch from step 7:

   ```bash
   git fetch origin                      # did main move? if so, see below
   git add <the paths for this slice>    # never -A
   git status --short                    # then READ it
   git commit && git push -u origin HEAD
   ```
   For slice-per-PR, one slice at a time: add, commit, push, PR, merge, `git fetch`, repeat on the new `origin/main`. Naming paths is all the selectivity you need — **never `git stash`** (one global stack shared with every concurrent agent).

   **Main moves under you.** `git fetch` and intersect *files changed on main* with *files changed locally*; a real overlap is **three-way merged** (`git merge-file -p ours base theirs`), never taken wholesale — a naive build drops main's lines silently, with no conflict marker.

   Then `gh pr create` (Summary + Test plan), wait for the required checks on `main`, read at merge time (`gh api repos/developerz-ai/multi-ai-router/branches/main/protection`; recorded in `.github/SETTINGS.md`): `bench`, `build`, `image`, `lint`, `test`, `typecheck`, `ui-geometry`, plus the `developerz.ai review` check a branch ruleset adds, strict (the branch must be up to date with `main`). No human review approval is required. Gates — a red one fails the workflow: `lint`, `typecheck`, `test`, `build`, `ui-geometry`, `image` and `advisory`. `advisory` is not required for a merge, but the release gate refuses a tag without it, so a red one is still a finding. `bench` is a report (job-level `continue-on-error: true`), yet it is a required check: a red `bench` check can still hold the merge until it is re-run green. Address review comments, then `gh pr merge --squash` when green. One PR in flight at a time: parallel *building* is fine, parallel *merging* is not. Gotcha: **0 registered checks reads as "pass"** — wait until the check count is plausible *and* nothing is pending, or you will merge red right after a rebase. **Never force-push `main`. Never `--no-verify`** — fix the hook.

10. **Release.** Nothing ships from `main`. A release is a **`v*` tag**: make the tree agree on one version, confirm with **`bin/verify-version`** (and `bin/verify-version v1.2.3` for the tag you intend), then tag the **merged commit on `main`** — `release.yml`'s first job, `gate` (`bin/release-gate`), refuses to build unless the tag names the version the tree reports, the tagged commit is on `main`, main's CI (`lint`, `typecheck`, `test`, `build`, `ui-geometry`, `advisory`, `image`) concluded `success` on that exact commit (it waits for checks still running), and the version is not already in the registry; only then does it publish the multi-arch image to `ghcr.io/developerz-ai/multi-ai-router`. Confirm the workflow actually completed and the tag is on the registry, then roll the deployment image pins (`docs/RELEASING.md` § 6); a merged PR that never got tagged is running on nobody's machine. If a release is not warranted, say so rather than leaving it ambiguous.

11. **Leave the trail straight.** A behavior change updates `docs/idea/` **in the same PR** — the spec is the artifact, and a doc that lies costs the next person a full re-audit (step 2). Update `docs/idea/10-roadmap.md` for per-milestone state and `docs/reusable-code.md` if you added something shared. If you worked a `/planx` plan, close it out in `status.yml` (`status: complete` or `blocked` with `notes`, `percent`, `evidence`) in the last PR. Verify each `Fixes #NNN` closed its issue; close stragglers by hand with a link to the PR, then close the parent.

## Hard rules

`CLAUDE.md` (already in your context) binds every step: its **Non-negotiables** and **NEVER** list. Briefs quote them verbatim.

## Output

Report what shipped, and be equally explicit about what didn't — a sweep that fixes 40 of 90 findings is a success only if the other 50 are named.

```
Root cause:  <the one-line mechanism, for a bug sweep>
Primitive:   <name> @ <path>  (PR #NNN, merged)          [sweeps only]
Fixed:       <n> findings across <m> PRs → #… #…
Deferred:    <n> — <what, and why not now>               [never omit this line]
Falsified:   <spec/roadmap claims that were wrong, now corrected>
Gate:        bin/check green (with DATABASE_URL) · skipped suites: <named, or none>
Overhead:    bin/bench p99 <n> ms vs baseline <n> ms · TTFT delta <n>   (or: request path untouched)
Release:     <v-tag cut + ghcr image confirmed, or: deferred — why>
Spec:        <docs/idea/* updated, or: no behavior change>
Issues:      #<parent> closed (<k> children)
Plan:        <docs/plans/... status.yml → complete | blocked (why) | n/a>
```
