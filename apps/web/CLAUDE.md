# developerz-ai/multi-ai-router — apps/web

> Workspace brain — established by the developerz.ai maintainer agent for the maintainers of this repository from this workspace, then owned by
> its maintainers. Correct it in place; setup never overwrites a brain that exists.

SolidJS operator console served by the API process at the same origin; depends on @multi-ai-router/core.

The gate is the repo root’s: `bin/check` (see the root `CLAUDE.md`).

## Structure

src/routes/ screens (overview, accounts, pools, keys, usage, settings, egress), src/components/, src/layout/, src/lib/, src/styles/ (SCSS modules + semantic CSS custom-property tokens); Vite build with `@solidjs/vite-plugin`. test/unit/solid-jsx-build.test.ts verifies JSX compiles with Babel 8 on the test side; ui-geometry/ and screenshots/ use a fixture-mocked admin API with no router or DB.

## Conventions

Dev server via `bun run --cwd apps/web dev` (Vite, port 5173); API on 8080. SCSS module per component, semantic tokens only, dark-first with light theme, no raw hex in components. Keyboard reachable, focus-visible, prefers-reduced-motion. Keys are revealable any time, destructive actions name what they break, exhausted accounts get a red banner and needs-top-up wording. bin/ui-geometry is a CI layout gate; bin/screenshots refreshes demo images. After a visual change run `bin/shots [screen…]` and look: every screen at phone, laptop and desktop width in both themes, plus a crop per section, into the gitignored `.shots/` (`index.html` is the gallery, the previous run is the baseline). It exits 1 on a layout fault. New screens go in `screenshots/shots-screens.ts`.

## Frontend

SolidJS SPA, `@solidjs/router`, TanStack Solid Query for server state. Vite build, static assets served by the same Hono process, same origin — no CORS.

- SCSS module per component (`Button.module.scss`). Tokens + mixins in a shared `styles/` entry. No global cascade beyond reset + tokens.
- CSS custom-property design tokens. **Semantic tokens only** (`--surface`, `--text-muted`, `--accent`, `--danger`). Never a raw hex in a component.
- Dark-first, light supported, one token set drives both.
- Density over decoration: operator console. Tables, sparklines, status dots. Data first, chrome second.
- Usage is a headline surface, not a tab afterthought: totals per key / account / pool / model, windowed (today / 7d / 30d / custom), charts, quota gauges, top-N, inline sparklines.
- Unavailable accounts show reset as absolute time **and** countdown, per window for Claude subs, labeled reported / estimated / unknown. `exhausted` shows "needs top-up", never a countdown. A manual **Re-check now** (per account and all-accounts) hits the same probe the half-open transition uses — one code path, server-side cooldown, last-checked timestamp always visible.
- `exhausted` accounts get a red dashboard banner, not a buried status.
- Destructive actions confirm and say exactly what breaks. Keys are named, listed, and their value is viewable/copyable any time — no "you will not see this again" warning.
- Keyboard reachable, focus-visible everywhere, `prefers-reduced-motion` honored.
