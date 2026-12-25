/**
 * Free services that need no driver: an `openai-compatible` Account with this base URL, a key from
 * this page, and these ids declared. The console fills its add form from a row, so adding one is a
 * paste rather than a documentation hunt.
 *
 * Data only. Nothing here is contacted, and no row grants anything: an operator still makes the key
 * and the Account. Re-checked weekly by `.dz/schedules/free-providers.md`.
 *
 * `models` are the ids that cost nothing there, and they are what the Account should declare: the
 * same key bills every other id once it holds credit.
 */
export interface FreePreset {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly keyUrl: string
  readonly models: readonly string[]
  readonly note: string
  /** `standing`: renews by itself. `trial`: a one-time grant or a dated offer. */
  readonly kind: "standing" | "trial"
}

/**
 * Provenance: ids and prices read off each service's own `GET /models` or pricing page, 2026-12-25.
 * Agnes and Scaledown list nothing without a key, so theirs come from the vendor's pages and
 * mvalentsev/awesome-free-ai-coding; Alibaba's row is as read on 2026-12-16. No inference was sent to
 * any of them.
 *
 * Left out: an identity document or a card to sign up; terms that forbid a server, a proxy or sharing
 * the allowance (Vaaya); a size cap that answers `400`, which ends a request here (OrcaRouter); silent
 * model substitution; anonymous lanes; AIHubMix, which answers a spent account `200` with the refusal
 * as the message; and a service with a driver of its own (NVIDIA, Gemini), which an
 * `openai-compatible` Account would strip of that driver's failure rules.
 */
export const FREE_PRESETS: readonly FreePreset[] = [
  {
    // https://developers.cloudflare.com/workers-ai/platform/pricing/ (2026-12-25).
    id: "cloudflare-workers-ai",
    name: "Cloudflare Workers AI",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1",
    keyUrl: "https://developers.cloudflare.com/workers-ai/get-started/rest-api/",
    models: [
      "@cf/zai-org/glm-4.7-flash",
      "@cf/google/gemma-4-26b-a4b-it",
      "@cf/openai/gpt-oss-120b",
      "@cf/openai/gpt-oss-20b",
    ],
    note: "Replace ACCOUNT_ID in the base URL. Workers Free includes 10,000 Neurons a day: about 1.8M input tokens of GLM-4.7 Flash, or 314K of gpt-oss-120b. Workers Paid bills over that allocation.",
    kind: "standing",
  },
  {
    id: "token-harbor",
    name: "Token Harbor",
    baseUrl: "https://tokenharbor.ai/v1",
    keyUrl: "https://tokenharbor.ai/dashboard/api-keys",
    models: ["deepseek-v4.1-flash:free", "mimo-v2.6-flash:free"],
    note: "60 requests a minute, 1,800 an hour, under an unpublished weekly allowance. Turn free models on in its dashboard first; whoever serves a free route may train on your prompts.",
    kind: "standing",
  },
  {
    id: "nous-portal",
    name: "Nous Portal",
    baseUrl: "https://inference-api.nousresearch.com/v1",
    keyUrl: "https://portal.nousresearch.com",
    models: ["upstage/solar-mini-4-5:free"],
    note: "Free plan, unpublished allowance. Use the exact :free id.",
    kind: "standing",
  },
  {
    id: "scaledown",
    name: "Scaledown",
    baseUrl: "https://api.scaledown.ai/v1",
    keyUrl: "https://scaledown.ai/api-keys",
    models: ["toolcall-fast:free", "toolcall:free"],
    note: "50M tokens once, no card. Models that only pick tools: they write no text.",
    kind: "trial",
  },
  {
    id: "requesty",
    name: "Requesty",
    baseUrl: "https://router.requesty.ai/v1",
    keyUrl: "https://app.requesty.ai/api-keys",
    models: [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      "google/gemma-4-31b-it",
    ],
    note: "200 requests a day and 20 a minute for a new organization, over all free models. Free ids carry no suffix: keep no credit on the account.",
    kind: "standing",
  },
  {
    id: "zai-free",
    name: "Z.ai, free Flash models",
    baseUrl: "https://api.z.ai/api/paas/v4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    models: ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"],
    note: "Unpublished allowance, reportedly one request at a time. A standard key, not a Coding Plan one. Every other GLM is billed.",
    kind: "standing",
  },
  {
    id: "agnes",
    name: "Agnes AI",
    baseUrl: "https://apihub.agnes-ai.com/v1",
    keyUrl: "https://platform.agnes-ai.com",
    models: ["agnes-3.0-flash", "agnes-2.5-flash"],
    note: "Flash models are zero-priced today; the rate limit is per account.",
    kind: "standing",
  },
  {
    id: "llmtr",
    name: "LLMTR",
    baseUrl: "https://llmtr.com/v1",
    keyUrl: "https://llmtr.com/dashboard/api-keys",
    models: [
      "nvidia/nemotron-3.5-super-vl-free",
      "nvidia/nemotron-3-ultra-550b-a55b",
      "heabsy/qwen3.8-27b-heabsy-free",
    ],
    note: "Daily allowance per model, unpublished.",
    kind: "standing",
  },
  {
    id: "merkium",
    name: "Merkium",
    baseUrl: "https://chat.merkium.nl/api/v1",
    keyUrl: "https://chat.merkium.nl",
    models: ["pluto-1.2-pro", "ceres-1.0-pro", "pluto-1.2-flash"],
    note: "30 requests a minute, at least two seconds apart. Its own models.",
    kind: "standing",
  },
  {
    id: "dahl",
    name: "Dahl Inference",
    baseUrl: "https://inference.dahl.global/v1",
    keyUrl: "https://inference.dahl.global/account",
    models: [
      "zai-org/GLM-5.3-Flash",
      "deepseek-ai/DeepSeek-V4-Flash-0731",
      "MiniMaxAI/MiniMax-M2.7",
    ],
    note: "100M tokens once, for a username. A new key answers 402 until tokens are allocated to it, and paid accounts are admitted first: busy on 2026-11-23.",
    kind: "trial",
  },
  {
    id: "inception",
    name: "Inception (Mercury)",
    baseUrl: "https://api.inceptionlabs.ai/v1",
    keyUrl: "https://platform.inceptionlabs.ai",
    models: ["mercury-3"],
    note: "100M tokens once, no payment details.",
    kind: "trial",
  },
  {
    id: "alibaba-intl",
    name: "Alibaba Model Studio (international)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    keyUrl: "https://modelstudio.console.alibabacloud.com",
    models: ["qwen3.8-max", "qwen3.8-flash", "deepseek-v4.1-flash", "glm-5.3", "deepseek-v4-pro"],
    note: "Typically 1M tokens per model for 90 days. Turn on stop-when-free-quota-is-used first.",
    kind: "trial",
  },
  {
    id: "regolo",
    name: "Regolo AI",
    baseUrl: "https://api.regolo.ai/v1",
    keyUrl: "https://dashboard.regolo.ai",
    models: ["glm5.3", "qwen3.8-27b", "gpt-oss-120b"],
    note: "1M tokens a day for 30 days.",
    kind: "trial",
  },
  {
    // https://raon.krafton.ai/terms (2026-12-25): no ban on a server or a proxy; the key itself is not to be shared.
    id: "krafton-raon",
    name: "Krafton Raon",
    baseUrl: "https://raon-api.krafton.ai/v1",
    keyUrl: "https://raon-console.krafton.ai/",
    models: ["raon-1-mini"],
    note: "Free for a limited time, with 30 days' notice before it costs. The limits show only in its console. Prompts train its models unless you opt out there.",
    kind: "trial",
  },
]
