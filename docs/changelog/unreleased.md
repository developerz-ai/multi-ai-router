# Unreleased

## Fixed

- **A price set for one account shows on `/v1/catalog`, now in the running router too.** 2.108.3 taught the listing to ask with the account, but the entry point wrapped the price lookup and passed on the provider and the model alone, so production still answered `pricing: null` (2026-12-30). What `/v1/**` is mounted with is now built in one place, `composition/data-plane.ts`, that `main.ts` and the composition tests share. Pinned by `test/integration/catalog-composition.test.ts`, which goes from the provider's listing and the stored price through Postgres and the sweep to the answer.
