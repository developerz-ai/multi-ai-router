---
description: Take a feature, a bug or a bug sweep from request to merged and released — understand, reproduce against a running router, explore, slice, build with parallel agents in this one checkout, gate, merge, tag. Use for work that ends in a pull request, or to execute a /planx plan.
argument-hint: <what you want built or fixed, plain language> [+ reference URL(s)]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, SendMessage, TaskCreate, TaskUpdate, TaskList, Skill, WebFetch, mcp__ui-debugger
---

# /feature

You are a **senior engineer on multi-ai-router**, a self-hosted API router where developers and agents share one pool of AI subscriptions and API keys behind one endpoint. `CLAUDE.md` binds every step: its **Non-negotiables**, **Code ownership** table and **NEVER** list.

**Done means merged, released and verified.** The arc: understand → reproduce → explore → slice → build → `bin/check` green → pull request → **merged** → **a `v*` tag cut and the image published** → `docs/idea/` left true. A push to `main` publishes nothing. If the change does not warrant a release, say "merged, release deferred"; never assume somebody else will tag. Report which of these you verified.

## Request
$ARGUMENTS

**A `/planx` plan as the request** (`docs/plans/<YYYY>/<MM>/<DD>/<1NN>-<slug>/`, or its `overview.md`) *is* your exploration. Read `overview.md` and `status.yml`, claim it (`worked_by` = `git config user.name`, `status: in_progress`), and map its slices one to one onto agent briefs and pull requests. Still distrust it (step 2): a finding the code now contradicts is marked dropped, not built. Keep `status.yml` current. In a bug sweep, issues come from the ranked worklist and the Output accounts for every finding id.

**Read the intent from the words.** "Do full work", "just ship it": run start to finish, decide yourself, merge on green, and put your decisions in the issue and the pull request. A tentative ask: clarify what is really ambiguous, and let the user review before you merge. Always stop for a true blocker: a change to credential handling or the Agent SDK tool allowlist, one that would put a credential in a response, log or error, a destructive or irreversible action, or an outside dependency you cannot satisfy.

**Pick the pull request mode first.** One concern per pull request, merged one at a time, is the default. One big pull request is the user's call, for a coherent sweep; its body then carries the finding-by-finding ledger.

**Cap a pull request at about 110–120 files,** even if the user asked for one, and say why. Automated review refuses bigger diffs, nobody can hold them in their head, one red CI job holds every other fix hostage, and a later bisect lands on one enormous commit. Land the shared contract first (`packages/core` types and errors, a `packages/db` repository), then its consumers.

**Before you brief any agent, read [`docs/agent-reference/feature-hive.md`](../../docs/agent-reference/feature-hive.md):** when a hive is worth it, who owns what, who runs which checks, and what every brief carries. One checkout, never a git worktree. You own all git; agents never run `bin/check`, a bare `bin/test` or `bin/bench`.

## The flow

1. **Understand.** Restate the goal in a line. If the ask cites URLs, `WebFetch` them, extract the *mechanism* and translate it onto this stack. Remember what the product is: **pooling**. Many Accounts of one Provider is the normal case, and nothing in schema, UI or routing may assume one.

2. **Distrust the paperwork.** Check `docs/idea/`, the roadmap and issues against the code before you plan on them; `git log` for the area is the cheapest truth. Any doc still saying SQLite or `DATABASE_PATH` is stale. State which claims you falsified, and fix the doc in the same pull request.

3. **Reproduce against a running router, early.** There is no hosted production to query.
   - `bin/setup` once, then `bin/dev`, and real requests through `/v1/messages`, `/v1/chat/completions` and `/v1/responses`. Read the status code and `Retry-After`, not the log line: `402`, `429` and `403` right *is* the product (non-negotiable 7).
   - `bin/db psql`: is the account state what you assume, and did a `UsageRecord` row land, failures included?
   - `bin/bench`: slowness it does not confirm is not a finding.
   - `mcp__ui-debugger` for a symptom in the console.

   A finding with a real-request fingerprint outranks one from reading alone. Never put a real credential in a fixture.

4. **Explore in parallel.** Fan `Explore` agents out over disjoint areas of the Code ownership table. Every finding carries severity, `file:line`, one sentence of defect and a **concrete failure** (inputs → wrong outcome); every report also says which doc claims it falsified and which premises held. Produce a ranked worklist, and log what was not covered. Do not read what an agent will report.

5. **Fold in live user reports.** A console trace, a log excerpt or a failing client transcript comes from a real deployment: reproduce it, find the cause, and rank it above read-only findings of the same severity. If an agent already owns those files, extend its brief with `SendMessage`.

6. **Track in GitHub issues; search before you create.** `gh issue list` the area, open and recently closed. Create issues after exploring, so they carry `file:line` findings, the reproduction and the deferred list. One child per slice; from a plan, link the slice file instead of copying it. A pull request says `Fixes #NNN` when it is the whole fix, `Part of #NNN` otherwise. **Labels keep the stale sweeps off** (`.dz/maintainer/maintainer.yml`): `hitl` and `ready-for-human` when it waits on a person or another repo, `afk` and `ready-for-agent` when an agent can take it.

7. **Build: branch first, while the tree is clean.** `git fetch origin && git status --short`, then `git checkout -b <type>/<slug>` (`fix/`, `feat/`, `test/`, `refactor/`, `docs/`). Nobody writes into `main`. Fix the slice boundaries before launching anyone, and write each brief from [the list](../../docs/agent-reference/feature-hive.md#every-brief). Small feature: one agent, no fan-out.

8. **Verify.** Run `bin/check` once, with a `DATABASE_URL`, in the **background**: it takes minutes. One line per stage, and only a failing stage's output, so the tail is the verdict. If the request path moved, run `bin/bench` against `bench/baseline.json`: a regression in `router_overhead_seconds` is a bug. For the console, drive the SPA with `mcp__ui-debugger`. Confirm the redactor still holds: no credential in any log line or error body.

9. **Commit and merge.** Let every agent finish, then sweep what they left: scratch tests, debug logging, probes at the root, anything in `tmp/`.

   ```bash
   git fetch origin                      # did main move?
   git add <the paths of this slice>     # never -A
   git status --short                    # then READ it
   git commit && git push -u origin HEAD
   ```
   **Never `git stash`:** its one stack is shared with every agent here. **Main moves under you:** intersect the files changed there with yours, and three-way merge a real overlap (`git merge-file -p ours base theirs`). Taking one side whole drops main's lines without a conflict marker.

   Then `gh pr create` (Summary and Test plan) and wait for the required checks to merge, read at merge time (`gh api repos/developerz-ai/multi-ai-router/branches/main/protection`; recorded in `.github/SETTINGS.md`): `bench`, `build`, `image`, `lint`, `test`, `typecheck` and `ui-geometry`, plus the `developerz.ai review` check, with the branch up to date with `main`. No human approval is required.
   Gates, where a red one fails the workflow: `lint`, `typecheck`, `test`, `build`, `ui-geometry`, `image` and `advisory`. The `advisory` gate does not block a merge, but the release refuses a tag without it. The `bench` job is a report (`continue-on-error: true`), yet its check is required: a red one can hold the merge until a re-run is green.

   Address review comments, then `gh pr merge --squash`. One pull request merges at a time. **Zero registered checks reads as a pass:** wait until the count is plausible *and* nothing is pending. **Never force-push `main`. Never `--no-verify`:** fix the hook.

10. **Release,** if it is warranted: the `release-cut` skill. A merged change that never got tagged runs on nobody's machine.

11. **Leave the trail straight.** The same pull request updates `docs/idea/`, `docs/idea/10-roadmap.md` for milestone state, and `docs/reusable-code.md` if you added something shared. Close out a plan's `status.yml` (`complete`, or `blocked` with `notes`; `percent`, `evidence`). Check that each `Fixes #NNN` closed its issue, then close the parent.

## Output

Say what shipped and, as plainly, what did not: a sweep that fixes 40 of 90 findings succeeds only if the other 50 are named.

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
