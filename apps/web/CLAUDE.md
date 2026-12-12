# developerz-ai/multi-ai-router — apps/web

> Workspace brain — established by the developerz.ai maintainer agent for the maintainers of this repository from this workspace, then owned by
> its maintainers. Correct it in place; setup never overwrites a brain that exists.

SolidJS operator console served by the API process at the same origin; depends on @multi-ai-router/core.

The gate is the repo root’s: `bin/check` (see the root `CLAUDE.md`).

## Structure

src/routes/ screens (overview, accounts, pools, keys, usage, settings, egress), src/components/, src/layout/, src/lib/, src/styles/ (SCSS modules + semantic CSS custom-property tokens); Vite build with `@solidjs/vite-plugin`. test/unit/solid-jsx-build.test.ts verifies JSX compiles with Babel 8 on the test side; ui-geometry/ and screenshots/ use a fixture-mocked admin API with no router or DB.

## Conventions

Dev server via `bun run --cwd apps/web dev` (Vite, port 5173); API on 8080. SCSS module per component, semantic tokens only, dark-first with light theme, no raw hex in components. Keyboard reachable, focus-visible, prefers-reduced-motion. Keys are revealable any time, destructive actions name what they break, exhausted accounts get a red banner and needs-top-up wording. bin/ui-geometry is a CI layout gate; bin/screenshots refreshes demo images. After a visual change run `bin/shots [screen…]` and look: every screen at phone, laptop and desktop width in both themes, plus a crop per section, into the gitignored `.shots/` (`index.html` is the gallery, the previous run is the baseline). It exits 1 on a layout fault. New screens go in `screenshots/shots-screens.ts`.
