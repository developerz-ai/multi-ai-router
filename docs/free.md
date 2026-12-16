# Free models

What costs nothing, what each one needs from you, and how to use it. Availability read off OpenRouter's
and Kilo's own live model listings on **2026-12-16**; tool-call and allowance notes without a newer date
were checked on 2026-11-23, as marked below. `.dz/schedules/free-providers.md` re-checks it weekly.

The order below is the ranking used by `GET /v1/free-models` and by `"model": "free"`
(non-negotiable 4: the client picks the model, the router picks the account).

## Add one in a minute

Console → **Accounts** → **Add account**. Providers with a free tier say so in the list.

| Needs | Provider in the console | Where the key comes from | Allowance | Catch |
|---|---|---|---|---|
| **Nothing** | `kilo` | none: leave the credential empty | 200 requests an hour per address | Free ids rotate. A Kilo key is optional |
| **Email, phone check** | `nvidia` | [build.nvidia.com](https://build.nvidia.com/settings/api-keys) | up to 40 requests a minute, 10,000 a day, varying by model ([catalog rate limits](https://build.nvidia.com/api/runtime/content/copy.yaml); separate from the key page) | Terms: development, not serving end users |
| **Email** | `openrouter` | [openrouter.ai](https://openrouter.ai/workspaces/default/keys) | `:free` ids: 20 a minute; 50 a day, or 1,000 a day once the vendor account has spent $10 (published tier table, openrouter.ai). Fees and any one-credit rounding tolerance are documented separately by OpenRouter and do not change these caps. | The daily quota belongs to the vendor account, not a workspace; a second key adds nothing. A negative balance can refuse free ids too |
| **Google account** | `gemini` | [AI Studio](https://aistudio.google.com/app/apikey) | per project, shown in AI Studio | Use a project with no billing. Not ranked: the same ids are billed on a paid project |
| **Email** | `groq` | [console.groq.com](https://console.groq.com/keys) | 30 a minute, 1,000 a day, **8,000 tokens a minute** | Too small for an agent's prompt. Not ranked, as `gemini` |

### Presets

Choose `openai-compatible`, then **Free service**: the base URL and the free ids fill themselves in
(`apps/api/src/providers/free-presets.ts`).

| Service | Best free models | Allowance |
|---|---|---|
| Token Harbor | DeepSeek V4.1 Flash, MiMo v2.6 Flash | 1,800 an hour under a weekly allowance |
| Routeway | DeepSeek V4.1 Flash, MiniMax M3.1 Flash | 200 a day |
| Nous Portal | Hy4 Flash, Step 3.7 Flash | unpublished |
| OrcaRouter | DeepSeek V4.1 Flash, GLM-5.3 Flash | 50 a day; aged GitHub account |
| Requesty | Nemotron 3 Ultra | 200 a day; keep no credit on it |
| Z.ai | GLM-4.7 Flash | unpublished, about one at a time |
| Agnes, LLMTR, Merkium | their own and small models | see the console note |
| *Trial:* Dahl | GLM-5.3 Flash, DeepSeek V4 Flash | **100M tokens once**, for a username |
| *Trial:* Inception | Mercury 3 | **100M tokens once** |
| *Trial:* Alibaba (international) | Qwen3.8 Max, GLM-5.3, DeepSeek V4.1 Flash | about 1M tokens per model, 90 days |
| *Trial:* IteraCompute, Regolo | Qwen3.8 27B, GLM-5.2 | 30M a month; 1M a day for 30 days |

Cloudflare Workers AI (`https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1`, 10,000 neurons a day) is the
same kind of account with your own account id in the address.

## Smartest first

Ranked by published intelligence index where one exists, then by answer quality and reliability on
the models we have used. An index says nothing about whether a host serves the request. The ranking
is a judgement, not a formula, and was last reviewed on **2026-12-16** (`ranking_as_of`).

The IDs below are the exact strings to send. They differ by gateway: the same weights are free under
one provider's ID and billed under another's. Never substitute a different ID for one on this list.

| Rank | Model | Index | Provider IDs | Free at |
| --- | --- | --- | --- | --- |
| 1 | lfm-3-1.7b | 6, with tools | `liquid/lfm-3-1.7b:free` | OpenRouter, Kilo |
| 2 | muse-ember-1.1 | none published | `meta/muse-ember-1.1:free` | OpenRouter, Kilo |
| 3 | gemma-4-31b-it | none published | `google/gemma-4-31b-it:free` | OpenRouter, Kilo |
| 4 | flint-v1.1 | none published | `recursive/flint-v1.1:free` | OpenRouter, Kilo |
| 5 | step-5-preview | 28.5 | `stepfun-ai/step-5-preview` | NVIDIA only, catalog listing confirmed 2026-12-16; answering unverified; paid at OpenRouter and Kilo |
| 6 | nemotron-3.5-super-vl | 13.6 | `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3.5-super-vl-120b-a12b` | OpenRouter, Kilo, NVIDIA |
| 7 | nemotron-3-ultra | 11.8 | `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3-ultra-550b-a55b` | OpenRouter, Kilo, NVIDIA |
| 8 | nemotron-3-nano-omni | none published | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | OpenRouter, Kilo |
| 9 | nemotron-3.5-lightning | 5.5 | `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-lightning-30b-a3b` | OpenRouter, Kilo, NVIDIA |
| 10 | particle-1 | none published | `particle-ai/particle-1:free` | OpenRouter, Kilo |
| 11 | scaledown-toolcall-fast | none published | `scaledown/toolcall-fast:free` | OpenRouter, Kilo |
| 12 | scaledown-toolcall | none published | `scaledown/toolcall:free` | OpenRouter, Kilo |
| 13 | glm-5.3 | none published | `z-ai/glm-5.3:free` | OpenRouter, Kilo |
| 14 | deepseek-v4.1-flash | none published | `deepseek-v4.1-flash:free` | OpenAI-compatible per-account endpoint |
| 15 | mimo-v2.6-flash | none published | `mimo-v2.6-flash:free` | OpenAI-compatible per-account endpoint |

## Provenance

Review date: **2026-12-16**. Sources consulted for this ranking:

- `GET https://openrouter.ai/api/v1/models` (2026-12-16): the free IDs are `liquid/lfm-3-1.7b:free`,
  `meta/muse-ember-1.1:free`, `google/gemma-4-31b-it:free`, `recursive/flint-v1.1:free`,
  `recursive/flint-latest:free`, `z-ai/glm-5.3:free`, `z-ai/glm-latest:free`, NVIDIA free variants,
  `particle-ai/particle-1:free`, `scaledown/toolcall-fast:free`, `scaledown/toolcall:free`.
  `baidu/ernie-5.5-flash-preview:free` and `stepfun/step-5-preview` are not free at OpenRouter.
  Artificial Analysis publishes per-model scores at `https://artificialanalysis.ai/models`, but not
  a combined score for the free `:` variants, so the index column uses each vendor's published
  number, not an AA composite.
- `GET https://api.kilo.ai/api/gateway/models` (2026-12-16): the same IDs carry `isFree: true`. Kilo
  marks `baidu/ernie-5.5-flash-preview` and `stepfun/step-5-preview` `isFree: false`, and does not
  list `recursive/flint-v1.0`; the free recursive ID is `recursive/flint-v1.1:free`. Kilo's
  `kilo-auto/free` shortlist names NVIDIA Ultra, Super VL and Beam Contributor.
  New on Kilo: `scaledown/toolcall-fast:free`, `scaledown/toolcall:free`, `z-ai/glm-5.3:free`,
  `z-ai/glm-latest:free`.
- `GET https://integrate.api.nvidia.com/v1/models` (2026-12-16, keyless): HTTP 200 with 33 models.
  All ranked NVIDIA ids are listed: `stepfun-ai/step-5-preview`,
  `nvidia/nemotron-3.5-super-vl-120b-a12b`, `nvidia/nemotron-3-ultra-550b-a55b` and
  `nvidia/nemotron-3.5-lightning-30b-a3b`. NVIDIA catalog listing confirmed 2026-12-16;
  answering/inference status unverified (no probes run).
- `.dz/schedules/free-providers.md` and this file's earlier answer notes: catalog-listed-free is
  **not** observed-inference. The last observed answers were noted on 2026-11-23; none were
  collected for this refresh. No router was opened and no credential was used. An unsupported
  probe is UNVERIFIED, never proof that an ID is dead.

Removals in this refresh: `baidu/ernie-5.5-flash-preview:free` (not free at either gateway, and
absent from the OpenRouter listing) and `recursive/flint-v1.0:free` (absent from both). Step 5
preview is no longer ranked free at either gateway; its NVIDIA row remains because NVIDIA's catalog
lists the ID on 2026-12-16, not because answering was observed. NVIDIA catalog listing was confirmed
keylessly on 2026-12-16 via `GET https://integrate.api.nvidia.com/v1/models` (HTTP 200, 33 models,
all ranked NVIDIA ids present), while answering/inference status remains unverified because no
probes were run. Token Harbor listing availability is unconfirmed: its provider-specific preset IDs
were not counted as gateway-verified free IDs. Beam Contributor is in Kilo's shortlist but has no
free ID confirmed in either gateway's model listing, so it is not ranked. Additions in this refresh:
`scaledown/toolcall-fast:free`, `scaledown/toolcall:free`, `z-ai/glm-5.3:free`, `z-ai/glm-latest:free`.

## Observed inference, historical

The answer-quality notes below come from the 2026-11-23 round. They are not evidence that a model
is live on 2026-12-16, and no new inference probes were run for this review.

| Provider | Model | Index | 2026-11-23 answer | Use for |
| --- | --- | --- | --- | --- |
| OpenRouter, Kilo | `liquid/lfm-3-1.7b:free` | 6, tools | no record here | untried: text, tools |
| OpenRouter, Kilo | `meta/muse-ember-1.1:free` | none | no record here | untried |
| OpenRouter, Kilo | `google/gemma-4-31b-it:free` | none | 12 to 13 s | text, reasoning |
| OpenRouter, Kilo | `recursive/flint-v1.1:free` | none | no record here | untried |
| NVIDIA | `stepfun-ai/step-5-preview` | 28.5 | 11 to 14 s | deep reasoning, code, tools |
| NVIDIA | `nvidia/nemotron-3.5-super-vl-120b-a12b` | 13.6 | 50 s at 31k | tools, long context |
| NVIDIA | `nvidia/nemotron-3-ultra-550b-a55b` | 11.8 | 2 s; 10 calls at once | short text, tools |
| OpenRouter, Kilo | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | none | no record here | untried: reasoning |
| NVIDIA | `nvidia/nemotron-3.5-lightning-30b-a3b` | 5.5 | under 1 s | small jobs |
| OpenRouter, Kilo | `particle-ai/particle-1:free` | none | 1 to 2 s | legacy row; newly free as of this review |
| OpenRouter, Kilo | `scaledown/toolcall-fast:free` | none | no record here | untried |
| OpenRouter, Kilo | `scaledown/toolcall:free` | none | no record here | untried |
| OpenRouter, Kilo | `z-ai/glm-5.3:free` | none | no record here | untried |
| OpenAI-compatible | `deepseek-v4.1-flash:free` | none | 3 to 4 s | short text |
| OpenAI-compatible | `mimo-v2.6-flash:free` | none | 2 to 4 s | short text |
| Gemini | `gemini-3.6-flash` | not ranked: billed on a paid project | 1 s; 5 a minute per model | short jobs |
| Gemini | `gemini-3.5-flash-lite` | not ranked | 11 to 13 s | short jobs |
| Gemini | `gemini-3.8-flash` | not ranked | `503`, high demand | retry later |
| Groq | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` | not ranked: plan-dependent | 0.4 s | short text: 8,000 tokens a minute |
| Requesty | `google/gemma-4-31b-it` | preset; not free at the gateways | 2 s; one call at a time | text |
| Dahl | `zai-org/GLM-5.3-Flash` and the rest | trial; capacity on 2026-11-23 | `429` at capacity, or no answer | no, today |

Absent from the 2026-12-16 OpenRouter and Kilo listings: `dots-studio/dots-3-note-preview:free`,
`inclusionai/ling-3.2-flash:free` and `reflection/beam-free`. Their absence is UNVERIFIED, not proof
that a host cannot serve them.

## Two things to know before an agent uses one

- **A gateway you do not know can answer with a tool call of its own.** A coding agent runs what its model asks
  for, so an unvetted free gateway belongs on text jobs. For agents that execute tools, prefer the vendors that run the
  models: NVIDIA, Google, Groq, Z.ai, and OpenRouter's or Kilo's named models.
- **Hosts may log prompts and train on them.** That is usually what pays for a free tier.

## Use it

- **`"model": "free"`**: the router tries the smartest free model your key reaches, then the next, until one answers.
  It never bills anything, and no other model name is ever moved onto it.
- **`GET /v1/free-models`**: the same list, smartest first, to pick from yourself. It reports
  `ranking_as_of` (2026-12-16) beside it, so a stale ranking shows its age. The order comes from
  `apps/api/src/services/models/free-ranking.ts`, judged on the dated vendor listings and the
  historical answer-quality record above. The source of truth for the JSON is the code; this page
  can lag it.
- **As a fallback**: name your own model first and send `free` when that fails. The router does not make that choice
  for you: the client picks the model.

Scope it like anything else: a pool holding the free accounts, and a router key scoped to that pool.

The ranked ids are a convenience, not a promise: accounts differ, a gateway can list an ID without
serving it, and a free ID can change or disappear without notice. The 2026-11-23 answers are the only
inference observations here; they are historical, not a 2026-12-16 probe result.
