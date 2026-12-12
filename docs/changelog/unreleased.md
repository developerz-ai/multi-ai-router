# Unreleased

### Fixed

- A Claude account handed over to a second router process that then dies, or never manages to attach, goes back into rotation on the replica that gave it up. It used to stay out until a restart. A process that cannot lock the shared config volume no longer takes ownership of any account, and every handover is logged.
- Console: Usage no longer scrolls sideways on a phone, "now" no longer prints over the next time on the capacity timeline, focus rings are not clipped in dialogs, and an exhausted account's dot is visible on its pool tile.

### Changed

- Console navigation: the phone drawer has its own close button, the menu button carries the count of accounts that need a person, and theme and sign-out share one row.
- Console: the Accounts list gives names more room at laptop width and wraps an account's state instead of cutting it, a card's Details sits with its other actions, Settings has links to each section, and task intervals read "every 7 d" rather than "every 10080 min".

### Added

- `bin/shots` photographs every console screen at three widths in both themes into a gitignored gallery, compares it with the previous run and reports layout faults.
