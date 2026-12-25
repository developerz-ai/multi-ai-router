# More commands

Moved out of the root `CLAUDE.md`, which keeps the everyday ones and says when to read this.

| Task | Command |
|---|---|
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
