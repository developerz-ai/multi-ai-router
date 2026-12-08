# Unreleased

### Added

- **`cost-tier` pool policy.** Spends by each account's `billing`: subscriptions until they filter out (spent window, cooldown), then metered, then free; `sticky` order within a tier. `RoutingPolicy` gains `cost-tier` (migration `0063_cost_tier`).
- **`free` billing class.** `accounts.billing` accepts `free`. An attempt on a free account books a measured `$0` (`cost_basis: metered`, `cost_estimate: 0.000000`) instead of `unknown`, whatever a shipped rate or the upstream's reported figure says.
- **Pool `freeTail`** (`free_tail`, default `false`). In a `cost-tier` pool, free members serve a named model only with it on, and then last; off, they serve only the `free` model name, and a named request only they could serve is a `404` naming the free tail. `GET /v1/models` lists nothing only a withheld free member serves. Console: a checkbox on the pool form when the policy is `cost-tier`.
- **`billing_class` on `GET /v1/models` and `GET /v1/models/:id`**, both shapes, always present: `subscription` | `metered` | `free`, the cheapest class among the accounts that would serve the model right now (the cheapest listing one when all are cooling).

### Changed

- **Console dependency set moved to SolidJS 2.0.3.** `solid-js` and `@solidjs/web` are pinned to 2.0.3; the DOM renderer, JSX namespace owner, build plugin (`@solidjs/vite-plugin` 3.x) and compiler (`@solidjs/babel-plugin` 2.x) are the new packages, and the console entry point and `Portal` import from `@solidjs/web`.
- **Console routing is `@solidjs/router` 2.0.1's config form.** The route tree is one `createRouter({ routes })` instance built from `CONSOLE_ROUTES`, and `AppShell` is a layout route, so `/login` renders outside it by construction rather than by a route-tree omission. Router 2 ships no `Router`/`Route`/`A` components: the shell's nav is plain `<a href>` with `aria-current` from `useLinkState`, and the compatibility shims that rendered `props.children` in their place are deleted — they discarded `path`/`component`, so the console would have mounted no route at all. `createEffect` is two-argument throughout (compute, apply).
- **`@tanstack/solid-query` moved to v6.** v5's build imports `mergeProps`, `batch`, `on`, `onMount`, `unwrap`, `reconcile`, `createRenderEffect`, `createComputed`, `createResource`, `isServer` and `createComponent` from `solid-js`, none of which Solid 2 exports; v6 is the line that binds to it. Hook names are unchanged.

### Fixed

- Dependency advisory gate: `cross-spawn` pin 7.1.0 → 7.1.1 for GHSA-w3gc-668g-rf8f and `minimatch` pin 11.0.8 → 11.0.10 for GHSA-3924-r96c-gp9w, both root `package.json` overrides with the resolutions in `bun.lock`. The unchanged `bin/advisory` gate now assesses the updated lockfile as clean: `status: clean`, 0 findings, exit 0.
