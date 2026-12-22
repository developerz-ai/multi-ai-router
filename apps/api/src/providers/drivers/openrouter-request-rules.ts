import {
  accountScoped,
  type ClassificationRule,
  codeRule,
  messageRule,
  onStatus,
  typeRule,
} from "../failure/classify"

/**
 * The OpenRouter refusals that are about one request or one model, never about the key. Sibling of
 * `openrouter-rules.ts`, which orders them among the spend walls and the throttles.
 */

/**
 * The model, or a content filter around it, declined this prompt: the request's own fault at every
 * account. Ahead of every wording rule: the message is the provider's explanation, so it can repeat
 * what the prompt was about. Provenance: `api_reference/errors-and-debugging.mdx`, "Content policy",
 * read 2026-12-22, both a `403`, or the `code` inside a `200`. Blast radius: a prompt another vendor
 * would take stops here.
 */
export const DECLINED: ClassificationRule = typeRule("invalid-request", "openrouter:declined", [
  "refusal",
  "content_policy_violation",
])

/**
 * A guardrail refused this prompt: `403 "Request blocked: prompt injection patterns detected"`. Ahead
 * of every wording rule, because the reason after the prefix is the guardrail's own text or a piece of
 * the prompt: one naming a `key limit exceeded` parked the key. Provenance: "Guardrail errors" in the
 * same page, read 2026-12-22. Blast radius: as {@link FORBIDDEN}, whose answer it is.
 */
export const GUARDRAIL: ClassificationRule = accountScoped(
  messageRule("invalid-request", "openrouter:forbidden", /^request blocked:/i, {
    statuses: [403],
  }),
)

/**
 * Any other `403`: OpenRouter's own answer to a request this account may not make (a missing
 * permission). Never a dead key, which is a `401` whether deleted,
 * disabled or expired. Provenance: "Error codes" and "Guardrail errors" in the same page, and
 * `api_reference/authentication.mdx`, "Troubleshooting 401 errors", read 2026-12-22. Blast radius:
 * read as `auth`, one blocked prompt parked every OpenRouter key the chain walked. A sibling with no
 * such guardrail is still asked.
 */
export const FORBIDDEN: ClassificationRule = accountScoped({
  kind: "invalid-request",
  signal: "openrouter:forbidden",
  when: (_facts, status) => status === 403,
})

/**
 * The refusal itself, for a namespaced id it does not carry — or no longer carries: a delisted model
 * answers `404 "<id> is no longer available on OpenRouter"` (prod 2026-11-09..10, `inception/mercury-2`,
 * 40 client-visible `404`s in 37.5 h; sweep 101, 10.16). About the name, so the next account gets its
 * turn and this one is not struck. Provenance: the two log lines. Blast radius: without it the chain
 * stops at this account.
 */
const MODEL_REFUSED = /is not a valid model id|is no longer available/i

/**
 * No endpoint carries the id at all: `404 "No endpoints found for <id>."`. About the name, as above.
 * Provenance: github.com/Aider-AI/aider/issues/2444. Blast radius: the model is held off this
 * account for `MODEL_REFUSAL_TTL_SECONDS`, so the pattern takes the bare form only.
 */
const NO_ENDPOINTS = /^no endpoints found for [^\s:]+(?::[^\s:]+)?\.?$/i

/**
 * No endpoint is left once the filters on **this account's** request apply — the `provider`
 * preferences the account or the client states, the account's data policy, a tool or an image the
 * endpoints left do not take. Provenance: prod
 * 2026-11-24 04:06Z, `404 "No endpoints found for the request with quantization: fp8,bf16…"`, caused
 * by the account's own preferences and relayed to the client; `that support tool use` is
 * github.com/anomalyco/opencode/issues/1002 and `matching your data policy` help.janitorai.com's
 * OpenRouter guide, both read 2026-11-23. Not a verdict on the name: a hold would keep the model from
 * a plain request it does serve. Not one on the vendor either: an OpenRouter sibling with no such
 * filter serves it. Blast radius: each OpenRouter account in the chain is asked once.
 */
const REQUEST_FILTERED =
  /^no endpoints found (?:for the request with|that support|matching your data policy)/i

/**
 * No endpoint serves the model at or under the body's `provider.max_price`: `404 "No endpoints found
 * that satisfy the max price for this request"`, `metadata.failed_routing_step: "Filter by Max
 * Price"`, on the chat wire (`error.metadata`) and the messages wire (`type: not_found_error`) alike.
 * Provenance: live OpenRouter calls with `max_price` `{prompt: 1, completion: 5}` against
 * `anthropic/claude-opus-5.5`, 2026-12-11. The price is the operator's ceiling or a client's tighter
 * one, never a verdict on the account, the key or the model: nothing is struck or held, and the chain
 * walks on to an account with no such cap (a subscription serving the same model). Blast radius:
 * without it the 404 fell to the status default, `invalid-request`, and stopped the chain at the
 * first capped account.
 */
const MAX_PRICE = /^no endpoints found that satisfy the max price/i
const priceCeiling = (rule: ClassificationRule): ClassificationRule =>
  accountScoped({ ...rule, priceCeiling: true })

/**
 * The request's own fault, met after OpenRouter had answered `200`: a context window or a token limit
 * that filled up mid-answer. `error.code` then holds the status the error would have had. Provenance:
 * `api_reference/errors-and-debugging.mdx`, read 2026-12-22. Blast radius: without it the refusal
 * reads as an outage, so every OpenRouter account is asked and struck for one oversized request.
 */
const REFUSED_IN_200 = onStatus(
  [200],
  codeRule("invalid-request", "openrouter:request-refused", ["400", "413", "422"]),
)

export const REQUEST_RULES: readonly ClassificationRule[] = [
  messageRule(
    "invalid-request",
    "openrouter:moderation",
    /moderation|flagged[^.]{0,80}content|content[^.]{0,80}flagged/i,
    { statuses: [403] },
  ),
  messageRule("model-unsupported", "openrouter:model-unsupported", MODEL_REFUSED, {
    statuses: [400, 404],
  }),
  messageRule("model-unsupported", "openrouter:no-endpoints", NO_ENDPOINTS, { statuses: [404] }),
  priceCeiling(
    messageRule("invalid-request", "openrouter:max-price", MAX_PRICE, { statuses: [404] }),
  ),
  accountScoped(
    messageRule("invalid-request", "openrouter:request-filtered", REQUEST_FILTERED, {
      statuses: [404],
    }),
  ),
  REFUSED_IN_200,
]
