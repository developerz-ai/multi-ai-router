# Unreleased

### Fixed

- Claude re-authorization verifies the credentials in the account's own config directory after the CLI accepts the code.
- Accounts and pools refresh when the console regains focus. The Accounts page can refresh its data without a browser reload, and an expired or spent Claude sign-in offers a fresh start in the same dialog.

### Changed

- Updated Claude Agent SDK to `0.3.341` and recalibrated fast inference for its bundled Claude Code `2.1.341`. Native requests from clients pinned to `2.1.334` use the SDK fallback.
