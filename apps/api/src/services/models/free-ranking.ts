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
export const FREE_RANKING_AS_OF = "2026-12-16"

/** On OpenRouter and Kilo alike: one id, two sources. */
const both = (id: string): FreeModelRow["ids"] => ({ openrouter: [id], kilo: [id] })

/**
 * Provenance, review 2026-12-16. Sources read for this refresh:
 * - `https://openrouter.ai/api/v1/models` (2026-12-16): the OpenRouter ids marked `price: 0`.
 *   The listed free ids are `liquid/lfm-3-1.7b:free`, `meta/muse-ember-1.1:free`,
 *   `google/gemma-4-31b-it:free`, `recursive/flint-v1.1:free`, `recursive/flint-latest:free`,
 *   `z-ai/glm-5.3:free`, `z-ai/glm-latest:free`, NVIDIA free variants, `particle-ai/particle-1:free`,
 *   `scaledown/toolcall-fast:free`, `scaledown/toolcall:free`. `baidu/ernie-5.5-flash-preview:free`
 *   and `stepfun/step-5-preview` are not free at OpenRouter. An AA index is published for some ids.
 * - `https://api.kilo.ai/api/gateway/models` (2026-12-16): the same ids carry `isFree: true` at Kilo.
 *   `baidu/ernie-5.5-flash-preview` and `stepfun/step-5-preview` are `isFree: false` there, and
 *   `recursive/flint-v1.0` is absent; the free recursive id is `recursive/flint-v1.1:free`.
 *   Kilo's `kilo-auto/free` shortlist names NVIDIA Ultra, Super VL and Beam Contributor.
 *   New on Kilo: `scaledown/toolcall-fast:free`, `scaledown/toolcall:free`, `z-ai/glm-5.3:free`,
 *   `z-ai/glm-latest:free`.
 * - `https://artificialanalysis.ai/models` was reachable, but publishes no combined score for the
 *   free `:` variants. The per-id numbers below are the ones each vendor's own listing publishes,
 *   not an AA chart score.
 * - `.dz/schedules/free-providers.md`: catalog-listed-free is **not** observed-inference. A probe
 *   claim needs a real request; none was sent for this refresh. Historical 2026-11-23 answer notes
 *   in `docs/free.md` are the last observed inference and do not prove an id live today.
 *   Unsupported probes are UNVERIFIED, never proof that an id is dead.
 * - `https://integrate.api.nvidia.com/v1/models` (2026-12-16, no credential): HTTP 200 with 33
 *   models. All ranked NVIDIA ids are listed: `stepfun-ai/step-5-preview`,
 *   `nvidia/nemotron-3.5-super-vl-120b-a12b`, `nvidia/nemotron-3-ultra-550b-a55b` and
 *   `nvidia/nemotron-3.5-lightning-30b-a3b`. NVIDIA catalog listing confirmed 2026-12-16;
 *   answering/inference status unverified (no probes run). Token Harbor rows remain
 *   provider-specific presets, not free ids verified by either gateway. Step 5 preview stays only
 *   as an NVIDIA row: its paid status at OpenRouter and Kilo rules out a `both(...)` row. No
 *   account was opened and no credential used.
 */
export const FREE_MODEL_RANKING: readonly FreeModelRow[] = [
  {
    name: "lfm-3-1.7b",
    intelligenceIndex: 6,
    ids: both("liquid/lfm-3-1.7b:free"),
  },
  {
    name: "muse-ember-1.1",
    intelligenceIndex: null,
    ids: both("meta/muse-ember-1.1:free"),
  },
  {
    name: "gemma-4-31b-it",
    intelligenceIndex: null,
    ids: both("google/gemma-4-31b-it:free"),
  },
  {
    name: "flint-v1.1",
    intelligenceIndex: null,
    ids: both("recursive/flint-v1.1:free"),
  },
  {
    // NVIDIA only: both gateways price this id; its NVIDIA catalog listing is confirmed 2026-12-16,
    // while answering/inference status is unverified (no probes run).
    name: "step-5-preview",
    intelligenceIndex: 28.5,
    ids: { nvidia: ["stepfun-ai/step-5-preview"] },
  },
  {
    name: "nemotron-3.5-super-vl",
    intelligenceIndex: 13.6,
    ids: {
      ...both("nvidia/nemotron-3.5-super-vl:free"),
      nvidia: ["nvidia/nemotron-3.5-super-vl-120b-a12b"],
    },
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
    name: "nemotron-3-nano-omni",
    intelligenceIndex: null,
    ids: both("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"),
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
    name: "nemotron-3.5-lightning",
    intelligenceIndex: 5.5,
    ids: {
      ...both("nvidia/nemotron-3.5-lightning:free"),
      nvidia: ["nvidia/nemotron-3.5-lightning-30b-a3b"],
    },
  },
  {
    name: "particle-1",
    intelligenceIndex: null,
    ids: both("particle-ai/particle-1:free"),
  },
  {
    name: "scaledown-toolcall-fast",
    intelligenceIndex: null,
    ids: both("scaledown/toolcall-fast:free"),
  },
  {
    name: "scaledown-toolcall",
    intelligenceIndex: null,
    ids: both("scaledown/toolcall:free"),
  },
  {
    name: "glm-5.3",
    intelligenceIndex: null,
    ids: both("z-ai/glm-5.3:free"),
  },
]

/** Whether this row says `provider` serves `id` for nothing. */
export function ownsFreeId(row: FreeModelRow, provider: ProviderId, id: string): boolean {
  return row.ids[provider]?.includes(id) === true
}
