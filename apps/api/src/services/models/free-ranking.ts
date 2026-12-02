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
export const FREE_RANKING_AS_OF = "2026-12-02"

/** On OpenRouter and Kilo alike: one id, two sources. */
const both = (id: string): FreeModelRow["ids"] => ({ openrouter: [id], kilo: [id] })

/**
 * Provenance, all read 2026-12-02:
 * - `https://openrouter.ai/api/v1/models` (live listing): the currently listed OpenRouter free ids
 *   below have prompt and completion price `0` and tools among their parameters; the listing also
 *   publishes per-id AA index values. `https://api.kilo.ai/api/gateway/models` lists those same
 *   current free ids with `isFree: true`; its `kilo-auto/free` shortlist names ERNIE, Nemotron Ultra
 *   and Nemotron Super VL. Particle is a legacy exception, described below.
 * - NVIDIA ids and Token Harbor presets are provider-specific rows retained from the earlier round,
 *   not free IDs verified by either gateway catalog. Current NVIDIA listing availability is unverified.
 * - `https://artificialanalysis.ai/models` (2026-12-02): index v5.0.2; its charts cover these model
 *   families, but it publishes no combined score for the free `:` variants on either listing.
 *   The per-id numbers below are the ones each vendor's own listing publishes, not an AA chart score.
 * - Forced tool call and real answer from the previous judging round, `docs/free.md` 2026-11-23:
 *   both Nemotron free ids and ERNIE answered in 1 to 2 s. No new inference traffic was sent for
 *   this refresh; per the evidence standard in `.dz/schedules/free-providers.md` the untried new ids
 *   stay behind the other answer-proven rows, but ahead of legacy Particle despite its answer record,
 *   because the additions are currently listed free and Particle is not.
 * - No account was opened and no credential used. OpenRouter's own router id `openrouter/free` is
 *   not a model row: it is a second alias that picks among these models.
 *
 * Changes from the 2026-11-23 order: the top three changed. DeepSeek V4.1 Flash, formerly first, and
 * MiMo V2.6 Flash, formerly third, drop to fifth and sixth: neither is on either 2026-12-02 listing,
 * and their Token Harbor preset no longer outranks models with a current free listing. Step 5 preview
 * rises from second to first on its published index (28.5) and 1.5 to 25 s answer record, though it is
 * absent from both gateway listings. It is ranked only under NVIDIA, whose current listing availability
 * was not verified. Super VL (13.6) rises from fourth to second and Ultra
 * (11.8) from fifth to third, the order Kilo's own `kilo-auto/free` shortlist gives them on
 * 2026-12-02; ERNIE, which that shortlist also names, rises to fourth on its 1 to 2 s answers. The new
 * free `liquid/lfm-3-1.7b:free` (index 6, tools) and NVIDIA Nano Omni reasoning variant enter at
 * ninth and tenth, behind the other answer-proven models but ahead of legacy Particle; Flint and Lightning (index 5.5) follow the presets
 * at seventh and eighth. Dropped: `dots-3-note-preview`, `reflection/beam-free` and `ling-3.2-flash`,
 * which the vendors no longer list (the last also refused 84% of 344 router requests to 2026-11-23).
 * The Token Harbor free presets keep their relative position: neither catalog lists them and this
 * refresh has no new evidence to move them. `particle-ai/particle-1:free` is kept as a legacy row for
 * Accounts that already declare it, but neither listing offers it as a free variant on 2026-12-02:
 * both list only `particle-ai/particle-1` at a nonzero price (Kilo `isFree: false`), so it is not a
 * newly listed free model.
 */
export const FREE_MODEL_RANKING: readonly FreeModelRow[] = [
  {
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
    name: "ernie-5.5-flash-preview",
    intelligenceIndex: null,
    ids: both("baidu/ernie-5.5-flash-preview:free"),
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
    name: "flint-v1.0",
    intelligenceIndex: null,
    ids: both("recursive/flint-v1.0:free"),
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
    name: "lfm-3-1.7b",
    intelligenceIndex: 6,
    ids: both("liquid/lfm-3-1.7b:free"),
  },
  {
    name: "nemotron-3-nano-omni",
    intelligenceIndex: null,
    ids: both("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"),
  },
  {
    name: "particle-1",
    intelligenceIndex: null,
    ids: both("particle-ai/particle-1:free"),
  },
]

/** Whether this row says `provider` serves `id` for nothing. */
export function ownsFreeId(row: FreeModelRow, provider: ProviderId, id: string): boolean {
  return row.ids[provider]?.includes(id) === true
}
