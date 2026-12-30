# Unreleased

## Fixed

- **A provider that states its thinking levels as `reasoning_efforts` has them on `/v1/models` and `/v1/catalog`.** The listing was read for OpenRouter's `reasoning` block and Anthropic's `capabilities` only, so a model of an `openai-compatible` account that lists `reasoning_efforts` and `reasoning_default` (Refuseless) said nothing about thinking, and a client that sends a level only to a model known to take one sent none. `off` in that list is the switch, as OpenRouter's `none` is. The levels appear with the next hourly catalog refresh. Pinned by `test/unit/models/listing-reasoning.test.ts`.
- **A price set for one account shows on `/v1/catalog`.** The listing asked the price book by provider and model alone, so an override scoped to an account priced its usage records and was `null` in the catalog: a client that reads its prices there showed no cost and could not hold a spending limit. A key that does not reach the account still sees no price from it. Pinned by `test/unit/dataplane/catalog-listing.test.ts`.
