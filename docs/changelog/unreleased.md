# Unreleased

## Changed

- **`pricing` on `/v1/catalog` is a ceiling: the highest known rate of each kind among the accounts a key reaches**, in the row and in each of `offers[]`. It was the first account's price, so a client that holds a spending limit against it could spend past the limit on a dearer account. Where every account has the same price nothing changes. Pinned by `test/unit/cost/price-ceiling.test.ts`.

## Fixed

- **A price set for one account shows on `/v1/catalog`.** The listing asked the price book by provider and model alone, so an override scoped to an account priced its usage records and was `null` in the catalog: a client that reads its prices there showed no cost and could not hold a spending limit. A key that does not reach the account still sees no price from it. Pinned by `test/unit/dataplane/catalog-listing.test.ts`.
- **Thinking levels that a provider lists as `reasoning_efforts` are published.** The listing was read for OpenRouter's `reasoning` block and Anthropic's `capabilities` only, so a model of an `openai-compatible` account that lists `reasoning_efforts` and `reasoning_default` (Refuseless) said nothing about thinking, and a client that sends a level only to a model known to take one sent none. `off` in that list is the switch, as OpenRouter's `none` is. They are on `/v1/catalog` for every model of the account, and on `/v1/models` for the models that listing names: those the account declares. The levels appear with the next hourly catalog refresh. Pinned by `test/unit/models/listing-reasoning.test.ts` and `test/integration/catalog.test.ts`.
- **`minimatch` moves to 11.0.25 for GHSA-p9q2-3w37-w9wr** (moderate, CPU time while a pattern is compiled), with the `brace-expansion` 5.1.6 and `@isaacs/nonrecursive-glob-match` 1.1.13 it needs. It is in the tree through Sentry's bundler plugin only and compiles no pattern a client sends.
