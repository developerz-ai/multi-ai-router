# Unreleased

### Added

- A per-router-key price ceiling on OpenRouter: `OPENROUTER_MAX_PRICE_PROMPT` and
  `OPENROUTER_MAX_PRICE_COMPLETION` (USD per million tokens) for the router keys in
  `OPENROUTER_MAX_PRICE_KEYS` put `provider.max_price` on every OpenRouter request those keys make,
  passthrough and translated alike. A client may tighten it, never loosen it, and a non-object
  `provider` cannot bypass it. OpenRouter's `404 No endpoints found that satisfy the max price` is
  read as an account-scoped refusal: no account is struck or held, the chain walks on to an account
  that serves the model, and with nobody left the client gets a `400` naming the ceiling. Unset is
  unchanged; half a configuration fails boot. Motivation: one dev key spent a $200 OpenRouter budget
  in a day on `anthropic/claude-opus-5.5`.
- `openrouter_price_refresh` (only with a ceiling): reads OpenRouter's public model prices every
  `OPENROUTER_PRICE_REFRESH_HOURS` (default 12) into `openrouter_model_prices` (migration 0070), held
  warm on every replica. A capped key's model listed above the ceiling skips every OpenRouter
  account without a call, still reaching a non-OpenRouter account that serves it; with none, a `400`
  naming the ceiling. Unknown or stale prices are not pre-checked: `max_price` still decides.
  Spec: `docs/idea/03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles`.
