# Unreleased

## Upgrade notes

- Migration 0071 adds `api_keys.via_connect`, a boolean that is `false` for every existing key. It rewrites no row, and 2.100.0 runs on the migrated database, so going back needs nothing.
- **A key handed out by the console login now ends**, after 90 days unless the approver picks another length. Keys that exist keep their end, or none. Set `CONNECT_KEY_TTL_DAYS` for another default.
- **A key handed out by the console login is under the OpenRouter price ceiling** where `OPENROUTER_MAX_PRICE_*` is set, without being listed in `OPENROUTER_MAX_PRICE_KEYS`. Existing keys, those handed out by 2.100.0 included, are capped only if listed, as before.
- `POST /api/admin/connect/:userCode/approve` takes `lifetimeDays` and refuses `expiresAt`.

## Added

- Approving a client on `/connect` is one click. The page opens with everything chosen for the router's default lifetime, and says both beside the button; pools, single accounts, 30 days, 1 year or never are there to pick. It used to open with nothing chosen. The code to compare is still first on the page, and `docs/idea/07-security.md` says why the preselection is acceptable. New optional setting: `CONNECT_KEY_TTL_DAYS` (90). Pinned by `apps/web/test/unit/ConnectRoute.test.tsx`.
- `POST /v1/connect/token` says how long the key lives: `expires_in`, in seconds, absent when it never expires. `POST /v1/connect/device` takes an optional `profile`, the name the client files this router under: the approval page shows it and the suggested key name holds it (`alice/lol/work@laptop`). Additive. Pinned by `test/integration/connect-client.test.ts`.
- `GET /v1/catalog` rows carry `billing_class`, `billing_classes` and `preferred_dialect`, with the meaning they have on `GET /v1/models`. Additive. Pinned by `test/unit/dataplane/catalog-listing.test.ts`.

## Fixed

- An expired router key is refused with the day it expired, instead of the sentence for an unknown key. Still `401` `key_revoked`, and only for whoever presents the key's exact value. Pinned by `test/unit/dataplane/auth.test.ts`.
- An OpenRouter account that declares no models is on `GET /v1/catalog`. It serves every OpenRouter model, but the hourly sweep skipped it, so its models were on no listing and a client could only guess their names. The sweep now keeps the whole listing for such an account, asked with the account's own key, so what its OpenRouter guardrails refuse is left out: about 450 rows. An account that declares models keeps only those, as before, and `/v1/models` still leaves out a metered passthrough's models. Pinned by `test/unit/models/refresh.test.ts`.
- The listings obey a router key's OpenRouter price ceiling (`OPENROUTER_MAX_PRICE_*`). A key capped at $1/$5 was told by `GET /v1/models/:id` that it reaches a $4/$20 model whose every request is refused. Now `/v1/models`, `/v1/models/:id`, `/v1/catalog` and `/v1/free-models` leave out what the ceiling refuses, by the same check a request goes through; a model another account in scope serves stays. A key without a ceiling is listed the same as before. Pinned by `test/integration/openrouter-ceiling-listings.test.ts`.

## Changed

- The warm model catalog re-reads only the accounts whose rows were written since the last read, not the whole table every `CATALOG_REFRESH_SECONDS`. With 14 OpenRouter accounts of 459 rows, each tick held the event loop for 10 to 80 ms; an idle tick now takes about 0.1 ms. Pinned by `test/unit/models/store.test.ts`.
