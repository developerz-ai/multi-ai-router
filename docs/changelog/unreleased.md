# Unreleased

### Fixed

- **Scheduled-task run selection is deterministic.** `lastRun`, `lastSuccess` and `latestPerTask` break identical `startedAt` ties by a sequence allocated at begin, not by random run id or mutable heap position. Existing ties receive an arbitrary migration order because their original insertion order is unavailable.

### Changed

- **Console pins move to SolidJS 2.0.5.** `solid-js` and `@solidjs/web` go from 2.0.3 to 2.0.5 (patch releases; no source change). The compiler, build plugin, router and query packages were already at their current versions.
- **Hono 5.** `hono` moves from 4.13 to 5.0. Its Bun adapter is now the separate `@hono/bun` package, so `serveStatic` and `getConnInfo` import from there; no route or middleware changed.
- **Dependency refresh.** `postgres` 4.3, `@sentry/bun` 11.24, `vite` 8.4, `sass-embedded` 1.109, Babel 8.1.5, Playwright 1.65.2.
