# Contributing

Multi AI Router is a self-hosted proxy: your tools speak the OpenAI or
Anthropic wire protocol to it, and it fans requests out across a pool of
provider accounts and API keys you configure. Contributions should keep that
single job sharp — see `CLAUDE.md` for the non-negotiables (many-accounts-
per-provider is the normal case, upstream credentials never leave the router,
the client picks the model and the router picks the account, and so on).
Read it before your first PR; it overrides any convention you'd otherwise
guess at.

## Getting started

```
bin/setup   # fresh clone → prereqs, install, OIDC-ready .env, dev Postgres, migrate
bin/dev     # each session: API + web, watch mode
bin/check   # before every commit: lint + typecheck + test + build
```

`bin/setup` generates the encryption key and development database URL, but it cannot invent an identity provider: the `ADMIN_OIDC_*` values it writes are placeholders. The app starts with them, but to sign in, run `bin/admin set-password` or point them at a real OIDC client as described in [`docs/idea/13-admin-oidc.md`](docs/idea/13-admin-oidc.md).

Those three commands are the house contract. If a task is worth running
twice, it belongs in `bin/`, not a one-off shell invocation copy-pasted into
a PR description.

Other commands you'll use often:

| Task | Command |
|---|---|
| Single test by pattern | `bin/test <pattern>` |
| Only the tests your change reaches | `bin/test --changed` · `bin/test --changed=origin/main` |
| Inner loop: lint + typecheck + changed tests (not the gate) | `bin/check --fast` |
| Lint only | `bin/lint` |
| Format | `bin/fmt` |
| Dev DB shell / migrate / reset | `bin/db psql` · `bin/db migrate` · `bin/db reset` |
| Overhead budget (p50/p95/p99 + TTFT) | `bin/bench` |
| Version agrees everywhere, and with a tag | `bin/verify-version [vX.Y.Z]` |
| Move the version everywhere at once | `bin/bump X.Y.Z` · `bin/bump --print-pin` for the published image pin |

## Workflow

- One PR per change. Keep it small enough to review in one pass; a PR that
  mixes an unrelated refactor with the actual fix gets sent back.
- **A behavior change updates `docs/idea/` in the same PR.** The spec under
  `docs/idea/` is the source of truth for what the router does — a shipped
  feature the docs don't describe, or a doc describing something unshipped,
  is a bug either way.
- Match existing patterns before introducing a new one. Check
  `docs/reusable-code.md` before writing a helper — the second real
  implementation earns an abstraction, not the first.
- Files stay ≤300 LOC, split by responsibility. Thin routes, fat services;
  repositories own all SQL.
- Run `bin/check` before every commit. It refuses to run without a
  `DATABASE_URL` that answers, or a package registry it can reach (exit `75`: not graded, as opposed to `1`: red),
  so it can never pass locally on fewer tests than CI runs.
  The refusal is enforced from inside the run — `bun test` reads `.env.test`
  and ignores `.env.local`, the reverse of every other `bun` invocation, so a
  shell-side check would police a value the suites never see. If the gate says
  you have no database and `.env` says otherwise, `bin/lib/database-url` prints
  the one the run actually uses.
- New unit tests are pure — no mocks, no clock, no network; inject the
  snapshot. New integration tests boot a real server over real HTTP against
  **mocked** upstreams — never a real provider, real OAuth, a live `claude`
  CLI subprocess, or a real credential in a fixture.
- `apps/api/test/integration/claude-sdk-security.test.ts` is a security
  regression gate. Never skip, quarantine, or relax it.

## Commit and PR expectations

- Conventional-ish prefixes (`feat:`, `fix:`, `test:`, `docs:`, `ci:`,
  `perf:`, `dx:`) matching this repo's existing history — `git log
  --oneline` is the style guide.
- PR description explains *why*, not just *what* — the diff already shows
  what changed.
- A merge needs the required status checks on `main` green, with the branch
  up to date with `main` (protection is strict): `bench`, `build`, `image`,
  `lint`, `test`, `typecheck` and `ui-geometry`, plus the `developerz.ai review`
  check a branch ruleset adds. No human review approval is required.
  Gates — a red one fails the workflow: `lint`, `typecheck`, `test`, `build`,
  `ui-geometry`, `image` and `advisory`. `advisory` is not a required check
  for a merge, but it turns `main` red and the release gate refuses a tag
  without it, so a red one is a finding to fix before the next release.
  `bench` is a report: its job is `continue-on-error: true` and does not fail
  the workflow, yet it is a required check, so a red `bench` check can still
  hold the merge until it is re-run green, and a regression in
  `router_overhead_seconds` is a bug either way, so run
  `bin/bench`. `bin/check` runs the offline subset locally (lint, typecheck,
  test, build): the advisory gate needs the network and the ui-geometry
  layout gate needs a browser, so neither belongs in a local gate. The list
  is recorded in [`.github/SETTINGS.md`](.github/SETTINGS.md); read the
  required checks at merge time
  (`gh api repos/developerz-ai/multi-ai-router/branches/main/protection` and
  `…/rules/branches/main`) rather than trusting a remembered job list.

## Version bumps

A PR adds its entry to `docs/changelog/unreleased.md` (`CHANGELOG.md` is the index of
`docs/changelog/`, one file per release) and does not
bump the version. Releases are weekly (owner, 2026-11-26): the Monday
`release-due` checkup (`.dz/schedules/release-due.md`) judges the window and
files a **Release due** issue; whoever takes it opens the release PR, which bumps the version in every file `docs/RELEASING.md` step 1
lists, with `bin/verify-version` proving the tree agrees with itself. The one
off-cycle release is a fix for a published advisory rated high or critical,
or KEV-listed, cut only when the owner asks for it. Which digit the release moves is a
rule, not a mood (#258), read off everything in `docs/changelog/unreleased.md`:

- An **addition** takes a **minor** bump (`2.37.9` → `2.38.0`): a new price
  row, a new endpoint, a new env knob, a new provider — anything that ships
  a capability that was not there before.
- **Fixes, docs, tests and refactors** take a **patch** bump (`2.37.9` →
  `2.37.10`): a change that adds no capability.

A release whose changelog section holds an `Added` while its version moves a
patch is wrong whichever way it happened — a price row once shipped as a
patch (#256) — so read the digit off the changelog groups before bumping.

## Non-negotiables

The full list — how Claude subscriptions are served, tool
execution never on the router host, credentials never leaving the router,
`cooling_down` vs `exhausted`, pure routing/translation/quota functions, the
<5ms overhead budget, and more — lives in `CLAUDE.md` at the repo root.
Read it. It is not optional context; it is enforced in review.

## Reporting a bug or requesting a feature

Use the issue templates — `.github/ISSUE_TEMPLATE/bug_report.yml` or
`feature_request.yml`. For a security issue, do not open a public issue; see
`SECURITY.md`.
