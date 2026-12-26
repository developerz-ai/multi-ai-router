# Unreleased

## Upgrade notes

- **Migration 0074 removes the legacy usage accounting objects.** The successor to 2.104.0 drops `usage_contributions`, `usage_daily`, their compatibility triggers and functions, and obsolete columns. Retained raw usage, daily totals and `raw_before_day` are preserved.
- **2.104.0 is the supported rollback floor. Do not start 2.103.0 on the new schema.** It still needs the removed objects; the 2.104.0 release notes' rollback guidance applies only before migration 0074.
- **Before this upgrade, fully upgrade every replica to 2.104.0, or stop every 2.103.0 replica.** A rolling upgrade straight from 2.103.0 applies migrations 0073 and 0074 while old replicas may still be draining; their usage writes require the removed `usage_contributions` table.

## Added

- `SUBSCRIPTION_ONLY_MODELS`: models no account that bills by the token serves, whichever gateway it is. This value keeps GPT and Claude on subscriptions and leaves the open weights alone, and a model released tomorrow needs no edit: `openai/*,anthropic/*,gpt-*,claude-*,chatgpt-*,codex-*,computer-use-*,o1,o1-*,o3,o3-*,o4-*,ft,openai.*,anthropic.*,us.anthropic.*,eu.anthropic.*,apac.anthropic.*,global.anthropic.*,!gpt-oss*,!openai.gpt-oss*,!openai/gpt-oss*,!openai/whisper-*,!text-embedding-*,!gpt-j-*,!gpt-neo*`. The account is passed over and the next one serves. When none is left and a subscription that serves the model is cooling down, the answer is its `429` with `Retry-After`; when no account in scope would serve it but for the setting, a `400` names the model, the setting and the way out. An account that resells a flat-fee plan must have its billing set to `subscription`, or it is passed over too.
- `OPENROUTER_MAX_PRICE_KEYS=*` puts every router key under the OpenRouter price ceiling, and the router's own requests and model lists with them.

## Changed

- The OpenRouter price ceiling is applied while an account is chosen, not after. A pool's overflow account now serves a model that is over the price at OpenRouter, a session bound to such an account moves, and an out-of-credits OpenRouter account no longer answers "top up" for a model it would be refused anyway.
- Under a ceiling, an OpenRouter model with no fixed price (`openrouter/auto`, any id listed at `-1`, a preset) is refused; `openrouter/free` is not. A model whose price for long prompts is over the ceiling counts as over it. A request whose `models` fallbacks or OpenRouter server tools would run a refused model is not sent to an OpenRouter account.
- `router_pool_model_available_accounts` no longer counts an account that would be refused the model by either setting.
- Discover, the hourly auto-add, Test now and the recovery probes leave out the models the account may not be billed for. With the ceiling on every key, the router's own requests to OpenRouter carry `provider.max_price` as a client's do.
- The `400` for a model over the ceiling now has an `error.router` with `signal: model-unsupported`, also when OpenRouter was the one to refuse it. Its `code` is what it was: `price_ceiling_exceeded` when OpenRouter refused, `invalid_request` when the listed price did. The first no longer has the `x-router-account`, `x-router-provider` and `x-router-served-model` headers of a relayed answer; `error.router.accounts` names the account.
- Retired the usage compatibility schema kept by 2.104.0. Upgrade regressions cover retained figures, migration replay and unchanged 2.104.0 usage operations on the successor schema.

## Fixed

- A client could send its own OpenRouter `provider.max_price` past the ceiling by spelling the key with a JSON escape (`"provi\u0064er"`).
- A model whose listed OpenRouter price cannot be read is no longer stored like one with a variable price. It is left out, a warning names it once, and `provider.max_price` decides. A list that prices no model at all no longer replaces the last good one.
- An OpenRouter model asked for in another case, or with two routing variants (`:floor:online`), skipped the check against the listed price.
- The first `/metrics` scrape now includes zero baselines for usage-loss and other failure counters with known label combinations, even with `METRICS_MAX_SERIES_PER_METRIC=1`. These baselines do not count toward the limit on series created by observations. Once Prometheus has scraped the baseline, an `increase()` alert can detect the first queue drop or write discard.
- `router_request_outcomes_total` counts requests by outcome alone and starts every outcome at zero, preserving first-failure visibility after a baseline scrape even when runtime request labels hit their series ceiling. The observability reference includes failed-share and absent-success alerts over this counter.
