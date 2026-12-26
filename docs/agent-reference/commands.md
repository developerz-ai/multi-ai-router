# Every command in `bin/`

Each script explains itself in its first lines. `bin/doctor` says what is wrong with a machine. The everyday commands are
also in the root `CLAUDE.md`.

## Every day

| Task | Command |
|---|---|
| Prepare a clone, or repair one: install, `.env`, dev database, migrations | `bin/setup` |
| The same from an empty `node_modules`, which otherwise keeps every old package version. Nothing else may be running from the checkout. What is left is bun's machine-wide cache: `bun pm cache rm` | `bin/setup --reinstall` |
| What is wrong with this machine, each with its fix. Read-only, a second | `bin/doctor` |
| API and console, reloading | `bin/dev` |
| Tests: all, one file, what a change reaches | `bin/test` · `bin/test <pattern>` · `bin/test --changed` |
| While working, and the gate before a commit | `bin/check --fast` · `bin/check` |
| Lint and typecheck, typecheck alone, format | `bin/lint` · `bin/typecheck` · `bin/fmt` |
| Dev database: shell, apply, author and check migrations, start over | `bin/db psql` · `bin/db migrate` · `bin/db generate` · `bin/db check` · `bin/db reset` |
| Local admin sign-in and sessions | `bin/admin set-password` · `delete-password` · `revoke-sessions` |

## The console

| Task | Command |
|---|---|
| See every screen (phone, laptop, desktop, dark and light) after a change, with before and after and layout faults | `bin/shots` · `bin/shots usage phone` · `--open` for the gallery; writes the gitignored `.shots/` |
| Layout gate: headless Chromium against the built SPA and a mocked admin API. CI runs it | `bin/ui-geometry` |
| Every route in Solid's development build, failing on a console error. CI runs it | `bin/dev-console` |
| Refresh the README screenshots | `bin/screenshots` |

## Measuring and checking

| Task | Command |
|---|---|
| Overhead budget: p50/p95/p99 and added time to first token, against a stub upstream | `bin/bench` |
| Usage-summary, binding and Gemini thought-signature benches | `bin/bench-usage` · `bin/bench-binding` · `bin/bench-gemini-signature` |
| Dependency advisories: the lockfile against OSV.dev. Needs the network, so it is not in `bin/check`. Exit 1 is a finding, exit 2 an assessment that could not finish | `bin/advisory` |
| A deployed router, live | `bin/smoke` · `bin/smoke --url URL --model ID --key-env NAME` |
| A client's wire, for provider research | `bin/claude-trace` · `bin/opencode-trace` |

## Releasing

[`docs/RELEASING.md`](../RELEASING.md) has the order.

| Task | Command |
|---|---|
| Move the version everywhere, and the changelog with it | `bin/bump X.Y.Z` |
| The published `tag@sha256:…`, for deployment pins | `bin/bump --print-pin` |
| The tree agrees on one version, and the tag names it | `bin/verify-version` · `bin/verify-version v1.0.0` |
| The commit is on `main` and its CI passed. `release.yml` runs it | `GITHUB_REPOSITORY=developerz-ai/multi-ai-router bin/release-gate <sha>` |
| The deployable layout (`dist/`) without Docker, and the image | `bin/build` · `docker build -t multi-ai-router:dev .` |

## A deployment's data

| Task | Command |
|---|---|
| Move a PostgreSQL 18 volume (router 2.42.1 to 2.93) to the bundled 19 | `bin/pg-upgrade-18-to-19` · `--dev` for the dev volume |
| Move a PostgreSQL 16 volume (router 2.42.0 and older) straight to the bundled 19 | `bin/pg-upgrade-16-to-18` |

## Called by other scripts and CI

`bin/build-cli-owner` compiles the Linux CLI guardian. `bin/ci-native-prereqs`, `bin/ci-apt-mirror` and
`bin/ci-upgrade-tests` are steps of `ci.yml`. `bin/stop` leaves the shared dev database running, on purpose.
