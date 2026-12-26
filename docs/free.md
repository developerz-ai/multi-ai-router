# Free models

What costs nothing, what each one needs from you, and how to use it. Read off each vendor's own listing
or page on **2026-12-25**, and every ranked model an account here can reach was asked for one tool call that
day. `.dz/schedules/free-providers.md` re-checks it weekly.

The order below is the ranking used by `GET /v1/free-models` and by `"model": "free"`
(non-negotiable 4: the client picks the model, the router picks the account).

## Add one in a minute

Console → **Accounts** → **Add account**. Every provider below except Groq is marked as free there.

| Needs | Provider in the console | Where the key comes from | Allowance | Catch |
|---|---|---|---|---|
| **Nothing** | `kilo` | none: leave the credential empty | an hourly allowance per address, unpublished | Every free id may train on your prompts. Ids rotate. With a Kilo key the allowance is per account |
| **Email, phone check** | `nvidia` | [build.nvidia.com](https://build.nvidia.com/settings/api-keys) | up to 40 requests a minute, 10,000 a day, varying by model ([catalog rate limits](https://build.nvidia.com/api/runtime/content/copy.yaml); separate from the key page) | Terms: a trial, not production and not end users. Popular models queue for minutes |
| **Email** | `openrouter` | [openrouter.ai](https://openrouter.ai/workspaces/default/keys) | `:free` ids: 20 a minute; 50 a day, or 1,000 a day once the vendor account has spent $10 (published tier table, openrouter.ai). Fees and any one-credit rounding tolerance are documented separately by OpenRouter and do not change these caps. | The daily quota belongs to the vendor account, not a workspace; a second key adds nothing. Its terms forbid one person several accounts to get around a limit. A negative balance can refuse free ids too |
| **Google account** | `gemini` | [AI Studio](https://aistudio.google.com/app/apikey) | per project and model, shown in AI Studio | The smartest models here: `gemini-helium`, `gemini-4-hydrogen`, `gemini-3.8-flash`. Use a project with no billing. Prompts train Google's models. Its terms want a paid project to serve users in the EEA, Switzerland or the UK. Not ranked: the same ids are billed on a paid project |
| **Email** | `groq` | [console.groq.com](https://console.groq.com/keys) | 10 a minute, 100 a day, **8,000 tokens a minute**, 200,000 a day | Too small for an agent's prompt. Not ranked, as `gemini` |

### Presets

Choose `openai-compatible`, then **Free service**: the base URL and the free ids fill themselves in
(`apps/api/src/providers/free-presets.ts`).

| Service | Best free models | Allowance |
|---|---|---|
| Cloudflare Workers AI | GLM-4.7 Flash, Gemma 4 26B | 10,000 neurons a day; put your account id in the address |
| Token Harbor | DeepSeek V4.1 Flash, MiMo v2.6 Flash | 1,800 an hour under a weekly allowance; a free route may train on your prompts |
| Nous Portal | Solar Mini 4.5 | unpublished |
| Requesty | Nemotron 3 Ultra, Gemma 4 31B | 200 a day, 20 a minute; keep no credit on it |
| Z.ai | GLM-4.7 Flash, GLM-4.6V Flash | unpublished, about one at a time |
| Agnes, LLMTR, Merkium | their own and small models | see the console note |
| *Trial:* Dahl | GLM-5.3 Flash, DeepSeek V4 Flash | **100M tokens once**, for a username |
| *Trial:* Inception | Mercury 3 | **100M tokens once** |
| *Trial:* Scaledown | tool picking only, no text | **50M tokens once** |
| *Trial:* Alibaba (international) | Qwen3.8 Max, GLM-5.3, DeepSeek V4.1 Flash | about 1M tokens per model, 90 days |
| *Trial:* Regolo | GLM-5.3, Qwen3.8 27B | 1M a day for 30 days |
| *Trial:* Krafton Raon | Raon-1 mini | free for a limited time; trains on your prompts unless you opt out |

**Not listed on purpose.** Vaaya gives 200,000 tokens a day, and its terms forbid "sharing the free
allowance", which is what a router with more than one key does. OrcaRouter answers a `400` to a free
prompt over a size it does not publish, and a `400` ends the request here instead of trying the next
account. Routeway and IteraCompute no longer give away what they were listed for. NVIDIA and Gemini have a provider of their own: an
`openai-compatible` account for them would lose what the router knows about their refusals.

## Smartest first

**What answers, then what is smart.** `"model": "free"` tries these in order, and a host that says nothing
holds the request until the host, the router or the client gives up, so a model that did not answer ranks
below every one that did, whatever its index. Last reviewed on **2026-12-25** (`ranking_as_of`).

**When a model hangs**, the router stops asking it: three attempts in a row with no byte hold that model off
that account for 2 minutes, then one request tries it again, and each further silence doubles the hold up to
15 minutes. The account's other models keep serving, and one answer ends it. The same goes for an alias named
`free`, and for any other model name. Until the third silence a request waits as long as it always did: there
is no shorter deadline for `free`, because a good free answer can take five minutes
([why](idea/05-routing-and-failover.md#a-model-that-takes-requests-and-never-answers)). A pool with a second
free account is what turns a held model into an answer instead of a `429`.

The IDs below are the exact strings to send. They differ by gateway: the same weights are free under
one provider's ID and billed under another's. Never substitute a different ID for one on this list.

| Rank | Model | Index | Provider IDs | Free at |
| --- | --- | --- | --- | --- |
| 1 | qwen4-35b-a3b | 24 | `qwen/qwen4-35b-a3b` | NVIDIA only; billed at OpenRouter |
| 2 | solar-mini-4.5 | 23 | `upstage/solar-mini-4-5-free` | Kilo |
| 3 | nemotron-3.5-super-vl | 13 | `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3.5-super-vl-120b-a12b` | OpenRouter, Kilo, NVIDIA |
| 4 | particle-1 | none published | `particle-ai/particle-1:free` | OpenRouter, Kilo |
| 5 | flint-v1.1 | none published | `recursive/flint-v1.1:free` | OpenRouter, Kilo |
| 6 | nemotron-3.5-lightning | 5.5 | `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-lightning-30b-a3b` | OpenRouter, Kilo, NVIDIA |
| 7 | nemotron-3-nano-omni | none published | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | OpenRouter, Kilo |
| 8 | laguna-xs-2.1 | none published | `poolside/laguna-xs-2.1` | NVIDIA |
| 9 | lfm-3-1.7b | 6 | `liquid/lfm-3-1.7b:free` | OpenRouter, Kilo |
| 10 | inkling-2-small | 28 | `thinkingmachines/inkling-2-small` | NVIDIA only; billed at OpenRouter |
| 11 | glm-5.3 | none published | `z-ai/glm-5.3:free` | OpenRouter |
| 12 | intellect-4 | none published | `prime-intellect/intellect-4:free` | OpenRouter, Kilo |
| 13 | gemma-4-31b-it | none published | `google/gemma-4-31b-it:free` | OpenRouter |
| 14 | gemma-4-26b-a4b-it | none published | `google/gemma-4-26b-a4b-it:free` | OpenRouter |
| 15 | nemotron-3-ultra | 11.8 | `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3-ultra-550b-a55b` | OpenRouter, Kilo, NVIDIA |
| 16 | deepseek-v4.1-flash | none published | `deepseek-v4.1-flash:free` | OpenAI-compatible: Token Harbor |
| 17 | mimo-v2.6-flash | none published | `mimo-v2.6-flash:free` | OpenAI-compatible: Token Harbor |
| 18 | step-5-preview | 28.5 | `stepfun-ai/step-5-preview` | NVIDIA only; billed at OpenRouter and Kilo |

## What answered

One request a model on 2026-12-25 through a running router: a forced tool call, waited on for 100 seconds.
One request is a sample, not a promise: a throttled model may answer the next minute.

| Provider | Model | Answer |
| --- | --- | --- |
| NVIDIA | `qwen/qwen4-35b-a3b` | tool call, 1.3 s |
| NVIDIA | `nvidia/nemotron-3.5-super-vl-120b-a12b` | tool call, 1.6 s |
| NVIDIA | `nvidia/nemotron-3.5-lightning-30b-a3b` | tool call, 2.9 s |
| NVIDIA | `poolside/laguna-xs-2.1` | tool call, 0.9 s |
| NVIDIA | `thinkingmachines/inkling-2-small` | tool call, after 46 s |
| NVIDIA | `nvidia/nemotron-3-ultra-550b-a55b` | `404` |
| NVIDIA | `stepfun-ai/step-5-preview`, `z-ai/glm-5.3-flash`, `minimaxai/minimax-m3.1-flash`, `moonshotai/kimi-k3.1-pro` | nothing in 100 s |
| Kilo | `upstage/solar-mini-4-5-free` | tool call, 1.3 s |
| Kilo | `particle-ai/particle-1:free` | tool call, 2.1 s |
| Kilo | `recursive/flint-v1.1:free` | tool call, 3.2 s |
| Kilo | `nvidia/nemotron-3.5-super-vl:free` | tool call, 2.0 s |
| Kilo | `nvidia/nemotron-3.5-lightning:free` | tool call, 6.1 s |
| Kilo | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | tool call, 2.3 s |
| Kilo | `liquid/lfm-3-1.7b:free` | tool call, 1.0 s |
| Kilo | `nvidia/nemotron-3-ultra-550b-a55b:free` | `404` |
| OpenRouter, Kilo | `prime-intellect/intellect-4:free` | `429`, throttled upstream |
| OpenRouter | `z-ai/glm-5.3:free`, `google/gemma-4-31b-it:free`, `google/gemma-4-26b-a4b-it:free` | `429`, throttled upstream |

NVIDIA's speed changes by the day. On 2026-12-26 the same ids all answered correctly and much later:
`qwen/qwen4-35b-a3b` in 35 to 80 s, `nvidia/nemotron-3.5-super-vl-120b-a12b` in 4 to 16 s and
`nvidia/nemotron-3.5-lightning-30b-a3b` in 16 to 60 s. They answered, so the order stands.

Not asked, for want of an account: Token Harbor's two models, which answered in 2 to 4 s on 2026-11-23,
and every other preset. `step-5-preview` answered in 11 to 14 s that day, so it stays, last.
`z-ai/glm-5.3-flash` and `minimaxai/minimax-m3.1-flash` are free at NVIDIA and stay off the ranking until
somebody sees them answer. So does `moonshotai/kimi-k3.1-pro`: it answered 557 requests here, half of them
within 40 s, the last on 2026-12-17, and none of the 307 that waited on it since 2026-12-19. Name one yourself to
try it.

## Provenance

- Free ids, 2026-12-25: `GET https://openrouter.ai/api/v1/models` (price 0),
  `GET https://api.kilo.ai/api/gateway/models` (`isFree`), and
  `GET https://integrate.api.nvidia.com/v1/models` with each model's "Free Endpoint" label on
  build.nvidia.com. Presets: each service's own `GET /models` or pricing page.
- Index: the Artificial Analysis Intelligence Index, from `benchmarks` on OpenRouter's listing. It
  publishes none for `lfm-3-1.7b`, `nemotron-3.5-lightning`, `nemotron-3-ultra` and `step-5-preview` today;
  theirs were read on 2026-12-16.
- Dropped in this review: `meta/muse-ember-1.1:free` and `scaledown/toolcall-fast:free`, gone from both
  gateways, and `scaledown/toolcall:free`, which by its own description "never generates text".

## Two things to know before an agent uses one

- **A gateway you do not know can answer with a tool call of its own.** A coding agent runs what its model asks
  for, so an unvetted free gateway belongs on text jobs. For agents that execute tools, prefer the vendors that run the
  models: NVIDIA, Google, Groq, Z.ai, and OpenRouter's or Kilo's named models.
- **Hosts may log prompts and train on them.** That is usually what pays for a free tier. Kilo says so of
  every free id it lists, and Google of Gemini without billing; Token Harbor's free routes and Raon may too.
  Cloudflare says it does not.

## Use it

- **`"model": "free"`**: the router tries the smartest free model your key reaches, then the next, until one answers.
  It never bills anything, and no other model name is ever moved onto it.
- **`GET /v1/free-models`**: the same list, smartest first, to pick from yourself. It reports
  `ranking_as_of` (2026-12-25) beside it, so a stale ranking shows its age. The order comes from
  `apps/api/src/services/models/free-ranking.ts`, and a test holds the table above to it.
- **As a fallback**: name your own model first and send `free` when that fails. The router does not make that choice
  for you: the client picks the model.

Scope it like anything else: a pool holding the free accounts, and a router key scoped to that pool.

The ranked ids are a convenience, not a promise: accounts differ, a gateway can list an ID without
serving it, and a free ID can change or disappear without notice.
