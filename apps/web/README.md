# `@multi-ai-router/web`

The SolidJS admin console: a Vite SPA the operator uses to attach accounts, mint keys, and read usage.

## What it owns

Rendering and client-side state. Nothing else.

| Belongs here | Does not |
|---|---|
| Route shell, layout, components, SCSS modules, design tokens | Business logic — routing policy, quota math, cost estimation. Those are pure functions in `apps/api` and `packages/core` |
| Server state via TanStack Solid Query, keyed to admin endpoints | Its own copy of a domain rule. The API's answer is the answer |
| Presentation mapping (status → token, timestamp → countdown) | Any credential. The SPA never holds a router key or an upstream token |
| Display order, labels, wording | The **vocabulary** itself. `AccountStatus`, `ResetSource` and friends come from `@multi-ai-router/core` and are never restated here |

Built output is served as static assets by the Hono process, **same origin**. That is why cookie auth
and CSRF work with no CORS layer anywhere — and why the dev server proxies rather than allowing
cross-origin requests.

## Layout

```
apps/web/
├── index.html              Vite entry; mounts #root
├── vite.config.ts          solid plugin, dist output, dev proxy → :8080
├── tsconfig.json           DOM overrides on top of tsconfig.base.json
├── src/
│   ├── main.tsx            render() under QueryClientProvider
│   ├── App.tsx             maps the route table onto <Route> elements
│   ├── lib/
│   │   ├── routes.ts       lazy route table — one chunk per screen
│   │   ├── query.ts        the TanStack Query client, configured once
│   │   ├── api/            the only place that knows about fetch — see below
│   │   ├── queries/        one hook module per resource + the query-key factory
│   │   └── …               pure mappers and formatters
│   ├── routes/             one default-exported component per screen
│   │   └── <screen>/       that screen's tables and dialogs
│   ├── layout/             AppLayout: sidebar/drawer, session guard, theme
│   ├── components/         shared UI: Table, StatusDot, Modal, Button, …
│   └── styles/             the only global CSS — see below
└── test/unit/              bun:test — pure modules, and components mounted on happy-dom
```

`src/styles/` is split by reason to change, not by convenience:

| File | Contains, and nothing else |
|---|---|
| `_tokens.scss` | Custom-property declarations. The two scheme mixins exist only so one token set can be declared twice |
| `_breakpoints.scss` | The `$breakpoints` map and the `respond-to` / `respond-to-fine` mixins built from it |
| `_mixins.scss` | Reusable patterns. Depends on `_breakpoints`; declares no tokens |
| `reset.scss` | Element reset and the document shell. The only place bare element selectors are allowed |
| `global.scss` | The entry barrel `main.tsx` imports: tokens, then reset |

Every screen is `lazy(() => import(...))`: one file per screen, and one file for what two or more of
them share. The login page loads its own screen and the shared file, never another screen. The build
writes a `.br` and a `.gz` beside each script and stylesheet, and the router sends those.

`routes.ts` is the single source of truth for both the router and the sidebar — a nav entry and a
route cannot drift apart.
A new screen's path also goes in `apps/api/src/routes/console-paths.ts`: the router answers those
paths with the page and every other with a `404`, and `routes.test.ts` fails when the two differ.

## Routes

Every screen below renders live admin data.

| Path | Screen | What it shows |
|---|---|---|
| `/login` | Sign-in | Outside the shell. **Sign in with SSO**, the password form (posts to `/api/admin/auth/login`), or both, whichever the router offers; `?next=` returns you to the surface your session expired on |
| `/connect` | Connect a client | Outside the shell, and not in the nav: a client's terminal links here with `?code=`. Shows who asks and the code to compare, then what the key may use (Everything, Pools or Accounts, nothing preselected) and its name; Approve or Deny. Without a code, a field for it |
| `/` | Overview | Live account/pool/key counts, accounts-by-status, and a **red banner naming every `exhausted` account** |
| `/accounts` | Accounts | Cards or a List of one row per account (View, remembered per browser). Status, availability, credential kind, re-check per account and for all, add, **edit** (label, credential rotation, endpoint, dialect, model set and aliases, weight, priority), disable, delete |
| `/pools` | Pools | Membership, policy, overflow account, and how many members are routable *now* |
| `/keys` | Keys | Named, scoped, mint, **edit** (name, scope, rate limit, expiry — never the value), revoke, delete — and **reveal, any time, no shown-once flow** |
| `/usage` | Usage | Any dimension × any window, from `GET /api/admin/usage`. Requests and attempts, and metered and notional spend, are shown as separate measures and never summed |
| `/settings` | Settings | Price table and overrides, retention and boot settings, task health, weekly report, egress proxies, audit log |
| `*` | Not found | Inside the layout |

## Server state

Three layers, and the boundary between them is the point.

| Layer | Owns |
|---|---|
| `lib/api/client.ts` | The only `fetch` in the app. Prefixes `/api/admin`, sets `credentials: "same-origin"`, puts `x-csrf-token` on **every** mutating method, and turns a non-2xx into an `ApiError` carrying the server's own sentence. A write refused with `csrf_token_invalid` (another tab signed in again) re-reads the token and is sent once more, unless the session now belongs to another operator: then this tab sends no change at all and `OperatorGate` closes the screen until a reload. No other failure is ever resent. An answer asked for before a sign-in or sign-out on this tab never touches the session after it (`currentSignIn`) |
| `lib/api/<resource>.ts` | One module per endpoint group, plus the wire types — declared here, never imported from `apps/api`. The shared *vocabulary* still comes from `@multi-ai-router/core` |
| `lib/queries/<resource>.ts` | The TanStack hooks and their invalidation. Keys come from `queryKeys` in `lib/queries/query-keys.ts` and are never written inline |

Three rules worth stating because they are easy to get wrong:

- **A 401 anywhere is a session event, not a page error.** `client.ts` flips one `sessionLost`
  signal; `createSessionRedirect` (`lib/session-redirect.ts`) is the only effect that reads it and
  routes to `/login?next=…`, query included. `AppLayout` and `/connect` each run it once. No route
  decides for itself what its own 401 means.
- **`queryKeys.<resource>.root()` is a prefix of every key beneath it**, which is what makes
  `invalidateQueries({ queryKey: root })` catch the filtered lists and the details too. A unit test
  asserts the prefix relation.
- **Invalidation crosses resources where the data does.** An account write invalidates pools,
  because `PoolMemberView` embeds the account's label and status; an account or pool delete also
  invalidates keys, because scope targets cascade.

`QueryBoundary` renders the states of a read — `TableSkeleton`, `ErrorState` with a retry, content, and
content under an `ErrorState` when a *refresh* failed. A failed refetch keeps its data, so a screen reads
`loadedData(query)`, never `query.isSuccess`: gated on success, one failed poll blanked the page.

One action on many rows goes through `createRowRuns`, not a bare mutation: a mutation observer reports
its latest call only, so a second press would take the first row's spinner, error and callbacks.

## Running it

| Command | Effect |
|---|---|
| `bun run dev` | Vite on `:5173`, proxying `/api`, `/v1`, `/healthz`, `/readyz`, `/metrics` and `/.well-known/oauth-authorization-server` to the API on `:8080` |
| `bun run build` | Vite build → `apps/web/dist` |
| `bun run preview` | Serve the built bundle locally |

The proxy prefixes are the ones the API actually mounts — `ADMIN_*_BASE_PATH` is `/api/admin/<group>`
for every admin group, so `/api` covers them all. A prefix that is *nearly* right fails silently:
the request lands on Vite's own 404 and reads as a broken API rather than a broken config.

`bin/dev` at the repo root starts this and the API together. **The image is assembled by the root
`bin/build`, which places the bundle at `dist/web/`** — building this package in isolation writes
`apps/web/dist` and stops there.

## Navigation and responsive strategy

**Mobile-first, literally.** Base styles are the phone layout; every media query is `min-width`.
There is no `max-width` query in the codebase — wider viewports *add* the sidebar rather than
narrower ones taking it away.

| Width | Navigation |
|---|---|
| Base | Sticky top bar with a hamburger; the nav is an off-canvas drawer over a scrim |
| ≥ `48rem` | The same nav element becomes a permanent full-height vertical sidebar; the top bar is `display: none` |

One `<nav>` serves both. Nothing is duplicated, so a link cannot exist in one layout and not the
other. The sidebar is `position: sticky` inside its own grid column rather than `fixed`: it behaves
like a fixed rail but still occupies layout, so `main` needs no compensating margin.

**Why a drawer and not a bottom bar.** A bottom bar is the better pattern at three to five
destinations. This console has six plus a theme control, which is past the point where a bottom bar
starts truncating labels or hiding items behind "More" — and truncated labels are exactly wrong for
a tool where `/pools` and `/keys` mean specific things. The drawer holds all six at full label width
with room for the icon.

Drawer behaviour, all verified in a browser at 320px:

| Requirement | How |
|---|---|
| Toggle is keyboard reachable and named | Real `<button>` with `aria-expanded`, `aria-controls`, and a label that flips between "Open/Close navigation" |
| Focus trapped while open | `createFocusTrap` cycles Tab within the drawer; focus moves to the first link on open |
| Focus restored on close | Returns to the hamburger, via the trap's `restoreTo` |
| `Escape` closes | Handled in the trap's keydown listener |
| Hidden from the a11y tree when closed | `visibility: hidden` (not merely offscreen) plus the `inert` attribute. `inert` is applied only below the breakpoint — a sidebar is never inert |
| No scroll trap | The page is locked only while open and released deterministically on close *and* on unmount; the drawer scrolls itself with `overscroll-behavior: contain` |

The `visibility` transition is asymmetric, which is load-bearing: opening flips it immediately
because `.focus()` is a no-op on a `visibility: hidden` element, while closing delays the flip until
the slide-out finishes. Getting this wrong silently breaks the focus trap — it did, once.

### Cards for accounts, keys and pools

Accounts, keys and pools are **cards**, not tables (#557, #559, #562). The earlier decision went the
other way — one record per screen seemed to destroy the comparison the operator came for — and the
cards are built so that it does not:

- **Grouped.** Accounts sit under a header per provider ("5 accounts · 3 routable", the next login
  expiry, Reconnect all); keys under their state. The group header carries the comparison a column
  used to: how many, how many serve, which one is worst.
- **A status hero.** Each card leads with the one answer its state needs, big: a cooling account's
  countdown and the local time it is back, "Needs top-up" in words (never digits) for an exhausted
  one, "Login expired" with a dashed outline for a lost login, the tightest window's headroom for a
  healthy one. That reads faster across twelve cards than a column of mixed resets did.
- **Aligned rows.** Every card draws its quota windows as the same label / bar / % / reset row
  (`QuotaWindowRow`), at the same width in a regular grid, so the 5h bars of five subscriptions line
  up and compare at a glance.
- **Nothing lost.** What a column held is on the card or one press into its overflow `Menu`; the
  ARIA menu-button pattern keeps that press keyboard-reachable.

Cards are keyed by id, so a poll updates a card in place and never drops an open menu or a
half-typed test model. At 390px the grid is one column, the filter chips scroll sideways inside
their own row, and the page itself never scrolls horizontally; `bin/ui-geometry` holds that, along
with every cost block staying inside its card and clear of the header pill. Tables remain where a
list really is tabular: usage breakdowns, recent attempts, audit.

## Design system

Semantic tokens only. A raw hex in a component is a bug; the palette lives in one file.

| Token | Use |
|---|---|
| `--surface` / `--surface-raised` / `--surface-overlay` / `--surface-sunken` | Page, card, floating, recessed |
| `--text` / `--text-muted` / `--text-subtle` | Body; secondary; tertiary (group labels, quiet metadata) |
| `--border` / `--border-strong` / `--hairline` | Separators between things; emphasised edges; separators inside a pane |
| `--accent` / `--accent-soft` / `--accent-contrast` | Interactive and focus ring; active tint; text on accent |
| `--surface-selected` | A selected list line or palette item (the accent as a quieter tint) |
| `--ok` / `--warn` / `--danger` | `active`; `cooling_down`; `exhausted` and `needs_reauth` |
| `--ok-soft` / `--warn-soft` / `--danger-soft` | Each status tone as a wash, behind a card's status hero |
| `--on-solid` | Text on a solid status fill (the urgent count, a Reconnect or Top up button) |
| `--lane-track` / `--fresh` / `--focus-strip` | Capacity timeline: the empty track; capacity after a reset; the zoomed next-12-hours strip. "Now" is `--accent` |
| `--heat-0…4` / `--eheat-1…4` | Usage heatmaps: a quiet day, then requests on the accent ramp, errors on the danger ramp. Step 1 clears 3:1 on the card |
| `--hatch` | Diagonal hatching in `currentColor`: notional spend, a spent quota window |
| `--scrim`, `--shadow-1`, `--shadow-2` | Modal backdrop; the only two elevation levels |
| `--space-1…8`, `--radius-1/2/full`, `--text-xs…2xl`, `--weight-*`, `--line-*`, `--tracking-*` | The scales. Nothing in a component is an off-scale magic number |
| `--duration-fast/base/drawer`, `--ease-out` | Motion. Nothing exceeds 200ms |

`_tokens.scss` defines both schemes from one pair of mixins: dark on `:root` (dark-first), light
under `@media (prefers-color-scheme: light)`, then `:root[data-theme="dark"|"light"]`. The attribute
selectors outrank bare `:root` on specificity, inside the media query as well as outside, so an
explicit choice wins in **both** directions — dark OS + light chosen, and the reverse. `"system"`
removes the attribute rather than writing a value.

**Contrast is checked, not assumed.** `test/unit/contrast.test.ts` reads `_tokens.scss` and computes
it, both schemes: every text token clears WCAG AA (4.5:1) on every surface and on the tints composed at
runtime (a danger or warn banner, a selected segment or line, a status wash, a timeline bar's track,
fresh stretch and focus strip), text on a solid status fill clears it too, and `--border-strong` and the focus ring clear 3:1. A control's edge is `--border-strong`; `--border` is for separators, which nobody has to find to
use. The light `--accent`, `--ok`, `--warn` and `--danger` are darker than their dark-scheme twins for
this reason.

**Explanations are printed.** A page's purpose is `PageHeader`'s `subtitle`, one line under the
title; a table's `caption` is printed above its header and also names its scroll region for
assistive tech. Labels (table headers, field labels, tile labels) are sentence case; only status
pills keep capitals.

`reset.scss` is the only other global sheet: focus-visible is restyled and never removed, and
`prefers-reduced-motion: reduce` neutralises transitions and animations app-wide. The skeleton
shimmer additionally drops its gradient under that query, because a clamped animation would
otherwise freeze mid-sweep.

### SCSS rules

1. **One module, one component.** `Foo.module.scss` styles `Foo` only. A parent styles the *slot* it
   provides (`.navFooter` is `display: grid`) and never reaches into a child's rules.
2. **Class-scoped only.** No bare element selectors outside `reset.scss`; no `:global`; no
   `!important`. All three are grep-enforceable and currently return nothing.
3. **Extend by variant or token**, never by editing an existing rule. Every colour, radius, shadow
   and spacing value in a component is a `var(--…)`.
4. **A visual pattern earns a mixin on its third caller.** `overlay` was deleted for having one —
   the drawer writes its two elevation declarations out. **Accessibility and interaction policies
   are the deliberate exception** and are centralised on first use: `focus-ring`, `visually-hidden`
   and `tappable` each have two callers, because two components disagreeing about focus or touch
   target size is a defect, not a style difference.
5. **Mixins take only what they vary on.** `numeric` was split into `tabular-figures` (the digits)
   and `numeric` (digits + column alignment) so a headline figure can take the first without
   inheriting `text-align: right`.

> **Deliberate deviation from the org standard.** `docs/stack/frontend-solidjs.md` specifies
> Tailwind. This app uses SCSS modules + CSS custom properties because the operator chose it
> explicitly, and `CLAUDE.md` records it as the project stack. Not an oversight — do not "fix" it.

## Solid idioms

Non-negotiable in every component here, because this scaffold is what future components get copied
from.

| Rule | Why |
|---|---|
| Never destructure props | Destructuring reads once and severs the prop from the reactive graph permanently. Use `props.x`; `mergeProps` for defaults, `splitProps` to separate |
| Control flow is components | `<Show>`, `<For>`, `<Switch>`/`<Match>` — not `&&`, a ternary, or `.map()`. `<For>` is keyed by reference, which is what lists of objects want; `<Index>` only when position *is* the identity |
| Derived values are `createMemo` | Not recomputed in the component body, not a plain function called three times in one template |
| `createEffect` is a last resort | Only for syncing to something outside the reactive graph — `ThemeToggle` writing `data-theme` onto `<html>`, or a form seeding its fields when it opens. It is not `useEffect`; never derive state with it |

One deliberate exception: `App.tsx` uses `.map()` over the route table. The router walks its children
once at setup to build the match tree and cannot walk a `<For>` memo — and a static route table is
configuration, not reactive data.

## Testing

```
bin/test apps/web
```

Two kinds of suite live here. The `.ts` suites are DOM-free — pure mappers and formatters, with the
clock injected (`describeReset(input, nowMs)`, `formatRelative(iso, nowMs)`), never read inside. The
`.tsx` suites under `test/unit/` **mount real components**; component tests are not deferred.

| File | Asserts |
|---|---|
| `account-status`, `reset-countdown`, `theme` | The presentation rules: `exhausted` never gets a countdown, a status added to core has a presentation |
| `routes` | The route table, and that `?next=` cannot redirect off this origin |
| `connect-code`, `connect-access`, `ConnectRoute` | A client's code in any spelling; nothing granted that was not ticked, and what is ticked is what is sent; the code surviving the login page and single sign-on |
| `api-client` | Every mutating method carries `x-csrf-token`; absent filters are dropped, not serialised |
| `api-errors` | Both error shapes parse; a failure always renders as a sentence, never a bare status |
| `query-keys` | Every key is prefixed by its resource root, and the roots are disjoint |
| `format`, `usage`, `usage-summary-wire` | Number and time formatting; which breakdown each control reads; an unmeasured percentile stays null through the parse |
| `core-imports` | No source here takes a runtime value from the core barrel, so Zod stays out of the bundle |
| the `.tsx` suites | Mounted components — the tables, the dialogs, the route screens — against happy-dom, with real reactivity |
| `solid-jsx-build` | The Solid JSX compile itself, on Babel 8, and the declared ranges that let the shipped build use it too |

### The Solid JSX build

`bunfig.toml` preloads `apps/web/test/support/solid-plugin.ts` for every `bun test` in the repo, and
that plugin is the whole harness: the `.tsx` suites compile and mount because of it, not because of
a per-suite setup.

- **The transform is Babel 8**, running `@solidjs/babel-plugin` over every `.tsx` file Bun loads: the
  same compiler `@solidjs/vite-plugin` runs for the shipped build.
- **The client build, not the server one.** Bun resolves `solid-js` and `@solidjs/web` to their
  *server* builds, where nothing is reactive and nothing reaches the DOM. The plugin hooks `onLoad`
  for those resolved files and serves the client build's source instead: same path, other contents.
- **A stub loader for `*.module.scss`**, `@happy-dom/global-registrator`, and patches for what
  happy-dom parses differently from a browser (table fragments in a `<template>`, falsy
  `textContent`). The plugin's header lists each one and why.

`solid-jsx-build` (`test/unit/solid-jsx-build.test.ts`) compiles JSX through that step, asserts the
output is Solid DOM output, and asserts that the declared ranges of `@solidjs/vite-plugin` and
`@solidjs/babel-plugin` admit Babel 8, so both compilers stay on one major.

## Gotchas

| | |
|---|---|
| tsconfig | This package **replaces** `lib` and `types` from `tsconfig.base.json`. The base targets Bun: no `DOM` lib, `types: ["bun"]`. Extending without overriding both fails to type-check |
| Class names | CSS-module lookups are `string \| undefined` under `noUncheckedIndexedAccess`. Template concatenation emits the literal `"undefined"` into `class` — use `cx()` from `src/lib/cx.ts` |
| Status colour | Colour never carries meaning alone. `needs_reauth` and `exhausted` share `--danger` and differ by dot fill (hollow vs. solid) plus label; `cooling_down` (`--warn`) is never folded in with either |
| Reset display | `exhausted` shows "needs top-up" and never a countdown, and a reset whose source is `unknown` shows no countdown at all |
| Breakpoint duplication | `48rem` lives in `_breakpoints.scss` *and* in `lib/media.ts` as `SIDEBAR_QUERY`. The focus trap must know when the drawer stops being modal, and CSS cannot hand a value to JS. Change both; no test catches this |
| Domain enums | Import them from `@multi-ai-router/core`, as **types only** — `import type { AccountStatus }`. A value import of a Zod enum drags Zod into the browser bundle (about 27 kB gzip). The few runtime values a screen needs (`QUOTA_WINDOW_SPAN_MS`, `isIsoDateTime`, …) come from `@multi-ai-router/core/browser`, which imports no package; `core-imports.test.ts` fails on a value import of the barrel. Where an ordered list is needed, `STATUS_DISPLAY_ORDER` is presentation data, `satisfies`-checked against core's union and permutation-tested against `AccountStatus.options` |
| No fallback branches on an enum | The reset-source bug was a ternary whose `else` silently relabeled anything unrecognised as "estimated". Map enum values through an exhaustive `Record` so a new member fails the build instead |
| tsc emit | A composite project may not set `noEmit`, so type-check declarations land in the gitignored `dist-types/`. Vite emits the real bundle |
| Lazy routes | `lazy()` needs a **default** export. Screens in `routes/` and `AppLayout` export default for that reason; everything else in `src/` uses named exports |

## See also

- [`docs/idea/08-observability.md`](../../docs/idea/08-observability.md) — what the usage, quota and
  reset surfaces must show, and the data shapes behind them.
- [The console in pictures](../../docs/idea/00-overview.md#the-console-in-pictures) — the operator-facing
  description of the same surfaces.
- `gold-standards-in-ai/docs/stack/frontend-solidjs.md` — the org SolidJS standard this follows,
  Tailwind excepted.
