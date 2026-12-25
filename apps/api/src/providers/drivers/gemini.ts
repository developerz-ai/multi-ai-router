import { z } from "zod"
import { createHttpDriver } from "../driver"
import {
  messageRule,
  onStatus,
  providerScoped,
  typeRule,
  withResetEstimate,
} from "../failure/classify"
import { readErrorFacts } from "../failure/error-body"
import { parseDurationSeconds } from "../rate-limit/duration"
import { parseRateLimitHeaders } from "../rate-limit/parse"
import type {
  ProviderDriver,
  RateLimitSignal,
  UpstreamErrorFacts,
  UpstreamResponse,
} from "../types"
import { geminiModelListing } from "./gemini-models"
import { dailyAllowanceReset, isDailyAllowance } from "./gemini-quota"
import { signForeignToolCalls } from "./gemini-thought-signature"

/**
 * `gemini` — Google's Gemini models over their **OpenAI-compatibility surface**, not the native
 * Google GenAI protocol. That scope line is deliberate (docs/idea/10-roadmap.md): a native GenAI
 * dialect is a fourth column in the translation matrix, and the two-dialect matrix earns that first.
 * So this is an ordinary `openai-chat` driver — chat completions, embeddings, and the model listing
 * all land where `services/dataplane/egress/endpoint.ts` addresses them.
 *
 * Own model ids (`gemini-2.5-pro`, `gemini-2.5-flash`), so an Account here usually maps
 * `sonnet` -> `gemini-2.5-flash`. The driver ships no default aliases: an unmapped name passes
 * through untouched.
 *
 * The reason this is more than a base URL: **Google words its failures as canonical gRPC status
 * names rather than OpenAI error codes**, and it reports the retry delay in the body instead of a
 * header. Read only what the shared envelope carries and a Gemini account classifies on its HTTP
 * status alone — which is precisely where `cooling_down` and `exhausted` get conflated.
 */

/**
 * Provenance: Google's OpenAI-compatibility base for the Gemini API — the address a stock OpenAI
 * client is pointed at. It already carries `/v1beta/openai` the way OpenAI's own base carries
 * `/v1`, so `{base}/chat/completions`, `{base}/embeddings`, and `{base}/models` are exactly the
 * URLs the egress layer builds. Blast radius: every `gemini` request. A Vertex or regional endpoint
 * is an Account base-URL override, not a second constant here.
 */
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"

/**
 * Provenance: `RESOURCE_EXHAUSTED` (HTTP 429) is what Gemini returns for **both** a per-minute
 * request/token limit and a spent free-tier daily allowance. Both refill on a clock, so both are
 * `cooling_down` — never `exhausted`. A depleted prepaid balance wears the same name, on a `402` or
 * under its own sentence, and is read first ({@link BILLING_STOPPED}). Blast radius: reading this as
 * a dead balance would park a healthy key at `402`, which no clock would ever undo (CLAUDE.md
 * non-negotiable 7).
 */
const RATE_LIMIT_STATUSES = ["RESOURCE_EXHAUSTED"]

/**
 * Provenance: `UNAUTHENTICATED` (401) is a missing or rejected key; `PERMISSION_DENIED` (403) is a
 * key without access to the API, the project, or the model. Blast radius: both are this Account's
 * own problem, so classifying them as anything retryable would replay a bad credential across the
 * pool instead of naming it.
 */
const AUTH_STATUSES = ["UNAUTHENTICATED", "PERMISSION_DENIED"]

/**
 * Provenance: `INTERNAL` (500) and `DEADLINE_EXCEEDED` (504). Blast radius: naming them keeps the
 * recorded signal readable when the compatibility layer or a gateway in front of it relays one under
 * a status that is not its own.
 */
const SERVER_STATUSES = ["INTERNAL", "DEADLINE_EXCEEDED"]

/**
 * Provenance: `UNAVAILABLE` (503), "The model is overloaded": Google's capacity, shared by every key.
 * Prod 2026-11-23/24: the free keys answered it to live requests and recovery probes for hours, each
 * one struck on the account. Blast radius: these retry on the overload budget and never cool a key.
 */
const OVERLOADED_STATUSES = ["UNAVAILABLE"]

/**
 * Provenance: aistudio.google.com/docs/rate-limits, read 2026-11-23 ("Limits vary depending on
 * the specific model being used", per project): each model has its own per-minute and per-day
 * allowance. Blast radius: a `429` holds the model it was for, and the key's other models keep serving.
 */
const PER_MODEL_LIMITS = /./

/**
 * Refusals of **this vendor's wire**, which another vendor's account may serve as the body stands.
 * Provenance: ai.google.dev/gemini-api/docs/thought-signatures — a Gemini 3 turn replaying a tool call
 * without Google's signature (one another vendor's model made) answers `400 "Function call is missing
 * a thought_signature in functionCall parts"`; and Google's JSON transcoder refuses a field outside
 * its schema with `Unknown name "…": Cannot find field.` (google.rpc over JSON). Prod 2026-11-30
 * (v2.83.1) proved the first: 16 on `gemini-3.8-flash`, each after a Gemini `503` had failed a turn
 * over to Groq, whose unsigned tool call then refused every later turn here. Moving vendors alone
 * looped for the conversation's life, so the router now signs foreign calls before they reach Gemini
 * (`gemini-thought-signature.ts`) and this rule is the backstop. Blast radius: a match moves the
 * request to the next vendor.
 */
const THOUGHT_SIGNATURE = /thought[_ ]?signature/i
const UNKNOWN_FIELD = /\bcannot find field\b/i
const WIRE_STATUSES = [400]

/**
 * Provenance: the only Gemini refusals **no clock can fix** — billing never enabled on the project,
 * a billing account that no longer resolves, a suspended project, or a spent prepaid balance. The
 * first three arrive as `FAILED_PRECONDITION` (400) or `PERMISSION_DENIED` (403). The balance is
 * `402` by aistudio.google.com/docs/billing (read 2026-12-22) and `429` in the field
 * (discuss.ai.google.dev/t/169541), `RESOURCE_EXHAUSTED` on both.
 *
 * Deliberately narrow. Gemini's own *rate-limit* message says "check your plan and billing
 * details", so keying on the word "billing" alone would flip every throttled request to `exhausted`
 * and take a healthy account out of the pool until a human noticed. Blast radius runs both ways,
 * which is why this matches only phrasing a billing stop uses and a throttle never does.
 */
const BILLING_STOPPED =
  /enable billing|requires billing|billing account [^.]{0,64}not found|has been suspended|prepayment credits are depleted/i
const PAYMENT_REQUIRED = [402]

/**
 * Provenance: `429 RESOURCE_EXHAUSTED` "Your project has exceeded its monthly spending cap."
 * (discuss.ai.google.dev/t/180351, read 2026-12-22). The month turning lifts it, so it cools; no reset
 * is stated, so ours is an hourly re-test. Blast radius: how soon a raised cap is noticed.
 */
const MONTHLY_CAP = /exceeded its monthly spending cap/i
const MONTHLY_CAP_RETEST_SECONDS = 60 * 60

/**
 * Provenance: Google answers a rejected key on this surface with `UNAUTHENTICATED` (401), while the
 * Generative Language API behind it answers a malformed one with `INVALID_ARGUMENT` (400) whose
 * message reads `API key not valid`. Blast radius: without the wording, that second form classifies
 * as a client mistake, so the Account is never flagged and an operator debugs the request instead
 * of the credential.
 */
const BAD_API_KEY = /api key not valid|api_key_invalid|api key expired/i

/**
 * Both wording rules read only the error statuses their refusals arrive on, for the same reason the
 * `*-compatible` one does: a completion that happens to contain the phrase must never read as a
 * failure, and a `404` echoing a model name must never read as a billing stop. The billing rule is
 * evaluated **first** — a billing stop wearing a 429 is still permanent, and only a human clears it.
 */
const BILLING_STATUSES = [400, 403, 429]
const BAD_KEY_STATUSES = [400, 401, 403]

/**
 * Provenance: Google APIs carry the canonical status name in `error.status` (google.rpc.Code),
 * beside a numeric `error.code` that is just the HTTP status restated. No OpenAI-shaped client
 * reads it, so the shared envelope does not either. Blast radius: without lifting it into `type`,
 * every rule below is dead and Gemini classifies on the status alone.
 */
const GoogleStatus = z.object({ error: z.object({ status: z.string() }) })

/**
 * Provenance: the compatibility surface answers its errors as a **one-element array**,
 * `[{"error": {…}}]` (discuss.ai.google.dev/t/109823; prod 2026-11-23: every Gemini `429`, `503` and
 * `400` recorded on its status alone). Both shapes are read. Blast radius: unwrapped, every rule here
 * and the only reset Gemini states are dead.
 */
function unwrapped(body: unknown): unknown {
  return Array.isArray(body) && body.length === 1 ? body[0] : body
}

/**
 * The shared envelope first — the compatibility layer answers some failures in OpenAI's own shape —
 * then Google's canonical status lifted into `type`, which is where a rule reads a provider's own
 * vocabulary. A body carrying neither yields no facts and falls back to the HTTP status.
 */
function readGeminiFacts(raw: unknown): UpstreamErrorFacts {
  const body = unwrapped(raw)
  const facts = readErrorFacts(body)
  const parsed = GoogleStatus.safeParse(body)
  return parsed.success ? { ...facts, type: parsed.data.error.status } : facts
}

/**
 * Provenance: `google.rpc.RetryInfo`, carried in `error.details[]` as a protobuf Duration
 * (`"31s"`). Gemini sends no `x-ratelimit-*` family and no `Retry-After` header, so this body field
 * is the only reset it ever reports. Blast radius: without it every Gemini 429 has a reset of
 * `unknown` and the breaker backs off on its own guess instead of the provider's number.
 */
const RETRY_INFO_TYPE = "google.rpc.RetryInfo"

const RetryInfo = z.object({ "@type": z.string(), retryDelay: z.string() })
const DetailedError = z.object({ error: z.object({ details: z.array(z.unknown()) }) })

function errorDetails(body: unknown): readonly unknown[] {
  const parsed = DetailedError.safeParse(body)
  return parsed.success ? parsed.data.error.details : []
}

function retryDelaySeconds(details: readonly unknown[]): number | undefined {
  for (const detail of details) {
    const info = RetryInfo.safeParse(detail)
    if (!info.success || !info.data["@type"].endsWith(RETRY_INFO_TYPE)) continue
    const seconds = parseDurationSeconds(info.data.retryDelay)
    if (seconds !== null && seconds > 0) return seconds
  }
  return undefined
}

function parseGeminiRateLimit(response: UpstreamResponse): RateLimitSignal | null {
  const signal = parseRateLimitHeaders(response)
  // Only a reading that already says "limited" gets the delay attached: `RetryInfo` rides an
  // `UNAVAILABLE` too, where it is a backoff hint about the service and says nothing about this
  // credential's window. A header the provider did send is never overwritten by the body.
  if (signal === null || !signal.limited) return signal
  if (signal.retryAfterSeconds !== undefined || signal.resetsAt !== undefined) return signal

  const details = errorDetails(unwrapped(response.body))
  if (isDailyAllowance(details)) {
    const resetsAt = dailyAllowanceReset(response.headers)
    return resetsAt === null ? signal : { ...signal, resetsAt, resetSource: "estimated" }
  }
  const seconds = retryDelaySeconds(details)
  if (seconds === undefined) return signal

  return { ...signal, retryAfterSeconds: seconds, resetSource: "provider-reported" }
}

const driver = createHttpDriver({
  id: "gemini",
  surfaces: [{ dialect: "openai-chat", baseUrl: BASE_URL }],
  readFacts: readGeminiFacts,
  parseRateLimit: parseGeminiRateLimit,
  modelScopedRateLimits: PER_MODEL_LIMITS,
  rules: [
    messageRule("credits-exhausted", "gemini:billing-stopped", BILLING_STOPPED, {
      statuses: BILLING_STATUSES,
    }),
    onStatus(
      PAYMENT_REQUIRED,
      typeRule("credits-exhausted", "gemini:payment-required", RATE_LIMIT_STATUSES),
    ),
    withResetEstimate(
      messageRule("rate-limited", "gemini:monthly-cap", MONTHLY_CAP, { statuses: [429] }),
      MONTHLY_CAP_RETEST_SECONDS,
    ),
    typeRule("rate-limited", "gemini:RESOURCE_EXHAUSTED", RATE_LIMIT_STATUSES),
    typeRule("auth", "gemini:auth-status", AUTH_STATUSES),
    messageRule("auth", "gemini:api-key-invalid", BAD_API_KEY, { statuses: BAD_KEY_STATUSES }),
    typeRule("overloaded", "gemini:UNAVAILABLE", OVERLOADED_STATUSES),
    typeRule("server-error", "gemini:server-status", SERVER_STATUSES),
    providerScoped(
      messageRule("invalid-request", "gemini:thought-signature", THOUGHT_SIGNATURE, {
        statuses: WIRE_STATUSES,
      }),
    ),
    providerScoped(
      messageRule("invalid-request", "gemini:unknown-field", UNKNOWN_FIELD, {
        statuses: WIRE_STATUSES,
      }),
    ),
  ],
})

export const geminiDriver: ProviderDriver = {
  ...driver,
  modelListing: geminiModelListing,
  adaptHistory: signForeignToolCalls,
  // ai.google.dev/gemini-api/docs/pricing ("Free Tier" column) and /terms.
  freeTier: {
    access: "free-key",
    url: "https://aistudio.google.com/apikey",
    note: "Free on a project without billing: gemini-helium, gemini-4-hydrogen, gemini-3.8-flash and the smaller Flash models. Limits are per project and model, shown only in AI Studio. Prompts train Google's models. Terms: a paid project to serve users in the EEA, Switzerland or the UK.",
    verifiedAt: "2026-12-25",
  },
}
