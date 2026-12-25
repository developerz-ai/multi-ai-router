# CLAUDE.md — compressed-config brain

*Self-hosted API router. Many accounts per provider is the normal case. Upstream credentials never leave the router.*

---

## Non-negotiables (MUST / NEVER)

1. **Claude subscriptions use fast mode by default.** `CLAUDE_FAST_MODE=true` uses direct HTTP inference with a verified Linux x64 glibc profile (CLI 2.1.358, Agent SDK 0.3.358). Unless fast-only is enabled, the Agent SDK handles cold accounts and unverified profiles. Verify the boot profile and flags in authenticated `GET /api/admin/settings` under `claudeTransport`. Set `CLAUDE_FAST_ONLY=true` (default `false`, takes precedence over `CLAUDE_FAST_MODE`) to require direct HTTP and fail over when direct inference is unavailable. Set `CLAUDE_FAST_MODE=false` without fast-only mode to keep every request on `query()` and one `CLAUDE_CONFIG_DIR` per Account.

2. **The SDK never executes a tool on this host.** Passthrough-only, allowlisted by name. Agent SDK built-ins run on the router — leaving them reachable is arbitrary command execution for anyone holding a router key. Disable with an **explicit allowlist that names the permitted tools** — never a blocklist or default. Launch with `settingSources: []` explicitly (omitting it slurps host `CLAUDE.md` and settings into the prompt — a cross-tenant leak). Strip inherited `ANTHROPIC_*` env. **A test asserting a host-tool invocation is rejected is a security regression gate** — it fails the build; never skip, quarantine, or relax it.

3. **Upstream credentials never leave the router.** Not in responses, logs, errors, admin endpoints. Encrypted at rest (AES-256-GCM, `ENCRYPTION_KEY`). The log redactor is tested. **One exception, key vending** (owner `sebyx07`, 2026-12-06): the raw key of an opt-in `generic-key` (vend) Account is leased in the `POST /v1/leases` `201` body, and only there, only to a router key whose scope is `pools` and contains that pool. Never in a log, error, audit row, admin endpoint or the console. LLM provider credentials are never vendable, and inference never selects a vend Account.

4. **The client picks the model. The router picks the account.** Never re-route a model, never substitute a cheaper one. Model names pass through unchanged except through an Account's explicit alias map. One name is the client asking the router to choose: `free`, served smartest-first from the shipped free ranking and never anything billed.

5. **Router keys are named and retrievable** — stored encrypted (AES-256-GCM, same `ENCRYPTION_KEY`), not hashed; verification decrypts by indexed prefix and compares in constant time. The admin can view and copy a key any time. No "shown once" flow anywhere in UI or docs.

6. **Key scope is enforced as an intersection.** Scope is `all` | pools | explicit account list. Candidates = pool members ∩ key scope, always. Empty set → a specific error naming why. Never widen.

7. **`cooling_down` ≠ `exhausted`.** Rate limited / window spent is temporary → `429` + `Retry-After`. Out of credits / billing dead needs a human → `402`; no inference request is ever routed to it and it carries no reset. LLM accounts exit via the operator or a **bounded re-test**: the operator's own "Re-check now", run by `cooldown_recheck` first after `EXHAUSTED_RECHECK_FIRST_MINUTES` (1 h), then doubling and stopping one worst-case `cooldown_recheck` timer-and-two-runs span below `EXHAUSTED_RECHECK_MAX_MINUTES` (24 h). Actual re-tests stay within the cap; each one an alert line. For `generic-key` vend accounts, `vend_refill` reads the balance without spending every `VEND_REFILL_INTERVAL_MINUTES`; a balance above `VEND_REFILL_MIN_BALANCE` returns the account to ready. Without a balance profile, the same bounded ladder runs in process inside `vend_refill`. A new credential also clears vend `exhausted`. A wall never reaches the client as a `2xx`. Nothing in scope → `403`. Never a generic `500`.

8. **Overhead is a budget: <5 ms added p99, zero added time-to-first-token.** Never buffer a stream. Never parse a passthrough body. Nothing touches Postgres on the critical path — warm in-memory caches, single indexed query on miss. Usage writes batch off-path. Connections pooled and warm. `router_overhead_seconds` is a first-class metric; a regression in it is a bug. The Agent-SDK path is the labeled exception.

9. **Routing selection, protocol translation, quota math are pure functions.** Clocks, stores, health snapshots injected. No mocks needed to test them.

10. **Same-dialect requests are byte-passthrough** — headers swapped, body untouched, streaming forwarded byte-for-byte. Translate only across dialects.

11. **Every retention window is config, not a constant in code.** Same for intervals and limits.

12. **Adding a provider touches exactly one file in `providers/`.** Anything else changing means the interface is wrong.

13. **Background work is in-process + Postgres advisory locks. No broker.** Jittered interval timers, `pg_try_advisory_lock` per task so exactly one replica runs a sweep. Every task idempotent/resumable/bounded-batch, last run + outcome written to `ScheduledTaskRun` so a wedged task is visible. BullMQ/Dragonfly is deliberately deferred. **Credential refresh is expiry-driven and single-flighted per account, never a poll**; a failed refresh means `needs_reauth`, not a failed request. **Claude refresh tokens are owned by the SDK** — it refreshes them inside the Account's `CLAUDE_CONFIG_DIR`; we only notice auth failure and mark `needs_reauth`. For the OAuth credentials we do own, an auth failure spends one refresh per credential generation, off-path, before `needs_reauth` sticks. The one sanctioned nudge is the **credential keepalive**: when an idle sub's access-token timestamp enters the CLI's own refresh lead, we spend one minimal real turn so the CLI refreshes it — we read timestamps only, never a token.

14. **Never impersonate a human reviewer or maintainer.** Audit everything the platform logs. If it isn't logged, it didn't happen.

15. **One task is one goal.** Deliver all of it, every part the goal needs, not only the sentence that names it. Work toward a different goal is reported as its own task, never bundled.

16. **Merge gates are machines, never you.** A PR merges only when CI is green, the review verdict passes, and branch protections are satisfied. NEVER merge around a red or missing gate; NEVER self-approve to clear one.

17. **No bot-on-bot loops.** Never argue with or reply at another bot (CodeRabbit / Copilot / Dependabot / Renovate). Defer bot-directed conversation, not unrelated human-directed work.

18. **A dependency-bot-authored PR is a work item, not a conversation:** handle it under normal gates, without addressing its author.

19. **Credentials come from the vault**, resolved at point of use. NEVER read a secret into your context, a comment, a log, or a commit; NEVER echo one back.

20. **Stay in scope.** Refuse any capability the policy does not grant. Escalate the gap; do not route around it.

21. **Done is verified:** the check ran and you read its result. A 200 is not an answer; the static checks still pass.

22. **Simplicity first:** the answer a maintainer can still read in a year.

23. **A rule a machine enforces beats a rule written in prose.** NEVER silence a failing test, a type error or a lint guard to get green. The guard is the asset; pin known-bad behaviour with a test, never a TODO.

---

## Stack

| Concern | Choice |
|---|---|
| Runtime | Bun, the exact version in `.bun-version` — CI's `BUN_VERSION` and both Dockerfile stages pin the same one, and `bin/*` refuse any other |
| Language | TypeScript strict, no `any` |
| HTTP | Hono |
| Validation | Zod at every external boundary (requests, env, provider responses) |
| ORM | Drizzle |
| Database | PostgreSQL 19 (the only major CI tests) via `postgres.js` (not node-postgres) |
| Claude subscriptions | `@anthropic-ai/claude-agent-sdk` — the `claude` CLI ships in the image; one `CLAUDE_CONFIG_DIR` per Account on a persistent volume |
| Frontend | SolidJS + Vite SPA, `@solidjs/router`, SCSS modules + CSS custom properties |
| Server state | TanStack Solid Query |
| Lint/format | Biome |
| Tests | `bun test` — unit (pure, no I/O) + integration (HTTP + mocked upstreams) |
| CI | GitHub Actions on GitHub-hosted runners (amd64 + native arm64) |
| Distribution | `ghcr.io/developerz-ai/multi-ai-router`, multi-arch. **Images publish only on a `v*` tag** (`release.yml`); pushes to `main` run the quality gate and publish nothing. `docker compose up -d` starts router + Postgres 19, healthcheck gating the router |

*Postgres is the house standard — any doc still saying SQLite, single-file DB, or `DATABASE_PATH` is stale. Migrations run at boot, idempotent, and fail the boot rather than start half-migrated. `DATABASE_URL` ships in the bundled compose file so the operator still sets three env vars by hand.*

---

## Finding code: ulsp

Ask the `ulsp` MCP server before a grep and read loop: `explore` for where something is and how it works, `relations` for who calls it. Before you change a symbol run `impact`, and fix the cause its callers share. Grep stays right for strings, comments and config.

## Commands

| Task | Command |
|---|---|
| Local dev (API + web, watch) | `bin/dev` |
| Full test (unit + integration) | `bin/test` |
| Single test by pattern | `bin/test <pattern>` |
| Only the tests a change reaches | `bin/test --changed` · `bin/test --changed=origin/main` |
| Inner loop: lint + typecheck + changed tests — not the gate | `bin/check --fast` |
| Lint and typecheck only | `bin/lint` |
| Format | `bin/fmt` |
| Fresh clone → running stack | `bin/setup` |
| The gate (lint + typecheck + test + build), before committing | `bin/check` — refuses to run without a `DATABASE_URL`, so it can never pass on fewer tests than CI. Prints one line per stage and only a failing stage's output (`--verbose` for all of it); the suite runs on parallel workers, each on its own database |
| Overhead budget: p50/p95/p99 + added TTFT vs a stub upstream | `bin/bench` |
| Live dependency advisory gate: the resolved lockfile against OSV.dev | `bin/advisory` — exit 1 on a finding, exit 2 when the assessment could not complete; needs the network, so it is not part of `bin/check` |
| Live check against a deployed router | `bin/smoke` — `bin/smoke --url URL --model ID --key-env NAME` |
| Before cutting a tag: the tree agrees on one version, and the tag names it | `bin/verify-version` · `bin/verify-version v1.0.0` — `release.yml` runs the same check before it builds a layer |
| Layout gate: real headless Chromium against the built SPA | `bin/ui-geometry` (fixture-mocked admin API, no router or DB needed; CI runs it) |
| See every console screen (phone/laptop/desktop, dark/light) after a UI change, with before/after and layout faults | `bin/shots` · `bin/shots usage phone` · `--open` for the gallery; writes the gitignored `.shots/` |
| Refresh the README console screenshots | `bin/screenshots` (same harness as `bin/ui-geometry`, no router or DB) |
| Dev database shell / migrate / reset | `bin/db psql` · `bin/db migrate` · `bin/db reset` |
| Build release image locally | `docker build -t multi-ai-router:dev .` |
| Build the deployable layout (`dist/`) without Docker | `bin/build` |
| Move the version everywhere at once (source, manifests, `bun.lock`, image label; `docs/changelog/unreleased.md` → `docs/changelog/X.Y.Z.md`, plus its `CHANGELOG.md` index line + footer link) | `bin/bump X.Y.Z` · `bin/bump --print-pin` prints the published `tag@sha256:…` for deployment pins |
| What `release.yml` asks before it builds: the commit is on `main` and its required checks passed | `bin/release-gate <sha>` |
| Local admin sign-in and sessions | `bin/admin set-password` · `delete-password` · `revoke-sessions` |
| Usage-summary, binding and Gemini thought-signature benches | `bin/bench-usage` · `bin/bench-binding` · `bin/bench-gemini-signature` |
| Capture a client's wire for provider research | `bin/claude-trace` · `bin/opencode-trace` |
| Move an 18 data volume to 19 | `bin/pg-upgrade-18-to-19` |

---

## Layers (precedence, top → bottom)

One reason to change per layer. Don't blur.

| Layer | Owns |
|---|---|
| Platform | Non-negotiables, injection floor |
| Role | Identity, work role |
| Loop | — |
| Org | — |
| Org role | — |
| Repo | repo house layer (`CLAUDE.md`) |
| Repo role | — |
| User | — |
| User role | — |
| Owner rulings | — |
| Config | — |
| Task | — |

## Code ownership

| Layer | Owns | Module |
|---|---|---|
| Transport | Routes, middleware, streaming | `apps/api/src/routes/`, `apps/api/src/middleware/` |
| Auth | Admin sessions, router keys | `apps/api/src/services/admin-auth/`, `apps/api/src/services/dataplane/auth/` |
| Routing | Selection, failover, health | `apps/api/src/services/routing/` |
| Providers | Drivers, OAuth, Claude SDK and fast transport | `apps/api/src/providers/` |
| Translation | Dialect conversion | `apps/api/src/services/translate/` |
| Usage and cost | Usage records, rollups, pricing | `apps/api/src/services/usage/`, `apps/api/src/services/cost/` |
| Scheduler | Periodic in-process tasks | `apps/api/src/scheduler/` |
| DB | Schema, migrations, repositories | `packages/db/` |
| Config | Environment, shared types and errors | `apps/api/src/config/`, `packages/core/` |
| Web | Operator console | `apps/web/` |

---

## Conventions

- **Idiomatic, boring, readable TypeScript.** A function reads top to bottom without chasing state. Equally-correct options → pick the one easier to delete.
- **Thin routes, fat services.** A route does: parse → validate → call one service → render. Zero business logic in a handler.
- **One module, one reason to change.** `services/<domain>/<verb>.ts` — `services/keys/scope.ts`, `services/accounts/remove.ts`.
- **Custom error classes, never generic.** `RouterError` base → `NoHealthyAccountError`, `QuotaExhaustedError`, `UpstreamTimeoutError`, `KeyRevokedError`, `CredentialDecryptError`. Each maps to one stable HTTP code.
- **Zod at every boundary:** client requests, env, provider responses. Validate into a type once at the edge; don't re-validate downstream.
- **No `any`. No non-null `!` on unvalidated data.** Biome is the floor, not the ceiling.
- **Provider drivers behind one interface (Open/Closed).** See non-negotiable 12.
- **Repositories own SQL.** Services never write queries inline.
- **No premature abstraction.** The **second** real implementation earns the interface. Concrete first.
- **Same logic a second time → lift to a shared helper.** Helpers stay SRP; no `utils` grab-bag.
- **Structured JSON logs with a request id propagated end to end.** No `console.log`.
- **Comment the non-obvious *why*, never the *what*.** Architecture decisions land in `docs/idea/`, not code comments.
- **Never claim something is implemented because a doc, the roadmap or an issue says so.** Read the code first: the paperwork lags it in both directions.

---

## Working standard

Changes are made the way a senior engineer on this codebase would make them.

- **Evidence before code.** For a "why did prod do X", read the pod log, the `usage_records` rows and the DB state around the timestamp first. A theory the evidence doesn't support isn't a finding.
- **Fix the mechanism, not the symptom.** Find the state machine that produced the bad outcome and fix it there. Don't add a special case where it surfaced.
- **The router's job is to serve.** When accounts go bad, wait briefly and reroute to a good one; slower is fine. A router-made `429` while an eligible account is in scope is a bug, except a capacity answer after the bounded gate wait (`CLAUDE_SDK_QUEUE_WAIT_MS`): every eligible account was at its in-flight limit, or the replica at its global one, for the whole wait. Bookkeeping (recovery permits, probe holds, bindings) must never keep a healthy account out of rotation.
- **Every gate needs an exit.** Any state that blocks routing or background work must name what clears it and when. A state that only a request can clear needs that request to actually arrive.
- **Tests ship with the fix, failure case first,** asserting the prod fingerprint. Update a test that encoded the wrong rule; never delete it.
- **Leave the trail straight.** The same PR updates `docs/idea/` and `docs/changelog/unreleased.md` (`CHANGELOG.md` is only the index of `docs/changelog/`; one file per release). It does not bump the version or tag: releases are weekly (owner, 2026-11-26). The Monday `release-due` checkup (`.dz/schedules/release-due.md`) decides and files a **Release due** issue; whoever takes that issue opens the release PR and tags. The one off-cycle release is a fix for a published advisory rated high/critical (CVSS ≥ 7.0) or KEV-listed. Done means merged.

---

## Testing

- **Unit** — pure logic: routing selection, translation, quota math, cost estimation, env validation. No mocks, no clock, no network. Inject the snapshot.
- **Integration** — booted server, real HTTP, **mocked upstreams**. Assert a `UsageRecord` row per request, including failures.
- **NEVER hit a real provider in CI.** No live OAuth, no live inference, no real credential in a fixture, no real `claude` CLI subprocess — the Agent SDK is stubbed at the `query()` boundary.
- **Redaction is tested:** assert no credential material appears in a log line or error body.

---

## Reverse-engineered flows

**Claude Max/Pro login and refresh stay with the SDK / CLI** in a per-Account `CLAUDE_CONFIG_DIR`. Fast-mode wire research is documented in `docs/research/claude-wire.md`; retain redacted summaries only, never real credentials or raw captures in git.

- Client ids, scopes, authorization/token endpoints, required headers: **pinned constants, one file per provider** in `providers/`.
- Each constant carries a comment recording provenance (where the value came from) and blast radius (what breaks if the provider changes it).
- Expect drift. A provider changing its flow must touch exactly one file.

---

## Frontend

SolidJS SPA, `@solidjs/router`, TanStack Solid Query for server state. Vite build, static assets served by the same Hono process, same origin — no CORS.

- SCSS module per component (`Button.module.scss`). Tokens + mixins in a shared `styles/` entry. No global cascade beyond reset + tokens.
- CSS custom-property design tokens. **Semantic tokens only** (`--surface`, `--text-muted`, `--accent`, `--danger`). Never a raw hex in a component.
- Dark-first, light supported, one token set drives both.
- Density over decoration: operator console. Tables, sparklines, status dots. Data first, chrome second.
- Usage is a headline surface, not a tab afterthought: totals per key / account / pool / model, windowed (today / 7d / 30d / custom), charts, quota gauges, top-N, inline sparklines.
- Unavailable accounts show reset as absolute time **and** countdown, per window for Claude subs, labeled reported / estimated / unknown. `exhausted` shows "needs top-up", never a countdown. A manual **Re-check now** (per account and all-accounts) hits the same probe the half-open transition uses — one code path, server-side cooldown, last-checked timestamp always visible.
- `exhausted` accounts get a red dashboard banner, not a buried status.
- Destructive actions confirm and say exactly what breaks. Keys are named, listed, and their value is viewable/copyable any time — no "you will not see this again" warning.
- Keyboard reachable, focus-visible everywhere, `prefers-reduced-motion` honored.

---

## NEVER

- Read a Claude credential outside its selected Account ownership fence, independently refresh it, or patch the CLI. Direct inference is restricted to the documented fast transport (default on, `CLAUDE_FAST_MODE`).
- Let the Agent SDK execute a tool on the router host, enable its internal-MCP execution mode, rely on a blocklist or a default instead of a named allowlist, or drop `settingSources: []`. Tool calls go to the client — see non-negotiable 2.
- Return an upstream credential, refresh token, or OAuth code in any response, log, or error. (Three exceptions, nothing else: router keys are admin-retrievable on the authenticated admin plane; a router key is handed once, in the `POST /v1/connect/token` `200` body, to the client an operator approved; a vend Account's key is leased in the `POST /v1/leases` `201` body under rule 3.)
- Substitute, downgrade, or "optimize" the model the client asked for. Never move a named model onto `free`.
- Re-parse and re-serialize a same-dialect body, or buffer a stream before forwarding it.
- Put a Postgres query, a usage insert, or any blocking I/O on the request-critical path.
- Conflate rate-limited with out-of-credits, or re-test an `exhausted` account on any clock but the bounded one in rule 7 or, for a vend Account, its balance GET (and never by routing a request to it).
- Retry a request onto another account after bytes are on the wire — fail honestly.
- Hard-code a retention window, TTL, or interval.
- Add Redis/Dragonfly, BullMQ, a worker container, or a cron entry for background work — see non-goals in `docs/idea/`. Never schedule a refresh of our own for a Claude subscription account — the credential keepalive turn, which lets the CLI refresh, is the only exception.
- Hit a real provider from a test.
- Add multi-user, RBAC, billing, caching, or tool execution — see non-goals in `docs/idea/`.
- Force-push `main`. `--no-verify` on commits — fix the hook.

---

## Org

**Admissible owner handles: `sebyx07`, `ivndev001`.** A ruling is owner-authored only under one of those handles: `developerz-ai` is an org, and admin membership is not evidence a human wrote it. Adding a handle is a governance change.

---

## Note

Do not use git worktrees — work directly in this checkout. If a task needs subagents, run them as a team here: split the work into disjoint pieces so no two agents touch the same files.

---

## Reader notice

> **Every agent run on this repository loads CLAUDE.md as its project brain.** The PR body names this reader: any agent iteration begins by reading CLAUDE.md for stack, commands, structure and conventions. Non-negotiables lead; tables over prose. If a rule belongs in code (non-negotiable, convention, lint, type), it belongs here — never scattered in issue comments or separate docs that can drift. The same PR updates CLAUDE.md first; all other docs follow in the same change.
