# Unreleased

### Fixed

- **Claude Code's tools on ChatGPT models no longer come back with `null` for parameters the model
  left out.** A Responses request that omits `strict` is normalized into strict mode — every
  property required, an optional one answered `null` — and Claude Code refuses the `null`. Every
  tool the router writes toward `openai-responses` now states `strict: false` unless an
  openai-chat caller asked for `true`, as the Codex CLI does.
- **A tool-search result reaches a GPT model.** Claude Code's ToolSearch answers with
  `tool_reference` blocks; they were dropped, so the model read an empty result and searched again.
  They are now carried as text (`Loaded tools: a, b`).
- **`POST /v1/messages/count_tokens` is answered for ChatGPT and OpenAI accounts**, with the
  labelled estimate (`estimated: true`) a subscription-only scope already got, instead of a `503`
  Claude Code retried before every compaction. The estimate is no longer withheld because another
  account in scope is cooling down or out of credits.
- **`/v1/models` states a ChatGPT model's real window, live.** `max_input_tokens` was Codex's
  default client budget (272,000 for `gpt-6.3-astra`, 500,000 for `gpt-6.2-sol`); it is now the
  listing's `max_context_window` (872,000 today), falling back to the default where a listing
  states none. No model id or size for a ChatGPT subscription is shipped in code. See
  docs/idea/03-providers.md, "What a ChatGPT subscription's window is" — the backend takes more
  still (about 921,000, measured), and a larger session may use a plan's allowance faster.
- **A flat-plan account lists the models its provider's listing names.** A model OpenAI adds to a
  ChatGPT plan appears on `/v1/models` after the next catalog sweep, with no release and no
  operator step, unless the account's own `supportedModels` narrows it.
- **A model served through OpenRouter states its live size, output ceiling and efforts.** The hourly
  sweep skipped OpenRouter whole, so `deepseek/…` and `tencent/…` ids listed `null`. It now asks and
  keeps the rows of the models the account names (`supportedModels` and alias targets) and nothing
  else; models are still never added to such an account on their own. Its `reasoning` block is read
  too. An account that names no model is skipped as `http:no-declared-models`.
- **`/v1/models` `resolved_model` no longer names a fallback's alias for a model served under its
  own name.** Where accounts disagree, the answer is the account that would serve the request now.
- **An overload or a rate limit that arrives inside a stream reaches an Anthropic client as
  `overloaded_error` / `rate_limit_error`**, not `api_error`. Claude Code waits and retries the
  first; on `api_error` it re-sent the whole request without streaming.
- **Shipped sizes (the fallback for listings that state none):** `glm-5.4`, `glm-5.3`,
  `glm-5.3-flash` and `glm-5.3-flashx` (z.ai refuses a `max_tokens` above 131,072, which no
  listing had stated); the GPT-6 generation for OpenAI API keys; OpenAI API rows now state the
  published maximum input where there is one, not the total window; `gpt-5-pro`'s output ceiling
  is 272,000. A ChatGPT subscription no longer falls back to the API's table. An account the
  hourly sweep has not reached yet lists the shipped sizes.
- **A Claude Code session opened with `/context` is served again.** With a client build other than
  the calibrated one, the fast path sampled the wrong text of the first turn, failed its own check,
  and — under `CLAUDE_FAST_ONLY` — answered every later request of that conversation `503`
  "upstream dispatch could not be prepared".
- **`output_tokens_details.thinking_tokens` is stated** on a translated Anthropic answer when the
  upstream reported its reasoning tokens.
