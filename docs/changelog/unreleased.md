# Unreleased

## Added

- Every row of `GET /v1/models`, on both shapes, and `GET /v1/models/:id` carries `preferred_dialect`: `anthropic`, `openai-chat` or `openai-responses`, the format to ask for that model in. A client that speaks several guessed from the name, and one that sent a GPT model as openai-chat to a ChatGPT/Codex plan lost the model's encrypted reasoning on every step of a tool loop. Decided by the accounts in the key's scope that list the model, the billing class spent first, from configuration alone: a cooldown never moves it. A model on a Responses account answers `anthropic`, the ingress that carries its reasoning sealed to one account. The field names no account, and is absent when no dialect is known. Pinned by `test/unit/dataplane/models-dialect.test.ts`. Spec: `docs/idea/06-protocol-translation.md`.
- The key dialog's **Point your tool at it** panel, the README and `docs/clients.md` name [lol](https://github.com/developerz-ai/lol).

## Fixed

- Two quick `429`s after a busy minute no longer refuse a free model for a minute (#772). A pace is learned only from a minute counted in full. Successes are recorded only while a model has a throttle entry, so the second `429` read the 1.3 s since the first as the whole minute: about 85 served requests became a pace of one, and the router refused 13 requests in 25 s on its own. Until a whole minute has been counted the backoff hold paces the model alone, and it stays inside `ROUTING_MODEL_THROTTLE_WAIT_MS`. The entry is now remembered for at least two minutes past its hold, so a `ROUTING_MAX_BACKOFF_MS` under a minute still lets a pace be learned. Pinned by `test/unit/dataplane/model-pace.test.ts` and `test/integration/model-throttle-wait.test.ts`.
- An upstream that answers `200` and ends with no answer in it now fails over. No byte at all, a stream that closed after `message_start` or `response.created`, or a bare `[DONE]`: the client got an empty `200` while a healthy account stood by, and only the same failure ending in a connection reset was retried. Nothing had been relayed, so the next account is asked, a lone account once more, and with nobody left the client hears `503` with `Retry-After`. The row keeps the upstream's `200` with `upstream_incomplete` (a non-streamed empty body read `upstream_protocol_error`), and the attempt counts toward the account's failure streak as a dropped connection does. The peek's `ended` commit trigger is gone. Pinned by `test/integration/empty-answer-failover.test.ts`.

- A `429` no longer tells a client a longer wait than the router itself takes. A reset past `ROUTING_MAX_REPORTED_RESET_SECONDS` (8 days) already held the account no longer than that; the request that drew it still answered the raw value, so a `Retry-After` that was really a Unix timestamp reached the client as 56 years, and the next request as 8 days. Both now say the ceiling, labeled `estimated`. Accounts reached over an HTTP API; a Claude subscription's refusal still states its own. Pinned by `test/integration/reported-reset-ceiling.test.ts`.

## Documentation

- The quick start for a machine with no identity provider is two commands, with no crash loop to recover from: set the password first (that one-off container starts Postgres and applies the migrations), then `docker compose up -d`. It now opens with the clone it always needed, and walks from three subscriptions to one pool.
- Codex CLI: `responses` is the only `wire_api` Codex accepts. The console said `chat` worked too, and `docs/clients.md` still used the `[profiles.…]` table.
- README badges for CI and for who maintains the project.
