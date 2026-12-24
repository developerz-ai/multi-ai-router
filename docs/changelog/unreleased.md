# Unreleased

## Added

- `GET /v1/providers` tells a key holder's client what it can show about the subscriptions behind its key. Each provider gains `billing` (its in-scope accounts by billing class), `windows` (per quota window: how many accounts report it, the mean share used, the earliest reset; a disabled or logged-out account is left out) and `usage` (requests, tokens and metered spend of the presenting key there since the start of the UTC day). Additive: every earlier field is unchanged. No account id or label, and no other key's numbers. `usage` is one indexed read, shared by a key's polls for `USAGE_SUMMARY_CACHE_SECONDS`; when the store is down or slower than `PROVIDERS_USAGE_TIMEOUT_MS` (new, default 1000) it is `null` and the listing still answers. No inference request runs any of it. Spec: `docs/idea/06-protocol-translation.md`. Pinned by `test/unit/dataplane/provider-listing.test.ts`, `test/unit/usage/key-day.test.ts` and `test/integration/providers-usage.test.ts`.

## Fixed

- A usage read over whole UTC days (the weekly report, a CSV export between two midnights) no longer reads those days' receipts from the database only to drop every one of them. The figures are the same. Pinned by `packages/db/test/unit/repositories/usage-history-source.test.ts`.

## Tooling

- `bin/test` runs three workers for every two cores, at most six, because most of the suite's time is spent waiting. `ROUTER_TEST_WORKERS=N` still sets the number.
- CI's Postgres keeps its data in RAM, and a pull request that cannot reach the PostgreSQL upgrade scripts skips the two tests that run them against real servers. `main` always runs both. The `test` check takes about half as long.
