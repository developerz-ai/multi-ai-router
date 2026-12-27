# Unreleased

- The usage grouping regression now detects repeated per-row scans with counted point reads,
  independent of shared-runner scheduling. It preserves the full 100-row, 400-bucket assertions
  and checks a quadratic negative control instead of taking the best of ten timed runs.

## Added

- **A router can have a name of its own.** `ROUTER_NAME="Acme Multi AI Router"` is what the console says instead of `multi-ai-router`: in the navigation, on the sign-in and connect pages and in the browser tab, so two consoles in two tabs are told apart. Unset, nothing changes. Pinned by `test/integration/spa.test.ts` and `test/unit/env.test.ts`.
