# Unreleased

### Added

- **Accounts List view.** A `View: Cards | List` row in the Accounts filter bar, at and above the sidebar breakpoint. List shows one row per account (about 48px) in the same provider groups, filters and order: status and name (full name in a tooltip and on focus) with the plan badge, the card hero's headline in words ("back in 47m" with the absolute time, "Needs top-up", "Login expired"), the 5h and 7d windows as small bars with their percent (or "metered" / "windows unknown"), 7-day requests and the card's metered and notional figures (never summed), last checked, and the card's primary press and overflow menu. A row click or Enter opens the detail pane and marks the row selected; rows are keyed by account id, so a poll updates them in place. The choice is remembered per browser (`localStorage`, Cards when the store is blocked); Cards stays the default and the phone list is unchanged. `bin/ui-geometry` measures the List view at 1024/1280/1440px; `bin/screenshots` adds `accounts-list.png`.

### Fixed

- **ChatGPT/Codex subscriptions no longer drop to "needs re-auth" when OpenAI's token validator is busy.** Codex answers a burst of concurrent requests with a `401` whose body is the validator's own throttle — `authentication failed (status=503): {"error":"Too many concurrent requests"}` — and the router read it as a dead credential: it parked the account `needs_reauth`, spent its one refresh, and the next such `401` on the refreshed (born-spent) credential stuck until someone reconnected by hand (three manual reconnects in four days on one deployment). A `401` naming an inner `429`/`5xx` is now `overloaded` (`openai-oauth:auth-backend-throttled`): retried on the overload budget, never a breaker strike, never `needs_reauth`. Any other `401` still parks.
- **Device-code sign-in shows its page as a copyable URL.** The connect dialog's "Sign in with a code" step now shows the verification page in a copy field with an "Open in a new tab" link, like the authorization URL, so it can be pasted into whichever browser profile is signed in to the account being attached.

### Changed

- **Operator console on Solid 2 / `@solidjs/router` 2.0.1.** The router, Solid runtime, JSX compiler and test shim moved to the Solid 2 line together. Every route path, lazy screen chunk, navigation link and redirect (including the post-login `?next=` return) is unchanged.
- **Accounts readability.** A provider group with Reconnect buttons puts its summary (status, routable count, attention, pools, next login expiry) on its own full-width line under the heading, instead of a narrow column beside the buttons that wrapped a word per line at 1024px. List rows and group headers lose their coloured left edges; the status dot and the headline colour carry the state, and the selected row keeps its wash. The detail pane's Re-check now keeps its own height, with the test-model field and Test now side by side on the line below.
