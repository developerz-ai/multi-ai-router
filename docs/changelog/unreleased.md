# Unreleased

### Added

- **`cost-tier` pool policy.** Spends by each account's `billing`: subscriptions until they filter out (spent window, cooldown), then metered, then free; `sticky` order within a tier. `RoutingPolicy` gains `cost-tier` (migration `0063_cost_tier`).
- **`free` billing class.** `accounts.billing` accepts `free`. An attempt on a free account books a measured `$0` (`cost_basis: metered`, `cost_estimate: 0.000000`) instead of `unknown`, whatever a shipped rate or the upstream's reported figure says.
- **Pool `freeTail`** (`free_tail`, default `false`). In a `cost-tier` pool, free members serve a named model only with it on, and then last; off, they serve only the `free` model name, and a named request only they could serve is a `404` naming the free tail. `GET /v1/models` lists nothing only a withheld free member serves. Console: a checkbox on the pool form when the policy is `cost-tier`.
- **`billing_class` on `GET /v1/models` and `GET /v1/models/:id`**, both shapes, always present: `subscription` | `metered` | `free`, the cheapest class among the accounts that would serve the model right now (the cheapest listing one when all are cooling).

### Changed

- **Console dependency set moved to SolidJS 2.0.3.** `solid-js` and `@solidjs/web` are pinned to 2.0.3; the DOM renderer, JSX namespace owner, build plugin (`@solidjs/vite-plugin` 3.x) and compiler (`@solidjs/babel-plugin` 2.x) are the new packages, and the console entry point and `Portal` import from `@solidjs/web`.
- **Console routing is `@solidjs/router` 2.0.1's config form.** The route tree is one `createRouter({ routes })` instance built from `CONSOLE_ROUTES`, and `AppShell` is a layout route, so `/login` renders outside it by construction rather than by a route-tree omission. Router 2 ships no `Router`/`Route`/`A` components: the shell's nav is plain `<a href>` with `aria-current` from `useLinkState`, and the compatibility shims that rendered `props.children` in their place are deleted — they discarded `path`/`component`, so the console would have mounted no route at all. `createEffect` is two-argument throughout (compute, apply).
- **`@tanstack/solid-query` moved to v6.** v5 relies on Solid 1 exports and calling conventions that changed in Solid 2. For example, `createRenderEffect` remains exported but has a different calling convention. Hook names are unchanged.

### Fixed

- Dependency advisory gate: `cross-spawn` pin 7.1.0 → 7.1.1 for GHSA-w3gc-668g-rf8f and `minimatch` pin 11.0.8 → 11.0.10 for GHSA-3924-r96c-gp9w, both root `package.json` overrides with the resolutions in `bun.lock`. The unchanged `bin/advisory` gate now assesses the updated lockfile as clean: `status: clean`, 0 findings, exit 0.
- **`bin/setup` handles contention on the dev database's default port 5433 when `ss` is available.** It observes the listener, selects the next free loopback port, and records `DEV_DB_PORT` and a matching managed `DATABASE_URL` in `.env` before starting the container. Without `ss`, setup tries the original port and Docker reports any bind failure. Existing custom URLs are preserved, the last top-level assignment is used, an empty effective URL is filled, and rewritten environment files remain private. An explicit `DEV_DB_PORT` still wins; a free 5433 is unchanged; the occupying service is never stopped or rebound.

- **Codex usage is recorded again on long sessions.** The Codex backend now states `response.usage.attribution.items`, a per-input-item token breakdown that grows with the conversation; once it outgrew the 64 KB salvage budget, the whole over-cap `response.completed` frame was refused (`upstream usage unread`, `salvageLoss: over-budget`) and the row landed with unknown tokens and cost — 759 successes in 24 h on one prod account (v2.87.1). The salvage scanner now drops any `usage` member over 4 KB (a breakdown, never a counter) instead of failing the frame, so the counters are read and priced. No migration, no env change.
