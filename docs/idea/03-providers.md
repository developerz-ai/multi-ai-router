# Providers

Status: the driver contract, the total registry, and every driver are **implemented**
(`apps/api/src/providers/`). `anthropic-oauth` is served by fast mode or the Agent SDK and `generic-key` vends
keys; every other declared id has an HTTP driver. Every constant below is pinned in code with a provenance comment; where this
page and a driver file disagree, the driver file is the truth.

## Provider vs Account

| Term | What it is | Where it lives |
|---|---|---|
| **Provider** | A *kind* of upstream — its dialect, its auth mechanism, its endpoints, its quirks. | Code. A static registry, one file per provider under `providers/`. Not a database table. |
| **Account** | *One credential* to one Provider — one Claude Max login, one OpenRouter key. Has a required `label`. | Database, credential material encrypted at rest. |

A Provider has no state; an Account has status, weight, priority, health, and an optional model
alias map. See [02-domain-model.md](02-domain-model.md).

### Many Accounts per Provider is the normal case

**This is the point of the product.** You do not attach one account per provider — you attach
*N accounts of the same kind*, distinguished by their `label`:

| Provider | Accounts you might attach |
|---|---|
| `anthropic-oauth` | `claude-sebastian`, `claude-team-1`, `claude-team-2`, `claude-ci`, `claude-spare` |
| `openai-oauth` | `chatgpt-sebastian`, `chatgpt-ci` |
| `zai` | `zai-primary`, `zai-secondary`, `zai-overflow` |
| `openrouter` | `openrouter-fallback` |

All eleven of those can sit in one Pool. Pooling several accounts *of the same kind* is exactly
what makes load balancing and failover worth having: five Claude Max subscriptions in one pool
means five independent 5-hour quota windows, and a session that exhausts one moves to the next.
Nothing in the design — routing, filtering, failover, quota math, accounting — may assume one
account per provider.

`label` is the operator's handle for an Account and is required. It is what appears in the
admin UI, in usage breakdowns, and in logs; the credential itself never appears anywhere.

## Registry

| id | Auth kind | Native dialect | Base URL | Notes |
|---|---|---|---|---|
| `anthropic-oauth` | `claude` CLI login into a per-Account `CLAUDE_CONFIG_DIR` | Anthropic Messages: Anthropic's own bytes in fast mode, re-synthesized from SDK output otherwise | fixed, not an Account setting: `https://api.anthropic.com` in fast mode; otherwise the SDK subprocess owns the transport | Claude Max/Pro subscription. **Fast mode (`CLAUDE_FAST_MODE`, on by default) calls Anthropic directly** with the Account's current access token, read from its config directory; the Agent SDK serves the rest, unless `CLAUDE_FAST_ONLY=true`. The CLI alone logs in and refreshes. Quota from the reply's `anthropic-ratelimit-unified-*` headers in fast mode, from SDK `rate_limit_event` events otherwise. See [claude-fast-mode.md](claude-fast-mode.md) and [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md). |
| `anthropic-api` | API key | Anthropic Messages | `https://api.anthropic.com` | Pay-as-you-go console key. Ordinary HTTP driver: `x-api-key` + `anthropic-version: 2023-06-01`. **Unaffected by the subscription/SDK path.** **One edge binds the dialect:** Anthropic's own structured-output field (`output_config.format`, and the deprecated `output_format` spelling) is relayed **untouched** on a same-dialect body, and **refused** `400` on a cross-dialect translation hop, because no carrier exists for a constraint that starts in the anthropic dialect — see [06-protocol-translation.md](06-protocol-translation.md), "Known lossy edges" |
| `openai-oauth` | OAuth (device code) | OpenAI Responses | `https://chatgpt.com/backend-api/codex` | ChatGPT/Codex subscription. Requires `chatgpt-account-id`. **Three edges bind it:** the egress drops `temperature`, `top_p` and `max_output_tokens` from every translated request (`CODEX_RESPONSES_EGRESS`, [06-protocol-translation.md](06-protocol-translation.md)); a tool-schema `pattern` containing a regex lookaround is stripped from translated requests (`stripLookaroundPatterns`; reported by tool name and schema path, never by value); and structured output: an openai-chat `response_format` is carried as `text.format` (the Codex backend honours `json_schema`), while `text.format` on any other cross-dialect hop is refused — see [06-protocol-translation.md](06-protocol-translation.md), "Known lossy edges" |
| `openai-api` | API key | OpenAI Chat Completions / Responses | `https://api.openai.com/v1` | Standard platform key. **GPT-6 family**: tool calls on Chat Completions require `reasoning_effort: "none"`, which the router never adds — an OpenAI account that must serve tools against a GPT-6 model speaks Responses instead. **Two edges bind the Responses surface:** this surface forwards `temperature` / `top_p` verbatim, and the Responses API rejects them when reasoning is on, so a client must not send them with reasoning; and structured output: an openai-chat `response_format` reaching this surface is carried as `text.format`, while every other cross-dialect hop refuses it. See [06-protocol-translation.md](06-protocol-translation.md), "Known lossy edges" |
| `openrouter` | API key | OpenAI Chat Completions | `https://openrouter.ai/api/v1` | Aggregator; model ids are namespaced (`vendor/model`), so an alias map is usually required, and the driver's model family refuses a bare name on an account that declares no `supportedModels`. |
| `zai` | API key, `Authorization: Bearer` | Anthropic **or** OpenAI | `https://api.z.ai/api/anthropic` (Anthropic) · `https://api.z.ai/api/coding/paas/v4` (OpenAI) | Two compatible surfaces; the Account picks one, and the choice decides the endpoint *and* the header form. Own model ids (`glm-5.2`, `glm-4.7`). |
| `kimi` | API key, `Authorization: Bearer` | Anthropic | `https://api.kimi.com/coding` | Own model ids (`k3`). **Never `x-api-key`** — see below. |
| `minimax` | API key, `Authorization: Bearer` | Anthropic | `https://api.minimax.io/anthropic` | Anthropic-compatible surface. Reports some failures in a `base_resp` envelope on an HTTP `200`. Own model ids, so an alias map is usually required. |
| `gemini` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://generativelanguage.googleapis.com/v1beta/openai` | Google's **OpenAI-compatibility** surface. Own model ids (`gemini-2.5-pro`, `gemini-2.5-flash`), so an alias map is usually required. Words failures as canonical gRPC statuses and reports the retry delay in the body, not a header — see below. The **native Google GenAI dialect stays deferred** ([10-roadmap.md](10-roadmap.md)): it is a fourth column in the translation matrix. |
| `groq` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.groq.com/openai/v1` | GroqCloud. Own ids for open-weight models, so an alias map is usually required. **Overloads `error.type` to name the limit that was hit** (`tokens`, `requests`), so its rules key on `code`; a spend limit is a `400 blocked_api_access`, and `498` is a flex-tier capacity refusal in the 4xx range. |
| `deepseek` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.deepseek.com` | Own model ids (`deepseek-chat`, `deepseek-reasoner`). The one vendor here whose statuses mean what they say — a spent balance is a real **`402 Insufficient Balance`**. Its `error.type` and `error.code` are inverted and inconsistent, so the driver reads neither. |
| `xai` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.x.ai/v1` | Grok. Answers in **two** error shapes — OpenAI's nested one and a flat `{code, error}` whose `code` is an English sentence. Publishes no status for a depleted balance, so the driver encodes none; regional hosts are an Account base-URL override. |
| `mistral` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.mistral.ai/v1` | **Error body has no `error` wrapper** — `{object:"error", message, type, param, code}` at the top level. Keys on `type` (four published categories) and never on `code`, which is a numeric string the docs describe as symbolic. |
| `together` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.together.ai/v1` | Namespaced model ids, so an alias map is usually required. **`403` means the prompt exceeded the context length, not a rejected credential**, and `503` is the platform's capacity rather than this account's budget. |
| `cerebras` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://api.cerebras.ai/v1` | Shares Mistral's unwrapped error envelope. A spent free-tier **day** is a `429`, not a billing state — it refills on a clock. |
| `kilo` | **none** — a credential is optional, as for `ollama`, but the endpoint is pinned and public | OpenAI Chat Completions | `https://api.kilo.ai/api/gateway` | Free models with no key, under OpenRouter's own `…:free` ids. See [Free models](#free-models). |
| `nvidia` | API key, `Authorization: Bearer` | OpenAI Chat Completions | `https://integrate.api.nvidia.com/v1` | NVIDIA's hosted NIM endpoints: open-weight models on a free developer key. See [Free models](#free-models). |
| `opencode-go` | API key, `Authorization: Bearer` | OpenAI Chat Completions, Anthropic Messages, or OpenAI Responses — the Account picks | `https://opencode.ai/inference/go/openai/v1` (`/anthropic` for that surface) | OpenCode's flat-fee Go plan, one **personal** key per team member. Requires `x-opencode-session` on every request and states `user-agent: developerz.ai` — see [below](#opencode-go--a-flat-fee-plan-that-requires-the-conversation-named). |
| `opencode-oauth` | OAuth (device code) | OpenAI Chat Completions | `https://opencode.ai/inference/openai/v1` | An OpenCode Console member's login. Every request names its workspace (`x-opencode-org-id`) and its conversation. See [below](#opencode-console-device-login). |
| `ollama` | **none** — a credential is optional, and sent as `Authorization: Bearer` when there is one | OpenAI Chat Completions | operator-supplied | A local or self-hosted Ollama. With `kilo`, one of two providers whose Account may hold **no credential at all**. No pinned endpoint on purpose: Ollama's own default is `http://localhost:11434`, and in a container that address is the *router*. |
| `openai-compatible` | API key | OpenAI Chat Completions | operator-supplied | Escape hatch. Any vLLM / LiteLLM / vendor endpoint that speaks OpenAI and takes a key. |
| `anthropic-compatible` | API key | Anthropic Messages | operator-supplied | Escape hatch for Anthropic-shaped endpoints. |
| `generic-key` | API key, header per `vendProfile` (`raw` or `bearer`) | **none** — not an inference provider | per preset (`kubeez`: `https://api.kubeez.com`) or operator-supplied | **Key vending only.** A non-LLM platform key the router leases to apps; no driver, never an inference candidate. Presets (`kubeez`: `X-API-Key`, balance `GET /v1/balance` → `credits`) live in `providers/drivers/generic-key.ts` and are listed by `GET /api/admin/providers` at `providers[].vendPresets` = `[{ id, name, baseUrl, profile }]` (empty for every other provider). See [14-key-vending.md](14-key-vending.md). |

Base URLs are defaults. Every Account may override its base URL — that is what makes a
self-hosted or regional endpoint work without a new driver.

## Provider driver contract

Each driver satisfies one interface. Signatures and responsibilities only — no bodies, and no
driver reaches for a clock, a store, or a logger it was not handed.

```ts
interface ProviderDriver {
  readonly id: ProviderId;
  // The surface used when the Account expresses no preference.
  readonly dialect: 'anthropic' | 'openai-chat' | 'openai-responses';
  // `none` is the local endpoint that authenticates nobody — the only value under which a
  // driver will address an upstream with no credential at all.
  readonly authKind: 'api-key' | 'oauth' | 'none';
  // How an Account of this provider is billed unless the operator says otherwise. `subscription`
  // means sold *only* that way, and its Accounts are fixed there — see below.
  readonly billing: 'metered' | 'subscription';

  // Where this Account's requests go. Account override wins over the pinned default.
  resolveBaseUrl(account: DriverAccount): URL;

  // Which surface this Account chose — the input to the passthrough-vs-translate decision.
  resolveDialect(account: DriverAccount): Dialect;

  // Which spelling of the openai-chat output ceiling this Account's surface accepts. One field,
  // two vendor names, and nobody takes both — read only when the router *writes* an openai-chat
  // body (06-protocol-translation.md#the-output-ceiling-one-field-two-names).
  resolveChatCeiling(account: DriverAccount): 'max_tokens' | 'max_completion_tokens';

  // True where this Account's OpenAI-dialect surface routes its prompt cache by the body's
  // `prompt_cache_key` alone (`ProviderSurface.bodyCacheKey`): a body the router *writes* that
  // states none is sent the conversation's session-derived key. `openai-api` (both surfaces) and
  // `openrouter` declare it. Absent means the field is never added.
  keysPromptCacheByBody?(account: DriverAccount): boolean;

  // Auth + provider-mandated headers for one upstream request. Never mutates the Account.
  // `null` only where `authKind` is `none`: the mandated headers still go, the auth header
  // does not. Any other provider handed `null` is refused, never sent unauthenticated.
  buildHeaders(account: DriverAccount, credential: ProviderCredential | null): Headers;

  // True only where the upstream itself reads Claude Code's context tag (`opus[1m]`) on a model
  // name — today `anthropic-oauth`, whose `claude` CLI does. Absent: routing strips the tag and
  // sends the base name (05-routing-and-failover.md#context-tags--a-client-hint-not-part-of-the-name).
  readonly understandsContextTags?: boolean;

  // Suffixes the upstream accepts on any model id to change only its routing — today
  // `openrouter`'s `:floor`, `:nitro`, `:exacto`, `:online`. A suffixed name is served wherever its
  // base id is declared, and is sent unchanged
  // (05-routing-and-failover.md#routing-variants--served-by-their-base-id-sent-unchanged).
  readonly routingVariants?: readonly string[];

  // Client model name -> upstream model id, via the Account's alias map.
  // Identity when the Account has no entry for that name.
  mapModelAlias(account: DriverAccount, requestedModel: string): string;

  // Read rate-limit / quota signals out of an upstream response (headers and/or body).
  // Pure over the response; returns null when the provider says nothing.
  parseRateLimit(response: UpstreamResponse): RateLimitSignal | null;

  // What this response means as a failure, or null if it is not one. Accepts a 2xx,
  // because some providers report a dead balance in the body of a 200.
  classifyFailure(response: UpstreamResponse): FailureClassification | null;
}
```

| Member | Responsibility | Must not |
|---|---|---|
| `resolveBaseUrl` | Apply the Account override, else the pinned default. | Encode per-request path knowledge. |
| `resolveDialect` | Report the Account's chosen surface. | Decide whether translation happens — it only supplies the fact. |
| `resolveChatCeiling` | Report which name this provider states for the openai-chat output ceiling. Defaults to `max_tokens`. | Guess it from a model name — `openai/o3` through OpenRouter is addressed the way OpenRouter states. |
| `keysPromptCacheByBody` | Say whether the surface keys its prompt cache by body `prompt_cache_key` (06-protocol-translation.md). | Touch a same-dialect body — a byte relay keeps the client's own key, or none. Declare it for a vendor whose schema forbids extras: it would `400`. |
| `buildHeaders` | Inject the credential and every provider-mandated header (beta flags, account id). | Log or return credential material. |
| `mapModelAlias` | Translate one name. Identity on miss. | Choose a *different* model on the client's behalf. |
| `parseRateLimit` | Normalize provider-specific reset/utilization signals into one shape. Never estimate: a reset the provider did not report is `unknown`, not a guess. | Decide policy — that is [05-routing-and-failover.md](05-routing-and-failover.md)'s job. |
| `classifyFailure` | Say what the upstream signal *means* — `rate-limited`, `credits-exhausted`, `auth`, … — and record which signal decided it. | Decide what to do about it. Retrying, cooling down, and marking `exhausted` are routing's. |

Every member is **pure**: no clock, no store, no logger, no network. `RateLimitSignal` carries at
minimum whether the account is limited now, the reported reset instant (if any), and per-window
utilization (if any), each labeled with its source.

Rate-limit normalization preserves relative durations until the failure verdict clock is known.
Explicit `Retry-After` information takes precedence over limiter headers. Without it, only depleted
limiters contribute aggregate reset constraints; the cooldown waits for the latest applicable
absolute or relative deadline. Unrelated non-depleted windows remain visible without extending
that cooldown. Empty, nonpositive or malformed durations do not become an immediate retry.
Client `Retry-After` rounds a positive fraction up to at least one second. A genuinely missing
reset uses configured `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` for the client retry hint and
the breaker's configured backoff for local scheduling; neither is labeled provider-reported.

Compatible drivers additionally recognize the sanitized audited 429 sentence stating that an
exhausted quota will reset at `MM-DD HH:MM:SS UTC`. A valid response `Date` supplies its year;
the parser accepts only a valid future occurrence within 31 days, including December/January
rollover. Header reset information wins. Missing/invalid reference dates retain temporary
rate-limit classification with unknown reset, rather than inventing a timestamp or permanent
credit exhaustion. This is coverage of that exact observed format; other vendor body reset
formats and live compatibility remain unverified.

**`billing` is a default, not the answer.** It says how this provider is *sold*, which is a fact
about the provider and therefore belongs in its one file
([non-negotiable 12](../../CLAUDE.md)) — not in a list somewhere else that has to be edited every
time a driver lands. It is a **default** because the reverse implication does not hold: a metered
provider's key may be attached to a flat-fee coding plan (z.ai, Kimi and MiniMax all sell one behind
the same endpoint and key shape), and only the operator knows. Where the value is `subscription` the
provider is sold *only* that way, has no per-token price to meter, and its Accounts are fixed there.
What an individual Account is billed as lives on the Account
([02-domain-model.md](02-domain-model.md#account)), and it decides how usage is priced and nothing
else — never routing, never a model choice.

Two members from the original design are **deliberately absent**: `probeHealth` (I/O, owned by the
half-open probe) and `refreshCredentials` (I/O as well). `openai-oauth` is what settles the second
one — its driver file owns the token-request shapes as pure builders, while the fetch, the timers,
and the single-flighting live in `services/accounts/`, so the interface stays pure and this narrow.

### The registry is total, and says why when there is no driver

The registry is a **total** record keyed by `ProviderId`, so adding an id in `packages/core` fails
the registry to compile until it is accounted for — the Open/Closed rule with a compiler behind it.
Every id is present, and the ones without an HTTP driver carry a reason rather than being silently
absent or stubbed into something that looks like it works:

| Transport | Ids | Meaning |
|---|---|---|
| `http` | `anthropic-api`, `openai-api`, `openai-oauth`, `openrouter`, `zai`, `kimi`, `minimax`, `gemini`, `groq`, `deepseek`, `xai`, `mistral`, `together`, `cerebras`, `kilo`, `nvidia`, `opencode-go`, `opencode-oauth`, `ollama`, `openai-compatible`, `anthropic-compatible` | A driver in `providers/drivers/`, satisfying the interface above |
| `agent-sdk` | `anthropic-oauth` | Served by direct HTTPS in [fast mode](claude-fast-mode.md) (the default) or by `query()`. Its own driver interface in `providers/claude-sdk/driver.ts`, not a `ProviderDriver`: there is no base URL to resolve, no headers to build, and failures arrive as strings |
| `vend` | `generic-key` | No driver: `httpDriver()` is `null`. The account's key is leased to apps ([14-key-vending.md](14-key-vending.md)), never used for inference. Vend accounts are left out of the warm routing catalog at load (accounts, pool memberships, overflow role), so selection, `/v1/models` and every probe never see one; egress refuses `vend` as a second fence |
| `unimplemented` | *(none today)* | Where an id declared in `packages/core` ahead of its driver lands. Selecting one is a configuration error, refused by name before any upstream call. Kept rather than deleted because that is the whole point of a total registry — the alternative is a new id compiling into a half-wired provider |

That split is what lets the data plane refuse honestly, and it is also the **transport
seam**: `transport` is the discriminant every caller narrows on, so "is this HTTP or the Agent SDK"
is a question the compiler answers rather than a provider-id comparison scattered across the data
plane. A request routed to an account whose provider has no implementation fails saying so; it never
degrades into a lossy approximation.

## `anthropic-oauth` — Claude Max/Pro subscription, fast mode and the Claude Agent SDK

**By default, requests to a Claude subscription go directly to Anthropic over HTTPS.** Fast mode
(`CLAUDE_FAST_MODE=true`) serves warm accounts on a verified Linux x64 build: the router reads the
account's current access token from its config directory and sends it with a request shaped like the
Claude CLI's own. This depends on behavior observed in a first-party client, so Anthropic can change
or refuse it, and an operator should check the subscription's terms before relying on it. See
[claude-fast-mode.md](claude-fast-mode.md).

When the account or the build is not ready for that, the request goes through
`@anthropic-ai/claude-agent-sdk`'s `query()`, the documented, first-party programmatic entry point.
`CLAUDE_FAST_ONLY=true` turns that fallback off: the request moves to another account instead.
With both `CLAUDE_FAST_MODE` and `CLAUDE_FAST_ONLY` set to `false` every request does, and no
access token is read for inference. In every mode the CLI owns login and refresh, and no binary is
patched.

| Property | Value |
|---|---|
| Transport | direct HTTPS to Anthropic's Messages endpoint (fast mode, the default); otherwise, unless `CLAUDE_FAST_ONLY=true`, `@anthropic-ai/claude-agent-sdk` → `query()`, one subprocess per request |
| Credential store | one **`CLAUDE_CONFIG_DIR` per Account** — isolated, owned by the CLI, so N subscriptions coexist with no cross-contamination |
| Login | the `claude` CLI's own flow, driven by the router. The admin UI shows the authorization URL and takes the pasted `code#state` back, then hands it to the CLI |
| Second credential form | a long-lived token from `claude setup-token` |
| Refresh | happens inside the config directory, by the CLI. **The router never refreshes or stores a subscription token.** Fast mode reads the current access token and holds it in memory only |
| Reconnect | `POST /api/admin/accounts/:id/reconnect` re-runs the same CLI login against the same directory, preserving id, pool membership, and usage history |
| Credential probe | `claude auth status --json` against the Account's directory, carried by **Re-check now**. Local, unbilled, and the only thing that makes a silently revoked login visible before every request has failed |
| Runtime requirement | the `claude` CLI present in the image |
| Quota signal | the reply's `anthropic-ratelimit-unified-*` headers in fast mode (`providers/claude-fast/quota.ts`), the SDK's `rate_limit_event` stream events otherwise; one vocabulary (below) |
| Model catalog | the SDK's `initialize` handshake — `Query.supportedModels()` on a query that never sends a turn (below). Falls back to the shipped table. A model newer than both is listed once the account [answers for it](#a-model-newer-than-this-image) |
| Usage endpoint | `GET https://api.anthropic.com/api/oauth/usage` — **optional and secondary**, never the primary source |

**Which to run:** fast mode avoids a subprocess per request and relays Anthropic's own bytes. SDK-only
stays on the documented entry point. An operator who weighs account safety above latency sets both
flags to `false`.

**What the SDK path costs:** a subprocess per request (heavier than an HTTP proxy hop);
the `claude` CLI has to ship in the image; and **protocol re-synthesis** — the SDK's output must
be rendered back into Anthropic/OpenAI wire format, which is where the per-client adapter work
lives.

### Quota signals — `rate_limit_event`

The SDK emits `rate_limit_event` stream events; those are the primary quota source.

| Field | Meaning |
|---|---|
| `status` | The window's current limit state |
| `resetsAt` | When the window refills — feeds the circuit breaker directly |
| `rateLimitType` | Which window (below) |
| `utilization` | How much of the window is spent — feeds `quota-aware` |

| `rateLimitType` | Meaning |
|---|---|
| `five_hour` | Rolling 5-hour subscription allowance |
| `seven_day` | Rolling 7-day overall allowance |
| `seven_day_opus` | 7-day allowance scoped to the Opus tier |
| `seven_day_sonnet` | 7-day allowance scoped to the Sonnet tier |

Normalized into `RateLimitSignal` / `HealthProbe`, these feed two consumers: the `quota-aware`
policy (prefer the account with the most headroom) and the circuit breaker (an exhausted window
sets `cooling_down` until `resetsAt`). Snapshots are cached on a short TTL with concurrent reads
deduped per account; a transient gap serves the last-good snapshot rather than blanking the
routing view.

### Model catalog — the handshake, not a listing

A subscription has no HTTP model listing to `GET` (non-negotiable 1 forbids the token that would be
needed) and no discover button, so until the Agent SDK became a catalog source a pool of six working
subscriptions answered `GET /v1/models` with `data: []`. The sanctioned live voice is the SDK itself:
`Query.supportedModels()` is answered from the CLI's `initialize` handshake, which the subprocess
completes **before it reads any prompt**. The hourly `model_catalog_refresh` sweep therefore opens an
*idle* query per subscription (`providers/claude-sdk/idle-query.ts`) — the same sandbox as a real
request, the same subprocess ceiling, a prompt stream that never yields — reads the list, and ends
the process. No message reaches a model; nothing is billed. The unit test that proves zero user
messages were yielded and no `result` turn occurred is a build gate: if the SDK ever required a turn
to answer, the live source is dropped in favour of the shipped table, never the other way round.

What comes back is written to `ModelCatalog` with `listingSource: "live"`: concrete ids and the
CLI's family aliases (`opus`, `sonnet`, `haiku`, `fable`), each alias carrying the canonical id it
resolves to today. When the handshake is unavailable — no binary, the ceiling, a timeout, an
unreadable answer — the shipped Claude table (`CLAUDE_SUBSCRIPTION_MODELS` and its alias map in
`packages/core`) is written instead, labelled `shipped`, so the listing is honest about its age
rather than empty. An auth failure writes nothing: the rows the account had stand until a human
reconnects it, and the reconnect refreshes them on the spot through `refreshSubscriptionModels`. A
`needs_reauth` or `disabled` subscription is skipped, at info, never failed — spawning the CLI to be
told a credential is dead is not free, and one dead subscription must not turn the sweep partial.

Resolution is information for a picker, nothing more. The client's model string still goes upstream
unchanged (the core rule in [06-protocol-translation.md](06-protocol-translation.md#model-names)).

### A model newer than this image

The handshake is the bundled CLI talking, so it knows what the CLI knew on the day the image was
built. It also names a model by its alias only: `sonnet`, never the concrete id behind it. A model
released later was served and never listed. So the hourly sweep ends by looking for one
(`services/models/discovery.ts`), and **lists a model because the account answered for it**:

| Where the id comes from | What it costs | When it is listed |
|---|---|---|
| A client asked for it and got tokens back (`usage_records`) | nothing | next sweep, for the account that answered |
| An alias of the CLI resolves to an id nothing lists | one request per account | next sweep, for each account that answers |
| Another account's own endpoint lists it, a gateway or an API key | one request per account | next sweep, for each account that answers |

- **No id is guessed.** Each is one somebody wrote. A gateway's spelling (`vendor/model-5.6`) becomes
  the vendor's (`model-5-6`) only if the same listing proves the edit: under that prefix, with that
  way of writing versions, an id already translates to a model the account lists. A variant (`:free`)
  is never translated.
- **Only what is newer than the shipped table is asked for**: a higher version of a line it holds, or
  a line nobody knows that the listing dates after every model it proves. A gateway also lists the
  vendor's retired models.
- **The request is "Test now"'s**, behind the background start guard: an account that is disabled,
  cooling down, spent, recovering or signed out is not asked, keeps its turn, and is charged no try.
  The same holds for one an operator pressed "Test now" on within its cooldown. A sweep's own request
  starts no such cooldown, so one sweep can ask an account for several new models. The
  `account.tested` row has `trigger: model_discovery`.
- **An answer proves the id**: a name the account does not serve is refused, not answered by another
  model. Seen on 2026-12-25 with a made-up id on a Claude subscription, asked by "Test now" and by a
  client's `/v1/messages` (404); the account stayed active.
- **Anything but an answer leaves the model unlisted**, and the account is asked again after
  `MODEL_DISCOVERY_RETRY_FIRST_DAYS` (1), then after twice as long each time, up to
  `MODEL_DISCOVERY_RETRY_MAX_DAYS` (30). `MODEL_DISCOVERY_TRIES_PER_DAY` (100) bounds a rolling day
  over every account; `0` sends nothing and still lists what clients used.
- **It leaves the listing when the provider refuses it by name** to a client, on the next sweep, and is
  asked for again a day later.
- The row is `listingSource: "answered"`. Its size, and its price, are unknown until a release ships
  them. An account with `supportedModels` is left alone: its operator said what it lists.
- An alias keeps the CLI's meaning, and no request is renamed or moved.

This is written for any provider with no listing. Today that is `anthropic-oauth` alone: every HTTP
provider has one, and an endpoint an operator pointed at may answer any name at all, so its answer
would prove nothing.

Full mechanics — SDK invocation shape, config-directory layout, subprocess lifecycle, and the
re-synthesis contract — live in [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md). This page
does not duplicate them.

## `anthropic-api` is untouched by all of that

**Only *subscription* accounts take the SDK path.** An Anthropic **API key** is ordinary,
sanctioned API usage: plain HTTP to `https://api.anthropic.com/v1/messages` through the normal
HTTP driver — no subprocess, no config directory, no `claude` CLI, no re-synthesis. The two share
a vendor and nothing else; treat them as separate providers, because they are.

The header rules for a **first-party Anthropic** request (`anthropic-api`, and any
`anthropic-compatible` Account pointed at Anthropic itself):

| Credential | Headers |
|---|---|
| API key | `x-api-key: <key>` + `anthropic-version: 2023-06-01` |
| OAuth / subscription token | `Authorization: Bearer <token>` + `anthropic-beta: oauth-2025-04-20` + `anthropic-version: 2023-06-01` |

`anthropic-version: 2023-06-01` is **always** required. An OAuth token on `x-api-key` **does not
work**, and a Bearer token without the `oauth-2025-04-20` beta header does not either —
converting between the two forms is a header change, not a key swap. The router does not emit
Bearer-token Anthropic requests for Claude subscriptions (those go through the SDK), but the rule
stands for any operator-supplied Account that carries such a token.

### Anthropic-compatible vendors use `Authorization: Bearer`, not `x-api-key`

An earlier revision of this doc lumped z.ai, Kimi, and MiniMax into the table above. **That was
wrong.** Those vendors document their key as Claude Code's `ANTHROPIC_AUTH_TOKEN`, and Claude Code
sends `ANTHROPIC_AUTH_TOKEN` as `Authorization: Bearer` — not as `x-api-key`. The vendor setup
snippets are all of this shape:

```sh
ANTHROPIC_AUTH_TOKEN="$ZAI_API_KEY"  ANTHROPIC_BASE_URL="https://api.z.ai/api/anthropic"  claude
ANTHROPIC_AUTH_TOKEN="$KIMI_API_KEY" ANTHROPIC_BASE_URL="https://api.kimi.com/coding"     claude
```

So: **`anthropic-api` → `x-api-key`; z.ai / Kimi / MiniMax on their Anthropic surfaces →
`Authorization: Bearer`.** They share a *dialect*, not an *auth scheme*, and the driver layer is
exactly where that distinction belongs. Note these vendors do **not** want the
`anthropic-beta: oauth-2025-04-20` header — that beta is specific to real Anthropic subscription
tokens; a compatible vendor's Bearer key is just a key.

## `openai-oauth` — ChatGPT/Codex subscription

| Constant | Value |
|---|---|
| Flow | Device code ([below](#signing-in-with-a-code-device-code-flow)), the only way to connect. The issuer answers an approved sign-in with an authorization code and the PKCE verifier it minted, exchanged at the token endpoint |
| Issuer | `https://auth.openai.com` |
| Client id | `app_EMoamEEZ73f0CkXaXp7hrann` (pinned; matches the first-party client) |
| Scope | `openid profile email offline_access` |
| Authorize | `<issuer>/oauth/authorize` |
| Token | `<issuer>/oauth/token` |
| Authorize query | `response_type=code`, `client_id`, `redirect_uri`, `scope`, `code_challenge`, `code_challenge_method=S256`, `id_token_add_organizations=true`, `codex_cli_simplified_flow=true`, `state`, `originator=codex_cli_rs` |
| Code exchange | `grant_type=authorization_code` + `code`, `redirect_uri`, `client_id`, `code_verifier` (form-encoded) |
| Refresh | `grant_type=refresh_token` + `refresh_token`, `client_id`, `scope=openid profile email` — **JSON body**, not form-encoded |
| Loopback redirect | `http://localhost:1455/auth/callback` — the only redirect the first-party client registers. Pinned for the generic code flow's builders; **not used to connect** — ChatGPT connects by device code only (below) |
| Base URL | `https://chatgpt.com/backend-api/codex` |
| Auth header | `Authorization: Bearer <access_token>` |
| Model listing | `GET <base>/models?client_version=<latest @openai/codex release>` → `{models: [{slug, context_window, max_context_window, default_reasoning_level, supported_reasoning_levels, …}]}` (the two effort fields land as the row's `reasoning`, `ultra` / `persistent` left out as Codex UI aliases); without `client_version` the backend answers `400`. Pinned in `providers/drivers/openai-oauth-models.ts` (codex-rs `codex-api/src/endpoint/models.rs`, `model-provider/src/models_endpoint.rs` @ `de3721a7`). `client_version` is **looked up, never pinned**: the backend lists only models whose `minimal_client_version` the version meets (`gpt-6.2-*` `0.166.0`, `gpt-6.3-astra` `0.177.0`), and a hand pin hid every model shipped after it until a bump and a release (prod 2026-12-14: pinned `0.171.0`, no `gpt-6.3-astra` on either router). The driver declares `clientRelease` = the latest `@openai/codex` on npm (`https://registry.npmjs.org/@openai/codex/latest`, its `version`, stable `MAJOR.MINOR.PATCH` only); `services/models/client-release.ts` asks once per `CLIENT_RELEASE_REFRESH_MINUTES` (default `60`) per process, single-flighted, bounded by `CLIENT_RELEASE_TIMEOUT_SECONDS` (default `10`), no credential sent, redirects refused. npm rather than the openai/codex GitHub latest release: the same version, a ~4 KB body, and no unauthenticated 60/h API limit. **Fail fast, no fallback**: a failed lookup fails the listing as `client_release_unresolved` (a `503` on "Discover models"; a `failed` account on the sweep, whose catalog and `supported_models` stay as they were), warns with the URL, the seam and the fix, and counts `router_client_release_lookups_total{outcome="failed"}`; the failure is not remembered, so the next listing asks again. Neither a shipped default nor the previous version past its window is used: a stale version is exactly the silent "lists fewer models" this replaced, and a failed listing costs no reader anything. The value feeds that query parameter only: no Codex `version` or user-agent header is sent. It gates which models are listed — and so which ones route on an Account whose `supportedModels` came from "Discover models" (and, since the hourly sweep adds listed ids to an Account with `autoAddModels` on and a non-empty list, from that sweep too). When a model ships with a new CLI release: nothing to do; within one refresh window plus one sweep it is listed, and added to an Account with `autoAddModels` on and a non-empty list (or re-run "Discover models" on an Account with `autoAddModels` off). Symptom of a failing lookup: `client_release_unresolved` in the sweep's warn lines and the counter above. Declared as the driver's `modelListing`, so the listing service names no provider |
| Test now | The probe body goes through the surface's `ResponsesEgressRules` exactly like a translated request (`stream: true`, `instructions: ""`, `store: false`, no `max_output_tokens`), and the SSE is read to its terminal event: a `200` that never completes is a failed test |
| Required headers | `chatgpt-account-id: <account id>`, `originator: codex_cli_rs`. Prompt-cache affinity: `session-id` (`cacheKeyHeader`) — on a translated request the caller's `prompt_cache_key`, else a key derived from the router session key (one per conversation; carried in the body too), the client's own `session-id` on a `/v1/responses` byte relay, absent on a relay without one; codex-rs sends its `prompt_cache_key` under this header (`core/src/client.rs`) |
| Account-id claim | `https://api.openai.com/auth` → `chatgpt_account_id` (a top-level `chatgpt_account_id` is accepted as a fallback) |
| Translated bodies | `stream: true` always, `instructions` always (`""` when there is no system prompt, or when it moved to a leading `developer` item for a GPT-6.2+ model), `store: false`, `text.verbosity: "low"` unless the caller stated one; `max_output_tokens`, `temperature`, `top_p` removed and reported as drops; a tool-schema `pattern` containing a regex lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`; a named group `(?<name>…)` is not one and is kept) is removed and reported by tool name and schema path, in every subschema position listed in [06-protocol-translation.md](06-protocol-translation.md); non-lookaround patterns are kept. Declared as `CODEX_RESPONSES_EGRESS` — see [06-protocol-translation.md](06-protocol-translation.md#surface-rules) |
| Usage gauge | Every reply carries the headers `x-codex-primary-used-percent` / `-window-minutes` / `-reset-at` and the same three with `secondary`. A complete set (all three present and parseable) maps to a `QuotaWindowState`: 300 minutes → `five_hour`, 10,080 minutes → `seven_day`; an unmatched minute count travels in `windows` as a `RateLimitWindow` under its own limiter name. The reading's time is the reply's own `Date` header, not an injected clock. Every named window is `advisory: true` so it never blocks routing — see [02-domain-model.md](02-domain-model.md#quota-window-state) and [05-routing-and-failover.md](05-routing-and-failover.md). Constants pinned in `providers/drivers/openai-oauth-quota.ts`; provenance openai/codex `codex-rs/codex-api/src/rate_limits.rs` lines 70..79 (2026-10-10). `reset-at` is epoch seconds |

`offline_access` is what earns the refresh token; without it the account degrades to
`needs_reauth` at first expiry. The refresh deliberately asks for less — it does not re-issue the
grant, and the first-party client omits `offline_access` there. `id_token_add_organizations=true`
mirrors the same client: it enriches the claim the account id is read from.

The account id is **derived, not configured** — decoded from the `id_token` claims (falling back to
the `access_token` claims), then stored on the Account and sent on every request. Deriving it wrong
produces upstream 401/403s that look like a bad token, so it is captured once at connect time and
re-derived on every refresh. A token that carries no such claim is refused *before* the request
goes out, as an upstream-auth failure naming the account — sending a Codex call without the header
would return a 401 the operator would misread as a bad token.

**A subscription has no balance to drain**, so its refusals are read differently from an API key's:
a spent 5-hour or weekly window is `rate-limited` (clock-recoverable, `cooling_down`), and the
`resets_in_seconds` the payload carries is used as the reported reset instead of the breaker's
guess. Only a deactivated plan is `credits-exhausted` — permanent until a human acts.

### Connecting one

`services/accounts/connect/oauth.ts` drives the flow and names no provider: it works for any driver
that advertises a `ProviderOAuthFlow` — the four pure builders above under provider-independent
names. Adding the second OAuth provider is still one file under `providers/drivers/`.

**A flow that declares a device-code sign-in connects by it alone** — ChatGPT/Codex today. For
such a provider `POST /:id/connect`, `POST /:id/connect/complete` and a redirect callback all
answer `400 device_only`, and the console shows only **Get a code**; paste-back asked the operator
to copy a loopback address out of a browser, which is the one thing a remote router cannot ask of
anyone. The paste and redirect machinery below stays, generic and tested, for a future flow that
declares no device sign-in. Claude subscriptions are untouched: their login is the `claude` CLI's.

The Account row is created **first**, with no credential and status `needs_reauth`: it is what the
one-shot `state` binds to, and `needs_reauth` keeps it out of routing until the login lands rather
than letting selection pick an Account with nothing to authenticate with. `POST /:id/connect` mints
a 256-bit `state` and an S256 PKCE verifier, stores the verifier as an AES-256-GCM envelope, and
answers with the provider's authorization URL.

| Step | |
|---|---|
| `redirect_uri` | Always the flow's `loopbackRedirectUri`, whether or not `PUBLIC_URL` is set. Every shipped `ProviderOAuthFlow` is a reverse-engineered first-party client whose registration names only its loopback; naming the router's callback made the issuer refuse the authorization outright, so no code existed for either capture mode (production, 2026-10-04). Stored on the pending row and **replayed** at the exchange. `begin` therefore always answers `capture: "paste"` |
| Redirect capture | Not offered by any shipped flow (above); the route stays wired for a future flow whose client registers the router's callback, which would need an opt-in on its driver. The browser would land on `GET /admin/accounts/oauth/callback`. Unguarded by design: a provider's redirect is a cross-site navigation, so the `SameSite=Strict` session cookie is not sent, and the `state` is the authorization. It answers a small self-contained HTML page, the one non-JSON surface on the admin plane |
| Paste capture | After approving, the browser lands on the loopback and the address bar holds `…?code=…&state=…`; the operator pastes the whole address (or a bare query string, or `code#state`) into `POST /:id/connect/complete` |
| The exchange | One code exchange, one write: `{accessToken, refreshToken, providerAccountId}` encrypted into `authMaterial`, `tokenExpiresAt` from `expires_in`, `needs_reauth` cleared — and nothing else, because a `disabled` Account stays disabled |
| Restart / cancel | A second `POST /:id/connect` retires whatever the last one left redeemable, and `DELETE /:id/connect` does the same on demand. One live durable authorization attempt per Account; begin/cancel also invalidate an already consumed callback still waiting to commit |
| Which audit kind | Derived, not declared: an Account that already held a credential was re-connected (`account.reauthorized`), one that did not was connected (`account.connected`). The event records the capture mode and never a code, a `state`, or a token |

Every rejection — unknown, consumed, expired, unbound, or bound to a different Account — answers
one sentence, because a callback that explains *why* it refused is a probe oracle. Rules in
[07-security.md](07-security.md).

### Signing in with a code (device-code flow)

The console offers **Sign in with a code** — what `codex login --device-auth` does — as the only
connect method wherever the provider's `ProviderOAuthFlow` declares a `device` flow
(`providers/device-flow.ts`; ChatGPT's lives in `providers/drivers/openai-oauth-device.ts`). The
console reads `ProviderDescriptor.deviceSignIn`; no provider is named outside `providers/`.

| ChatGPT/Codex constant | Value (openai/codex `codex-rs/login/src/device_code_auth.rs` @ `de3721a7`) |
|---|---|
| User code | `POST https://auth.openai.com/api/accounts/deviceauth/usercode`, JSON `{client_id}` → `{device_auth_id, user_code` (alias `usercode`)`, interval}` — `interval` is a string of seconds. `404` = device login not enabled |
| Poll | `POST https://auth.openai.com/api/accounts/deviceauth/token`, JSON `{device_auth_id, user_code}`. `403`/`404` = not approved yet; `2xx` = `{authorization_code, code_challenge, code_verifier}`; anything else is final |
| Verification page | `https://auth.openai.com/codex/device` — shown with the code as a copyable value plus an "Open in a new tab" link, so the operator can paste it into whichever browser profile holds the account; the issuer states the code lasts 15 minutes |
| Exchange | The ordinary `/oauth/token` form exchange with the **issuer-minted** `code_verifier` and `redirect_uri=https://auth.openai.com/deviceauth/callback` |

| Step | |
|---|---|
| Start | `POST /:id/connect/device` asks the issuer for a code and records an ordinary attempt on `oauth_states`, bound like any other (`authorization_attempt_id`, lifecycle version). The issuer's `device_auth_id`, the user code and the interval ride AES-256-GCM-sealed in the row's `nonce` column — no migration — and the caller who started it in `initiated_by`, so whoever polls it home, the audit row names the starter ([08](08-observability.md#who-made-the-change)). Answers the user code, the page, the expiry and the interval; never the `device_auth_id` |
| Polling | **Advanced by the console's status poll, not a timer.** `GET /:id/connect/device` makes at most one upstream poll per call, single-flighted per attempt and held to the issuer's interval (fallback 5 s, opencode's floor); between polls it answers from memory. Nothing to keep alive, nothing lost on restart (the attempt is in Postgres, any replica can advance it), no background work, and an attempt nobody watches costs the issuer nothing |
| Lifetime | The same one-shot TTL as every attempt (`RETENTION_OAUTH_STATE_MINUTES`, default 10). Past it the status is `expired` and the issuer is not asked |
| Approval | Consumes the state, re-checks the binding (`oauth-binding.ts`), and writes through `completeAuthorization` — the one credential writer, fenced again on attempt id and lifecycle version, so a superseded attempt cannot write. Audit `capture: "device"` |
| Refusal | `429` and `5xx` are not answers: the attempt keeps waiting, and a `429` backs off (its `Retry-After`, else the interval doubled per answer up to 4×). Any other final answer spends the attempt and reads `denied` |
| Logged | One `device login completed` info line (account id, provider, capture, previous status) beside the audit row; never a code, handle or token |
| Console | The status query keeps polling while the tab is in the background — the operator is on the issuer's page in another tab at exactly that moment |
| Cross-mode | A paste or redirect presenting a device attempt's `state` is refused: the row's own verifier is a decoy, and the issuer minted the real one |
| Cancel | `DELETE /:id/connect`, the same as every attempt; closing the dialog does it |

## `gemini` — Google's OpenAI-compatibility surface

Gemini is reached over the endpoint Google publishes for stock OpenAI clients, **not** the native
Google GenAI protocol. That is a scope line, not an oversight: a native dialect is a fourth column in
the [translation matrix](06-protocol-translation.md) and the two-dialect matrix earns it first
([10-roadmap.md](10-roadmap.md)). Everything else about the account is ordinary — one `openai-chat`
surface, the key on `Authorization: Bearer`, an alias map for Google's own model ids.

| Property | Value |
|---|---|
| Base URL | `https://generativelanguage.googleapis.com/v1beta/openai` — already carries its version segment the way OpenAI's `/v1` does, so `{base}/chat/completions`, `{base}/embeddings`, and `{base}/models` are the addresses built |
| Auth header | `Authorization: Bearer <api key>`. No `x-goog-api-key`, no query-string key |
| Dialect | `openai-chat` only. An account pinned to `openai-responses` is refused at write time — Google's compatibility layer states no Responses endpoint |
| Vertex / regional | an Account base-URL override, not a second pinned constant |

Two things make this more than a base URL, and both are the difference between a correct verdict and
a plausible one:

| Google's shape | Why the shared reader is not enough |
|---|---|
| `error.status` carries the canonical gRPC status (`RESOURCE_EXHAUSTED`, `UNAUTHENTICATED`, `FAILED_PRECONDITION`, `UNAVAILABLE`, …) beside a numeric `error.code` that only restates the HTTP status | No OpenAI-shaped client reads `status`, so the shared envelope does not carry it. Without lifting it into the facts, every Gemini failure classifies on the HTTP status alone — and `RESOURCE_EXHAUSTED` then reads as a bare `429` with no way to tell it from the wording trap below |
| the retry delay rides `error.details[]` as a `google.rpc.RetryInfo` protobuf Duration (`"31s"`) | Gemini sends **no** `x-ratelimit-*` family and **no** `Retry-After`. That body field is the only reset it ever reports, so without reading it every Gemini `429` has a reset of `unknown` and the breaker backs off on its own guess instead of the provider's number |

`RetryInfo` is attached **only** to a reading that already says `limited`. It rides an `UNAVAILABLE`
too, where it is a backoff hint about the service and says nothing about this credential's window.

A rejected key arrives in two forms and both are `auth`: `UNAUTHENTICATED` (401) on the
compatibility surface, and `INVALID_ARGUMENT` (400) with the message `API key not valid` from the
Generative Language API behind it. Classified on the status alone, the second reads as a client
mistake — the operator then debugs the request instead of the credential.

Errors arrive wrapped in a one-element array (`[{error}]`), which the driver unwraps before any of
the readings above. `UNAVAILABLE` (503) is `overloaded`, never a strike. Limits are per model, so a
`429` holds that model and the key's other models keep serving. A `QuotaFailure` whose `quotaId`
names `PerDay` ignores `RetryInfo` and waits for the next midnight Pacific, estimated from the
reply's `Date` header; without one no reset is stated. A `400` about a missing thought signature or
a field outside Google's schema is provider-scoped: the chain moves to another vendor
([05-routing-and-failover.md](05-routing-and-failover.md)). `/models` refuses undeclared query
parameters, so none is sent, and the `models/` prefix on a listed id is stripped.

**Foreign tool calls are signed.** Gemini 3 refuses a replayed tool call without its thought
signature, and a call another vendor's model made has none. Moving vendors alone does not end that:
once one failover puts such a call in the client's history, every later turn walks Gemini first, is
refused, and fails over again for the conversation's life (prod 2026-11-30, v2.83.1: 16 `400`s on
`gemini-3.8-flash`, each after a Gemini `503` had sent one turn to Groq). So every body bound for a
Gemini account, passthrough or translated (no translator writes `extra_content`), has each assistant
step whose **first** tool call carries no signature given Google's documented dummy,
`skip_thought_signature_validator`, at that call's `extra_content.google.thought_signature`: the first
call of a step is the only one Google validates (`drivers/gemini-thought-signature.ts`). It is
inserted where a member is missing and written over in place, never shadowed by a second key, where
the signature is anything but a non-empty string or `extra_content` / `google` is anything but an
object (`null`, a scalar, an array). A first call already signed is Gemini's own and keeps the client's bytes,
and later calls are never read.

The path is exact, read by one forward walk: the root's `messages` member, each direct element
object of it, that message's own `role` and `tool_calls`, the first call, and its own `extra_content`,
`google` and `thought_signature`. Keys are compared as decoded (`"\u0072ole"` is `role`), raw bytes
first. A step-shaped object anywhere else, in a tool's JSON Schema `default` or a message's
metadata, is the client's and is sent as written. A body with neither a plain `"tool_calls"` nor any
`\u` escape (the only other way to spell that key) costs two substring scans and is sent as is;
otherwise every value off the path is stepped over without being recorded,
strings by native search for the closing quote (`bin/bench-gemini-signature`: about 1.3–1.8 ms per
MB). Google warns a dummy costs some reasoning quality; the alternative was a `400`. The
provider-scoped rule stays as the backstop.

## `opencode-go` — a flat-fee plan that requires the conversation named

OpenCode Go sold per member, reached with an ordinary API key. There is no login flow: the Console's
device sign-in exists for OpenCode's own client, and the router does not present itself as that
client. It says who it is (`user-agent: developerz.ai`) because the Go docs ask a client for its own
user agent, and it was accepted on every surface.

| Fact | Detail |
|---|---|
| Key | A member's **personal** key. A service-account key of the same workspace authenticates and is refused on every Go model: `403 permission_error`, "Go Teams covers workspace members, not service accounts". Read as `credits-exhausted` (`opencode-go:plan-not-entitled`): the key is valid and only a human changes the plan |
| Conversation | `400 MissingSessionID` without `x-opencode-session`, on all three surfaces. `ProviderSurface.sessionHeader` declares it; `runAttempt` sends `conversationId()` — a hash of router key and session key, stable across turns and failover, carrying no client value. A listing or account test is no conversation and goes under a one-off id. The client's own header of that name is stripped at the trust boundary like any other |
| Billing | `subscription`. A response's `usage.opencode` states `billing_source: go-teams`, `cost: 0`, `list_cost`, and `allowance`, the plan spend it drew. `allowance` is not `list_cost`: the ratio varies by model |
| Limits | The plan states 5-hour, weekly and monthly limits **per model**; `GET /zen/go/v1/usage` reports three account-level windows as percentages. `ProviderDriver.quotaRead` reads them off the request path (below). A `429` still cools the whole Account, not the model, and per-model cooldown is deliberately unbuilt: no spent-window `429` has been observed to key the fix on |
| Catalog | `GET /openai/v1/models` states `limit.context`, `limit.output` and `capabilities.reasoning` (`{supported, toggle?, effort?}`) per model; `/anthropic/v1/models` names ids only. The listing is read off the OpenAI surface whatever surface the seat serves (`ProviderModelListing.dialect`; through 2.51.0 an anthropic seat read its own and stored no size and no thinking modes). All are read into `model_catalog`; `reasoning` is a `jsonb` column and a reshaped block costs that one fact, not the row. Information only: nothing validates or rewrites a client's requested effort against it |
| Failures | `429 … [overloaded] the server is overloaded; retry shortly` is `overloaded` (`opencode-go:overloaded`): Go's shared backend is busy, not the seat — retried with backoff, never a cooldown (prod 2026-11-07: read as a rate limit it cooled both seats and the router answered 199 requests `429`). `429 … [prefill_cap_refused] the cell is at capacity; retry shortly (after 30 s)` is also backend `overloaded`, using the same matcher as the Console lane (prod 2026-11-07 14:56 / 15:06 / 15:07Z: misread as 429 quota, it cooled the seat). `429 Go usage limit exceeded` stays `rate-limited`. `429 FreeUsageLimitError` with `Retry-After` is `rate-limited`. `400 Model is unavailable` is `model-unsupported`: the plan does not serve that name, and the next account may |

### Plan quota, read off the request path

A response carries no usage reading for this plan, so the `plan_quota_read` task asks for one:
in-process, jittered, under its advisory lock, every `PLAN_QUOTA_READ_INTERVAL_MINUTES` (15), at most
`PLAN_QUOTA_READ_BATCH_SIZE` (25) accounts per tick, longest-unread first. The driver owns the shape
(`ProviderQuotaRead`: URL, no-plan statuses, Zod reader), `services/models/plan-quota.ts` the fetch,
and neither the service nor the task names a provider.

| Upstream | Router | Note |
|---|---|---|
| `rolling` | `five_hour`, `advisory: true` | |
| `weekly` | `seven_day`, `advisory: true` | |
| `monthly` | limiter window `monthly` | No `QuotaWindowKind` names it, so it follows the rule for a window the vocabulary lacks: the provider's own word, ranked by `quota-aware`, held in memory, not persisted and not on the console |

- **Advisory.** The windows are per account and the limits per model, so a spent reading never takes
  an Account out of rotation. `quota-aware` does rank on them. The signal's `limited` is always false.
- **`status: rate-limited`** reads as utilization 1, whatever percentage came beside it.
- **`403`** (`EntitlementError`, a key with no Go plan) is a skip at info level, every tick.
- **Any other failed read** is a warning and nothing else: no breaker strike, no status change.
- **Not asked:** `disabled` and `needs_reauth` accounts, and an Account whose `baseUrl` override is on
  another origin. The usage URL is pinned, so a key pointed elsewhere is never sent there. An
  override on the endpoint's own origin is read (`pinnedReadUrl`, `providers/quota-read.ts`): through
  2.84.x any override at all dropped the read, so a z.ai Account carrying the base z.ai's own setup
  guide exports (`https://api.z.ai/api/anthropic`) never showed its plan gauge.
- **Unverified:** only `percent: 0` has been seen live, so a 0..100 scale is read from the name, and
  the `resetsAt` format is assumed to be a parseable date. An unparseable reset costs the countdown,
  not the percentage. Check the first non-zero reading against this.

### Prepaid balance, read off the request path

A provider that states an account's prepaid balance on an endpoint of its own declares a
`balanceRead` on its driver (`ProviderBalanceRead`, `providers/balance-read.ts`: the URL and a Zod
reader, in a sibling file). The `balance_read` task asks it: in-process, jittered, under its advisory
lock, every `BALANCE_READ_INTERVAL_MINUTES` (30), at most `BALANCE_READ_BATCH_SIZE` (25) accounts per
tick, longest-unread first, last run in `scheduled_task_runs`. `services/models/balance-read.ts` does
the fetch through `runAttempt`, so the credential travels exactly as a request's does and a failure
reason is a classification signal or a fixed `balance:*` code, never a body or an exception's text.
Each account is re-read from the warm catalog just before its call, so one disabled, deleted or left
without a key during an earlier read is not asked, and a rotated key is the one presented. The
reading replaces the account's rows in `account_balances` (migration 0062: one row per currency,
`available`, `fetched_at`), stamped when its request started, so a slow answer never outranks a
later request's; an older stamp never overwrites a newer one, checked under the account row lock.
An aborted sweep writes nothing, and a failed read writes nothing, so the last snapshot ages. A
currency must be ISO 4217-shaped (`^[A-Z]{3}$`) and each stated once, and an amount finite, or the
whole answer is unreadable: whatever passes is stored and shown, so an echoed credential must not.
Due accounts beyond one batch are a reported `backlog`, not a `partial` run.

**Display only.** Nothing on the data plane reads `account_balances`; an account leaves rotation on
the upstream's own refusal (`credits-exhausted`), never on a number this read saw. The admin plane
adds `balance` to each account view (`withBalance`, one indexed query per list): `unsupported` for a
provider with no balance API, `unknown` for one that has not answered this account yet, else `read`
with every currency, `fetchedAt`, and `stale` past two read intervals. The console prints "unknown"
for the first two, never a zero.

| Provider | Endpoint | Source |
|---|---|---|
| `deepseek` | `GET https://api.deepseek.com/user/balance`: `balance_infos[].total_balance` (decimal string) per `currency` (`CNY` or `USD`) | api-docs.deepseek.com/api/get-user-balance, read 2026-12-05 |

No balance read, and why: `openrouter` (above: management key only); `zai` (the coding plan's
percentage and reset are the `plan_quota_read` windows; z.ai documents no API-key balance endpoint);
`anthropic-api` and `openai-api` (no documented balance endpoint for an API key; Anthropic's cost
reports need an Admin key); `kilo` (its usage-and-billing page sends the operator to the web app);
`kimi` (its key is a Kimi Code plan key, read by `plan_quota_read`; Moonshot's
balance endpoint (platform.kimi.ai/docs/api/balance) belongs to the Moonshot platform, which no driver here targets). The rest
of the fleet documents none that this build found. Same origin rule as the plan read
(`pinnedReadUrl`).

### MiniMax, z.ai and Kimi plans — the same read

Each of these subscriptions answers a usage endpoint with the same key that serves inference, so
each driver declares a `quotaRead` beside `opencode-go`'s, in a sibling file (`minimax-quota.ts`,
`zai-quota.ts`, `kimi-quota.ts`). All three shapes were driven live from the production router on
2026-11-06 while each Account was refused for a spent weekly window; the tests replay those bodies.

| Provider | Endpoint | Upstream → router | Not read |
|---|---|---|---|
| `minimax` | `GET https://api.minimax.io/v1/token_plan/remains` (documented in the Token Plan FAQ; `www.minimax.io` answers the same) | `model_remains[model_name=general]`: interval → `five_hour`, weekly → `seven_day`; utilization `1 − remaining_percent/100`, and `1` whenever `*_status` is `2` (spent, as observed beside a live `2056`); reset `end_time` / `weekly_end_time` (epoch ms) | the `video` bucket; every `*_usage_count`, which the legacy `coding_plan/remains` path fills with the count *remaining* and this one with zero |
| `zai` | `GET https://api.z.ai/api/monitor/usage/quota/limit` (undocumented; the path community usage tools read) | `TOKENS_LIMIT` unit 3 × 5 → `five_hour`, unit 6 × 1 → `seven_day`, any other span → limiter window `tokens-<n>-<unit>`; utilization `percentage/100`; reset `nextResetTime` (epoch ms), absent on a window not yet started | `TIME_LIMIT`, the monthly MCP tool-call allowance: no request here spends it |
| `kimi` | `GET https://api.kimi.com/coding/v1/usages` (undocumented) | `usages.limit_5h` → `five_hour`, `usages.limit_7d` → `seven_day`; utilization `used_ratio`; reset `reset_time` | the `usage` / `limits` spellings of the same windows |

Every window is `advisory: true`, every reading `limited: false`, and an unreadable body is a
`quota:unreadable` warning: the same rules as `opencode-go` above. A reading that parses and states
no plan window at all — z.ai's `limits: []`, or only the MCP `TIME_LIMIT` — is a key without a
Coding Plan: the reader answers `NO_PLAN` and the read is `skipped` (`quota:no-plan`), not a failure
logged every tick (a customer deployment, sweep 101, 12.10 — the live shape that account gets is still uncaptured;
a token window this build cannot read stays `quota:unreadable`). Success bodies, here and on the
model listing, are read up to `MODEL_LISTING_MAX_BYTES` (default 8 MB) and refused past it. The z.ai weekly `nextResetTime`
read live was `2026-11-10T02:02:31.996Z` — the `1310` message's `2026-11-10 10:02:31` read as UTC+8,
to the second, which also confirms `drivers/zai.ts`'s offset.

**What the reading buys beyond the gauge: the length of a cooldown.** MiniMax's
`429 Token Plan usage limit reached … (2056)` (signal `minimax:token-plan-limit`) names no reset, and
Kimi's limit `403`s carry only the driver's estimated re-test cadence. Through 2.50.0 the breaker
filled that gap with its backoff, capped at five minutes, so a weekly window was walked into every
five minutes for days (prod, 2026-11-06: 92 consecutive failures on `minimax`, `resetSource:
estimated`). Now a `rate-limited` failure without a stated reset borrows the latest future
`provider-reported` reset among the account's spent windows (`routing/plan-reset.ts`): the refusal
says *now*, the reading says *until when*, and the cooldown is labeled `provider-reported`. The
reading alone still cools nothing — a plan with Credits behind it serves past a spent window — and
a stated reset (a header, z.ai's message stamp) is never replaced. Only a fresh reading lends: one younger than two `PLAN_QUOTA_READ_INTERVAL_MINUTES`, so a plan whose endpoint stopped answering or was cancelled stops stretching throttles after one missed tick. The exits stay the reset itself
and the hourly `cooldown_recheck` for a window reopened early.

**The estimated re-test cadences are pinned provider constants, not config** (sweep 101, 04.9,
decided on the merits). Kimi's 15 / 60 min and OpenRouter's 60 min key-cap re-test live in their
driver files beside the provenance of the window they estimate, like every other vendor fact here.
They are a floor for a refusal that names no instant, and they yield: to any reset the response
states, to a fresh plan reading's reset (above), and to the breaker's own ceiling. An operator knob
per vendor would tune a guess about one vendor's undocumented window from outside the file that
documents it, and the only cost it could save is one probe per interval on a spent account. The
retention windows, intervals and limits non-negotiable 11 covers are the router's own policy; a
vendor's window length is the vendor's fact, and drift is a one-file fix like every pinned code.

`minimax-m3.1-flash` is listed in the anthropic surface's `thinkingRequiredModels`: Go relays
MiniMax's own `2013` refusal of `thinking: disabled`, so the same rule as the `minimax` driver
applies ([06-protocol-translation.md](06-protocol-translation.md)).

Pooling is one key per real member. OpenCode's terms forbid multiple accounts used to circumvent
usage limits; a pool of member keys is the shape the plan is sold in, and buying extra workspaces to
stack limits is not.

## OpenRouter — provider preferences, key caps and per-model throttles

**Provider preferences.** An `openrouter` Account may carry `providerPreferences`: OpenRouter's
request `provider` object (openrouter.ai/docs/features/provider-routing, read 2026-11-14), the only
way to ask for a quantization — a slug suffix (`:floor`, `:nitro`) states a sort and nothing else.
Accepted fields: `sort` (`price` | `throughput` | `latency`), `quantizations` (OpenRouter's enum:
`int4` … `fp32`, `unknown`), `allow_fallbacks`, `order`, `only`, `ignore`, `require_parameters`.
Strict: an unknown field or value, or `{}`, is a `400` at the admin write; `null` clears. Which
providers take them is the driver's `ProviderSurface.providerPreferences` (only `openrouter`); any
other provider is refused `provider_preferences_unsupported`.

On egress (`dataplane/body/provider-preferences.ts`, last step of `chain-body.ts`), passthrough and
translated bodies alike: **a client's own `provider` fields win, field by field**; the account's
object fills only what the client left out, one level deep. The account's object is a default for
a whole pool of callers, and a caller naming its own `order` or `require_parameters` knows something
about that one request the operator could not; overwriting it would second-guess a request the router
was asked to relay. To enforce a quantization against every caller, hand the account only to keys
whose callers do not send one. A body with no `"provider"` bytes is never parsed — the object is
spliced after the opening brace and every other byte stays the client's; an account with no
preferences, and every account whose surface takes none, is sent exactly the bytes it was before.

```bash
curl -s -X PATCH "$MAR/api/admin/accounts/<id>" -H "Authorization: Bearer $ADMIN_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"providerPreferences":{"sort":"price","quantizations":["fp8","bf16"],"allow_fallbacks":true}}'
```

The console's account edit form shows a **Provider preferences** JSON box for these accounts only.

**Config default for named coding accounts.** `OPENROUTER_PRICE_SORT_ACCOUNTS` is a comma-separated
list of Account ids whose warm catalog entry is given
`{"sort":"price","quantizations":["fp8","bf16"],"allow_fallbacks":true}` when the row has no
stored `providerPreferences`. It is injected at catalog load, not on the request path: no Postgres
query is added to a request, and the same field-by-field rule above still applies, so a client's own
`provider` object wins and a stored preference or an empty variable leaves the row exactly as it was.
Only `openrouter` accounts named in the variable are touched; other providers cannot take the object.

This is the supported non-spending lever for a metered coding key under spend pressure. Price sort
asks OpenRouter to serve the **same requested model** through a cheaper eligible provider and a
lower-cost quantization, so a deepseek/deepseek-v4.1-flash or tencent/hy4-flash turn can cost less
per request without renaming, downgrading or substituting the model, changing a router key's
capacity, weight, priority or scope, moving any account between pools, or touching an alert
threshold. The saving is conditional: a client that sends its own `provider.sort`, such as
`"throughput"`, overrides the default, and a turn costs less only when a cheaper eligible provider
or quantization is actually available at that moment.
`RouterSpendLimitNear` is an external OpenRouter key notification, not a router threshold: it is
untouched. Fallbacks stay enabled, so price sort is not a narrower provider filter. The variable is
**empty by default**, so nothing changes for an operator who does not set it.

**What the installation refuses to pay for by the token.** Two settings make one rule
(`dataplane/billing-rule.ts`), and both are off when unset:

| Setting | Which accounts | Which models |
|---|---|---|
| `SUBSCRIPTION_ONLY_MODELS` | every account that bills by the token, whichever gateway it is | the ids and `prefix*` globs it lists, less its `!` exceptions |
| `OPENROUTER_MAX_PRICE_*` | OpenRouter accounts, for the router keys it names, or `*` for every key | any listed above the ceiling, and any with no fixed price |

So "GPT and Claude come only from a subscription, and nothing over $1/$5 from OpenRouter" is this, and no
list of models is edited when a vendor ships one:

```sh
SUBSCRIPTION_ONLY_MODELS=openai/*,anthropic/*,gpt-*,claude-*,chatgpt-*,codex-*,computer-use-*,o1,o1-*,o3,o3-*,o4-*,ft,openai.*,anthropic.*,us.anthropic.*,eu.anthropic.*,apac.anthropic.*,global.anthropic.*,!gpt-oss*,!openai.gpt-oss*,!openai/gpt-oss*,!openai/whisper-*,!text-embedding-*,!gpt-j-*,!gpt-neo*
OPENROUTER_MAX_PRICE_KEYS=*
OPENROUTER_MAX_PRICE_PROMPT=1
OPENROUTER_MAX_PRICE_COMPLETION=5
```

The first covers OpenAI's families by their bare names, its fine-tunes (`ft:…`) and the dotted ids Amazon
Bedrock sells, and takes OpenAI's open weights and embeddings, and others' `gpt-j` and `gpt-neox`, back
out (`subscription-only.test.ts` holds it to real ids on both sides). It exists because a price cannot
say it: of the 140 GPT and Claude ids OpenRouter listed on 2026-12-26, 49 cost at most $1/$5.

- **The rule is asked while an account is chosen** ([05](05-routing-and-failover.md#candidate-filtering)),
  so the account is passed over and the next one serves, a subscription for the same model or another
  vendor. Nothing is called, struck or cooled.
- **With nobody left, an account that serves the model decides the answer, and the rule only without
  one.** A subscription that serves it and is cooling down is a `429` with its `Retry-After`, one out of
  credits a `402`, and one to reconnect a `503`: waiting, or a person, gets the request served. When no
  account in scope would serve the model but for the rule, no wait helps, and the answer is a `400` that
  names the model, the setting or the ceiling, and the way out. The first three name the rule beside it.
- **It judges the upstream id**, after the account's alias map, in any case. For the price a routing
  variant (`:floor`, `:nitro`) is its base model and a catalog variant (`:batch`, `:free`) has its own
  entry; for `SUBSCRIPTION_ONLY_MODELS` a variant, an `@preset`, a `~` alias and a gateway's own prefix
  (`azure/gpt-…`) are the same model.
- **An account bills by the token** when its `billing` is `metered`. An OpenRouter account always does,
  whatever its row says: OpenRouter sells no plan. A gateway that resells a flat-fee plan must be marked
  `subscription`, or the rule keeps it off these models.
- **No fixed price is refused under either setting**: every id listed at `-1`, and by name, so with no
  list too, `openrouter/auto`, every other `openrouter/*` picker and `@preset/…`. `openrouter/free` picks
  among free models and stays. The stored row keeps the `-1`. A NULL there was written by a release
  before that, for a price it could not read as well as for a variable one, so it is an unknown price until
  the next refresh: another vendor's picker goes upstream under `max_price` until then.
- **A price is the dearest the model can charge**: `pricing.overrides` holds the rates for a long
  prompt, and a model that crosses the ceiling there is over it.
- **An unknown price is let through.** An unlisted model is most often a new cheap one, and OpenRouter
  refuses a dear one itself, by its live price: see the wire half below. So a price list that never
  loaded, or is older than two refresh intervals, neither stops the cheap models nor opens the dear ones.
  A price the list states in a way the router cannot read is unknown too, never "no fixed price", or one
  field OpenRouter renames would refuse every model.
- **What else the body makes OpenRouter run counts** (`body/named-models.ts`): the `models` fallbacks,
  and the model an advisor or subagent server tool fixes. A `preset`, a tool that runs a model nobody
  named, and `openrouter:fusion` or `openrouter:image_generation`, which do not carry the request's
  `max_price`, keep OpenRouter accounts out of that request. The body is never edited.
- **The names are the client's, so the work they cost has an end.** A body's names are read and judged
  once per request, not per account. A name over 256 bytes, more than 64 names beside the model, or a
  `tools` array over 512 KiB that names an OpenRouter tool is not read: the accounts that bill by the
  token are passed over, and a subscription still serves. A `tools` array that names none is searched,
  never decoded, so an agent's function tools have no limit here.
- **The router's own requests and lists follow it.** Test-now, the recovery probes and the cooldown
  re-check do not ask for a refused model, and send the ones they ask for under the same `max_price`; Discover and the hourly auto-add do not add one, and there an
  unknown price waits for the next read, because nothing goes over the wire to be refused. The listings
  do not offer one ([06](06-protocol-translation.md#ingress-surface)). These hold no router key, so the
  ceiling reaches them only with `*`.

**The ceiling on the wire.** `OPENROUTER_MAX_PRICE_PROMPT` and `OPENROUTER_MAX_PRICE_COMPLETION`
(USD per million tokens, non-negative decimals, each optional) with `OPENROUTER_MAX_PRICE_KEYS` (router
key ids, `api_keys.id`, or `*`) also put OpenRouter's own `provider.max_price` on every OpenRouter
egress of a request authenticated by such a key, **or by any key the console login handed out**
([04](04-api-keys-and-access.md#connecting-a-client-by-url), `api_keys.via_connect`: nobody can list the
id of a key a client is about to get) — passthrough and translated, streamed or not, whichever
OpenRouter account in the key's scope serves it. Scoped by key rather than by account on purpose: a
dev key reaches both its own OpenRouter account and a shared production one, and a cap on the account
alone would let a refused request fail over to the uncapped one. Resolved once per request from the
in-memory option (`dataplane/price-ceiling.ts`); no store is read. Unlike
every preference above, it is a **ceiling**: per field the body carries the lower of the ceiling and
the client's own `max_price` value, so a client may tighten it and never loosen it; a client value
that is not a finite, non-negative number, and a client `provider` that is not an object (`null`, a
string, an array), are replaced with the ceiling. Fields the ceiling does not name (`request`,
`image`, an unset half) stay the client's; the account's preferences and the price-sort default
merge around it as before and never replace it. A ceiling with no key, or keys with no ceiling, is
refused at boot: "every key" is said with `*`, never implied. A key it does not cover is sent exactly
the bytes it was before.

**The price list.** With either setting, the `openrouter_price_refresh` task reads
OpenRouter's public `GET https://openrouter.ai/api/v1/models` (no key) every
`OPENROUTER_PRICE_REFRESH_HOURS` (default `12`): `pricing.prompt` / `.completion` are USD per token,
stored as USD per million in `openrouter_model_prices`; a variable price (`-1`) is stored unknown. An
ordinary scheduler task — advisory lock, one GET and one transactional replace per run, a
`scheduled_task_runs` row — on one replica; every replica holds the table warm (re-read on the
catalog's `CATALOG_REFRESH_SECONDS`), so the request path reads only memory and a restart has the last
list at once. Persisted rather than kept in each replica's memory because the advisory lock lets one
replica read, and the others would otherwise never see it. A failed read, or a list that prices no model
at all, writes nothing, keeps the last list, records the run `failed` with why and logs a warning; no
request ever waits on it. Single models whose price cannot be read are left out of the new list, and one
warning names them until they are others.

OpenRouter answers a model priced above the ceiling with `404 No endpoints found that satisfy the max
price for this request` (`metadata.failed_routing_step: "Filter by Max Price"`, verified live
2026-12-11 on both the chat and the messages wire). The driver reads it `invalid-request`,
account-scoped (`openrouter:max-price`): nothing is struck, cooled or held, and the chain walks on, so
a subscription that serves the same model still does; another OpenRouter account in scope is asked
under the same ceiling and refuses alike, harmlessly. With nobody left, the client hears the `400`
the rule gives for a price it knows (`dataplane/chain-price-ceiling.ts`), in its own dialect and with
`code: price_ceiling_exceeded` where the rule's is `invalid_request`, never the upstream's bare `404` and
never a `5xx`. A clock-recoverable answer from another candidate (a cooling
subscription's `429`) still outranks it.

The earlier quota-aware soft-limit attempt (#501) was aimed at the wrong lever. The coding account's
pool uses `priority-failover`, not `quota-aware`, and its `spend_limit` quota window is advisory,
so ranking accounts by remaining headroom would neither reorder that pool nor slow the paid spend.
Its only pool peer serves free models only, so switching policy cannot offload a paid workload
either. Reducing the unit cost of the same traffic is the lever that applies here.

**Key caps that reset.** `openrouter` declares a `quotaRead` (`drivers/openrouter-key.ts`) on
`GET https://openrouter.ai/api/v1/key` (openrouter.ai/docs/api-reference/limits, read 2026-11-14):
`limit`, `limit_reset` (`daily` | `weekly` | `monthly` | null), `limit_remaining`. It becomes one
advisory `spend_limit` window: utilization `1 − limit_remaining/limit`, reset at the next documented
boundary — daily the next 00:00 UTC, weekly the next Monday 00:00 UTC, monthly the 1st of the next
month 00:00 UTC — labeled `provider-reported`, and no reset at all for `limit_reset: null`. An
uncapped key (`limit: null`) is `quota:no-plan`. Not read for an account whose base-URL override is on another origin.
The window also carries the cap itself as `limitUsd`, so the console's account card leads with what
is left of it in dollars ("$12.40 left of the $30.00 key limit · resets …", or "· never resets").
The account's own balance is not read: `GET /api/v1/credits` accepts only a management key, which
"cannot be used to make API calls to OpenRouter's completion endpoints", and the router holds the
inference key (openrouter.ai/docs/api-reference/get-credits and
openrouter.ai/docs/guides/overview/auth/management-api-keys, read 2026-12-05). Showing it needs a
second, management credential per Account: a stored-shape decision, not taken yet. The console's
balance line reads `unknown` for OpenRouter ([Prepaid balance](#prepaid-balance-read-off-the-request-path)).

A key past its cap answers `402` or `403 Key limit exceeded`, `credits-exhausted`. Through 2.59.0
that parked the account `exhausted` whatever the cap's reset (prod: `openrouter-glm53-fallback`,
`exhausted` from 2026-10-08). Now `withPlanReset` (`routing/plan-reset.ts`) reads such a refusal
against the account's fresh `spend_limit` window: spent and naming a reset, the refusal is that
cap — `rate-limited`, cooling until the refusal's own stated reset if it carried one (a header or
`Retry-After`), else the boundary. Only `spend_limit` lends to a credits refusal; a cap with headroom
left (a dead balance), no reset (needs a human), or a reading older than two
`PLAN_QUOTA_READ_INTERVAL_MINUTES` leaves it `exhausted`. At the boundary the breaker goes half-open
and the ordinary recovery probe brings the account back — no second recovery path. A reset past
`ROUTING_MAX_REPORTED_RESET_SECONDS` (8 days; a monthly cap) is cut there and re-learned on the next
refusal. An account already `exhausted` reaches this on its next bounded re-test (rule 7): the
re-test's probe draws the same refusal, which now cools it until the boundary. A refusal that lands
before the first reading after the cap filled is still `exhausted` until that re-test.

**The client sees the same clock.** The breaker's reclassification used to stop there: a client
refused by a spent cap still got `credits-exhausted` (`402`, "needs a top-up, no timer will fix it").
`HealthStore.keyCapResetAt` now surfaces the very same verified, fresh `spend_limit` reset the
breaker used (through the pure `verifiedKeyCapReset` helper), and `toRouterError` turns that one case
into `quota_exhausted` (`429`, `wall: clock`, `reset_at` and `retry_after_s` from that reset, no
top-up wording). A drained balance, headroom, a stale or estimated reading, a missing or past reset
and a cap with none all leave the frozen `402` sentence untouched. The new recoverable sentence keeps
the `upstream rate limited (...)` shape the developerz.ai client matches.

**How the evidence blocker was resolved.** Earlier attempts could not show a live router whose
revision contained both this repair and UI #451, so live verification was never claimed. Verification
now rests on obtainable evidence: the provider's own `GET /api/v1/key` reading (`limit_reset`,
`limit_remaining`) supplies the sanitizable, provider-reported reset instant, and pure/unit fixtures
derive both the breaker decision and the client verdict from that same reading at reset boundaries.
No live paid probe, fabricated timestamp, credential exposure or paid-plan change is involved; a
running-router verification remains a separate task with its own revision prerequisite.

**Per-model throttles.** A `429` OpenRouter relays from the provider serving one model (`Provider
returned error`, metadata `… is temporarily rate-limited upstream`, signal
`openrouter:upstream-throttle`), and any `429` for a `:free` variant (OpenRouter's free-model limits
are separate from a key's paid traffic), holds only that (account, model) pair
([05-routing-and-failover.md](05-routing-and-failover.md)). A key-level `429` on a paid model
(`openrouter:code-429`) still cools the account.

## The OpenAI-shaped fleet — Groq, DeepSeek, xAI, Mistral, Together, Cerebras

Six vendors that all speak OpenAI Chat Completions and differ only in how each words a failure. Each
is a pinned id rather than an `openai-compatible` account, and the difference is worth naming: an id
carries the endpoint, the credit-exhaustion rules, and an operator's ability to see *which* upstream
a pool is spending. An escape-hatch account carries a URL and one shared wording guess.

What separates them is a short list of traps, each of which turns a correct verdict into a plausible
one:

| Vendor | The trap | What the driver does about it |
|---|---|---|
| `groq` | `error.type` names the **limit that was hit** (`tokens`, `requests`), not the kind of error — and a spend limit arrives as a `400`, while `498` is a capacity refusal inside the 4xx range | Every rule keys on `code`. `blocked_api_access` is `exhausted`; `498` is a `server-error`, so it fails over instead of failing the request |
| `deepseek` | `type` and `code` are inverted — a `402` carries `type: "unknown_error"` beside `code: "invalid_request_error"` | Reads neither. DeepSeek's statuses are honest, including the `402` almost nobody else sends, so the status carries the verdict and one wording rule names it |
| `xai` | Two error shapes, one of them flat with an English sentence in `code`; and **no published status for a depleted balance** | Reads the message, never `code`. Encodes no xAI-specific credit rule — a guess parks a healthy account where no clock reaches it |
| `mistral` | The body has **no `error` wrapper**, so the shared reader finds nothing; `code` is a numeric string the docs describe as symbolic | Reads the unwrapped envelope, keys on the four published `type` categories, and matches the "service tier capacity exceeded" *message*, whose codes disagree between captures |
| `together` | **`403` is an oversized prompt**, not a rejected credential; `503` is the platform out of capacity, not this account over budget | `403` → `invalid-request`, so the key is never flagged for a client's mistake. `503` keeps the status default's `server-error` |
| `cerebras` | Same unwrapped envelope as Mistral; a spent **daily** token allowance is a `429` | Shares the reader. The throttle guard keeps a spent day a cooldown — it refills on a clock, and `exhausted` would wait for a human who has nothing to do |

Where a vendor publishes no billing status at all, the driver falls back to the *shared* wording rule
the escape hatches use, and records `compatible:out-of-credits-wording` as the signal — which says
out loud that the verdict came from phrasing rather than from a vocabulary the vendor publishes.
That rule is always ordered **behind** a guard that reads any `429` as a cooldown, because the one
thing worse than not recognizing a dead balance is inventing one out of a throttle message.

It is the weakest evidence there is, so it yields three ways (`drivers/compatible-rules.ts`):

- **Codes first.** OpenAI's published credits codes, `insufficient_quota` and
  `billing_hard_limit_reached`, decide on any error status, ahead of the `429` guard and of the
  wording. Behind a pinned vendor or an escape hatch, a `429` carrying one read as a throttle with no
  reset — a one-second cooldown, retried forever.
- **A status guard.** Wording counts only on a `4xx`: a `5xx` naming a quota is the server's trouble.
  On a `429` only balance words count ("insufficient credits/balance", "out of credits"), because
  "quota exceeded" on the throttle status is how per-minute limits are worded, and read as a balance
  it parked a healthy account `exhausted`.
- **A stated reset wins over quota wording.** A response with a `retry-after` or a depleted
  limiter's reset is describing a clock, and "quota exceeded" beside it is not read as a balance.
  Balance words ("insufficient balance") still stand: they name no window, and limiter headers ride
  every response, a drained balance's included.

## API-key providers — z.ai, Kimi, MiniMax, OpenRouter, Gemini, and the OpenAI-shaped fleet

No refresh, no expiry, no OAuth state. An Account is a base URL, a key, and an alias map.
Valid until revoked upstream; a 401 cools the Account as `credential-rejected`, re-tested on a clock
([05-routing-and-failover.md](05-routing-and-failover.md)), not `needs_reauth`.

These are the providers whose money can run out — a prepaid balance for most of them, a billing
account for Gemini — so their drivers carry the other half of the job: recognizing that response,
which each words differently, and reporting it as `exhausted` rather than a cooldown, because no
clock refills a dead balance. See [05-routing-and-failover.md](05-routing-and-failover.md).

### Credit exhaustion, per provider — what the upstream actually says

Every value below is a pinned constant in that provider's driver file, with a provenance comment
next to it. They are here because an operator staring at a `402` needs to know what the upstream
said to earn it, and because **getting one wrong is invisible until it costs a pool**: an
unrecognized dead balance classifies as a generic error, the account is never marked `exhausted`,
and the router keeps selecting a credential that can no longer serve a request.

| Provider | Signal the driver keys on | Why it is not just the status code |
|---|---|---|
| `anthropic-api` | `400` · `error.type: invalid_request_error` · message **starts** `Your credit balance is too low`; or `error.type` is `billing_error` | Anthropic answers a spent console balance with **`400 invalid_request_error`**. Read the status alone and it classifies as a client mistake. A spent **spend limit** is the opposite case, a clock: `You have reached your specified [workspace] API usage limits` on a `400`, or the usage tier's cap on a `429`, is `rate-limited` (`anthropic:spend-limit`) until the "You will regain access on …" date, which only the message states |
| `openai-oauth` | `detail.code` / `error.code` / `type` in `usage_limit_reached`, `rate_limit_exceeded` (→ `rate-limited`); `account_deactivated`, `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `usage_not_included` (→ `credits-exhausted`: on a `429`, by code, and as a `type` only `insufficient_quota` and `usage_not_included`; in a stream, only from `response.error.code` of a frame whose own JSON `type` is `response.failed`) | Codex answers a spent balance with **`429`**, as OpenAI's API does, and the Codex CLI treats those quota codes as fatal (`QuotaExceeded`, openai/codex `codex-rs/codex-api/src/sse/responses_error.rs`). The stream hook shares the lists ([05-routing-and-failover.md](05-routing-and-failover.md)) |
| `openai-api` | `error.code` / `error.type` in `insufficient_quota`, `billing_hard_limit_reached`, `account_deactivated` | OpenAI returns **`429`** for a spent balance — the same status it uses for real rate limiting. Status alone marks a dead account `cooling_down` and retries it on a timer forever |
| `openrouter` | on `402`/`403`, message matches `insufficient credits` / `requires more credits` / `add more using`; or `error.code` is `402`; or on `403`, message matches `Key limit exceeded` (a `total` cap, or one naming no window) | OpenRouter echoes the numeric HTTP status back in `error.code` rather than a string. The wording rule is what still catches it when the `402` is proxied through as a `403`. A per-key spend cap arrives as a **`403`** — read on status alone it was `auth`, and a valid key sat in "credential rejected" (prod, 2026-10-04). A cap that resets `daily` / `weekly` / `monthly` is the opposite case: `rate-limited`, estimated re-test — and, with the key's own fresh `GET /api/v1/key` reading spent, any of these key-cap refusals cools until the cap's reset boundary instead ([OpenRouter](#openrouter--provider-preferences-key-caps-and-per-model-throttles)). A `400`/`404` saying `is not a valid model ID` or `is no longer available` (a delisted model, prod 2026-11-09) is `model-unsupported`: the next account gets its turn and this one is not struck `error.metadata.limit_source` decides first: `openrouter_in_flight_budget` is `rate-limited`; `openrouter_key_limit` and a guardrail or workspace budget with `resets_at` are `rate-limited` to that instant, without one `credits-exhausted` (the body's `resets_at` is the fallback: a reset or `Retry-After` in the response headers is used first); `reason: weight_exceeds_budget` is about the one request. A refusal naming the balance never borrows a near-spent key cap's reset |
| `zai` | `error.code` in `1113`, `1112`; or, on `400`/`402`/`429`, message matches `insufficient balance` / `balance is insufficient` (never a bare `account balance`, which also merely describes one) | Numeric vendor codes on both surfaces. `130x` is throttling and `100x` is auth — three families that all arrive as one HTTP status |
| `kimi` | `error.type` is `exceeded_current_quota_error` **unless the message reports a spent usage window** (read first — see the mirror-image table); or, on `400`/`402`/`429`, message matches `insufficient balance` / `account … not active` | Anthropic-shaped body, Moonshot's own `type` vocabulary. Without it the account cools down on a timer instead of being flagged for a human. Since 2026-11-09 Kimi also sends that type on the weekly-window `429`; read on the type alone it parked a healthy account `exhausted` five times in 37 h and answered 28 requests `402` (sweep 101, 10.1) |
| `minimax` | `base_resp.status_code` is `1008` or `2053`. A spent Token Plan window — `429`, message `… Token Plan usage limit reached … (2056)` — is `rate-limited` (`minimax:token-plan-limit`), never a dead balance, though it names Credits | **MiniMax reports failures in a `base_resp` envelope that can arrive with HTTP 200.** A driver reading only the status sees a success and hands an error body to the client as a completion |
| `gemini` | message matches `enable billing` / `requires billing` / `billing account … not found` / `has been suspended` / `prepayment credits are depleted`, or HTTP `402` — and **nothing else** | Google's `RESOURCE_EXHAUSTED` (429) covers a per-minute limit *and* a spent free-tier day, and its message says "check your plan and billing details". Both refill on a clock, so both are `cooling_down`. Keying on the word "billing" would flip every throttled request to `exhausted` and pull a healthy key out of the pool. Only a project with billing off, a billing account that no longer resolves, a suspended project, or a spent prepaid balance is permanent; Google sends that last one as a `402` or a `429`, both under the same `RESOURCE_EXHAUSTED`. `exceeded its monthly spending cap` lifts when the month turns, so it cools, re-tested hourly (`gemini:monthly-cap`) |
| `groq` | `error.code` is `blocked_api_access` — on an HTTP **400** | Groq's only documented billing-dead signal is a spend limit, and it wears the status of a malformed request. Read the status alone and a blocked organization is debugged as a bad request while it fails every call it is handed |
| `deepseek` | HTTP `402`; on `402`/`400`, message **starts** `insufficient balance` | The one vendor here that answers a spent balance with the status that means it. The wording rule exists for the relayed case and to record a signal better than `http-status:402` |
| `together` | HTTP `402` — a monthly spending cap | Documented and unambiguous. What is *not* documented is the status a zero prepaid balance returns, and Together is fully prepaid, so the shared wording rule stands behind the status |
| `cerebras` | HTTP `402`, and nothing else | Cerebras' error page lists statuses only. A spent free-tier **day**, by contrast, is a `429` — clock-recoverable, never `exhausted` |
| `kilo` | the shared wording rule; a paid id without a funded key is `401 PAID_MODEL_AUTH_REQUIRED`, which is `model-unsupported`; so is `400 MODEL_DATA_CONSENT_REQUIRED`, a model whose data terms this account has not accepted | Read as `auth` it would park a keyless Account, which nobody can re-authorize, over one mistyped model |
| `nvidia` | the shared wording rule, behind the `429` throttle guard | No published billing status. `404` and `410` are about the model, so the next account gets its turn |
| `opencode-go` | HTTP `402`; message matches `insufficient account funds`. A team-owned key the Go plan does not cover — `403` *"Go Teams covers workspace members, not service accounts…"* / *"This API key belongs to the team…"* — is `credits-exhausted` (`opencode-go:plan-not-entitled`) | Observed live on a key with no pay-as-you-go balance. **Unobserved:** what a spent plan window answers with Extra Usage on and no balance; if it is this `402`, a clock-recoverable window lands in `exhausted`. The entitlement `403` was `auth`, whose `credential-rejected` re-test spends a live client request: one seat failed a real request about every 4 h with a `502` (prod 2026-11-09/10, sweep 101, 10.7). The key is valid and only a human changes the plan, so it parks `exhausted` and is re-tested only by the bounded background re-check |
| `xai`, `mistral` | one shared wording rule, behind a guard that reads any `429` as a cooldown | Neither publishes a status for a depleted balance or a spend-suspended workspace. Encoding a guess is how a healthy account gets parked at `402`, so neither driver encodes one; the shared phrasing is the whole of it, and the signal it records says so |
| `ollama` | the same shared wording rule, behind the `429` throttle guard | A local endpoint has no balance to drain, so nothing here is Ollama's own vocabulary — but a hosted or proxied surface reached through this id can refuse one, and its limits are hourly and daily. The throttle guard leads so a spent hour can never read as a dead balance |
| `openai-compatible`, `anthropic-compatible` | one shared wording rule — `insufficient quota/credits/balance`, `out of credits`, `quota exceeded/exhausted` — guarded by an error status | The endpoint behind these is unknown. Guessing at a vendor's error vocabulary produces confident misclassifications, so this is deliberately the *only* wording either matches. The status guard is what stops a completion containing the word "quota" reading as a billing stop. **No 429 guard here**, unlike the pinned vendors: behind an escape hatch may sit an OpenAI-shaped endpoint, where a `429` genuinely *is* a spent balance |

Each classification also records **which signal decided it** (`openai:insufficient_quota`,
`minimax:base_resp-1008`, …) so a misclassification is debuggable rather than a mystery. Expect
drift: a vendor renaming a code is a one-file fix, and that is the whole point of pinning them.

Some vendors word more than a dead balance, and their drivers read all of it:

- **z.ai** words its walls as `429`s: `1308`, `1310` and `1316`-`1321` are spent windows and carry
  their reset in the message (`1316`/`1317` also say "Insufficient balance for extra usage", which
  is not a dead balance); `1305` is the shared service overloaded; `1309`, `1314`, `1315` need a
  human; `1211` and `1311` are about the model.
- **MiniMax** `base_resp` codes are one table in `drivers/minimax.ts`, from its published list. A
  code not in it is a `server-error`.
- **Groq** limits are held per model. A `413` "Request too large for model … service tier
  `on_demand` … (TPM): Limit 8000" is account-scoped (`groq:request-too-large`): the prompt is over
  this organization's tier allowance, so no wait clears it on this key, but another Groq key on a
  larger tier, or another vendor, may take it
  ([05-routing-and-failover.md](05-routing-and-failover.md)). Through v2.83.1 it was
  provider-scoped, and a paid Groq key in the same pool was never asked (prod 2026-11-30). The size
  is not remembered: the next long prompt asks Groq first again and moves on. That attempt is cheap
  (prod 2026-12-26: 61 to 205 ms, no strike, no hold, and neither a `413` nor a `429` moved Groq's
  daily request count), while a remembered size would be a guess, because the router never counts a
  body's tokens. Never write the allowance into the model catalog's `context_tokens`: routing does
  not read it, and `GET /v1/models` would tell clients the model itself is that small. A `400`
  `invalid_request_error` "property '…' is unsupported" (`groq:unsupported-field`) is
  provider-scoped: Groq refuses a body property it does not name, such as OpenRouter's `reasoning`,
  that another vendor may accept. `reasoning_content` and `reasoning_details`, which another
  vendor's turns leave in a history, are removed from assistant messages before Groq is asked
  (`drivers/groq-foreign-reasoning.ts`). A `400` with `code` `tool_use_failed` or
  `json_validate_failed` is about **what the model wrote**, not about the request: a tool nobody
  offered, arguments or JSON off the schema (`groq:model-output`). It is account-scoped, so the next
  account is asked. With none left the client gets Groq's own body, `failed_generation` included,
  unless an earlier account's failure ranks at or above it (a timeout, a `429`:
  `dataplane/chain-error.ts`).
  Through 2.105.0 it ended the chain (prod 2026-12-19 to 26: 35 requests, none served, some with a
  healthy NVIDIA next). Only the `code` is read: the messages quote names the client chose. Groq can
  send it on a `200` stream too. Before any output that fails over alike; after the first reasoning
  frame the answer is already on its way, and it ends as an error in the stream. A response schema
  Groq refuses ("invalid JSON schema for response_format") carries neither code and still ends the
  chain.
- **NVIDIA** answers `400` "Function id '…': DEGRADED function cannot be invoked" while its own
  deployment of a model is down (`nvidia:deployment-down`). It sends no code, so the words are read,
  outside quotes. The refusal is account-scoped: the next account is asked, a second NVIDIA key too,
  because it may serve another model under the same alias. It is **not held**. Prod 2026-12-19 to 21 it
  lasted 47 hours and 57 requests at 71 ms each (median): an hour's hold after each refusal would have
  saved two seconds in all, and kept a model that is back out for the rest of the hour. Those 57 named
  the model, and no other account in their pool served that exact name, so for them the answer is still
  NVIDIA's `400`; a pool behind `free` goes on.
- **A `403` is not always a rejected key.** OpenRouter answers a dead key with `401` only; its `403`s
  say the key is valid and this request was not allowed. A provider's refusal or a content filter
  (`metadata.error_type` `refusal`, `content_policy_violation`) ends the chain
  (`openrouter:declined`); a guardrail or a missing permission is the account's own setting, so the
  next account is asked (`openrouter:forbidden`). Neither parks a key: read as `auth`, one blocked
  prompt took every OpenRouter key out of rotation. OpenAI's `model_not_found` (`403` or `404`) and
  Groq's `model_permission_blocked_org` / `_project` name one model, so they are
  `model-unsupported`. An HTML `403` in front of `chatgpt.com` is Cloudflare, not the backend:
  `server-error` (`openai-oauth:edge-forbidden`).
- **OpenRouter** can meet a provider's throttle after it has answered `200`; `error.code: 429` in that
  body or stream holds the model, like the same throttle on a `429`. `400`, `413` and `422` there are
  the request's own fault (a context window or token limit that filled up mid-answer): one account is
  asked and none is struck (`openrouter:request-refused`). Met before any output, the client gets a
  `400`; after it the `200` is sent, so the refusal is the error that ends the stream.
- **Alibaba Model Studio** (a preset of `openai-compatible`): `AllocationQuota.FreeTierOnly` holds
  the model, `Arrearage` is `exhausted`, "Allocated quota exceeded" is a throttle.

**A wording rule never reads the client's own words.** Upstream `4xx` messages echo client-chosen
text — `404 "model: <name>"`, `"The model \`<name>\` does not exist"`, a block `type` in quotes — and a
rule free to read any status turned a model named `credit balance is too low` into a dead balance,
parking a whole pool of undeclared accounts `exhausted` one request at a time (sweep 101, 04.1).
So the guard is part of the mechanism (`failure/classify.ts`, `failure/wording.ts`), not of each driver:

- `messageRule` takes the **statuses** its provenance sentence was observed on (required) and,
  where the vendor types its errors, the **types**; a driver anchors a phrase with `^` where the
  vendor's sentence starts the message.
- Before any rule runs, the message is cut to its first 2 KB and what it quotes is removed
  (`failure/wording.ts`, `wordingOf`): echoed values are quoted or follow `model:`. A value can hold
  quotes, apostrophes and newlines of its own, so where it ends is certain only when the message holds
  one opening quote (`"`, `` ` ``, `“`, `‘`, or a `'` that follows no letter), the one that closes it,
  and no other. In every other case, a message the cut shortened included, everything after the first
  quote is the client's, the guess that costs least. Read span by span,
  `'it's credit balance is too low'` and vLLM's `400`, which prints the prompt as a Python repr,
  parked every account one request was tried on. The provider's sentence before or after the quoted
  part still decides. The classification still carries the upstream's whole message.
- An `invalid-request` rule alone reads the words between two quoted values too: it holds no account
  and no model, and Groq's `'messages.0' : … property 'reasoning' is unsupported` needs them.
- A reset stated in a message (z.ai's, the compatible quota body's) is read through the same guard.
- Both Claude transports classify through it too (`claude-sdk/errors.ts`). The CLI may put
  Anthropic's raw JSON body behind `API Error: 400`, whose own quotes are not an echo: the body is
  opened first, and only there, so JSON the client wrote cannot pose as it. Once Anthropic has
  answered with a status, the subprocess's stderr decides nothing about the account.
- A type that settles whose fault it is outranks the wording: OpenRouter's `refusal` and
  `content_policy_violation` are read before any sentence, because the message beside them is the
  provider's explanation of what the prompt asked for. A guardrail's `Request blocked:` states no
  type, so its prefix is read there too: the reason behind it can be a piece of the prompt.
- The shared `genericCreditsRule` never reads a `404`, nor a body whose `code`/`type` names a
  missing model (`model_not_found`, `not_found_error`, `NotFoundError`).
- Kimi's model refusal (`403 "You do not have access to model <name>"`) is read first, as `auth`
  (`kimi:model-access-denied`), so its echoed tail never reaches the limit or balance wording; Kimi's
  limit wording reads only `403`/`429`, its balance wording only `400`/`402`/`429`.

### The mirror image: a spent *plan window* that reads like something permanent

The table above is about not mistaking a dead balance for a cooldown. These two are the same
mistake pointing the other way — a window a clock refills, announced with a status that classifies
as permanent. Both were **observed live against the vendor endpoints on 2026-07-27**, and both are
in the same driver files.

| Provider | What arrives | What the status alone would do | What the driver does |
|---|---|---|---|
| `kimi` | `403` · `error.type: permission_error` — and, since 2026-11-09, the weekly one also as `429` · `error.type: exceeded_current_quota_error` · one of three wordings: *"You've reached your weekly (7-day) usage limit."* · *"You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends."* · *"You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle."* No instant, no rate-limit headers. | `403` defaults to `auth`. Through v2.14.0 only the billing-cycle sentence was matched, so the 5-hour one parked a healthy `kimi` account in production on 2026-10-02 until a human pressed Re-check. | Matches the **wording**, not the type — `permission_error` is also Kimi's genuine "this key may not do that", which really is an auth failure and must keep falling through. A limit `reached` within one clause of `usage limit`, a pause `until` a usage limit `resets`, or a quota that `will reset` / `will be refreshed`. A suspension, ban or disabled account is read first and stays `auth` (`kimi:account-suspended`) — unless the body carries both a reached limit and a clock that reopens it ("temporarily", "until … resets / ends"), which is a pause, not a removal; a terms breach laid at the account's door in the same sentence as the suspension ("for violating", "violation of", "due to a violation") outranks that clock, and terms wording that attributes nothing is boilerplate wherever it sits. Signals `kimi:billing-cycle-limit`, `kimi:usage-limit-weekly`, `kimi:usage-limit-5-hour`, and `kimi:usage-limit` for a window not yet seen, all → `rate-limited` with an **estimated** reset (60 / 60 / 15 / 15 min) so the cooldown has a length and the client is told it is ours; a fresh plan reading's reset replaces the estimate (`routing/plan-reset.ts`). Read on `403`/`429` only, and **ahead of** `exceeded_current_quota_error` — the type Kimi now also puts on the weekly `429`. |
| `zai` | `429` · `error.code: 1310` · *"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-08-01 10:03:40"* | `429` already reads as `rate-limited`, so the *kind* was never wrong. The **reset** was: z.ai sends no `retry-after` and no `x-ratelimit-*` at all, so the breaker fell back to its exponential backoff, capped at five minutes. A **weekly** window would be re-probed every five minutes for the days it had left to run | Reads the instant out of the message and reports it as `provider-reported`. Signal: `zai:window-exhausted` |

The z.ai stamp carries no offset and is **UTC+8**, established by comparing z.ai's own request-id
prefix against the UTC instant the response was received — an eight-hour lead, i.e. Asia/Shanghai,
where Zhipu operates. If that ever drifts it is one constant in `drivers/zai.ts`, and the direction
the router is wrong in was chosen deliberately: reading a UTC+8 stamp as UTC would park a recovered
account for eight extra hours, where probing early costs one more `429`.

Both are the same rule as the table above, and the same one as
[non-negotiable 7](../../CLAUDE.md): **`cooling_down` is not `exhausted`, and neither is `auth`.**
A window that a clock reopens must never land in a state only a human can leave.

The interesting part is the **model alias map**. These providers expect their own model ids,
while a client like Claude Code sends `opus`, `sonnet`, or `haiku` and has no idea it is
talking to anything else. The router honors the client's model name (that is the central
invariant) — the alias map is the one place where an Account declares "when this key is used,
that name means this id upstream."

| Client sends | Account alias map | Upstream receives |
|---|---|---|
| `sonnet` | `sonnet → glm-4.7` (a z.ai Account) | `glm-4.7` |
| `opus` | `opus → glm-5.2` (a z.ai Account) | `glm-5.2` |
| `sonnet` | `sonnet → k3` (a Kimi Account) | `k3` |
| `sonnet` | `sonnet → gemini-2.5-flash` (a Gemini Account) | `gemini-2.5-flash` |
| `sonnet` | *no entry* | `sonnet`, unchanged |

Rules:

- The map is **per Account**, not per Provider — two z.ai keys may map differently.
- **No entry means passthrough.** The router never guesses a substitute, and never fails a
  request because a name is unmapped; the upstream's own error is the honest answer.
- An Account's alias map also defines "supports the requested model" for candidate filtering
  when the Account declares an explicit model set. See [05-routing-and-failover.md](05-routing-and-failover.md).
- Aliasing is a name swap only. It never rewrites the body — that is
  [06-protocol-translation.md](06-protocol-translation.md)'s job.

## Free models

Two lanes are pinned because they cost nothing, and a third was already here:

| Provider | Account | What limits it (read 2026-11-23) |
|---|---|---|
| `kilo` | no credential | An unpublished hourly allowance of free requests per address. A signed-in key is counted per account |
| `nvidia` | free developer key | up to 40 requests a minute and 10,000 a day, varying by model ([catalog rate limits](https://build.nvidia.com/api/runtime/content/copy.yaml); separate from the [key page](https://build.nvidia.com/settings/api-keys)). Terms: development, not serving end users |
| `openrouter` | any key | `:free` ids: 20 requests a minute; 50 a day, or 1,000 a day once the vendor account has spent $10 (published tier table, openrouter.ai). Fees and any one-credit rounding tolerance are documented separately and do not change these caps. The daily quota belongs to the vendor account, not a workspace. |

Anything else that gives tokens away over the OpenAI wire (Token Harbor, Requesty, Cloudflare Workers AI) is an
`openai-compatible` account with its base URL and key.

### Workers AI and terminal agents

Select the Cloudflare Workers AI preset under `openai-compatible`. Replace `ACCOUNT_ID` in the
base URL and supply a Workers AI API token for that account. Workers Free stops at 10,000 Neurons
per day, resetting at 00:00 UTC. Workers Paid can bill above the allowance, so use an account on
Workers Free if you need a hard spending boundary. Request the declared model by its exact ID.
Workers AI is outside the `free` ranking because the same model IDs can incur charges on Workers Paid.
[Cloudflare pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) ·
[Compatible API](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)

| Terminal agent | Supported path |
|---|---|
| OpenCode | Use the official client for its free hosted chat models. The Console inference API reserves those models for OpenCode. [Inference API](https://opencode.ai/docs/console/api/inference/) |
| Gemini CLI | Google ended consumer sign-in on June 18, 2026. For router inference use a separate Gemini Developer API key from a free-tier AI Studio project with the existing `gemini` driver. [Consumer migration](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals) · [API limits](https://ai.google.dev/gemini-api/docs/rate-limits) |
| Freebuff | Use the interactive client for its hosted allowance. The upstream request for a free headless interface remains open. [Upstream issue](https://github.com/CodebuffAI/freebuff/issues/947) |
| Aider and Plandex | Configure each client with its own upstream model backend. Aider can use Ollama, and Plandex can self-host its server. Neither client supplies a free hosted inference API for the router. [Aider providers](https://aider.chat/docs/llms.html) · [Plandex quick start](https://github.com/plandex-ai/plandex/blob/main/docs/docs/quick-start.md) |

**The free tier is a driver fact.** `ProviderDriver.freeTier` states how the tier is reached, where the key comes
from, the published allowance and the day it was read; `GET /api/admin/providers` carries it and the console's
add form shows it. Nothing in routing or cost reads it: the upstream's own `429` is what enforces a limit.

**A throttle holds one model, an allowance holds the account.** The free hosts throttle per model far more often
than they refuse a caller, so Kilo's relayed `rate-limited upstream` and every NVIDIA `429` hold only the model
they were for (`modelScoped`), and the account keeps serving the rest. Kilo's hourly allowance is the opposite:
it is the caller's, states no reset, and cools the account on an estimated five-minute re-test. Without a key it
is the code `PROMOTION_MODEL_LIMIT_REACHED`; with one, `account_quota: true` beside the same words Kilo uses for
its short limit on paid calls, so the driver reads the flag and not the sentence.

**The ranking.** `FREE_MODEL_RANKING` (`services/models/free-ranking.ts`) orders free models by what answers, then
by how smart it is, and says by id where each is free. It is judged weekly by `.dz/schedules/free-providers.md` and shipped in the image, so
no request depends on somebody else's list. An id is listed only under a provider that never bills it: `groq` and
`gemini` are absent because the same id is billed on a paid plan. `GET /v1/free-models` lists what the presenting
key reaches for nothing, in that order; a name some in-scope account would bill is left out, because the router
may send it there.

**The model name `free`** is served in the same order: the smartest free model in scope, on every account that
gives it away, then the next model, until one answers. It is an opt-in name, like `openrouter/free`. The full rule
is in [05-routing-and-failover.md](05-routing-and-failover.md#the-model-name-free).

## `ollama` — a local endpoint, and the credential that is not required

Every other provider here is a key. Ollama, on the machine an operator already owns, is not: it
listens on a trusted network and authenticates nobody. So its driver declares `authKind: 'none'`,
and that single value is what the rest of the system reads:

| Layer | What `none` changes |
|---|---|
| Account writes (`services/accounts/rules.ts`) | An Account of this provider may be created with **no credential**. Nothing else may — the rule is asked of the descriptor, never of an id |
| Egress (`dataplane/egress/credential.ts`) | An empty Account yields `null` instead of raising. Every other empty Account is still a hard failure, because an anonymous request to a paid upstream is worse than a loud one |
| Headers (`providers/driver.ts`) | `null` builds no auth header. A `null` reaching a driver whose `authKind` is anything else is refused there too, so the permission cannot leak by accident |
| Breaker (`services/routing/breaker.ts`) | An auth failure lands on the re-tested `credential-rejected` cooldown, not `needs_reauth`: there is no login to re-run, and something has appeared in front of the endpoint that the operator has to configure. Through v2.14.0 this was `disabled` ([05-routing-and-failover.md](05-routing-and-failover.md)) |
| Console (`AccountFormDialog.tsx`) | The credential field stays, labelled optional. It is read off `authKind`, so no provider list lives in the SPA |

A credential is still **accepted**, and that is the point of "optional" rather than "forbidden": the
same Ollama put behind a reverse proxy, or a hosted surface, does check one, and it is presented as
`Authorization: Bearer` exactly like every other OpenAI-dialect provider.

Two more decisions worth stating out loud:

- **No pinned base URL.** Ollama's default is `http://localhost:11434`, and inside a container that
  address is the router itself — a pinned default would quietly address the wrong machine. The
  operator supplies the endpoint (`http://host.docker.internal:11434/v1`, `http://ollama:11434/v1`,
  a remote box), which is also what makes every one of those work with no driver change.
- **A model the node has not pulled is a `404`, and stays the client's answer.** The driver names the
  signal (`ollama:model-not-pulled`) but does not turn it into a retry onto some other account:
  deciding which node should serve a model is what an Account's declared model set is for
  ([05-routing-and-failover.md](05-routing-and-failover.md)), not something to infer from an error.

## Generic `openai-compatible` / `anthropic-compatible`

The escape hatch, and the reason the registry does not need to grow for every new vendor:

| Input | Required |
|---|---|
| Base URL | yes |
| API key | yes |
| Dialect | implied by which of the two ids you pick |
| Model alias map | optional |

No bespoke driver, no code change, no release. If a vendor exposes an OpenAI- or
Anthropic-shaped endpoint, it is already supported. A dedicated Provider id is only worth
adding when the vendor needs something the generic pair cannot express — OAuth, a mandatory
header, or a non-standard quota signal.

## Model sizes — what each listing states

The hourly `model_catalog_refresh` sweep reads a context window and an output ceiling from the
provider's own listing wherever it states one (`services/models/listing.ts`, one Zod union of every
spelling), labels the row `upstream`, and falls back to the shipped table (`services/models/windows/`,
`shipped`) only where it does not. Nothing is invented: a model in neither is `null`.

| Provider | Listing | Window field | Output field | Thinking modes |
|---|---|---|---|---|
| `anthropic-api` | `GET /v1/models` | `max_input_tokens` | `max_tokens` (both `number \| null`, @anthropic-ai/sdk 0.131 `ModelInfo`) | `capabilities.thinking.supported`, levels from `capabilities.effort` |
| `anthropic-oauth` | SDK handshake (no size), and models it [answered for](#a-model-newer-than-this-image) | shipped table, by resolved id | shipped table | — |
| `openai-oauth` | Codex `GET /models?client_version=<latest @openai/codex>` | `max_context_window`, then `context_window` — see below | — (none stated; `null`) | `supported_reasoning_levels`, `default_reasoning_level` |
| `openrouter` | `GET /models` | `top_provider.context_length`, then `context_length` | `top_provider.max_completion_tokens` | — |
| `together` | `GET /models` | `context_length` | — | — |
| `groq` | `GET /models` | `context_window` | `max_completion_tokens` | — |
| `mistral` | `GET /models` | `max_context_length` | — | — |
| `openai-compatible` | `GET /models` | `max_model_len` (vLLM), or any spelling above | any spelling above | `reasoning_efforts`, `reasoning_default` (Refuseless, read live 2026-12-30) |
| `gemini` | OpenAI-compat `GET /models` | none — the compat surface omits the native `inputTokenLimit` | — | — |
| `openai-api`, `zai`, `minimax` | `GET /models` | none (verified live) — shipped table | shipped table | — |
| `kimi`, `deepseek`, `xai` | `GET /models` | any spelling above if stated (not verified live), else shipped table | same | — |
| `opencode-go`, `opencode-oauth` | `GET /models` on the OpenAI surface | `limit.context` (verified live) | `limit.output` (verified live) | `capabilities.reasoning` (verified live) |
| `kilo` | `GET /models`, free text models only (`isFree`) | `top_provider.context_length`, else `context_length` | `top_provider.max_completion_tokens` | — |
| `cerebras`, `nvidia`, `ollama`, `anthropic-compatible` | `GET /models` | whatever spelling above the endpoint uses, else `null` | same | `anthropic-compatible`: Anthropic's `capabilities` if the endpoint answers with `ModelInfo` |

Thinking modes are kept on the same row (`ListedModel.reasoning` / `UpstreamModelEntry.reasoning`,
optional, so a listing that states none changes nothing). Five listings state them: OpenCode's
`capabilities.reasoning` (`{supported, toggle?, effort?}` as is), the Codex listing's levels and
default, OpenRouter's `reasoning` block (`supported_efforts`, where `none` is `toggle`, and
`default_effort`; read live 2026-12-14), the flat `reasoning_efforts` (where `off` is `toggle`) and
`reasoning_default` of an `openai-compatible` host (Refuseless, read live 2026-12-30), and Anthropic's `ModelInfo.capabilities` (@anthropic-ai/sdk 0.131.0 `resources/models.d.ts`).
Anthropic's is read by the stock parser beside `max_input_tokens`, so any Anthropic-shaped host
answering with `ModelInfo` gets it too: `thinking.supported` is `supported` (a stated `false` is
published as `false`), and `effort` names the levels whose `CapabilitySupport` says `supported`, in
Anthropic's order `low`, `medium`, `high`, `xhigh`, `max`, only when `effort.supported`. `toggle` is
never set from it — the listing does not say whether thinking can be switched off. A null or absent
`capabilities`, or an unreadable `thinking` block, is no `reasoning`; a malformed `effort` block or
level costs only those levels. No other listing's spelling is read:
`supported_parameters` or a bare `reasoning` boolean has no in-repo evidence of its shape yet, so it
is out of scope rather than guessed. `GET /v1/models` publishes the object as `reasoning` on both wire
shapes, an extra field like `resolved_model`, and `GET /v1/catalog` carries the same object beside the
price. Information only: nothing validates a requested effort against it.

`GET /v1/models` then publishes the numbers from the warm store — Anthropic shape `max_input_tokens`
/ `max_tokens`, OpenAI shape `context_length` / `max_completion_tokens`
([06-protocol-translation.md](06-protocol-translation.md#ingress-surface)).

### What Claude Code reads from a router's `/v1/models`

Verified against the CLI bundled with Agent SDK 0.3.289 (strings of the `claude` binary), so an
operator knows which knob actually moves a custom model's window:

- **Gateway discovery** — only with `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` and a
  non-first-party `ANTHROPIC_BASE_URL`: `GET {base}/v1/models?limit=1000` with `Authorization:
  Bearer $ANTHROPIC_AUTH_TOKEN` and/or `x-api-key`, parsed as `{data: [{id, display_name?,
  description?}]}` with Zod `.strip()`, ids filtered to `/(claude|anthropic)/i`, cached to
  `~/.claude/cache/gateway-models.json`, and used **only as `/model` picker rows**. Sizes are
  stripped; a non-Claude id never appears.
- **Dormant size readers** — `models.retrieve(id)` (`GET /v1/models/{id}?beta=true`, logged as
  `max_input_tokens=… max_tokens=…`) and a `models.list` capability cache
  (`model-capabilities.json`, schema `{id, max_input_tokens?, max_tokens?}`) exist but are gated off
  by constant-false flags in this build. They read Anthropic's field names, which is why the router
  emits exactly those; a `null` fails their `optional(number)` and simply skips the row.
- **What actually sets the window today** — `[1m]` suffix → 1M; else the CLI's built-in model
  catalog (`runtime.max_input_tokens ?? context_window`) for an id it knows, or one mapped onto a
  known id by a `modelPicker` row's `behavesAs` (settings) / `modelOverrides`; else, for an id it
  does not know, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; else 200k. Output: catalog `max_output_tokens`,
  else `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, else 32k default / 128k ceiling. The router cannot set any
  of these from the wire; the operator sets them on the client.

### What a ChatGPT subscription's window is

Every number is the account's own listing's, read each sweep: no model id and no size for a ChatGPT
subscription is written in this repository, so a model OpenAI adds, or a number it changes, needs no
router release. A flat-plan account also **lists** what its listing names on `/v1/models`
(`services/models/listable.ts` `listsCatalog`), narrowed only by the provider's model family and an
operator's own `supportedModels`; a metered passthrough's discovered models stay on `/v1/catalog`.

Three numbers exist for one model, and only the last is a limit:

| Number | What it is | `gpt-6.3-astra`, 2026-12-14 |
|---|---|---|
| Codex `context_window` | The budget Codex's own client keeps a session under **by default**. Not sent on the wire, not enforced by the backend. 272,000 is where OpenAI's long-context rates begin on the API | 272,000 |
| Codex `max_context_window` | The most a Codex user's `model_context_window` may raise that budget to — clamped client-side (codex-rs `models-manager/src/model_info.rs` `with_config_overrides`; "supports up to 872,000 tokens", developers.openai.com/codex/models). Not enforced by the backend either. **This is what `/v1/models` `max_input_tokens` states**, falling back to `context_window` where a listing states no ceiling | 872,000 |
| The enforced input limit | No listing field states it. Measured through this router on one ChatGPT account, 2026-12-14: ~921,028 input tokens served (gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-6.1-sol, gpt-5.6-terra, gpt-6-luna; gpt-6.1-terra at 920,089 in production), ~923,028 refused `context_length_exceeded` by every model tried. OpenAI publishes "Maximum input tokens: 922,000" for these models on the API | between 921,028 and 923,028 |

So the published window is below what is enforced, which is the safe side, and the measurement is
evidence here rather than a constant in code. Through 2.92 the first row was published, so a client
was told 272,000 or 500,000 for models production served 806,981 and 920,089 input tokens. Nothing
supports a 1.1M figure: 1,050,000 is the API's *total* window, input and output together.

**A larger session is not free.** Codex defaults to 272,000 for a reason OpenAI states on the API —
long-context rates above it — and says "no long-context surcharge" for subscription usage of GPT-6.1
Sol only. A client that fills 800,000 tokens of a subscription may spend its plan's allowance
faster; one that wants Codex's behaviour compacts at 272,000 by its own setting.

**`max_tokens` is `null` for a ChatGPT model.** The listing states no output ceiling, and the
backend refuses a `max_output_tokens` parameter, so there is neither a number to read nor a dial to
set. (OpenAI's API pages say 128,000 for the same models; that is the API's word, not this
surface's, and is not restated.)

**Checking that the live listing carries `max_context_window`** (the bundled `models.json` does; the
live answer was not captured): after a sweep, `GET /v1/catalog` with a router key shows each ChatGPT
model's `context_tokens` with `context_source: "upstream"`. 872,000 for `gpt-6.3-astra` means the
field is there; 272,000 means the listing sent only the default and the fallback is in use. No
upstream credential is involved.

**What still depends on the shipped table** (`services/models/windows/`, always outranked by a live
number): `openai-api`, `zai` and `minimax`, whose `GET /models` states no size (verified live);
`anthropic-oauth`, whose handshake states none; and `kimi`, `deepseek` and `xai`, whose listings
were not verified to state one. The API-key table states OpenAI's published "Maximum input tokens"
where its model page has one (922,000 of 1,050,000; 272,000 of 400,000), not the total.

## Adding a provider

1. Add one file under `providers/drivers/<id>.ts`. Most providers are a `createHttpDriver({…})`
   call: declare the surfaces and how the vendor words a dead balance, and alias mapping, base-URL
   override, header rules, and rate-limit parsing compose from the shared body.
2. Pin its constants at the top of that file — base URL, error codes, required headers — each with
   a provenance comment and its blast radius.
3. Add its id to the `ProviderId` union in `packages/core`.
4. Register it in `providers/registry.ts`. The record is total, so this step is not optional —
   omitting it fails the build.
5. Add unit tests for `buildHeaders`, `mapModelAlias`, and `classifyFailure` — all pure. A provider
   whose reference states `max_completion_tokens` *instead of* `max_tokens` declares
   `chatCeiling` on its openai-chat surface and is named in the registry test that pins the opt-in
   set; one that accepts both needs nothing.
6. Ship. The console reads the registry from `/api/admin/providers` rather than keeping its own
   list. A fact about the provider that a service needs is a `ProviderDriver` member, read through
   the registry — `catalogSweep: "declared"` (the hourly catalog sweep keeps only the models an account names, or all of them for one that names none, and adds only newer versions of those it names; OpenRouter),
   `idleProbeModel` (the idle keepalive's model), `shippedPrices: "notional"` (Kimi's list-price
   attribution) — never a provider-id comparison in that service (non-negotiable 12).
   **Not yet true everywhere:** `services/cost/prices.ts` still names `kimi`; the driver field it
   should read exists (sweep 101, 04.3).

A provider that needs something the shared body cannot express supplies its own `readFacts` or
`parseRateLimit` (MiniMax does), or implements `ProviderDriver` directly. That escape hatch is why
the shared body is not a framework.

That is the Open/Closed rule from [01-architecture.md](01-architecture.md) in practice: adding a
provider touches one new file plus two registration lines, and nothing else.

### "Exactly one file" vs. three — why the non-negotiable isn't wrong

The repo's `CLAUDE.md` states the rule as **"adding a provider touches exactly one file in
`providers/`."** Taken literally against steps 1–4 above, that's three touches, not one:

| Touch | File | Why it can't be folded into the driver file |
|---|---|---|
| 1 | `providers/drivers/<id>.ts` (new) | The driver itself — surfaces, headers, alias mapping, failure vocabulary. |
| 2 | `packages/core`'s `ProviderId` union | The id has to exist as a *type* before anything can key a record on it. |
| 3 | `providers/registry.ts` | Wires the id to its driver (or to a recorded `unimplemented` reason). |

This is deliberate, not drift, and the reason is the same one that makes the registry worth having:
**`PROVIDER_REGISTRY` is a `Readonly<Record<ProviderId, ProviderSupport>>` — a total function from
the id type to its support.** A `Record` type in TypeScript is exhaustive by construction: if
`ProviderId` gains a member and `PROVIDER_REGISTRY` doesn't grow a matching key, the assignment
fails to compile. That totality is *why* an unimplemented id can never silently fall through to a
generic error at request time — the compiler refuses to link a provider id that has nothing wired
to it, before the router ever boots. Collapsing the union and the registry into the driver file
would remove the second party to that check: a single file has nothing to be exhaustive *against*.

So the non-negotiable's "one file" is the file that carries the provider's actual behavior — the
driver — and is true in the sense that matters: nothing about routing, keys, pools, usage, or the
admin UI changes, and no *existing* file's logic is touched. The other two touches are one line
each, mechanical, and fail loudly (a compile error, not a runtime surprise) if skipped. Read
"exactly one file" as "exactly one place where behavior is decided," with two one-line compiler
checkpoints that make skipping step 3 impossible rather than merely discouraged.

## Reverse-engineering posture

**Claude subscriptions are exempt** — they run on the first-party Claude Agent SDK, so there is
nothing to reverse-engineer and nothing to drift. What follows applies to the *other*
subscription flows (ChatGPT/Codex today), which are reverse-engineered from the official
first-party clients. The design treats that as a maintenance property, not a footnote:

| Rule | Why |
|---|---|
| Constants live in **one file per provider**, at the top, never inlined at call sites. | A provider changing its flow must touch exactly one file. |
| Every constant carries a **provenance comment** — where the value came from, what breaks without it. | The next maintainer should not have to re-derive it. |
| **Expect drift.** Client ids, scopes, beta headers, and endpoints can change without notice. | Treat a sudden 401/403 wave on one provider as a constants problem first. |
| Provider responses are **Zod-validated** at the boundary; unknown fields are tolerated, missing required fields fail loudly. | A silently reshaped payload should surface as a parse error, not as bad routing. |
| A broken flow degrades to `needs_reauth` on the affected Accounts, never to a failing data plane. | Other providers keep serving. |

See [09-deployment.md](09-deployment.md) and [10-roadmap.md](10-roadmap.md) for
the maintenance cadence, and [07-security.md](07-security.md) for how credentials are stored and
redacted.

## Read next

| Doc | Covers |
|---|---|
| [02-domain-model.md](02-domain-model.md) | Account fields, status machine, alias map storage |
| [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | The Claude Agent SDK path in full — config dirs, subprocess, re-synthesis |
| [04-api-keys-and-access.md](04-api-keys-and-access.md) | Router keys, key scope, the two planes |
| [05-routing-and-failover.md](05-routing-and-failover.md) | How quota signals become account selection |
| [06-protocol-translation.md](06-protocol-translation.md) | Ingress × egress dialect matrix |
| [08-observability.md](08-observability.md) | Usage records, health surfaces, metrics |

### First-party OpenAI OAuth identity

OpenAI OAuth credentials retain normalized provider account identity inside the encrypted token envelope. Initial authorization derives identity from the new ID-token claims first, then new access-token claims, and refuses credentials without usable identity. Refresh accepts fresh identity first, then preserves held normalized identity or derives it from the held legacy access token when fresh claims are omitted. A fresh authorization never inherits the previous login's identity. Egress sends the identity from the same encrypted credential as the bearer token; no account identity or ID token appears in admin DTOs or audit logs.

Refresh runs off the request path under a dedicated PostgreSQL advisory-lock session and rereads current credentials before exchange. A successful rotation saves with exact old-ciphertext CAS, preserving concurrent disabled/exhausted status and operator epochs. A superseded grant is not exchanged again immediately. Unknown upstream rotation after a lost response remains an issuer/transport limitation; the lock does not establish remote exactly-once execution. An HTML `403` from the token endpoint is the edge in front of the issuer, so it is retried like a `5xx`, within `OAUTH_REFRESH_MAX_ATTEMPTS`; a JSON `4xx` is the issuer's own refusal and parks at once. Claude tokens stay exclusively owned by the Agent SDK/CLI.

Successful Claude CLI login confirms the original lifecycle and ciphertext atomically. Background status observations during login do not supersede operator authorization: current `needs_reauth` becomes active, while current disabled, exhausted, or cooling status is preserved. A newer operator lifecycle or credential replacement rejects confirmation. Passive auth probes still require the exact observed status. Login audits name the status when login began and the committed status rather than implying a status transition that was not observed.

## OpenCode Console device login

`opencode-oauth` connects an OpenCode Console member through the native device-code flow.
Create an account, click Connect, and enter the short code at OpenCode’s Console device page.
This is separate from `opencode-go`, whose existing personal API keys remain valid.
Console login uses `/console/auth/device/code` and `/console/auth/device/token`, client
`opencode-cli`, and asks for workspace scoping. Approved polls issue tokens directly; the
router commits them through the same one-shot attempt and lifecycle fences used by other
OAuth accounts. Tokens and device handles are encrypted; refresh rotation is owned by the
existing expiry-driven scheduler. The issuer’s device expiry caps the router’s configured TTL.
A fresh token without a workspace id is refused, and refresh preserves a prior workspace
when the issuer omits it. No CLI subprocess is used for production inference.

The provider uses the captured `/inference/openai/v1` Chat Completions surface, with OAuth
Bearer auth, `x-opencode-org-id` and the router’s opaque `x-opencode-session`. It names itself
as `developerz.ai`; arbitrary client identity and authentication headers are discarded. Other
client dialects translate normally. Catalog sizes and reasoning modes share Go’s reader. Only models declaring a Chat Completions route are listed for Console accounts.
Console’s free and paid model names pass through as selected by the client; no substitution
is made. A Console login does not add free quota: `FreeUsageLimitError` retains `Retry-After`
and cools, while an overloaded upstream is retried without cooling. Paid models may incur
Console charges; no Console price table ships in this release.

The [wire record](../research/opencode-wire.md) separates live MITM observations from source
inspection: device initiation and pending polls were captured; Big Pickle and DeepSeek free
calls, including the selected signed-in account, returned the upstream free limit. Successful
fresh login, refresh, inference and tool/cache behavior still require a live canary.

## Egress proxy

An operator may give one Account one HTTP proxy: a corporate egress, an address a vendor allow-lists,
a region: an `http(s)://user:password@host:port` URL, or one of the proxies a vendor lists when
its key is set — Webshare (`WEBSHARE_API_KEY`, `services/accounts/egress/webshare.ts`), and the two
residential backconnect vendors, ITRoyal (`IPROYAL_API_TOKEN`) and Decodo (`DECODO_API_KEY`, plus
Decodo's separate gateway credential). A vendor is one file implementing the proxy-vendor interface
and one line in `egress/index.ts`; the backconnect ones page once, so they take only the byte cap,
not Webshare's page cap, and offer one country-targeted address per country so an on-failure swap
rotates through different IP pools.
Account → **Edit** → **Change egress proxy** sets, tests or removes one Account's proxy and its
replacement mode. **Settings → Egress proxies** shows every Account behind one, what the router's
checks say, why a dead one was not replaced, and each vendor's inventory with who uses it. A proxy
the vendor no longer lists or marks invalid is shown as such and kept while it answers; a test
inside its cooldown counts down to the next one.

- **Static, with optional dead-proxy repair.** An Account keeps the proxy it was given. With
  `replace: on-failure` (default `manual`), `egress_proxy_check` may move it to another healthy
  proxy of the same vendor after `EGRESS_PROXY_FAILURE_THRESHOLD` consecutive checks in which the
  proxy itself was dead: no connection, no answer, or `407`. An upstream that drops or blackholes
  the proxy's address looks the same from outside, so silence counts only when the proxy is silent
  to a neutral host (`example.com`) too; one that answers for that host is alive. A proxy its vendor
  no longer lists, or calls invalid, is kept while it answers; the overview shows the vendor's word,
  and it names the reason once the proxy is dead. Same country first, never one another Account
  uses, each candidate probed before it is taken (at most three per check; while none answers, each
  further check moves on to the next three), at most one swap per
  `EGRESS_PROXY_SWAP_COOLDOWN_MINUTES`, its stamp written in the same transaction as the swap. New
  credentials for the same proxy at the same address are
  stored in place and are not a swap; the same id at a new address is a move like any other. It
  never reads an AI provider's answer and never acts per request; no status of theirs can move an
  address. A swap is refused once the account's endpoint is not the one its candidate was tested
  against. A proxy whose stored URL cannot be read is counted as a failed run, never as a dead proxy,
  and gives up its turn. With no unused healthy proxy, or an incomplete vendor list, the Account
  stays put and its state says so. It repairs a dead proxy; it does not rotate addresses to multiply a per-IP
  allowance.
  A request attempt through the proxy that got **no answer** — the proxy connection failed or
  answered `407`, or the attempt's own deadline expired before response headers — brings that
  Account's check forward: an in-memory nudge (no I/O on the request path) runs `egress_proxy_check`
  early through the scheduler, under the task's advisory lock, with the nudged Accounts first. A
  burst coalesces into one run after `EGRESS_PROXY_NUDGE_DELAY_MS` (5000), and an early run never
  checks an Account again within `EGRESS_PROXY_NUDGE_MIN_GAP_SECONDS` (60). It changes only when the
  check runs: the probe still decides, and the threshold, cooldown and candidate rules are unchanged.
  Any status an upstream answered (`429`, `5xx`, anything), a client that cancelled, and a stream that
  stalls after its headers never nudge.
- **The probe.** `CONNECT` to the Account's upstream, read the status line, close: no TLS to the
  upstream, no HTTP request, no credential of the Account's. `407` is a proxy failure; any other
  answer means the proxy is alive: `refused` is shown and ends the run of failures, so the threshold
  counts consecutive proxy-level failures only. An operator's own test is recorded and never
  counted; asking again too soon is `429 proxy_test_cooldown` with `Retry-After`.
- **State.** A swap changes `accounts.egress_proxy` alone, by compare-and-swap on the sealed URL and
  on the mode still being `on-failure`, so an operator's edit made meanwhile always wins; no
  lifecycle, recovery or breaker generation moves. Health lives in `account_egress_health`, keyed to
  the assigned proxy by a hash, so assigning another makes it stale without a write. Requests in
  flight finish on the old socket; other replicas follow within `CATALOG_REFRESH_SECONDS`. Every
  swap is audited `account.egress_proxy_replaced` and logged at warn (`egress proxy replaced`;
  `egress proxy has no replacement`, once per transition).
- **Whole.** Every HTTP call for the Account passes `runAttempt`, so inference, listings, quota reads
  and tests all use it. Providers that sign in (`anthropic-oauth`, `openai-oauth`) are refused one:
  their login and refresh calls leave by another path, and half an Account behind a proxy is one seen
  from two addresses. An Account whose endpoint is plain `http` and holds a credential is refused
  one too (`400 egress_proxy_plaintext`, also on an edit that would make it one; an edit that leaves the
  endpoint and credential as they were is not judged): with no tunnel the proxy would read the key.
- **Never around it.** A proxy that fails, or answers `407`, is a connection failure on that Account.
  The request moves to another Account.
- What a vendor's terms say about addresses is between the operator and the vendor. A key's allowance is
  counted on the key, so a proxy adds no tokens to it.
