# Unreleased

### Fixed

- **Scheduled-task run selection is deterministic.** `lastRun`, `lastSuccess` and `latestPerTask` break identical `startedAt` ties by a sequence allocated at begin, not by random run id or mutable heap position. Existing ties receive an arbitrary migration order because their original insertion order is unavailable.

### Changed

- **Handoff requests keep their order.** New successors replace older pending requests, while retries by a previously registered successor cannot displace a newer one. Requester history resets when the lease generation changes.
- **Two-pod ownership handoff keeps `/readyz` serving through an image update.** A starting replica asks the live incumbent to drain its `account_replica_leases` voluntarily (migration `0066` adds `handoff_owner` / `handoff_requested_at`); the incumbent closes admission, drains, and releases on its next heartbeat, with no dependency on Kubernetes terminating it first. `/readyz` returns `503` with reason `account ownership handoff pending` until the replacement owns every config-dir account, then `200` from an ever-ready latch; a fresh install with zero accounts stays `200`. One login or credential refresh per `CLAUDE_CONFIG_DIR` across both processes is still enforced by the generation-fenced lease, the Postgres credential-refresh advisory lock and the session claim (tests: `apps/api/test/integration/replica-ownership.test.ts`, `packages/db/test/integration/account-replica-lease-handoff.test.ts`).
- **Rehearsal: zero service-level 503s through a two-pod rollout.** Local HTTP `/readyz` endpoints were probed independently at roughly one-second intervals across a simulated same-node handoff over shared storage: every probe found at least one ready endpoint, while the replacement correctly returned 503 until it acquired ownership. Harness: `apps/api/test/integration/handoff-readyz-rehearsal.test.ts`; deployment and per-replica rate-limit tradeoffs are documented in `docs/idea/09-deployment.md`. This is not a Kubernetes Service rehearsal.
- **Console pins move to SolidJS 2.0.5.** `solid-js` and `@solidjs/web` go from 2.0.3 to 2.0.5 (patch releases; no source change). The compiler, build plugin, router and query packages were already at their current versions.
- **Hono 5.** `hono` moves from 4.13 to 5.0. Its Bun adapter is now the separate `@hono/bun` package, so `serveStatic` and `getConnInfo` import from there; no route or middleware changed.
- **Dependency refresh.** `postgres` 4.3, `@sentry/bun` 11.24, `vite` 8.4, `sass-embedded` 1.109, Babel 8.1.5, Playwright 1.65.2.
