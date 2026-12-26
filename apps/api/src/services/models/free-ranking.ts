import type { ProviderId } from "@multi-ai-router/core"

/**
 * **The free models worth using, smartest first.** The order is the ranking: a client walking
 * `GET /v1/free-models` tries row one before row two.
 *
 * A table rather than a computed score, because the judgement has no formula: an intelligence index
 * says nothing about a model whose host refuses most requests, and half the rows have no index. It
 * is re-ranked weekly by `.dz/schedules/free-providers.md`, which owns the order and cites its evidence.
 *
 * A row says where a model is free **by id**: the same weights are free under one provider's id and
 * billed under another's, so an id is listed only for a provider that never bills it. That is why
 * `groq` and `gemini` are absent: whether their ids cost anything is the account's plan, and a row
 * that called a metered key's traffic free would be a lie with a price on it.
 *
 * This ranks what is offered; it never routes. The client still picks the model (non-negotiable 4).
 */
export interface FreeModelRow {
  /** The model's bare name, for a reader. Never sent upstream. */
  readonly name: string
  /** Artificial Analysis Intelligence Index, or null where none is published. */
  readonly intelligenceIndex: number | null
  readonly ids: Partial<Record<ProviderId, readonly string[]>>
}

/** The day the order below was last judged. Travels with the listing, so an old ranking shows its age. */
export const FREE_RANKING_AS_OF = "2026-12-25"

/** On OpenRouter and Kilo alike: one id, two sources. */
const both = (id: string): FreeModelRow["ids"] => ({ openrouter: [id], kilo: [id] })

/**
 * Judged on **what answered**, then on the index: a `free` request walks these rows in order, and a
 * host that says nothing holds it until a deadline or the client ends it, three times before the
 * router holds the model back (`routing/hung-model.ts`).
 *
 * Provenance, 2026-12-25. Listed and free: `openrouter.ai/api/v1/models` (price 0),
 * `api.kilo.ai/api/gateway/models` (`isFree`), `integrate.api.nvidia.com/v1/models`. Answers: one forced
 * tool call per id through a running router, waited on for 100 s; `docs/free.md` has each result.
 * Index: `benchmarks.artificial_analysis` on OpenRouter's listing, or the last value published there.
 *
 * - Down to `lfm-3-1.7b`: called the tool within 7 s. `inkling-2-small` did too, after 46 s.
 * - `glm-5.3` to `gemma-4-26b-a4b-it`: refused as throttled upstream.
 * - `nemotron-3-ultra`: `404` at NVIDIA and at Kilo, though both list it.
 * - `deepseek-v4.1-flash`, `mimo-v2.6-flash`: not asked, for want of an account. They answered 2026-11-23.
 * - `step-5-preview`: no byte in 100 s, so last. It answered in 11 to 14 s on 2026-11-23.
 *
 * Left out, although NVIDIA gives them away: `z-ai/glm-5.3-flash`, `minimaxai/minimax-m3.1-flash` and
 * `moonshotai/kimi-k3.1-pro` sent no byte in 100 s either. Nobody here has seen the first two answer,
 * and the third stopped on 2026-12-17.
 */
export const FREE_MODEL_RANKING: readonly FreeModelRow[] = [
  {
    name: "qwen4-35b-a3b",
    intelligenceIndex: 24,
    ids: { nvidia: ["qwen/qwen4-35b-a3b"] },
  },
  {
    name: "solar-mini-4.5",
    intelligenceIndex: 23,
    ids: { kilo: ["upstage/solar-mini-4-5-free"] },
  },
  {
    name: "nemotron-3.5-super-vl",
    intelligenceIndex: 13,
    ids: {
      ...both("nvidia/nemotron-3.5-super-vl:free"),
      nvidia: ["nvidia/nemotron-3.5-super-vl-120b-a12b"],
    },
  },
  {
    name: "particle-1",
    intelligenceIndex: null,
    ids: both("particle-ai/particle-1:free"),
  },
  {
    name: "flint-v1.1",
    intelligenceIndex: null,
    ids: both("recursive/flint-v1.1:free"),
  },
  {
    name: "nemotron-3.5-lightning",
    intelligenceIndex: 5.5,
    ids: {
      ...both("nvidia/nemotron-3.5-lightning:free"),
      nvidia: ["nvidia/nemotron-3.5-lightning-30b-a3b"],
    },
  },
  {
    name: "nemotron-3-nano-omni",
    intelligenceIndex: null,
    ids: both("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"),
  },
  {
    name: "laguna-xs-2.1",
    intelligenceIndex: null,
    ids: { nvidia: ["poolside/laguna-xs-2.1"] },
  },
  {
    name: "lfm-3-1.7b",
    intelligenceIndex: 6,
    ids: both("liquid/lfm-3-1.7b:free"),
  },
  {
    name: "inkling-2-small",
    intelligenceIndex: 28,
    ids: { nvidia: ["thinkingmachines/inkling-2-small"] },
  },
  {
    name: "glm-5.3",
    intelligenceIndex: null,
    ids: { openrouter: ["z-ai/glm-5.3:free"] },
  },
  {
    name: "intellect-4",
    intelligenceIndex: null,
    ids: both("prime-intellect/intellect-4:free"),
  },
  {
    name: "gemma-4-31b-it",
    intelligenceIndex: null,
    ids: { openrouter: ["google/gemma-4-31b-it:free"] },
  },
  {
    name: "gemma-4-26b-a4b-it",
    intelligenceIndex: null,
    ids: { openrouter: ["google/gemma-4-26b-a4b-it:free"] },
  },
  {
    name: "nemotron-3-ultra",
    intelligenceIndex: 11.8,
    ids: {
      ...both("nvidia/nemotron-3-ultra-550b-a55b:free"),
      nvidia: ["nvidia/nemotron-3-ultra-550b-a55b"],
    },
  },
  {
    name: "deepseek-v4.1-flash",
    intelligenceIndex: null,
    ids: { "openai-compatible": ["deepseek-v4.1-flash:free"] },
  },
  {
    name: "mimo-v2.6-flash",
    intelligenceIndex: null,
    ids: { "openai-compatible": ["mimo-v2.6-flash:free"] },
  },
  {
    // NVIDIA only: OpenRouter and Kilo bill it.
    name: "step-5-preview",
    intelligenceIndex: 28.5,
    ids: { nvidia: ["stepfun-ai/step-5-preview"] },
  },
]

/** Whether this row says `provider` serves `id` for nothing. */
export function ownsFreeId(row: FreeModelRow, provider: ProviderId, id: string): boolean {
  return row.ids[provider]?.includes(id) === true
}
