import { z } from "zod"
import type { ModelFamily } from "../../services/routing/model-family"
import type { ClientRelease, ListedModel, ProviderModelListing } from "../model-listing"

/**
 * The ChatGPT/Codex model listing — `GET {codex base}/models?client_version=…`, answering
 * `{models: [{slug, context_window, …}]}` rather than the stock `{data: [{id}]}`. Without
 * `client_version` the backend answers `400` (production, 2026-10-04: `http-status:400`).
 *
 * Provenance: openai/codex @ de3721a7be07054c8c2a41102b5a501f34155361 —
 * `codex-rs/codex-api/src/endpoint/models.rs` (`path()` = `models`, `append_client_version_query`),
 * `codex-rs/model-provider/src/models_endpoint.rs` (`list_models`, `request_url`), and
 * `codex-rs/protocol/src/openai_models.rs` (`ModelsResponse { models: Vec<ModelInfo> }`,
 * `ModelInfo.slug`, `context_window`, `max_context_window`; `default_reasoning_level` and
 * `supported_reasoning_levels: [{effort, description}]` read @ 4360c5f8, 2026-11-20). Blast radius:
 * "Discover models", the hourly catalog sweep for ChatGPT accounts, and the `reasoning` block those
 * rows carry on `/v1/catalog` and `/v1/models`; routing and live requests do not read it.
 */

// `client_version_to_whole()` is the running Codex CLI's `MAJOR.MINOR.PATCH`; the backend gates
// each model on it (every `ModelInfo` names a `minimal_client_version` in
// codex-rs/models-manager/models.json: `gpt-6.2-*` `0.166.0`, `gpt-6.3-astra` `0.177.0` @
// rust-v0.177.4), so an old value lists fewer models and answers no error. Until 2.92 this was a
// hand pin, and every model OpenAI shipped waited for a bump and a release (prod 2026-12-14: pinned
// at `0.171.0`, neither router listed `gpt-6.3-astra`). The version is now the latest published
// `@openai/codex` on npm — what a Codex user installing today runs — looked up and cached by
// `services/models/client-release.ts` (`CLIENT_RELEASE_REFRESH_MINUTES`). npm over the GitHub
// release API: the same version (`rust-v0.177.4` = npm `latest` on 2026-12-13), a 3.5 KB document,
// and no 60-an-hour unauthenticated rate limit. A failed lookup fails the listing: no catalog
// changes, the console says why, and `router_client_release_lookups_total{outcome="failed"}`
// counts it. The value feeds this query parameter only: the router sends no Codex `version` or
// user-agent header. Blast radius of npm changing `latest`'s shape: the Codex listing fails
// `client_release_unresolved` until this reader follows it.
const STABLE_VERSION = z.string().regex(/^\d+\.\d+\.\d+$/)

export const CODEX_CLI_RELEASE: ClientRelease = {
  name: "codex-cli",
  url: "https://registry.npmjs.org/@openai/codex/latest",
  read: (body) => {
    const parsed = z.object({ version: STABLE_VERSION }).safeParse(body)
    return parsed.success ? parsed.data.version : null
  },
}

const size = z
  .unknown()
  .transform((value) =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null,
  )

// `ultra` and `persistent` are Codex UI selections, never wire efforts: codex-rs
// `protocol/src/openai_models/reasoning_effort.rs` `resolve_reasoning_effort` rewrites `ultra` to
// the model's multi-agent effort or its top level and `persistent` to `disabled` before a request
// is sent. Stated as levels, a client that took one would send a word the backend never sees from
// Codex itself.
const CLIENT_SIDE_EFFORTS: ReadonlySet<string> = new Set(["ultra", "persistent"])

const effortWord = z.string().trim().min(1)

// Each a lenient read: a reshaped level block costs the reasoning fact, never the row.
const levels = z
  .array(z.looseObject({ effort: effortWord }))
  .optional()
  .catch(undefined)

// Loose: `ModelInfo` carries dozens of fields this router never reads, and a new one must never
// fail the listing.
const Listing = z.object({
  models: z.array(
    z.looseObject({
      slug: z.string().trim().min(1),
      context_window: size.optional(),
      max_context_window: size.optional(),
      default_reasoning_level: effortWord.optional().catch(undefined),
      supported_reasoning_levels: levels,
    }),
  ),
})

type ListingModel = z.infer<typeof Listing>["models"][number]

/**
 * The most input a request may carry, from a listing row: `max_context_window`, else
 * `context_window`. Live, per account, every sweep — no model or number is named in this file.
 *
 * Neither field is a server limit. `context_window` is the budget Codex's own client keeps a
 * session under by default (272,000 for Astra: the size above which OpenAI's long-context rates
 * begin), and `max_context_window` is the most a user's `model_context_window` may raise that
 * budget to — "Maximum context window allowed for config overrides", clamped client-side in
 * codex-rs `models-manager/src/model_info.rs` `with_config_overrides` (openai/codex 8b7448bd,
 * 2026-12-14); "The setting supports up to 872,000 tokens" (developers.openai.com/codex/models).
 * Neither is sent on the wire. Until 2.92 the default was published, so a client was told 272,000
 * or 500,000 for models production served 806,981 and 920,089 input tokens. The ceiling is still
 * below what the backend enforces (docs/idea/03-providers.md has the measurement), so it is safe.
 *
 * Blast radius of the listing dropping `max_context_window`: the window reads the default again —
 * smaller, never wrong in the unsafe direction.
 */
function inputLimit(model: ListingModel): number | null {
  return model.max_context_window ?? model.context_window ?? null
}

/**
 * `supported_reasoning_levels` → the levels a request may name, in the listing's order, with
 * `default_reasoning_level` beside them. No wire level stated is "nobody said", never "does not
 * think": absent, not `supported: false`.
 */
function reasoningOf(model: ListingModel): Pick<ListedModel, "reasoning"> {
  const effort = (model.supported_reasoning_levels ?? [])
    .map((level) => level.effort)
    .filter((word) => !CLIENT_SIDE_EFFORTS.has(word))
  if (effort.length === 0) return {}
  const stated = model.default_reasoning_level
  const fallback =
    stated === undefined || CLIENT_SIDE_EFFORTS.has(stated) ? {} : { default: stated }
  return { reasoning: { supported: true, effort, ...fallback } }
}

export const codexModelListing: ProviderModelListing = {
  clientRelease: CODEX_CLI_RELEASE,
  query: (clientVersion) => {
    // The listing service resolves the release before asking; without it the backend answers 400.
    if (clientVersion === null)
      throw new Error("the Codex model listing needs a client version and was handed none")
    return { client_version: clientVersion }
  },
  read: (body): readonly ListedModel[] | null => {
    const parsed = Listing.safeParse(body)
    if (!parsed.success) return null
    return parsed.data.models.map((model) => ({
      id: model.slug,
      contextTokens: inputLimit(model),
      maxOutputTokens: null,
      ...reasoningOf(model),
    }))
  },
}

/**
 * Names a ChatGPT/Codex account answers to when the Account declares no `supportedModels`. From
 * codex-rs models-manager/models.json slugs plus o3 / o4-mini (openai/codex de3721a7, 2026-10-04).
 * Blast radius: a name outside these is never routed to an undeclared ChatGPT account.
 */
export const CODEX_MODEL_FAMILY: ModelFamily = { patterns: [/^gpt-/, /^codex-/, /^o\d/] }
