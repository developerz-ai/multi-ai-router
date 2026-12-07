# Unreleased

### Added

- **Accounts List view.** A `View: Cards | List` row in the Accounts filter bar, at and above the sidebar breakpoint. List shows one row per account (about 48px) in the same provider groups, filters and order: status and name (full name in a tooltip and on focus) with the plan badge, the card hero's headline in words ("back in 47m" with the absolute time, "Needs top-up", "Login expired"), the 5h and 7d windows as small bars with their percent (or "metered" / "windows unknown"), 7-day requests and the card's metered and notional figures (never summed), last checked, and the card's primary press and overflow menu. A row click or Enter opens the detail pane and marks the row selected; rows are keyed by account id, so a poll updates them in place. The choice is remembered per browser (`localStorage`, Cards when the store is blocked); Cards stays the default and the phone list is unchanged. `bin/ui-geometry` measures the List view at 1024/1280/1440px; `bin/screenshots` adds `accounts-list.png`.

### Changed

- **Accounts readability.** A provider group with Reconnect buttons puts its summary (status, routable count, attention, pools, next login expiry) on its own full-width line under the heading, instead of a narrow column beside the buttons that wrapped a word per line at 1024px. List rows and group headers lose their coloured left edges; the status dot and the headline colour carry the state, and the selected row keeps its wash. The detail pane's Re-check now keeps its own height, with the test-model field and Test now side by side on the line below.
