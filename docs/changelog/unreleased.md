# Unreleased

### Added

- Account cards and the account detail pane show the provider-stated prepaid balance (owner ask, 2026-12-05). A new `balance_read` scheduler task (`BALANCE_READ_INTERVAL_MINUTES`, default 30; `BALANCE_READ_BATCH_SIZE`, default 25) reads each account's balance endpoint off the request path, through `runAttempt`, and stores one row per currency in `account_balances` with its `fetched_at` (migration 0062, additive; adds the `balance_read` task enum value). The account view carries `balance`: `unsupported`, `unknown`, or `read` with every currency, `fetchedAt` and a `stale` flag past two intervals; the console prints "unknown" where nothing was read, never `$0.00`. Display only: routing never reads it. A read is stamped when its request starts, re-checks the account just before the call, logs only fixed reason codes, and refuses a currency that is not ISO 4217-shaped. Drivers: `deepseek` (`GET /user/balance`). OpenRouter stays `unknown`: its `GET /api/v1/credits` takes a management key, which cannot serve inference. Spec: `docs/idea/03-providers.md`.

### Fixed

- A z.ai, OpenRouter, MiniMax, Kimi or opencode-go Account whose base-URL override is on the provider's own origin (z.ai's documented `https://api.z.ai/api/anthropic`, for one) now gets its plan quota read. Any override at all used to drop the read, so such an Account never showed its percentage or reset. An override on another origin is still never sent the key. Pinned by `apps/api/test/unit/providers/balance-read.test.ts`.
