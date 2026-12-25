# Unreleased

## Added

- The console says what Gemini's free tier gives and what it costs you: which models, that prompts train Google's models, and who may be served from it. Pinned by `test/unit/providers/free-providers.test.ts`.
- One free preset, Krafton Raon, as a trial: free for a limited time.

## Fixed

- Kilo's spent hourly allowance holds the account again. Kilo changed how it says so (`PROMOTION_MODEL_LIMIT_REACHED` without a key, `account_quota: true` with one), and the router no longer recognised it: it lost the five-minute re-test and read it as an ordinary throttle. Pinned by `test/unit/providers/free-providers.test.ts`.
- A Kilo model whose data terms the account has not accepted (`400 MODEL_DATA_CONSENT_REQUIRED`) is that model's refusal, so the next account or model gets its turn. It ended the request as the client's mistake.

## Changed

- `"model": "free"` and `GET /v1/free-models` are re-judged (`ranking_as_of` 2026-12-25): what answered comes first, then what is smart. Every ranked id an account could reach was asked for one tool call. New at the top: Qwen4 35B at NVIDIA and Solar Mini 4.5 at Kilo. A 1.7B model led before. `meta/muse-ember-1.1:free` and both `scaledown/toolcall` ids are gone. Each result is in `docs/free.md`.
- The free presets name the ids their services give away today. Routeway and IteraCompute are removed, as they stopped giving away what they were listed for, and OrcaRouter, whose unpublished cap on a free prompt answers `400` and so ends a pooled request. So are the NVIDIA and Gemini presets: both have a provider of their own that knows their refusals. Accounts made from a preset are untouched.
- `docs/free.md` states Groq's allowance as 10 requests a minute and 100 a day, down from 30 and 1,000, and says where prompts are used for training.
