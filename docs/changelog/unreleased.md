# Unreleased

## Upgrade notes

- **Give the container 15 s more to stop.** The documented shutdown sum left out the step that ends the Claude CLIs an unfinished hand-over leaves (`BACKGROUND_SHUTDOWN_DRAIN_MS`). The defaults add up to 85 s, not 70, and the bundled `docker-compose.yml` now allows 90 s. With a ready grace of 5 s and a drain of 150 s it is 225 s: allow 230 where 2.103.0 said 215.
- **The router now spends a few requests of its own on Claude subscriptions**: one smallest turn per account when a new model is named somewhere, 100 a day at most. `MODEL_DISCOVERY_TRIES_PER_DAY=0` sends none.
- **Upstream errors for a model refused by name move** from `error_class="client_error"` to `"model_unsupported"` in `router_upstream_errors_total`. Adjust an alert that counts them.
- **The database gets much smaller.** Migration 0073 empties `usage_contributions`, over half of a busy database, and gives the disk back at once. It took half a second with 2.4 million receipts. A database that never ran 2.40 or newer reads its raw usage rows once, which can take longer. Stop replicas on 2.15 or older first: what they write during the upgrade is not counted.
- **`USAGE_ROLLUP_INTERVAL_MINUTES` and `USAGE_BACKFILL_FULL_SCAN_HOURS` are gone.** If still set, they are ignored. The `usage_rollup` task no longer runs, and its `router_task_*` series end.
- **Rolling back to 2.103.0 is safe.** It counts new requests once and shows whole past days correctly. Today shows only what it counted since the rollback, until you upgrade again.
- **`router_pool_serving_members` gains the label `pool_name`.** An alert that names every label of the series, or joins on all of them, needs it; one that aggregates by `pool_id` does not change.
- **Some values of `error_class` get more specific.** An error an upstream sends mid-stream is now named by the rule that read it, for example `anthropic:api_error` where it said `upstream_protocol_error`. Adjust an alert that counts that one.

## Added

- **A new Claude model lists itself.** A subscription has no model listing, so `GET /v1/models` showed what the image knew on the day it was built, and a client that picks from the listing never used a newer model. Now the hourly sweep lists one as soon as an account answers for it: a client already used it, or the router asked once because the Claude CLI or another account's listing names it. Only the accounts that answered list it, it survives a restart, and it leaves when the provider refuses it by name. No id is guessed, no alias changes meaning, and no request is renamed or moved. Size and price of such a model stay unknown until a release ships them. `MODEL_DISCOVERY_TRIES_PER_DAY`, `MODEL_DISCOVERY_RETRY_FIRST_DAYS` and `MODEL_DISCOVERY_RETRY_MAX_DAYS` bound the asking; migration 0072 adds the table `model_tries`. Pinned by `test/unit/models/discovery.test.ts`, `test/integration/model-discovery.test.ts` and `packages/db/test/integration/model-tries.test.ts`.
- Claude subscriptions list `claude-sonnet-5-6`. The CLI resolves `sonnet` to it but gives it no row of its own, so the id was on no listing. Its window (1M in, 128K out) and price ($2 / $10, cached reads $0.10) are in the shipped tables, and so are those of Mythos 5.2 and 5.1, which now have a published id.

- `bin/doctor` says what is wrong with a development machine and how to fix it. `bin/setup --reinstall` removes the package versions bun leaves behind.
- `bin/bench` drives a 500 KB agent conversation passed through with account preferences, and one sent to a Claude subscription, and `bench/baseline.json` has a row for each.

## Changed

- **Usage is counted once, by the row itself.** Each usage row also wrote a 650-byte receipt, kept for two years. Now one statement stores the row and adds it to its day. A flush takes 5 round trips instead of 13. No column holds a prompt or an answer, and `stored-content.test.ts` fails on a new text column until it says what it holds.
- `RETENTION_USAGE_DAYS` works in whole UTC days. For an older day only the day's total is left; a window that cuts such a day counts all of it, and `coverage.wholeDays` in `GET /api/admin/usage` says so, as does the Usage screen.
- **The console opens in about half the time.** Scripts and styles are compressed at build (Brotli and gzip) and a screen loads about 15 files instead of up to 60: Accounts went from 499 KB to 168 KB. The page answers `304` when it has not changed.
- **Less router time on long conversations sent to OpenRouter.** Adding an account's `provider` preferences or a key's price ceiling walked the whole transcript to find its first brace. It now reads only the opening: 0.45 ms less on a 500 KB body and 0.85 ms on 1 MB. Pinned by `test/unit/dataplane/provider-preferences.test.ts`.
- Chat-completions conversations sent to a Claude account cost about 5 to 10% less router time: tool-call arguments are no longer copied after they are parsed. An argument named `__proto__` now reaches the model's caller instead of being dropped.
- The body scan has one loop for text instead of two. Paragraphs scan about three times faster; a base64 image costs about 0.2 ms more per MB.
- Accounts lists a lost login first, in its group and on the page, ahead of an account that is out of credit.
- The Keys page shows the current setup commands: `npm i -g @developerz.ai/claudes` and `lol connect <url>`.
- CI: shorter release and upgrade tests, and the real PostgreSQL upgrade tests run only on pull requests that can affect them. A push to `main` always runs them.

## Fixed

- **A path that does not exist is a `404`.** `/env`, `/credentials.json`, `/actuator/env` and any other unknown path answered `200` with the console's page, which a scanner reads as a hit. Only the console's own screens get the page now. Pinned by `test/integration/spa.test.ts` and `apps/web/test/unit/routes.test.ts`.
- **One failed request no longer takes a console screen down.** Keys, the key-vending card, the device-code sign-in and the guided reconnect broke when their first read failed. Each now shows its error or carries on. Reconnect waits for the providers list instead of guessing the sign-in, and offers a retry when the list cannot be read.
- **A Claude request refused for its own content no longer cools a workspace member's account.** "You're out of extra usage. Ask your workspace admin…" was read as a missing 1M-context plan, so the account was cooled and the client got a retryable `429`. It is now `claude-sdk:extra-usage-gated`: the next account is asked, and a second such refusal ends as a `400`. Pinned by `test/unit/claude-sdk/request-attributable.test.ts` and `test/integration/claude-sdk-refusal-envelope.test.ts`.
- **An error an upstream sends mid-stream is read by the same rules as one sent before the stream starts.** An OpenRouter `400` after the first keepalive struck the account, a `429` counted against the whole account instead of the model, and the log line gave no reason. A reset time the provider states in such an error is kept too. Pinned by `test/integration/openrouter-stream-refusal.test.ts` and `test/unit/dataplane/relay-terminal.test.ts`.
- Hours and part-days of days counted before 2.16 showed zero attempts. They now show the stored rows, or the whole day's total when some of those rows are already deleted.
- `router_overhead_seconds` no longer counts the time a Claude request queued for a slot when that attempt was then refused or could not be prepared. Pinned by `test/unit/dataplane/chain.test.ts`.
- Console layout with many accounts and on small screens: filter chips wrap, account names in the list are readable at 1024px, the reset label on a spent week is legible, and table captions, proxy ports and the audit log are no longer cut.
- `bin/pg-upgrade-18-to-19` no longer calls a deployment with PostgreSQL 16 data a fresh installation: it names `bin/pg-upgrade-16-to-18`.

- **A release can no longer lose a ChatGPT login that is being refreshed.** Shutdown cut the token request on the wire. The provider takes a refresh token once, so a cut request could have spent it while the answer that replaces it was thrown away, and the account then needed a person. Now no refresh starts once the shutdown stops background work, and one already sent is answered and saved. Pinned by `test/unit/accounts/refresh-ordering.test.ts`.
- Shutdown waits for such a refresh as long as for any other background work (`BACKGROUND_SHUTDOWN_DRAIN_MS`). It used the HTTP drain, so with `SHUTDOWN_DRAIN_MS=150000` a silent token endpoint could hold the exit 135 s past the documented sum, where the orchestrator kills. Pinned by `test/unit/accounts/refresh-shutdown-bound.test.ts`, and the whole sum by `test/integration/image-pins.test.ts`.

## Documentation

- The README is a third of its length, with a quick start that was run as written. The reference material moved to `docs/`, and claims that no longer matched the code are corrected. `docs/idea/07-security.md` lists what the router stores and the places outside the database where conversation text can still end up.
