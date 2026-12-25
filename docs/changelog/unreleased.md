# Unreleased

## Upgrade notes

- **Give the container 15 s more to stop.** The documented shutdown sum left out the step that ends the Claude CLIs an unfinished hand-over leaves (`BACKGROUND_SHUTDOWN_DRAIN_MS`). The defaults add up to 85 s, not 70, and the bundled `docker-compose.yml` now allows 90 s. With a ready grace of 5 s and a drain of 150 s it is 225 s: allow 230 where 2.103.0 said 215.
- **The router now spends a few requests of its own on Claude subscriptions**: one smallest turn per account when a new model is named somewhere, 100 a day at most. `MODEL_DISCOVERY_TRIES_PER_DAY=0` sends none.
- **Upstream errors for a model refused by name move** from `error_class="client_error"` to `"model_unsupported"` in `router_upstream_errors_total`. Adjust an alert that counts them.

## Added

- **A new Claude model lists itself.** A subscription has no model listing, so `GET /v1/models` showed what the image knew on the day it was built, and a client that picks from the listing never used a newer model. Now the hourly sweep lists one as soon as an account answers for it: a client already used it, or the router asked once because the Claude CLI or another account's listing names it. Only the accounts that answered list it, it survives a restart, and it leaves when the provider refuses it by name. No id is guessed, no alias changes meaning, and no request is renamed or moved. Size and price of such a model stay unknown until a release ships them. `MODEL_DISCOVERY_TRIES_PER_DAY`, `MODEL_DISCOVERY_RETRY_FIRST_DAYS` and `MODEL_DISCOVERY_RETRY_MAX_DAYS` bound the asking; migration 0072 adds the table `model_tries`. Pinned by `test/unit/models/discovery.test.ts`, `test/integration/model-discovery.test.ts` and `packages/db/test/integration/model-tries.test.ts`.
- Claude subscriptions list `claude-sonnet-5-6`. The CLI resolves `sonnet` to it but gives it no row of its own, so the id was on no listing. Its window (1M in, 128K out) and price ($2 / $10, cached reads $0.10) are in the shipped tables, and so are those of Mythos 5.2 and 5.1, which now have a published id.

## Fixed

- **A release can no longer lose a ChatGPT login that is being refreshed.** Shutdown cut the token request on the wire. The provider takes a refresh token once, so a cut request could have spent it while the answer that replaces it was thrown away, and the account then needed a person. Now no refresh starts once the shutdown stops background work, and one already sent is answered and saved. Pinned by `test/unit/accounts/refresh-ordering.test.ts`.
- Shutdown waits for such a refresh as long as for any other background work (`BACKGROUND_SHUTDOWN_DRAIN_MS`). It used the HTTP drain, so with `SHUTDOWN_DRAIN_MS=150000` a silent token endpoint could hold the exit 135 s past the documented sum, where the orchestrator kills. Pinned by `test/unit/accounts/refresh-shutdown-bound.test.ts`, and the whole sum by `test/integration/image-pins.test.ts`.
