# Unreleased

## Added

- `GET /v1/catalog` rows carry `billing_class`, `billing_classes` and `preferred_dialect`, with the meaning they have on `GET /v1/models`. Additive. Pinned by `test/unit/dataplane/catalog-listing.test.ts`.

## Fixed

- An OpenRouter account that declares no models is on `GET /v1/catalog`. It serves every OpenRouter model, but the hourly sweep skipped it, so its models were on no listing and a client could only guess their names. The sweep now keeps the whole listing for such an account, asked with the account's own key, so what its OpenRouter guardrails refuse is left out: about 450 rows. An account that declares models keeps only those, as before, and `/v1/models` still leaves out a metered passthrough's models. Pinned by `test/unit/models/refresh.test.ts`.
- The listings obey a router key's OpenRouter price ceiling (`OPENROUTER_MAX_PRICE_*`). A key capped at $1/$5 was told by `GET /v1/models/:id` that it reaches a $4/$20 model whose every request is refused. Now `/v1/models`, `/v1/models/:id`, `/v1/catalog` and `/v1/free-models` leave out what the ceiling refuses, by the same check a request goes through; a model another account in scope serves stays. A key without a ceiling is listed the same as before. Pinned by `test/integration/openrouter-ceiling-listings.test.ts`.

## Changed

- The warm model catalog re-reads only the accounts whose rows were written since the last read, not the whole table every `CATALOG_REFRESH_SECONDS`. With 14 OpenRouter accounts of 459 rows, each tick held the event loop for 10 to 80 ms; an idle tick now takes about 0.1 ms. Pinned by `test/unit/models/store.test.ts`.
