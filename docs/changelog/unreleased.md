# Unreleased

## Upgrade notes

- **A model that never answers is now skipped.** No migration and nothing to set. A key whose only account for a model is the one that hangs gets a `429` with a `Retry-After` after three silent attempts, where every request used to wait for minutes. A timeout with no response byte no longer cools the whole account.

## Added

- `ROUTING_HUNG_MODEL_AFTER_MS` (default `60000`), `ROUTING_HUNG_MODEL_HOLD_MS` (`120000`) and `ROUTING_HUNG_MODEL_MAX_HOLD_MS` (`900000`): from what wait on a client's hang-up or a gateway's `504` counts as silence, the first hold, and the longest. `0` is refused at boot.

## Fixed

- **A model that takes requests and never answers no longer holds up every request.** NVIDIA's free `moonshotai/kimi-k3.1-pro` hung 307 attempts in a week for 861 minutes and answered none. Most ended when the client hung up, which counted as nothing, so the next request asked it again. Now three attempts in a row with no byte (a router deadline, or a client's hang-up or a gateway's `504` after a minute) hold that model off that account for 2 minutes. Then one request tries it, and each further silence doubles the hold, up to 15 minutes. One answer ends it, a quick hang-up never counts, and the account's other models keep serving. Each hold is one `model_hung` warn line. Pinned by `test/integration/hung-model.test.ts`, `test/integration/hung-model-billing.test.ts`, `test/unit/routing/hung-model.test.ts`, `test/unit/dataplane/health-hung-models.test.ts` and `test/unit/dataplane/hung-attempt.test.ts`.
- **A provider's own fault, sent as a `400`, no longer ends the chain.** The router took it for the client's mistake and stopped with other accounts unasked. Two are now recognised, and the next account is asked, with no strike and no hold. When `openai/gpt-oss-120b` writes a tool call or JSON that fails Groq's check, Groq answers `tool_use_failed` or `json_validate_failed` (`groq:model-output`): 35 requests in a week ended there. When NVIDIA's deployment of a model is down, it answers `DEGRADED function cannot be invoked` (`nvidia:deployment-down`): 57 in a row on `nemotron-3-ultra`, 2026-12-19 to 21. With no account left the client gets the provider's own error, or an earlier account's where that says more, such as a timeout. A `400` about the request itself stops the chain as before. Pinned by `test/integration/provider-fault-400.test.ts`.
