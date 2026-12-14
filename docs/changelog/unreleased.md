# Unreleased

### Fixed

- **ChatGPT/Codex accounts list `gpt-6.3-astra`, and every Codex model after it, without a router release.** The Codex model listing answers only the models the asking CLI release knows (each model's `minimal_client_version`; `gpt-6.3-astra` needs `0.177.0`), and the router sent a hand-pinned `client_version=0.171.0`, so the hourly catalog sweep on 2026-12-14 stopped at `gpt-6.2-astra` and a request for `gpt-6.3-astra` found no account. The version is now looked up: the latest `@openai/codex` on `registry.npmjs.org` (`0.177.4` today), cached per process for `CLIENT_RELEASE_REFRESH_MINUTES` (default `60`). The next sweep after deploy adds the new model to Accounts with `autoAddModels` on and a non-empty `supportedModels` (an empty list is passthrough and already routes it); re-run "Discover models" on an Account with `autoAddModels` off. `CODEX_CLIENT_VERSION` is gone. Spec: `docs/idea/03-providers.md`. Regression: `apps/api/test/unit/accounts/codex-followups.test.ts`, `apps/api/test/unit/models/client-release.test.ts`.

### Added

- **`CLIENT_RELEASE_REFRESH_MINUTES`** (default `60`) and **`CLIENT_RELEASE_TIMEOUT_SECONDS`** (default `10`), both `0` refused, and **`router_client_release_lookups_total{release, outcome}`**. A failed lookup fails that listing as `client_release_unresolved`, never falls back to a pinned or stale version: catalogs and `supported_models` stay as they were, "Discover models" answers `503` with the reason, the warn line names the URL and the fix, and the next listing asks again. The router now needs egress to `registry.npmjs.org` for ChatGPT model listings.
