# Observability

Status: **`UsageRecord` writing, structured logging, redaction, audit events, the usage API, cost
estimation with operator-editable price overrides, the scheduled tasks and their admin surface, the
quota surface (per-window gauges, reset countdowns, top-N, sparklines), and `/healthz` + `/readyz` +
`/metrics` are all implemented.** The field table below matches the shipped schema; the rest is the
contract those surfaces must meet. Retention knobs live in [09-deployment.md](09-deployment.md).

## UsageRecord

**One row per upstream attempt — including failed attempts and every failed-over attempt.** A single
client request that hits a rate-limited account, fails over, and succeeds on the second produces
**two** rows. This is deliberate: the failure is the data you need. The two rows are joined by
`correlationId`, assigned at ingress and propagated end to end
([01-architecture.md](01-architecture.md)).

| Field | Type | Meaning |
|---|---|---|
| `id` / internal `eventId` | uuid | Stable event identity minted before queue admission; retries reuse it and persistence conflicts on this primary key |
| `correlationId` | uuid | Shared by every attempt of one client request. **Router-owned**, freshly minted for every ingress even when a caller supplies a UUID |
| `clientRequestId` | string? | The caller's `x-request-id`, verbatim, when it sent one. A **trace** field, never a join key — it is caller-controlled, so two clients both sending `req-1` must not have their chains merged |
| `attempt` | int | 1-based position in the request's failover chain. It runs on across the models of a `free` request and across a chain run again after a recovery wait, so the highest is the last row written. An in-place retry of one account keeps its number: order those by `createdAt` |
| `apiKeyId` / `accountId` / `poolId` / `sessionKey` | refs | Attribution: which key presented, which Account served or failed, which Pool it was selected from, which conversation it belonged to. `poolId` is null when no pool was in play: the key's scope was `all` or an explicit account list, or no account was selected (a pre-selection failure is null even for a pool-scoped key) |
| `provider` | enum? | Denormalized so the row survives the Account it names |
| `model` | string? | Exactly what the client sent; null when authenticated refusal occurs before a model is identified. No fabricated model sentinel |
| `upstreamModel` | string? | The name actually put on the wire, after the Account's alias map. A separate **fact**, not a derivation: the alias map is mutable, so re-deriving it later answers "what would we send now", never "what did we send then" |
| `ingressDialect` | enum? | The API surface the client called |
| `egressMode` | enum? | `passthrough` \| `translate` \| `agent-sdk` \| `claude-fast` — the per-row twin of the `path` label on `router_overhead_seconds`. Carried instead of an egress *dialect*: the fact worth storing is the relationship between the two, and the SDK path has no egress dialect at all |
| `streamed` | bool | Whether bytes reached the client. A streamed attempt is never retried, so this column is the audit of that rule |
| `tokensIn` / `tokensOut` | int? | Upstream's own numbers, never the translated ones. On `openai-chat`, `tokensOut` also takes what the total states beyond prompt plus completion: xAI and Gemini bill reasoning there and leave it out of `completion_tokens`. NULL when nothing was measured: no response that stated usage (a failed attempt, a count, an unread completion). Zero is a measurement. `NOT NULL DEFAULT 0` until migration 0048, so earlier rows hold 0 for both cases |
| `cacheReadTokens` / `cacheWriteTokens` | int? | Where the provider reports them. Anthropic does; a `null` count from an Anthropic-shaped upstream is no cache, not a malformed sample. NULL on the same rule |
| `reasoningTokens` | int? | The part of `tokensOut` an OpenAI-dialect upstream states it spent reasoning (`completion_tokens_details` / `output_tokens_details`). NULL when unstated: every Anthropic upstream, every row before migration 0048. The one place a GPT reasoning count survives the Anthropic wire, which has no field for it. Not priced separately: the upstream bills it inside `tokensOut` |
| `costEstimate` | decimal? | See below. Null for an unknown model — never silently zero |
| `costBasis` | enum | `metered` \| `notional` \| `unknown`. Which of the first two a priced attempt takes comes from the **Account's** `billing`, not from its provider — see below |
| `latencyMs` / `ttfbMs` | int / int? | Router-observed wall time for the attempt; time to the first relayed byte. **TTFB is what makes "zero added time-to-first-token" a measurement** — `latencyMs` is dominated by generation time and hides a buffering regression completely |
| `routerOverheadMs` | int | Time in the router, excluding upstream and awaited body reads; parser work remains included — the per-record twin of `router_overhead_seconds`. An HTTP attempt's upstream span opens at its fetch, so since 2.77.0 decrypt, header build and the body copy are counted and the overload pause is not (a step on deploy with no change in real latency); an Agent-SDK attempt's opens at dispatch. Fast-mode preparation (about 10 ms/MB) is therefore **not** in it, and neither is observing a relayed body |
| `bodyBytes` | int? | Request body size in bytes, already known from the tracked read. **Metrics only** (no column, like `attemptTtfbMs`): it feeds `router_overhead_by_size_seconds` from the drain. A bounded count, never body content, a session id or a credential. NULL when the size was not measured |
| `httpStatus` / `responseStatus` | int? / int? | Independent upstream HTTP response and caller response facts. Null means unavailable; legacy responseStatus remains unknown, never inferred from outcome or upstream status |
| `outcome` | enum | `success` \| `client_error` \| `translation_failed` \| `request_too_large` \| `key_revoked` \| `scope_violation` \| `key_rate_limited` \| `no_healthy_account` \| `quota_exhausted` \| `credits_exhausted` \| `upstream_error` \| `upstream_timeout` \| `upstream_auth_failed` \| `credential_decrypt_failed` \| `router_error`. Grouped by *whose problem it is* (`packages/core/src/domain/usage.ts`). Three that share a status but never fold together: `quota_exhausted` (a window a clock refills), `credits_exhausted` (a balance a human refills), and `key_rate_limited` (one key spent its own ceiling — not the operator's capacity) |
| `httpStatus` / `errorClass` | int? / string? | **Upstream** status when it answered — never the status the client was sent. `NULL` means no upstream answered this attempt: the connection failed, or the router refused before dialing (a pool-wide cooldown's `429`, an empty scope's `403`); the client-facing status of those is fixed by `errorClass`/`outcome`. A closed signal or a router-authored class name (`client_cancelled`, `TranslationError`, …) — never a message, never a body. The protocol default for an in-stream error is `upstream_protocol_error`; a driver hook that answered (Codex's `codex:stream-error:<code>`, MiniMax's `minimax:base_resp-<code>`) carries its own `signal` into the column instead. An upstream that refused the model by its name records `model_unsupported`, which is how a [learned model](03-providers.md#a-model-newer-than-this-image) leaves the listing; before that such a row had none. A wall read out of a `2xx` before commit (05 § *A wall inside a 2xx*) records the upstream's `2xx` with `errorClass` `success_wall`, while the client hears the `429`/`402`/`503` it was owed; through 2.57.1 the row carried the owed status, so such walls were indistinguishable from an upstream `4xx` |
| `createdAt` | timestamp | Application attempt start time |
| `ingestedAt` | timestamp, nullable | Database ingestion time; historical rows remain null |

Logical settlements are separate immutable `usage_request_terminals` facts, keyed by the router's
`correlationId`. They preserve the winning attempt's event, account, pool, provider and model rather
than assigning an earlier actionable verdict to the last failed candidate. They carry request ingress
and settlement timestamps, upstream and caller statuses, outcome, error class and attribution kind;
they carry no token or cost counters. A stream settles once at EOF, error, cancellation or shutdown.
An unstarted request has no winning account. Neither has one that a shutdown or a leaving client
ended between two attempts: the failed attempts keep a null `responseStatus`, and only the terminal
says `router_shutdown` or `client_cancelled`. Neither has one that ends on the router's own refusal
for want of a recovery permit after an attempt failed: the refusal then has its own row, with no
account, `QuotaExhaustedError` and the caller's `429`, and the failed attempts keep a null
`responseStatus`. Attempt days use application attempt start; request days
use application settlement. Database ingestion timestamps are bookkeeping, never substitutes for
event time. Historical UUID dimensions survive deletion of their named subjects.

A recognized provider-specific request refusal records the driver's fixed signal as the attempt's
error class (for example, `groq:unsupported-field`). When the router relays that refusal to the
caller, the request terminal carries the same class. A generic upstream `400` with no recognized
refusal keeps a null error class; malformed JSON rejected by the router has `InvalidRequestError`
and no upstream status or winning attempt.

Attempts and terminals share one bounded background queue and are written in one transaction, which
also adds them to their day's counters. A row that arrives late counts on the day it happened, and a
row that arrives twice counts once: [Usage is counted once](#usage-is-counted-once).

**Written off the request path, always.** Records are handed to an in-memory queue and flushed to
Postgres in batches by a background writer. A request never waits on an insert, never opens a
transaction, and never fails because the database is slow. **A slow or unavailable database degrades
reporting, never traffic** — the queue is bounded, and on overflow it drops the oldest records and
increments a counter rather than applying backpressure to live requests (`router_usage_queue_depth`
and `router_usage_records_dropped_total`, plus a throttled log line — a drop is never silent).
The throttle (`USAGE_LOG_REPORT_INTERVAL_MS`) emits one line per window carrying the count since
the last one, and a burst that stops mid-window gets a **trailing report** for its tail — 500
sheds are never remembered as `dropped: 1`.
Shedding is also *cheap*: an enqueue costs the same whether the queue is empty or full and shedding,
because the queue advances a head rather than moving its contents. A queue that copied itself to
make room would charge every request during an outage for the whole ceiling — backpressure by
another name. No prompt content, no completion content, and no credential material is ever stored on
a record.

**A refused batch is kept while the database is down, and every fate is exported.** The writer
classifies each refusal (`services/usage/fromEnv.ts` `isTransientDatabaseError`, walking the cause
chain): a connection code (`ECONNREFUSED`, `ENOTFOUND`, `CONNECTION_CLOSED`, …) or SQLSTATE class
`08`, `57P`, `53`, `40001`, `40P01` says the *database* is unavailable — a restart, a failover, a
saturated pool. Through 2.55.0 a batch got one retry and was then discarded, so a Postgres restart
that outlasted two flushes deleted records while the queue sat nearly empty (prod, 2026-10-31:
3 × "usage batch write failed twice — records lost"). Now:

- **Transient.** The batch is retried on every flush with no attempt cap, and each refused flush
  also moves one batch from the live queue into a retry buffer held *beside* the queue, oldest
  first. An outage therefore holds up to `USAGE_QUEUE_MAX + USAGE_RETRY_BUFFER_MAX` records. At the
  buffer's ceiling the **oldest** held records are dropped, counted under
  `disposition="discarded"`, and logged at `error` ("usage retry buffer full during a database
  outage — oldest records dropped"), throttled.
- **Not transient, or unclassified** — a row the writer rejects (`UsageHistoryExpired`), a statement
  past the bind ceiling. One retry on the next flush (it may still have been a blip), then the batch is
  bisected down to single rows and only the rows that still fail are discarded, so one poison row costs one record rather than its batch. A bisect that
  meets a transient refusal puts what it has not settled back in the buffer.

Each refused write lands on `router_usage_write_failures_total` under `disposition="retried"`, and
each record lost under `disposition="discarded"`, because "the database blinked" and "rows no longer
exist" are different incidents and alert differently. A refusal is logged at `warn` and a loss at
`error`, throttled. The pass stops at the first refusal rather than burning the rest of the queue
against the same database, and a retried record is **not** re-counted into the attempt series: it is
observed once, when it leaves the queue, so a blip never shows up on a dashboard as upstream calls
the router never made.

**Shutdown loss is counted too.** `stop()` drains what it can — including one fresh pass for
records that arrived after an in-flight flush's final drain, the coalescing race — and whatever a
refusing writer strands is reported once, at `error`, with the count. Invisible loss is the one
thing the recorder promises not to do, and dying with the process is not an exemption.

An authenticated key rate-limit refusal is an unstarted request: it retains key and correlation
identity, a NULL model before body parsing, and its caller status. It also contributes one terminal
request fact; it never invents an upstream account or a token charge.

> **Total prompt size is `tokensIn` + `cacheWriteTokens` + `cacheReadTokens`.** Every total,
> chart, and cost line here uses the sum. Reporting `tokensIn` alone counts only the uncached
> remainder and under-reports cached traffic badly — the better the caching, the worse the error,
> which is backwards from what an operator expects ([06-protocol-translation.md](06-protocol-translation.md)).

## Cost estimation

A response the router writes (translated, or folded from a forced stream) also states the attempt's
cost as `usage.cost`, `cost_source` and `cost_basis`; a byte relay cannot, so it states none. See
[06-protocol-translation.md](06-protocol-translation.md).

What the three fields mean to a client that books them (wire shape:
[06](06-protocol-translation.md#per-call-cost-on-the-wire); one pricing path with the `UsageRecord`):

| Field | Meaning |
|---|---|
| `usage.cost` | Dollars for the attempt that served the answer, the row's own `cost_estimate`. A rate prices it when one is known — the operator's override first, then the shipped table, on the upstream (post-alias) model; with no rate, the figure the upstream itself reported billing ([below](#a-cost-the-upstream-reports)). When the basis is `unknown` all three fields are **absent** (`dataplane/relay-cost.ts`) — never `0` for "nobody knows". A rate-priced attempt with zero counts states none; a reported `0` is stated |
| `cost_source` | `estimated` — computed from token counts and a rate (override or shipped). `reported` — the upstream's own statement of what it billed (OpenRouter's `usage.cost`), used only when no rate is known, so an override always shows as `estimated` |
| `cost_basis` | `metered` — a pay-per-token account; the figure estimates real spend at the book's rate. `notional` — a **subscription** account; the figure is an *attribution* at the vendor's API list price, **not spend**: the subscription's flat fee is the spend. A consumer billing its own customers must not book a `notional` figure as a measured upstream charge |

Which provider served the answer is `x-router-provider`, not the presence of a cost: a client that
infers "the router priced it, so a metered upstream served it" misreads every `notional` answer.

The rules below are the contract. The **numbers** live in the code, not in this document: a
document that restates a price is wrong the day the vendor moves it, and a wrong price in a spec
reads as a promise. Every rule names the module that owns it.

| Rule | Where it lives |
|---|---|
| Shipped set | The shipped table is the **twelve wired vendor tables** under `services/cost/tables/`, assembled by `services/cost/prices.ts` and keyed by `provider + model`. A table file no provider maps to is not shipped: an unreachable table is a second answer nobody reads. Four numbers per model, per million tokens — input, output, cache read, cache write |
| A verification date is a read | `verifiedAt` is the date the vendor's published page was actually read. A source that could not be re-read keeps `verifiedAt: null` and its inherited `snapshotAsOf`: inherited evidence is not new verification, and a date recorded for a page nobody opened is a fabrication. Every shipped row carries a `sourceId`, and every shipped table has one `PRICE_SOURCES` entry naming its vendor page, its currency, its snapshot date and its verification date |
| The as-of date is the oldest source | `PRICE_TABLE_AS_OF` is derived from the oldest source snapshot, so it stays conservative when some sources are newer than others. It is not a claim that every vendor was reverified |
| A row exists only for a published model id | The router prices by the model id the vendor publishes. A vendor-priced offering with **no published model id** has no row and prices as unknown; it is recorded in `PRICED_OFFERINGS_WITHOUT_PUBLISHED_ID` (`services/cost/offerings.ts`), which names the offering, the published price and the reason no model id exists. An operator override is the way to price it |
| A variant is priced by the vendor's own figure | A fast-mode or otherwise variant offering is priced by the row the vendor published **for that model id**, never by multiplying a base model's rate by a factor the router chose. A derived factor is an invented price. A variant the vendor publishes under **no model id of its own** — a mode rather than a model — has no row at all: its published figure is recorded in `PRICED_OFFERINGS_WITHOUT_PUBLISHED_ID` and a request naming it prices as unknown |
| Every retained row is pinned | Each shipped row's expected card is written out in an independent test file, so a changed rate fails the suite rather than a report |
| Which model | The **upstream** model, after the Account's alias map — that is the name the upstream billed. A dated snapshot prices as its family, which is how the provider prices the pin; a snapshot the vendor prices apart from its family is named in full in its table, and the exact name is tried first (`services/cost/rates.ts`, `modelLookupKeys`) |
| Long-context tiers | A tiered model carries a second card that **replaces** the standard card for the *whole request*, not just tokens beyond the threshold. Total prompt is `tokensIn + cacheReadTokens + cacheWriteTokens`, including cache reads and writes. Each vendor table names its own threshold; the selection is the router's implementation convention, not a verbatim vendor-page rule. An **override is deliberately flat**: one written for a tiered model replaces both tiers, which is the operator saying "this is the rate, whatever the prompt". The console takes a rate only as a decimal number with a point: `1,25` and `0x10` are refused beside the table, never read as another number |
| Override | Operator rates are scoped to an Account or apply to a provider globally. Account exact/family overrides precede provider exact/family overrides, then eligible shipped rates. Account-scoped rows cascade on deletion and never become global. The warm book refresh after a successful settings edit includes a post-commit snapshot before returning. Settings shows unpriced configured upstream models and unknown model catalogs, except for a provider that reports its own cost per response ([below](#a-cost-the-upstream-reports)), which needs no rate (`services/cost/coverage.ts`) |
| Unknown model | `costEstimate` is null and `costBasis` is `unknown` — never silently zero, never guessed. A family released after the image was built, or an older snapshot the vendor no longer lists, prices as unknown rather than as the nearest thing to it |
| Priced, no tokens | `0` with a real basis. Zero tokens against a known rate is a measurement, not an admission |
| Cache rates | A model whose vendor publishes no cached-input price bills cached tokens at the **full input rate** — a discount nobody published is not assumed. A missing cache-*write* price is zero, because every vendor here except Anthropic bills the write as ordinary input on the call that created it, and charging again would double-count it. Anthropic's are derived from the published multiples its pricing page states (read 0.1x, or the footnoted lower multiple; write 1.25x for the 5-minute TTL, 2x for the 1-hour TTL), rather than restated per row. The usage object states the TTL split (`usage.cache_creation.ephemeral_1h_input_tokens`), so a 1-hour write is priced at 2x at estimate time; the split is not persisted — the row keeps one `cacheWriteTokens` counter and its `cost_estimate` already carries the split. A write with no stated split, and any operator override (which has no 1-hour field), prices at the 5-minute rate, so writes read low, never high |
| Estimated where computed | On the attempt, when the attempt ran. The price table and the alias map both change; a report needs what it cost then, not what the same tokens would cost today |

Claude prices added 2026-11-24: Fable 5.2 is $8/$40 per MTok with $0.20 cache reads;
Haiku 5.5 is $0.10/$0.50 through 100,000 total prompt tokens and $0.50/$2.50 above that
threshold. The higher card prices the entire request, including cache tokens and output.
Both include the published 5m/1h cache-write rates and apply to subscription notional cost too.

Price provenance: the Anthropic and OpenAI rows for `claude-fable-5-2`, `claude-haiku-5-5`,
`claude-sonnet-5-5`, `gpt-6.2-sol` and
`gpt-6.1-terra` were read 2026-11-24; the rest of both tables keep 2026-11-03. Sonnet 5.5 cache
reads are the published 0.05x ($0.10 / MTok), not the standard 0.1x. The OpenAI, Gemini and xAI
pages were read again 2026-12-22, against every row they still list. That moved GPT-5.6 Sol to
$5 / $30 (its $4 / $20 promotion ended November 30, 2026) and gave `gpt-5.4-pro` and `gpt-5.5-pro`
their long-context card, $60 / $270. Gemini 3.6 Flash and 3.8 Flash double on 2027-01-01, so both
rows are due a change that day.

The shipped set is the twelve wired vendor tables answering for fourteen providers:
`anthropic-api` and `anthropic-oauth` share the Anthropic table, `openai-api` and `openai-oauth`
share the OpenAI one, and `gemini`, `zai`, `kimi`, `minimax`, `groq`, `deepseek`, `xai`, `mistral`,
`together` and `cerebras` each have their own. **Some providers ship no price on purpose** —
[below](#the-providers-that-ship-no-price).

Kimi coding identities are reference-only: they carry a verified API-equivalent reference for
subscription attribution and do not establish metered USD Extra Usage charges, so a metered coding
identity and a cache write without a known TTL stay unpriced unless the operator supplies an
override. The identities, their reference rates and the identity page they are read against live in
`services/cost/tables/kimi-coding.ts`. A model a vendor's price list does not carry prices as unknown until
an operator overrides it — the table says so by its absence, and the shipped rows are the only
place a price is stated. Pricing never changes the client model or the model sent upstream.

The GPT-6 family carries one standard and one long-context card per model in
`services/cost/tables/openai.ts`, shared by `openai-api` and `openai-oauth`, with the threshold
that selects the long card stated in that file. The table records where its numbers came from, and
a source whose page was not re-read keeps `verifiedAt: null` with its inherited snapshot date
rather than a verification nobody made. A model no published price was found for stays unpriced
rather than approximated from a sibling model.

### The providers that ship no price

Absent from the table and staying absent, because for each of them a shipped number would be a
fiction rather than a stale fact. Their attempts report `costBasis: "unknown"` unless the upstream
reports its own figure ([below](#a-cost-the-upstream-reports)), and the operator's own override is
the way to price them.

| Provider | Why no shipped rate |
|---|---|
| `openrouter` | The price is whichever upstream it routed to, decided per request. One table would price every route as one. The lookup already runs on the upstream model after the alias map, so a vendor-prefixed name (`openai/gpt-6-luna`) is not borrowed from another provider's table either: that would book OpenRouter's fee-bearing price as the vendor's list price. Its attempts are priced from the cost OpenRouter itself reports instead ([below](#a-cost-the-upstream-reports)); one with no readable figure stays `unknown` |
| `kilo`, `nvidia` | Their free models cost nothing and neither publishes a card for them; a funded Kilo key is billed per route. An operator who wants a hard zero in the reports sets a price override |
| `ollama` | The operator's own hardware. There is no per-token price to state, and `0` would claim electricity is free rather than that nobody billed for tokens |
| `openai-compatible` / `anthropic-compatible` | The operator's own contract with whatever sits behind the base URL they supplied. Only they know the rate — which is what overrides are for |

### A cost the upstream reports

An upstream that bills each request at a price no table can know states what it billed, and that
figure is the attempt's cost. Today that is `openrouter` alone: every completion's `usage` carries
`cost`, USD credits, on a JSON body and on the final chunk of a stream.

| Rule | Where it lives |
|---|---|
| Who reports | A driver declares `responseObservation.reportedCost`, a pure reader of one `usage` object (`providers/drivers/openrouter-cost.ts`). No declaration, no reading: a `cost` some other upstream writes is ignored |
| Read where tokens are read | The response observer already parses each usage-bearing frame (and salvages an over-cap JSON body's `usage`) to count tokens; the figure is read off that same object (`services/usage/response-observer.ts`). No frame is parsed for it, no byte of a passthrough body changes, nothing is buffered |
| What counts | A finite, non-negative number; anything else is ignored and the attempt stays `unknown`. On BYOK (`is_byok: true`) `cost` is OpenRouter's fee alone, so the figure is the fee plus `cost_details.upstream_inference_cost`; a BYOK statement without a readable share is `unknown`, never the fee passed off as the bill. A reported `0` (a `:free` route) is a measured zero |
| Precedence | A rate, when one is known, prices the attempt; the reported figure prices it otherwise (`services/cost/estimate.ts`). A provider that reports ships no table, so a rate there is the **operator's override**, and the operator's explicit word wins. An override written as the old workaround for OpenRouter keeps pricing until it is deleted |
| Basis | The Account's, as for every priced attempt: `metered` on a pay-per-token account, which is what OpenRouter's balance is. The figure is what was billed, so it is spend, not an estimate |
| On the wire | A response the router writes states it with `cost_source: "reported"` ([06](06-protocol-translation.md#per-call-cost-on-the-wire)); a same-dialect relay is OpenRouter's own bytes and already carries it |
| Coverage | Settings' unpriced list omits a reporting provider's models and catalog (`providerReportsCost`): without a rate they are still priced. An override written for one still wins over the reported figure |
| Not persisted apart | The row keeps `cost_estimate` and `cost_basis`; no column says the figure was reported rather than estimated. While an override exists, an `openrouter` row priced after it took effect is override-estimated and any other is reported. Once the override is deleted, stored rows **cannot** be told apart: an override-estimated row and a reported one read the same, and nothing records which source priced which row. Only the wire's `cost_source` said so, at the time |

Prod, 2026-11-19..26: 144k attempts on one OpenRouter account — 784M input, 153M output, 7.99B
cache-read tokens, Nemotron 3 Ultra among them — recorded `unknown`, so their spend was invisible.

### Metered, notional, unknown

Three bases, and the third is a feature.

| Basis | When | Reported as |
|---|---|---|
| `metered` | A priced model on a pay-per-token account | Real spend |
| `notional` | A priced model on a **subscription** account. A flat fee has no per-request charge, so the figure is an attribution — "what these tokens would have cost on that vendor's API" | A separate total, **never summed with metered** |
| `unknown` | No rate for that provider + model and no figure the upstream reported, or no provider at all, or a completion whose upstream never stated usage the router could read | NULL, never zero |

An attempt on a **`free`** account books `0.000000` under `metered`: a measured zero, not a missing
price, so nothing ranking or totalling spend drops it as unpriced. Neither a shipped rate nor an
upstream's reported figure overrides the operator's word that the account costs nothing.

**Usage nobody stated is unknown, not free.** Zero token columns mean one of two things: a measured
zero, or no measurement at all. Only the first is a free completion. A successful completion whose
response observation read **no usage sample** (`usage/usage-unread.ts`) records its token columns as
NULL, because nothing was measured, and prices as `unknown`. Its `errorClass` names why, from a
closed set:

- `usage_unreported`: the stream was readable and stated no usage. It ended without its final event,
  or the final event carried no `usage`.
- `usage_invalid`: a usage block arrived that the reader could not trust.
- `usage_unobservable`: the observer lost evidence and read no sample.

The outcome stays `success`, because the client was served. A warn line, `upstream usage unread`,
records the terminal the stream reached and the upstream's event names by count (never a payload).
A stream that ended without its terminal also logs `upstream response incomplete`: warn with
`no-terminal-event`, info with the upstream's named reason; its `eventTypes` carries event and
`item.<type>` counts. `reason` is the mapped value (`max_output_tokens`, `content_filter`, else
`unknown`); `upstreamReason` is the upstream's own `incomplete_details.reason` only when it is a
known code: `max_output_tokens` and `content_filter` (the two OpenAI's Responses API documents) or
`max_messages` (the ChatGPT Codex backend's own, `translate/shared/stop-reason.ts`). An allowlist,
because even an identifier-shaped word can be private text. Any other string is `<unrecognized>`
with `upstreamReasonLength`, its length, so a window still shows that a new reason arrived;
`<absent>` / `<null>` / `<non-string>` name a reason that is not a string. Prod v2.83.1 logged six Codex incompletes as `unknown` with nothing more to read.
That line is how the cause is read off a live row. A response that did state a sample keeps its counts
and price unchanged.

A last SSE frame the upstream closed without its blank line is still a frame, and the observer reads
it (through 2.76.1 it discarded one: the client got its completion and the row said
`usage_unobservable`). The observer and the translator do **not** read frames the same way: the
observer needs each frame to be whole JSON (or, over the cap, one closed object the salvage scanner
can read), while the translator's parser takes a `response.completed` it cannot parse as a
completion by its event name alone (`translate/sse/parse.ts`). So a client can be handed a clean
completion whose usage the observer could not read. Evidence is lost only when a frame is not whole,
and the `upstream usage unread` line names why in `lostTo`: `trailing` a stream cut inside its last
frame, small or over the observation cap, `json` a frame that is not JSON, `decode` bytes that are
not UTF-8, `salvage` an over-cap frame that ended (its blank line arrived) and the salvage scanner
could not read, `content-type` a body that is neither SSE nor JSON. Where the line carries `eventTypes`, a
lost frame also counts there as `lost.<event>` (`lost` when it named no event), so the tally says
which frame was lost.

For an over-cap frame, `salvage` and `trailing` are the salvage scanner's outcome at two framing
boundaries, not a verdict on the frame: `salvage` means the scanner gave up on a frame that got its
blank line, `trailing` one the body ended inside. Neither alone proves malformed JSON or a cut. A
whole, valid object whose kept `usage` counters alone outgrow the scanner's retained-byte budget is
lost too (a bulky breakdown member is dropped first, below).
So when the first loss was an over-cap frame, the line also carries `salvageLoss`, the scanner's
reason, and `frameBytes`, the length of the frame's `data` it was handed — never a byte of the
frame, which may carry the user's prompt. `salvageLoss` is one of `empty`, `not-object`,
`unclosed` (ended inside the object), `in-string` (ended inside a string), `trailing-bytes` (more
than whitespace after the closing brace, including a second `data:` object), `mismatched-close` (as
`trailing-bytes`, but the root object was closed by `]`), `over-budget`
(kept slots outgrew the retained-byte bound, on any frame, valid or not) or `slot-unparseable`
(closed, but a kept slot was not JSON) (`usage/response-salvage-loss.ts`).

Two shapes seen in prod. One Codex account showed about 4% of passthrough rows as
`usage_unobservable` with a tally that stopped at `response.output_item.added`: the body ended
inside the over-cap `response.completed`, now `trailing`. Prod v2.83.1 logged translated
`/v1/chat/completions` streams `lostTo: salvage`, `terminal: none`, `lost.response.completed: 1` on
whole streams (122 on 2026-11-30; 1,498 of one account's 15,611 successes in the 24 h to
2026-12-02, 7.4% over 7 days): the frame got its blank line and the scanner still refused it,
while the translator finished each answer as a clean completion.

**A usage member is a counter; a bulky one is dropped, not the frame** (`usage/response-salvage-usage.ts`).
Inside a captured `usage`, `response.usage` or `message.usage`, a member whose canonical bytes pass
`USAGE_MEMBER_MAX_BYTES` (4 KB) is left out of the capture, and the remaining members are kept as
stated. Prod v2.87.1 (2026-12-08): 759 Codex successes in 24 h on one account logged
`salvageLoss: over-budget` on 120–365 KB frames, because the Codex backend now states
`response.usage.attribution.items`, a per-input-item token breakdown that grows with the
conversation, and that member alone outgrew the 64 KB budget. Every counter a reader prices is far
below the ceiling; a member above it reads as absent, never as zero. A usage the filter cannot
state truthfully is lost, never fixed up: an empty member position (`{,`, `,,`, `,}`) or a dropped
last copy of a key a kept member already used (`JSON.parse` keeps the last copy) leaves the slot
unparseable (`slot-unparseable`).

**A refused frame's usage is still read when its `usage` member closed** (`rebuildUsage`,
`usage/response-salvage-slots.ts`). The scanner keeps each slot only once its value closes, so a
`usage`, `response.usage` or `message.usage` it captured is exactly what the upstream stated, less
any breakdown member over the ceiling below,
whatever malformation comes after it. Those counts are recorded and priced; nothing else in the
frame is trusted (no terminal is read from it, so the frame stays lost), and the loss is still
logged, as `upstream frame unread, usage recovered` at `warn` with the same `lostTo`,
`salvageLoss`, `frameBytes` and tally, because that line is the only evidence of what the upstream
malformed. A frame cut before its usage closed, or a usage no reader can trust, stays unknown usage
as above. Which malformation Codex sends was not measured in 2.83.1 (no `salvageLoss` there); the
line names it from the release that carries this.

These rows used to be priced `0.000000`. Prod, 2026-11-10/11: 1,644
ChatGPT/Codex attempts translated from `/v1/chat/completions` read as free completions.

**The basis comes from the Account, not from the provider.** `accounts.billing` is `metered`,
`subscription` or `free` ([02-domain-model.md](02-domain-model.md#account)), because the same provider sells
both: z.ai, Kimi and MiniMax each sell a flat-fee coding plan behind the same endpoint and the same
key shape as their metered API, and nothing on the wire tells them apart. Only the operator can say
which they bought. The two providers sold *only* as a subscription (`anthropic-oauth`,
`openai-oauth`) declare it on their driver and their accounts are fixed there — there is no
per-token price to meter, so the API refuses a `metered` write with `billing_fixed`. Everything else
defaults to `metered`.

A subscription account's tokens are valued against that vendor's public API table — the Anthropic
table for Claude subs, the OpenAI one for ChatGPT/Codex. Metered and notional spend are shown as
**separate totals**, never summed; notional figures are marked with a one-line explanation, and
"most expensive key" rankings default to metered.

**Unknown is counted, never shown as $0.** An attempt whose basis is `unknown` adds nothing to
either cost column, so the usage summary carries a separate measure for it instead:
`unpriced.attempts` on totals and on every breakdown row, counted in the day counters
(`usage_attempt_daily_v2.unpriced_attempts`) as **1 per unknown-basis attempt that used tokens**
(`tokensIn + tokensOut > 0`) — a token-less failure never reached pricing and must not read as
unpriced traffic. This is deliberately narrower than the `router_cost_basis_total` counter, which
counts every unknown attempt that reached an account, failures included, because it answers coverage ("how much of this
deployment's traffic can the price table see") while the day counters answer spend ("how much traffic
reads as free because nobody priced it"). Measurement starts on `usage_history_state.unpriced_since`
— the day after the measure's migration ran, the first fully measured day. Days before it were
written without the measure and are never back-filled: `attempts` is `null`, not `0`, for a window
that lies wholly before `since`, and a breakdown group with only pre-`since` traffic reads `0`
inside a window that reaches past it.

**Rollback note.** Rolling back past 2.30.0 and upgrading again requires moving
`usage_history_state.unpriced_since` forward past the last day the old image wrote: days it wrote
carry no or partial measure (rows it inserts read 0; rows the new image created stop counting) and
would otherwise read as measured instead of not measured. The same applies to an upgrade where an old
replica keeps writing past the UTC midnight after the migration: move `since` past its last day.

## Usage reporting

**Usage is a headline feature, not a footnote.** The operator's recurring question is *"who burned
what"*, and the UI must answer it without anyone writing a query.

### Dimensions and windows

Every dimension supports the same windows, and every window supports the same measures.

| Slice by | Typical question |
|---|---|
| **Key** | Which agent is spending the most? Which key is erroring? |
| **Account** | Which subscription is carrying the load? Which one is rate-limited? |
| **Pool** | Is the policy spreading traffic the way I configured it? |
| **Model** | What are we actually calling? |
| Session | What did one conversation cost end to end? |

Windows: **lifetime** (all available history within configured historical retention), **today**
(current UTC day), **7d** and **30d** trailing, and a **custom** `from`/`to` range. Adaptive chart
buckets cover the entire effective range within `USAGE_CHART_MAX_POINTS`; they do not discard
modern activity after the first 400 historical days.

Measures, identical in every dimension × window cell:

| Measure | Note |
|---|---|
| Requests | Client-facing requests, and upstream attempts as a separate number — never one figure |
| Input / output tokens | Input is the **three-field sum** above |
| Cache read / cache creation tokens | Broken out, because they are what explains a small `inputTokens` |
| Estimated cost | Metered and notional as **separate** totals (below) |
| Error rate | Share of retained attempts with non-success outcomes, with their own denominator and outcome split ([below](#the-failure-split)); historical attempt errors remain a separate count |
| p50 / p95 latency | Router-observed, and `router_overhead_seconds` beside it so a slow upstream is not read as a slow router |

### Filters

`GET /api/admin/usage` narrows every number on the screen (totals, series, breakdowns, latency, the
[failure split](#the-failure-split)) to the traffic that matches. Six filters, each optional:

| Param | Matches |
|---|---|
| `owner` | keys whose stored `owner` slug equals the value, **exact** (no case folding, trimming or wildcard) |
| `tool` | keys whose stored `tool` slug equals the value, exact |
| `keyId` | that key id |
| `accountId` | that account id |
| `poolId` | that pool id |
| `model` | the recorded client-facing model name, exact |

**Encoding.** Repeated params (`?owner=alice&owner=bob&tool=editor`), read with `c.req.queries()`.
Never comma-split: a model name may contain a comma. Values within one dimension are **OR**, and
dimensions are **AND**. `keyId`, `poolId` and `accountId` must be uuids and a malformed one is a
`400` at the boundary, not a database error; an empty value (`?owner=`) is a `400`; a list is
capped at 500 values; a NUL character in a value is a `400`; ids are lowercased before matching.
**Any query key outside `window`, `from`, `to` and the six filters is a `400` naming it**: a
misspelled filter (`?apiKeyId=`, `?owners=`) would otherwise be dropped and answer with the
unfiltered totals. `window`, `from` and `to` stay single-valued, and a repeated one keeps the
first value, as before. The [CSV export](#csv-export) and the breakdown issue inherit this encoding.

**Resolution.** `owner` and `tool` are resolved by a pure function to a key-id set from the label
map (live keys plus tombstones, so a purged key still counts). Owner, tool and `keyId` combine as
an intersection, so adding a filter can only narrow. "No filter" and "a filter that matched
nothing" are different: an owner or tool that resolves to no key yields **zeros** (a valid empty
response with the usual axis), never the unfiltered totals. The zero is produced by the same SQL
(`= any('{}')` is false), so `unpriced.attempts` keeps its meaning (`null` before measurement, `0`
after) instead of a hand-built object. The label map now feeds a filter, not just display names, and it is
read outside the facts' snapshot, so it is not snapshot-consistent with them: a key relabelled
during a request may be resolved against its newer label. The loader reads live keys first and
tombstones second, so a key deleted between the two reads is always in at least one of the two reads (the delete writes
its tombstone in the same transaction that removes the row) and cannot silently drop out of a
filtered total.

**Where it applies.** The predicate sits inside every source that feeds a number: both day-counter
tables and both raw tables, so totals, breakdowns and both series agree. The raw latency, outcome and breakdown panes take the same predicate, but only
inside the window's `created_at` range (the raw key and account indexes were dropped in migration
`0015`); filtering the totals and the outcomes together keeps `incomplete` and the failure
denominators right. Id lists are bound as one array parameter (`= any($n::uuid[])`), so there is no
id-count ceiling. Metered and notional are still never summed, and `unpriced` is filtered like
every other measure.

**What it does not do.**

- `coverage` is **unfiltered**: `legacy` answers "does this window hold days counted before 2.16", for
  every key, and a superset can only over-report it, the safe direction.
- `GET /api/admin/usage/recent` ignores the filters.
- A `poolId` filter cannot select the pool-less rows that `byPool` shows with note "none": a NULL
  pool never matches an id list.

### Owner and tool breakdowns

`byOwner` and `byTool` sit beside `byKey` in the usage summary. They are folded **in SQL, before
the row cap**, from the key-to-label map the service already loaded (live keys plus tombstones),
passed to every query as one `unnest(uuid[], text[], text[], text[])` relation (a single bind per
array, never a VALUES list). The history rows, the raw latency rows and the per-row series use the
same bucket expression, so their group keys match. Owner and tool attribution follows each key's
**current** label: relabelling a key moves its whole history between rows.

- `byOwner` ids are `<ownerKind>/<owner>`, label the owner slug, with an `ownerKind` field. A
  person and a service sharing a slug are two rows. An owner with no kind uses the id segment
  `unknown` and `ownerKind: null`.
- `byTool` ids are the tool slug.
- Three non-owner buckets appear as their own rows, each with its own totals, latency and series:
  `{ id: null, label: null, note: "unassigned" }` (the key exists but names no owner or tool),
  `"deleted"` (a key id with neither a live row nor a tombstone) and `"none"` (no key on the
  attempt). They are told apart by SQL sentinels outside the slug grammar until the wire step. A
  real owner or tool literally named `unassigned` is a separate, ordinary row.
- `byKey` rows carry a boolean `retired`: true only for a key that survives solely as a tombstone.
  It is false for live keys and for the `deleted` and `none` rows; `note` keeps its meaning.
- `coverage.breakdown.truncated` lists every dimension the row cap cut: `owner`, `tool`, `model`,
  `apiKeyId`, `accountId`, `poolId`. `/recent` is unchanged.

### Summary read budget (#250)

`SERVER_IDLE_TIMEOUT_SECONDS` (default 60) closes the client socket but cancels nothing in
Postgres. What bounds the database side is the pool's `statement_timeout` (`DB_STATEMENT_TIMEOUT_MS`,
60 s by default, every statement on every pooled session) and `idle_in_transaction_session_timeout`
(`DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, 60 s), plus a narrower per-statement bound set `local` to the
summary's snapshot transaction: 5 s inside the idle clock (`config/usage-snapshot.ts`), and never wider
than the pool's own. The summary is expected to complete well inside them, and
`bin/bench-usage` is the tripwire that proves it still does.

**Measured (historical: the receipts it names were removed after 2.103).** At the #250 fixture scale — a
30-day window over two v2 daily rollup tables of
~180k rows each plus receipts (~400k windowed facts) and ~200k raw records — the pre-fix summary
fanned out to 24 statements inside one repeatable-read snapshot and took 351.8 s wall on the
cold seeded fixture (~176 s summed EXPLAIN execution; 149.7 s warm, on the bench harness) on a
loaded host (load ~7), against the 60 s idle bound. The single
dominant statement was the per-key series narrowed to the 101 selected key ids: its id filter was
a 101-term `::text is not distinct from` OR-chain, so every row of the window scan paid up to 101
uuid→text casts and text comparisons — 59.5 s execution, 156,600 rows removed by that filter,
the group sort spilled to disk. The owner/tool reads joined every fact row (~400k) to the
unnested label relation and re-ran the bucket CASE per row before aggregating, and spilled too.

**Fix — mechanism, not symptom.**

- Breakdown→series id lists bind as ONE typed array probe (`= any($n::uuid[])`, `text[]` for the
  model column and the owner/tool buckets, an explicit `is null` term for the null group)
  instead of a per-id OR-chain. The probe rides where the chain did — the outer `select` over
  the `facts` / `folded` / `labelled` CTE for history reads, the grouped select's `where` for
  the raw current-period read, not inside each facts-union arm: the key series' facts step fell
  from 59.2 s to 9.7 s under the same host load, the statement from 59.5 s to 12.0 s.
- Owner and tool fold the facts to one row per key (per time bucket for the series) **before**
  the label join, so the join and the bucket CASE run at grouped cardinality (~775 rows) instead
  of per fact row (~400k), and those reads no longer spill. Sums of sums are exact
  (`sum(bigint)` is numeric), so the wire rows are unchanged.

**Coalescing (plan 101, 07.7 / 10.11).** Identical summaries — the same window query and filter —
share one read: a second caller while the first is in flight awaits the same promise, so two
operators or one double refresh issue one set of statements on one snapshot connection, not two
(`services/usage-read/summary-cache.ts`). A settled answer can additionally be reused for
`summaryCacheMs` (the env reader's `usageRead` block; 0 = coalesce in-flight only); a failed read
is never kept. Labelling the breakdowns groups each dimension's series points once, so 100 rows x
400 buckets label in ~2.5 ms per dimension rather than ~96 ms on the loop that relays streams.

Those are historical measurements, not a shared-runner timing guarantee. The regression in
`summary-view.test.ts` evaluates grouped labelling once, counting reads of the fixture's point
fields against a linear budget. It checks all 100 labelled rows and their 400 bucket values; a
test-local per-row-rescanning negative control returns the same answer but exceeds the same budget.
Elapsed time on a shared runner is not a deterministic complexity oracle.

The two historical CI reds had distinct fingerprints:

- Job `160575843623` (run `51936091154`, attempt 1) failed the usage-label 20 ms assertion at
  53.078 ms; its passing attempt, job `160576920181`, reported 12,698 pass and zero fail.
  PR #806, merged at 2026-12-26 10:53:06Z, changed only this test to take the best of ten times.
  That reduced exposure to stalls without removing scheduling dependence; the counted guard
  replaces it without retries or a relaxed timing threshold.
- Job `159982712578` (run `51750705161`, attempt 1) failed the final metadata read in
  `owner-retirement.test.ts`, originally line 162. Its passing attempt, job `159989525673`, reported
  12,187 pass, zero fail and two unrelated PostgreSQL upgrade skips. PR #806 could not fix it.
  Current main independently stops renewals before ending a metadata owner's control pipe and
  retries interrupted native retirement, with lock-contention and slow-retirement regressions
  added by PR #789. This usage-test change does not modify guardian retirement.

No controlled local reproduction was run during the read-only survey. Current-main CI run
`52000589590`, job `160779675876`, reported 12,705 pass and zero fail, evidence of a passing run,
not proof of scheduling independence or a common cause for the two historical failures.

Historical, before the grouped reads: every breakdown and series read the windowed facts once
(~62k shared buffers, 14 facts scans per summary at fixture scale), and the key series' group sort
spilled (~52k rows over the default `work_mem`). The levers named then were, in order,
consolidating the per-dimension scans into one `grouping sets` pass, a coarser series grain, and
the rollup grain itself. The first is done, in two steps, and the 2.77.0 query shape is the 8
statements described below; the other two remain the levers if a deployment outgrows the budgets.

The first step is at the repository: `UsageHistoryRepository.summaryAggregates(window,
limit, filter, attribution)` returns `totals` and all six breakdowns from one statement — facts
read once, folded to the (key, account, pool, model) grain, labelled once with both the owner and
tool bucket, aggregated over `GROUPING SETS ((), (api_key_id), …, (tool_grp))`, each set ranked
and cut exactly as `breakdown` does. A differential integration test pins it equal to the seven
separate reads (full days, partial edges, filters, cut and uncut limits, tie order). Prod (10.11)
measured ~20 aggregates per load at 140–490 ms each; seven of them become one. Since 2.77.0 one
summary is 8 statements on one repeatable-read snapshot: clock, coverage, the grouped totals and
breakdowns, global latency, the series, outcomes, one grouped per-dimension latency read and one
grouped per-dimension series read (18 before). `readSummary`
reads its totals and breakdowns through it (`services/usage-read/summary-facts.ts`
`groupedFacts`; the seven-statement `perDimensionFacts` stays as the differential baseline in
`summary-facts.test.ts`). `bin/bench-usage` at fixture scale, 2026-11-11 on a loaded host (load
~13): shared buffers 884,708 → 513,186, wall 20.4 s → 12.8 s. The six per-dimension series reads
were still separate then; since 2.77.0 they are one statement.

`bin/bench-usage` seeds the fixture into a throwaway database, runs the real `readSummary`, and
re-runs every statement under EXPLAIN (ANALYZE, BUFFERS). It exits non-zero when the wall clock
crosses `--budget-ms` (default 60 s — the idle bound itself, so a summary the bench passes also
survives `SERVER_IDLE_TIMEOUT_SECONDS`; a loaded host inflates the wall leg and not the buffers,
so raise `--budget-ms` there and read the buffers leg as the load-insensitive gate) or the total
shared-buffer traffic crosses
`--buffers-budget` (default 1.2 M; a scan-volume regression — a lost day bound, say — moves buffers
before it moves timings, and buffers do not skew with host load). Without the receipts table the
summary reads 83,000 shared buffers, where 2.103.0 read 214,000 on its own fixture (2026-12-26; its
50,000 receipts of the current day are 50,000 raw rows now). An option the bench does not know is
refused. The wall and total-buffer budgets catch different regressions, and neither is a
before/after discriminator:
on the same harness against the same warm fixture minutes apart the pre-fix build measured
149.7 s wall and the post-fix build 43.9 s (3.4×; the per-label history client times fell
3.7–7.7× at identical buffer traffic, ~931k vs ~946k — the win is per-row CPU, which is exactly
the mechanism above), yet the cold pre-fix dump was 351.8 s and a warm pre-fix run can slip
under the budget. It is deliberately not in `bin/check`, the same way `bin/bench` is not: a
timing gate on a shared runner flakes — on this one the same fixed build measured 43.9 s,
201.7 s and 451.6 s wall across one evening, which is why the plan-shape pins live in the unit
tests and the budgets here are regression tripwires, not SLOs.

**Database lifecycle (#283, tightened by #286).** The harness destroys only a database the run
created itself — ownership begins when `create database` succeeds, never at the `pg_database`
probe, so a name another actor creates in between fails the create and is left untouched. A
`--db` name that already exists is refused before anything touches it — no migrations, no
truncate, no drop — unless the run carries an explicit flag: `--reuse-db` benchmarks the
existing seed as-is, and `--drop-existing` authorizes reseeding it and dropping it at the end.
Both flags together are a documented composition, not a conflict: `--reuse-db` wins the seed
decision and `--drop-existing` still authorizes the exit drop. The exit drop fires exactly when
the database was fresh or `--drop-existing` was passed, and never under `--keep-db`. The gates
and their whole ordering run through `withFixtureDatabase`
(`apps/api/bench/usage-summary-lifecycle.ts`), pure plus an injected-executor seam pinned in
`apps/api/test/unit/bench/usage-summary-lifecycle.test.ts`; the refusal and the authorized drop
are asserted end to end against throwaway databases in
`apps/api/test/integration/bench-usage.test.ts`.

**Beyond the bound.** What an operator sees past the bound is a failure, not a slow read: the
listener closes the HTTP connection and the snapshot is aborted mid-flight, so the summary
surfaces as a failed admin read — a dropped connection. No statement timeout is added under the
idle timeout and the default window is unchanged: a smaller statement bound would only swap the
error the operator sees for the same latency, and a smaller default window hides the same data
rather than serving it. If a
deployment outgrows the budgets, the lever is the grain of the day counters (finer or pre-joined
tables), not the console's window.

### CSV export

`GET /api/admin/usage/export.csv` takes the same window (`window` or `from`/`to`) and the same six
[filters](#filters) as the summary, read by the same code, and answers the matching usage as a CSV
attachment. The Usage page's **Export CSV** link is built from the params the summary query sends,
and forwards any filter params present, so the file is the window on screen.

**Unknown keys.** The same unknown-key check as the summary applies: any query key outside `window`, `from`, `to` and the six filters (`?apiKeyId=`, `?owners=`) is a `400` naming it, not a silently unfiltered file.

**Rows** are one per UTC day x key x account x pool x model, read from the same sources and
under the same predicate as the summary `totals` (`historySource`, no hourly flag; a day the window
cuts comes from the raw rows). That shared source is why the per-column sums of
the file equal the summary for the same filters, including a window ending today. A group with
nothing in it has no row.

**Columns**, exactly and in this order: `day, owner, owner_kind, tool, key_name, key_prefix, pool,
account, provider, model, requests, attempts, errors, tokens_in, tokens_out, cache_read,
cache_write, cost_metered_usd, cost_notional_usd, unpriced_attempts`. There is no combined cost
column: metered and notional stay apart.

**Cells.**

- `day` is `YYYY-MM-DD` in UTC. `account` is the account label, `pool` the pool name,
  `key_prefix` the public display prefix (never a key value or its ciphertext), `provider` the
  provider id from the catalog snapshot.
- `owner`, `owner_kind`, `tool`, `key_name` and `key_prefix` come from the key label map (live row,
  else tombstone), so a purged key keeps them.
- An absent value is an **empty cell**: a pool-less key, an unlabelled key, a deleted account (its
  `account` and `provider` are blank, because the counters do not carry them). There is no
  `#unassigned` sentinel and no `unknown` kind.
- Costs are fixed-point text with six decimals; counts are integers.
- `unpriced_attempts` mirrors the summary: **empty** for a day before the measure started (never a
  back-filled zero), `0` on a measured day where the group holds only request-level facts.

**What the file does not carry.** No id columns: two deleted accounts, or two keys with no
tombstone, on the same day/pool/model read identically, where the summary keeps them apart under
their id. No `coverage`: an export does not say that a window holds days counted before 2.16, or a day
counted whole because its raw rows are gone. Read the summary beside it when reconciling.

**Safety.** Any router-key holder chooses the `model` string, so every **text** cell is guarded
against spreadsheet formula injection in the writer. A leading `=`, `+`, `-`, `@` or tab (or their
full-width forms, after any leading spaces or quotes) gets a leading `'`. Spreadsheets in comma-decimal
locales split on `;`, some on tab, and a lenient importer may ignore quoting on `,`, so the same
lead right after a `;`, tab or `,`, with spaces or quotes between, is neutralised too. A line break
inside a cell would end the record under a naive split and start the next "row" with a live
formula, so each CR, LF, CRLF, VT, FF, U+001C-U+001E, NEL, U+2028 or U+2029 in a text cell becomes one space
first; no model, label or name legitimately contains one. The guard inserts an apostrophe at the
start of a cell or right after a guarded separator, and cannot be told apart from one already in a
label, so reconciliation should rely on the numeric columns; matching text columns back to their
sources is best-effort. The guard runs before
RFC 4180 quoting, so the apostrophe is inside the quotes. Numeric cells are non-negative counts and
costs and are not guarded.

**Limit and streaming.** `USAGE_EXPORT_MAX_ROWS` (default 50000, 1..100000) bounds the rows. The
query fetches one past the cap inside the snapshot, and seeing the extra row answers `400` naming
the cap before any byte of the file is written: never a truncated `200`. Narrow the window or add
filters. After the cap check the snapshot is released and the body is **streamed**: a
`ReadableStream` whose `pull()` yields to the event loop, then renders one chunk cut at 1000 rows or
about 32K characters of output, whichever comes first. The render therefore yields between bounded chunks
rather than holding the loop the `/v1` traffic shares for the whole file (non-negotiable 8); a
chunk still takes a few milliseconds. The rows themselves are held in memory until the stream
drains, which is why the cap has a ceiling.

**Response.** `text/csv; charset=utf-8`, CRLF record ends (RFC 4180), `Cache-Control: no-store`,
and a `Content-Disposition` filename carrying the window, `usage-<window>-<from>-<to>.csv`, with
every character in `[A-Za-z0-9._-]` (a custom ISO range would otherwise put `:` in it). The route
sits in the admin usage group, behind the same session guard as the summary.

### Weekly usage report

A per-owner and per-tool report for each UTC Monday-to-Monday week, generated by the in-process
`usage_weekly_report` task ([01-architecture.md](01-architecture.md#the-periodic-tasks)) and stored
in `usage_reports`. It is **stored, not delivered** (delivery is a separate task). The week is UTC
because the rollup `day` is UTC.

**Schedule.** The report becomes due at the *anchor*: the latest Monday 00:00 UTC plus
`USAGE_REPORT_WEEKDAY` (ISO, 1 = Monday), `USAGE_REPORT_HOUR_UTC` and `USAGE_REPORT_SETTLE_MINUTES`.
Once it has passed and the last complete week has no row, the next tick generates that week. A stored
report is never regenerated, which is why the settle margin exists: usage rows are dated by attempt
start and written off-path.

**Storage.** One `usage_reports` row per week: `period_start` (a Monday, unique), `period_end`
(exclusive), `generated_at`, `payload` (jsonb), and the delivery fields (`delivery_status` is text
typed against a core union `pending | not_configured | sent | failed`; a new row starts `pending`).
Rows are swept by the janitor on `period_start`, strictly older than `RETENTION_USAGE_REPORTS_DAYS`
(default 730; boot refuses less than 14). The payload carries everything a renderer needs and
**never an account label** (they are often email addresses).

**Payload.**

- `sections.people`, `sections.services` and `sections.unknownKind`: one line per
  (owner kind, owner, tool). A person and a service sharing a slug are different lines in different
  sections; an owner whose keys carry no kind is in `unknownKind`. An owner whose key names no tool
  has `tool: null`.
- `buckets.unassigned` (a labelled key with no owner), `buckets.deleted` (a key id with neither a
  live row nor a tombstone) and `buckets.none` (no key on the attempt), each with its own totals.
  Sections plus buckets sum to `totals`, per measure.
- Measures on every line: `requests`, `tokensIn`, `tokensOut`, `cacheReadTokens`, `cacheWriteTokens`, `costMetered` (METERED), `costNotional`
  (NOTIONAL, a list-price attribution on subscription accounts, never added to METERED) and
  `unpricedAttempts`. Money is summed exactly and rendered as six-decimal strings. `unpricedAttempts`
  is `null` ("not measured") for a week before the measure started, never 0.
- `topModels` by total tokens (uncached input, cache reads, cache writes and output, the order every
  usage breakdown is ranked and cut by), and `overflow`: per (service key, pool with an overflow account) the key's
  attempts in the pool, how many landed on the overflow account, and the share. A pool with no
  overflow account has no line, and attempts with no pool are in no ratio. Each line carries the key
  name, the pool name and the provider id of the pool's overflow account (never an account label).
- `caveats`: the unpriced share, the overflow designation being the pool's *at generation time*,
  the generated-at and coverage, the dating basis (requests by the instant they settled, attempts by
  the instant they started), and whether the real gap between the week's end and generation (the
  schedule's whole anchor offset plus tick lateness; for a preview, whenever it was asked for)
  covers the longest an upstream attempt can run — the larger of `UPSTREAM_TIMEOUT_MS` (non-streamed,
  Agent SDK) and `UPSTREAM_STREAM_TIMEOUT_MS` (a streamed HTTP attempt, 1 h by default; the payload
  keeps the field name `upstreamTimeoutMs`) — (an attempt that outlives the gap can land after generation and is missed
  for good; a preview, which stores nothing, says it *would be missed in a stored report* instead).
  The unpriced share is divided by attempts on days the measure covers, so a week that
  straddles the start of the measure is not diluted by unmeasured days.

**Endpoints** (admin session; the `POST` also needs the CSRF token):
`GET /api/admin/usage/reports` (stored reports, newest first, without payloads),
`GET /api/admin/usage/reports/:periodStart` (`YYYY-MM-DD`, a Monday: `400` if malformed or not a
Monday, `404` if absent) and `POST /api/admin/usage/reports/preview` (builds the last complete week
and stores nothing).

**Delivery** (issue #229). A stored report is delivered to a Discord incoming webhook by the same
`usage_weekly_report` task — every tick, not just the generating one, so a retryable
failure is retried by the next tick. Each tick delivers only the latest **due** period's row (last
week's until this week's anchor passes, so a schedule late in the week keeps retrying across Monday
00:00) and only while it is `pending` with attempts below `USAGE_REPORT_MAX_DELIVERY_ATTEMPTS`
(default 6): older
`pending` or `not_configured` rows are never posted by the task, whatever piled up before delivery
shipped. Before any request the deliverer claims the row with a conditional
`UPDATE ... SET delivery_attempts = delivery_attempts + 1 WHERE delivery_status = $read AND
delivery_attempts = $read RETURNING` — no row back means someone else claimed it and no request is
made; every outcome write is conditional on the claimed attempts value, so a stale writer's result
is a no-op. Unset `USAGE_REPORT_DISCORD_WEBHOOK_URL` records `not_configured` and makes no network
call. A 5xx or 429 retries on later ticks up to the cap; any other 4xx stops at once (the webhook is
gone). Give-up or a terminal 4xx writes `failed` with a redacted `last_error` and exactly one
`captureException` per period, tied to the persisted `pending → failed` transition. A row found
`pending` at the cap lost its last outcome write: the tick that finds it records the give-up without
posting again, and its `last_error` says the outcome is unknown, because that post may have landed. A
re-send posting at that very moment looks the same, so it can raise that alert falsely; its own
outcome then replaces the `failed`.

The post is one Discord webhook execute request: an embed with the people and services tables
(truncated with "+N more" inside Discord's documented embed limits — named constants in
`apps/api/src/services/usage-report/discord-limits.ts`) and a link to the filtered Usage view when
`PUBLIC_URL` is set, plus the report CSV as an attachment. The embed and CSV render **only what the
stored payload holds** — owner, owner kind, tool, buckets, totals, top models and the overflow
lines' key and pool names — and never an account label or any live state re-read.

An operator re-sends from the console's reports list:
`POST /api/admin/usage/reports/:periodStart/deliver` (admin session + CSRF) claims the row the same
way and posts again — a `sent` week posts again on purpose, and the cap never limits a re-send. It
answers `200 { periodStart, deliveryStatus, deliveryAttempts, deliveredAt }`; a malformed or
non-Monday period is `400`, an absent week is `404` with no network call and no generation, and an
unset webhook records `not_configured` and makes no request. A failed re-send answers
`200 { deliveryStatus: "failed", lastError }` — never a 5xx, which the error handler would capture a
second time — writes `failed` with the redacted reason whatever the row's prior status, captures
exactly once per failed call, and writes one `audit_events` row (kind `usage_report.delivered`,
subject the period start, `detail.outcome` carrying the result).

The week is read at key x account x pool x model from the same source as the usage
summary (`historySource`), so the report's totals equal the summary's for the same week. The overflow
share reads attempts per account and pool from the same source (days counted before 2.16 carry that
grain too), so it is derivable for any retained week.

The read is bounded by `USAGE_REPORT_MAX_ROWS` (default 50000, at most 100000): a week with more
key x account x pool x model rows fails loudly rather than producing a truncated report. The task
ends `failed` with a message naming the variable and the preview answers `400 report_too_large`;
with the cap already at 100000 the message says building the week needs a code change, rather than
suggesting a raise boot would refuse.
The top ten models by total tokens are kept in `topModels`; that cut is part of the payload contract, not
a setting.

### Where the numbers appear

| Surface | What it shows |
|---|---|
| `/keys` cards | A live total per key card — requests for the selected window plus an inline sparkline, with spend in its own block beside it (metered solid and notional hatched, never summed). Cards are grouped Active / Expired / Revoked; the operator sees the busy key without opening anything |
| Key detail | Full measure set, all windows, broken down by account and by model |
| `/accounts` cards | Same live per-account totals on each card, grouped by provider — trend, count and both spend figures in one usage block (`TrafficCell`) — plus a status hero and one aligned row per quota window with utilization and reset ([below](#quota-resets-and-manual-re-check)). The **List** view (View: Cards \| List, remembered per browser) puts the same figures on one row per account: the hero's headline in words, the 5h and 7d windows as small bars with their percent, the last 7 days' requests and both spend figures (never summed), last checked, and the card's primary press; the trend, models and the rest are in the detail pane |
| Account detail | Full measure set, plus per-window quota history |
| `/pools` cards | One card per pool with a chip per member account. The chips are a policy overview, not a live attempt log: `priority-failover` lists by priority (`p<n>`), `weighted` ranks the eligible members by weight (`1st · w 300`), `quota-aware` ranks them by continuous headroom (`1st`), and members that cannot serve right now follow unranked. `sticky`, `round-robin` and `least-used` rotate their head per session or by load, so they have no fixed order: their chips stay in declared order with no rank. The overflow member sits apart in a parked tray. Each chip's fill is the capacity left in its binding window (the spent or fullest one whose reset has not passed; `overage` never binds); cooling chips are hatched with their return time, exhausted ones say "needs top-up" with no time — the answer to "is my policy doing what I set it to" |
| `/usage` | The dedicated screen: any dimension (key, owner, tool, account, pool, model), any window, charts and leaderboards, the [failure split](#the-failure-split) under the daily heatmaps, the live request feed in a fold below them, and the stored [weekly reports](#weekly-usage-report) with a per-row Resend control. Owner, tool and model filters narrow every figure; see [the Usage page](#the-usage-page) |

#### The Usage page

The console reads the API above and adds no figures of its own.

- **Layout: a calendar.** Four headline tiles — requests with attempts and their gap over
  requests (not called failover: it also counts first attempts not yet settled), spend as
  estimated metered and notional side by side (never summed), error rate, and latency p95 with
  p50, TTFB p95 and router overhead p95 (no budget beside it: the budget is a p99 and the summary
  serves a p95) — then, folded under **More figures**, the quieter measures (tokens, unpriced
  attempts). Below them, UTC daily
  heatmaps of requests, metered spend (levelled on metered; notional named beside it on every cell,
  never added) and errors: weeks as columns, Monday to Sunday as rows, levels by quartile of the
  window's non-zero days, a quiet day step 0 and a day outside the window an empty cell. Every cell
  names its date and value, and arrow keys walk the grid as one tab stop that survives a refresh.
  The heatmaps need one-day buckets; any other grain (Today, a short custom range, a lifetime
  window wide enough to widen its buckets) draws the requests/attempts/errors line chart in their
  place and says why (its day ticks are the UTC day the server bucketed, its hour ticks local time,
  and the same numbers are in a table for a screen reader), and a daily window with no buckets says there are no days to draw. Under
  `coverage.incomplete` each heatmap is captioned incomplete, its total reads as a floor ("at
  least …", or "none recorded in the available history"), and a quiet window is never called a
  zero. Then provider rate limits by UTC weekday × hour (a floor when `failures.partial`; a
  caller's own key limits are not in it; a weekday-hour the window's UTC bounds never reached is
  an empty cell labelled "not in this window", never an observed 0), and failures grouped by what
  fixes them. Custom range, filters and weekly reports sit under **More**, which opens on arrival
  when the URL carries a custom range or a filter; quota by account, the line chart (when the
  heatmaps are drawn), the breakdowns and the live feed are collapsed, and the feed polls only once
  opened. How the figures are counted (chart grain, retained detail, capped breakdowns) is folded
  too; the legacy-history and incomplete-history warnings are not. A fold the operator opened and
  the breakdown they chose stay so when the window or a filter changes.

- **State is the URL.** `window` (omitted for the default, 30 days: the window that fills the daily heatmaps) or a custom `from` and `to`, plus
  `owner`, `tool` and `model`, each repeated once per value (`?owner=alice&owner=bob`, never
  comma-joined). They are the API's own parameter names, so a link into the page reads like the
  request it causes, and a reload or a deep link restores the view. A window or range the server
  would refuse falls back to the default; nothing but those three filters is read from the URL,
  because the API answers `400` to an unknown key.
- **Filter options** come from the unfiltered summary for the same window, never from the current
  selection (which would shrink to itself). Owner options are deduped by slug, because the filter
  matches the slug against both kinds. The breakdown tables are capped, so a selected value the
  capped table no longer lists is still shown, checked and removable.
- **Cache.** The unfiltered read keeps the key `["usage", "summary", <window>]` that the keys and
  accounts tables share; filters append a sorted segment only when one is set. Those tables read a
  missing row as zero only while the breakdown is whole: when the read failed, or
  `coverage.breakdown.truncated` names their dimension, the row's usage is a dash.
- **Too small to print is not zero.** A cost under $0.00005 reads `<$0.0001` and a share under
  0.005% reads `<0.01%`; `$0.00` and `0.0%` mean exactly that.
- **Owner rows** show the owner's kind beside the slug, so a person and a service sharing one are two
  distinguishable rows; a key that names no kind reads `unknown`. **Tool rows** show the tool slug.
  The `unassigned`, `deleted` and `none` buckets render under their own labels, and a key that
  survives only as a tombstone carries a `retired` marker.
- **Unpriced attempts** is a tile under **More figures**, beside the token counts: the count, or a
  dash when the window predates measurement. It is never 0, and it is not part of either spend
  figure. Above 0 the Spend tile also says "N unpriced attempts — in neither figure", so the reason
  a spend figure may be short is never folded away.
- **Metered and notional spend** stay separate on every tile, row and leaderboard; no figure on the
  page adds them.
- **Weekly reports** lists the stored weeks with their delivery status (`pending`, `not_configured`,
  `sent`, `failed`), from `GET /api/admin/usage/reports`. Each row's **Resend** control re-posts that
  stored week; while a post is in flight only the acting row is busy — `aria-disabled` plus
  `aria-busy` with a click guard, never `disabled`, so keyboard focus is never dropped — and the
  other rows stay enabled. The row shows the outcome the server returned, including a failed
  delivery and its redacted reason.
- **Export CSV** carries the page's window and its active filters, so the file is the view on screen.

### The failure split

**"3% of attempts failed" is not an answer.** The three failures this router produces have three
different remedies and three different statuses, and an operator reading one percentage cannot tell
which of them they are looking at: a spent window is `429` and comes back on a clock, a drained
balance is `402` and comes back when a human tops it up, and a key whose scope intersected the pool
to nothing is `403` and comes back when the operator widens it. Collapsing them is the mistake
[non-negotiable 7](../../CLAUDE.md) exists to prevent, and it is worth as much on the screen as it
is in the status codes.

So `GET /api/admin/usage` carries a `failures` object beside `totals`, and the console renders it
directly under the daily heatmaps.

| Property | Rule |
|---|---|
| Source | Raw `usage_records`, grouped by `outcome` over the window. **Never daily aggregates**: historical totals preserve NULL dimensions, but do not supply a per-outcome distribution |
| Denominator | `failures.attempts` is that scan's own count, **not** `totals.attempts`. Totals come from the day counters, which outlive the raw rows, and dividing a raw numerator by a stitched denominator is a share of nothing |
| `partial` | True when the window reaches past the raw rows the counts came from. The counts are then a **floor**, and the console says so before the numbers rather than under them |
| Grain | One entry per outcome that occurred, biggest first, ties broken by name so a page cannot reshuffle between refreshes. An outcome that did not occur is absent, not a zero |
| Grouping | The API reports **outcomes**; the console groups them into remedy classes. `quota_exhausted` and `credits_exhausted` are never merged at either layer |
| Zero state | The console shows rate limited / out of credits / out of scope **even at zero**. "Nothing was rate limited today" is an answer; an absent row is a question |
| Rate-limit hours | `failures.quotaExhaustedByHour`: `quota_exhausted` attempts by UTC weekday × hour, 7 rows (Monday = ISO day 1 first) × 24 cells (00:00 UTC first), dense zeros, summed over the whole window. Same scan as `byOutcome`, so it costs no extra statement, and `partial` makes it a floor too. `key_rate_limited` is the caller's own ceiling and is not in it |

Each class on the screen prints its status and one line an operator can act on, so the panel reads
as *what to do next* rather than as a second table of counts. Colour is never the only carrier: a
row's dot takes the same `usageOutcomeFault` token the feed's dots take, and the class, the status
and the count are all spelt out beside it.

### The live request feed

The split says *which kind* of failure. It still does not say **which request** — and that is the
question an operator arrives with after a tool errored. Before the feed existed the answer was only
in the process logs, which an operator running a container cannot grep.

`GET /api/admin/usage/recent` returns individual `UsageRecord` rows, newest first, and the `/usage`
screen renders them as one row per **attempt**: a failover chain of three shows as three rows under
one request id, with the attempt number on each. Merging them would hide exactly the failover the
router exists to perform.

| Property | Rule |
|---|---|
| Filter | `failed=true` (every non-success outcome, derived from the `UsageOutcome` enum so a new outcome is never quietly excluded), or `outcome=<one outcome>`. Never both — that pairing is a `400`, not a silently-resolved preference. `quota_exhausted` and `credits_exhausted` stay separately selectable |
| Lookup | `requestId` matches the router's `correlation_id` **and** the caller's `x-request-id`. An operator holding an id off a failed run cannot know which of the two they have, so asking them to pick would be asking them to guess |
| `limit` | 1..200, default 50. Out of range is a `400`, never a silent clamp — a console that asked for 1000 and got 200 without being told would render a truncated page as a complete one |
| Columns | Named individually by the repository. `sessionKey` and the cost columns are deliberately absent, so a column added to the table never silently appears on an admin screen |
| Ordering | `created_at desc, id desc`. The tiebreaker is load-bearing: attempts of one chain are written from one batch and can share a millisecond, and a page that reshuffles between two refreshes reads as traffic that did not happen |
| Colour | The row's dot takes its token from `usageOutcomeFault` — whose problem the failure is. The outcome is always spelt out beside it, so colour is never the only carrier |

Nothing on the feed can carry credential material: `errorClass` is a class name rather than a
message, and no request or response body is stored anywhere to leak.

### Charts — data shapes and a renderer

| Chart | Data shape | Renderer |
|---|---|---|
| `/usage` time series | Bucketed series, one entry per axis point: `{ at, requests, attempts, errors, costMetered, costNotional }`, at an interval chosen from the range — hour for ≤ 2 days, day beyond; both costs are numeric text from the history facts, never summed, "0" on a quiet bucket | `UsageChart` — requests, attempts and errors on one shared y-scale (so a failover chain shows up as attempts drawing away from requests), with an axis labelled from the bucket's own `at`, not a synthetic index |
| Time series **stacked by key or by account** | One series per member, with an "other" series capping the series count | **DEFERRED** |
| Quota-utilization gauge | Per Account per window: `{ window, utilization 0..1, resetsAt, resetSource }` | Shipped — `QuotaWindowRow` |
| Top-N leaderboard | Ranked `{ dimension, label, measure }` rows — keys by spend, models by volume, accounts by errors. N is a parameter, ties broken by label | Shipped — `UsageTopN` |
| Inline sparkline | A bare `number[]` for the row's window, no axes, no labels — enough to see a shape in a table cell | Shipped — `Sparkline`, used in `UsageBreakdown` and the keys/accounts tables |

The window itself was reachable only as one of four named presets from the console until this was
closed: `GET /api/admin/usage` has taken a custom `from`/`to` since `services/usage-read/window.ts`
was written, and `/usage` now has the form that reaches it, alongside the four named buttons. A
custom range resolves to `window: "custom"` in the response, distinct from the four named labels.

`latency.ttfbP95Ms` — time to first byte — is part of the response and printed on the latency p95
tile's sub-line, beside p50 and router overhead p95. The overhead is printed without the 5 ms budget:
the budget is a p99 and the summary serves only a p95. The two answer different questions: overhead
is the router's own added time, measured off the request's critical path; TTFT is measured on it, and
is the only one of the two that can catch a regression in the "never buffer a stream" rule
([non-negotiable 8](../../CLAUDE.md)).

### Why it stays fast

Each whole UTC day of a window is read from the day counters, whatever the traffic was. Raw rows are
read only for a day the window cuts and for an hourly series, through the `created_at` and
`settled_at` indexes. `GET /v1/providers` reads one key's day from the counters, through the
`(day, api_key_id, …)` index. `clock()` resolves the window from the database clock, the first counted
day and the first day that still has its raw rows; it scans no table.

These reads run inside one repeatable-read snapshot on a single pooled connection and send no byte
until they complete, so the whole summary must finish within `Bun.serve`'s response idle timeout,
`SERVER_IDLE_TIMEOUT_SECONDS` (default 60): a summary that stayed silent past it would have the HTTP
connection dropped and the request aborted mid-snapshot, surfacing as a failed admin read rather than
a slow one. Reading whole days from their counters keeps a large-history summary far under that ceiling; the timeout is
config, not a constant, so an operator who raises retention enough to approach it can raise the
timeout with it, together with `DB_STATEMENT_TIMEOUT_MS`, which bounds each statement inside.

## Quota, resets, and manual re-check

A degraded pool raises exactly two operator questions — *"when does it come back?"* and *"is it back
yet?"* — and both must be answerable without reading logs.

**Where the signal comes from.** For Claude subscription accounts, quota state arrives on the Agent
SDK's own `rate_limit_event` stream events: `status`, `resetsAt`, `rateLimitType` (`five_hour`,
`seven_day`, `seven_day_opus`, `seven_day_sonnet`), `utilization`, and overage fields. That is the
**primary** source — we do not poll an HTTP usage endpoint to learn what the stream already told us.
For ChatGPT/Codex OAuth accounts, the same vocabulary arrives in the response headers
`x-codex-primary-used-percent` / `-window-minutes` / `-reset-at` (and `-secondary-*`); a complete
set maps to `five_hour` / `seven_day`, and every such window is marked `advisory: true` (display
only, never blocks routing — see [02-domain-model.md](02-domain-model.md#quota-window-state)).
Other providers report through response headers, `Retry-After`, or a provider-specific balance field.

Accepted readings retain their original account and recovery observation through persistence.
When the same attempt subsequently parks an account for authentication or credits, its accepted
quota windows and blocked status commit together against that observation. Independent status
transitions still reject stale readings; another attempt's accumulated windows are not copied into
the blocked-status write.

**Freshness is bounded by traffic, not by a poll interval.** The signal rides on responses the router
is already making, so an active Account's reading is as fresh as its last request; an idle Account
gets only a slow background floor and its reading can be old. That is precisely why **`lastCheckedAt`
is rendered next to every utilization figure** rather than hidden — a gauge without it is unreadable.

**Per window, not one number.** A Claude subscription runs several concurrent windows that reset
independently, so each Account exposes a row per window — utilization, reset timestamp, and which
window is currently the blocking one.

**Advisory windows stay read-as-available even when at capacity.** A Codex window carries
`advisory: true` because the `openai-luna` pool has a single account and a 100% header reading
must not park the pool for up to seven days on the router's own say-so. The admin view's
`spent` field therefore reads `false` for an advisory window regardless of utilization —
it is the marker, not the number, that the display-only ruling is recorded against.

**Every reset timestamp carries its source, labeled.** A guessed reset shown as fact is worse than no
reset at all.

| `resetSource` | Meaning | UI treatment |
|---|---|---|
| `provider-reported` | The provider told us (`resetsAt`, `Retry-After`) | Absolute local time + live countdown |
| `estimated` | Computed from the window type because the provider reported none | Same, visibly marked as an estimate |
| `unknown` | No signal; the breaker is on exponential backoff | No countdown. "Unknown — will retry with backoff" |

The three values are `ResetSource` in `packages/core` — the enum the API, the database, and the SPA
all derive from. Never restate them.

**`exhausted` has no reset, and that is the whole point.** An out-of-credits Account shows "needs
top-up" and never a countdown ([05-routing-and-failover.md](05-routing-and-failover.md)). Inventing an
ETA for a condition only a human can fix is a bug.

**Re-check now.** Per account and for all accounts at once. Providers reset early, lift limits, and
restore balances out of band, so the router must not sit on a timestamp it computed itself. The button
re-queries the live signal, updates utilization and resets, and returns the Account to `active`
immediately if it is healthy.

| Rule | |
|---|---|
| Cooldown | Server-side, per account, short. The button cannot be used to hammer a provider; a call inside the cooldown returns `429` with the remaining seconds |
| Same code path | It triggers the identical probe the circuit breaker runs on its half-open transition — the manual trigger, not a second implementation |
| Inline outcome | "still limited, resets 14:32" / "back online" / "still out of credits", with `lastCheckedAt` updated |
| Audited | `account.rechecked`, with the outcome |

## Endpoints

| Endpoint | Auth | Meaning | Codes |
|---|---|---|---|
| `GET /healthz` | none | Liveness. The process is up and serving, and the build it is: `{"status":"ok","version":"1.0.0"}` | `200` always while serving |
| `GET /readyz` | none | Readiness: **database reachable, startup account ownership acquired (or no local accounts), and no shutdown started**. A third dimension, ownership (`none` / `pending` / `waiting` / `acquired`), gates only while `pending`: a replacement withholds traffic until it owns every config-dir account, or until it knows that a live process on the same volume still serves them (`waiting`). Two dimensions are reported without gating: the account pool (`ok` / `none` / `blocked`) and the `claude` CLI (the resolution rung that won, or `missing`) | `200` `ready`; `503` `not_ready` with reason `database unreachable` or `account ownership handoff pending`; `503` `shutting_down` while draining |
| `GET /metrics` | `METRICS_TOKEN` when set, none when not | Prometheus text exposition | `200`, `401` when the token is set and not presented |
| `POST /api/admin/accounts/:id/recheck` | admin session | Manual re-check. `POST /api/admin/accounts/recheck` re-checks every account (bounded concurrency, one catalog reload). A live-healthy account gets a settled generation, never a probe permit. For Claude subscriptions it also carries the credential probe, reported as `auth` | `200` always — a cooldown refusal is `rechecked: false`, not `429` |
| `GET /api/admin/usage` | admin session | Totals, series and breakdowns per key / account / pool / model over a window, plus the [failure split](#the-failure-split) behind the error rate. Narrowed by the six repeated-param [filters](#filters) (`owner`, `tool`, `model`, `keyId`, `poolId`, `accountId`) | `200`; `400` on a malformed window, a non-uuid id, an empty or NUL-bearing value, more than 500 values, or any unknown query key |
| `GET /api/admin/usage/recent` | admin session | The [live request feed](#the-live-request-feed): individual attempts, newest first. `limit` (1..200), `failed` or `outcome` (never both), `requestId` (matches either id) | `200`, `400` on a limit out of range or both filters at once |
| `GET /api/admin/usage/reports`, `GET /api/admin/usage/reports/:periodStart`, `POST /api/admin/usage/reports/preview`, `POST /api/admin/usage/reports/:periodStart/deliver` | admin session (`POST` needs CSRF) | The stored [weekly usage reports](#weekly-usage-report): the list, one week by its Monday, a preview of the last complete week that stores nothing, and the Discord re-send | `200`, `400` (malformed or non-Monday `:periodStart`), `404` (no report stored for that week); the re-send answers `200` with `deliveryStatus` even when delivery itself failed |

`/healthz` never touches the database. `/readyz`'s database check is one `select 1` bounded by
`HEALTH_DB_PROBE_TIMEOUT_MS` (default 2000), and concurrent polls share one in-flight check. Past the
deadline the poll fails and the query is cancelled, so polls never pile up. It runs on the pool the
router serves from, on purpose: a pool with no connection to give for that long is not ready. The pool
never puts two statements on one connection, so that cancel can end nobody else's. When every
connection dies silently under a statement (a database host that vanishes, not a restart, which closes
its sockets), `/readyz` recovers once the driver gives up on them, `DB_STATEMENT_TIMEOUT_MS` plus about
10 s after they were issued. The `claude` CLI
rung is re-resolved at most once per `HEALTH_CLI_PROBE_CACHE_MS` (default 5000), so an
unauthenticated poll does not walk the `statSync` ladder per hit (plan 101, 03.10).

**`/readyz` turns before the listener does.** On `SIGTERM` the shutdown latches first and the
endpoint answers `503 shutting_down` — with `checks: null`, because nothing was probed and a stale
`ok` would be a lie — *then* the drain begins
([09-deployment.md](09-deployment.md#shutdown--draining)). That ordering is the point: an
orchestrator polling readiness gets one honest refusal instead of learning about the shutdown from a
refused connection, which it would report as an error against whoever was mid-request. `/healthz`
stays `200` throughout — the process is up and finishing what it has, and restarting it now would
truncate exactly what the drain protects.

**The version is one string with five outlets** — `/healthz`, `router_build_info{version}`, the
`router listening` boot log line, `GET /api/admin/settings`, and the console footer. All five read
the `VERSION` constant in `packages/core`, which every workspace `package.json` restates and a unit
test holds them to. It is on `/healthz` because that is the one surface a deploy pipeline can reach
without a credential, so "did the new image actually roll out" has an answer that is not a log tail;
it is on the settings endpoint because the console footer must report *the server's* build, not the
one the loaded bundle was cut from.

**A tag cannot publish an image that disagrees with it.** `bin/verify-version` checks the tag
against that same `VERSION` constant and against every workspace manifest, and
[`release.yml`](../../.github/workflows/release.yml) runs it before it builds a single layer. It
reads the constant rather than the root `package.json` deliberately: the manifest is a copy, the
constant is what the five surfaces above report, and while the release gate requires main's CI —
the drift test that holds the two together included — no test knows the tag name. Run it by hand before
cutting one ([RELEASING.md](../RELEASING.md)). The same script also reads the changelog: `CHANGELOG.md` is an index of
one file per release under `docs/changelog/`, and an index that does not list the reported version,
lists a file that is missing or opens with another version, misses a file on disk, or drops
`docs/changelog/unreleased.md` (or its `# Unreleased` title) fails the gate. So does a release since
2.25.0, the start of the fully-linked era, whose footer link is missing or duplicated (a release
whose index row says "never tagged" or "not released" is exempt and carries none), a row that does
not show its footer link as `[vX.Y.Z][X.Y.Z]` or shows one with no definition, index rows that do not run Unreleased first and then newest to oldest, and so do footer links out of ascending order — ascending by full semver precedence, so an
rc section's link precedes the final release that superseded it (#267). The 2.37.0–2.37.4 links
shipped missing once (#265), and a release gate is the right place for that to be loud.

**The version says what the build calls itself; `ROUTER_REVISION` says which build it is.** Two
images can both be `1.0.0` — a rebuilt `latest`, an rc respin, an image built from a dirty tree.
The released image bakes the tagged commit's sha in as a build arg, and it reaches an operator
through `router_build_info{revision}` and the boot log. A build nobody stamped reports `unknown`.

**`/readyz` deliberately does not gate on healthy accounts**, though the obvious design says it
should. A fresh install has zero accounts, so gating would mean it is never ready, so an
orchestrator never routes traffic to the admin console *served by this same process* — the only
way to add the first account. The router would be permanently not-ready with no way out. So the
account dimension is reported and not gated: `none` (nothing configured yet), `blocked` (accounts
exist and every one is unavailable) and `ok` are distinct, each carries a reason, and the probe
reads the same warm snapshot the request path reads so it cannot disagree with the router about
what is routable.

**Ownership is the one startup gate.** Unlike account *health*, account *ownership* is per-process:
the old and new pods must never both run a login/refresh against the same directory. Under
`CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT=local` a replacement that finds the volume held by a live
process is ready at once (`waiting`, with the reason `claude accounts still held by the process
before this`): the process before it serves those accounts until it leaves, and gating here would
wait for an exit that waits for this answer. It stays `waiting` when an account does not come, since
nothing else listens by then: `router_claude_accounts_unowned` is the alarm for that, not readiness. Under `exclusive-reattach` a replacement must own every
config-dir account before it takes traffic. While its voluntary handoff is in progress it reports `503 not_ready` with reason `account ownership handoff pending`; the incumbent
stays ready under an ever-ready latch until shutdown, so Kubernetes cannot remove the last ready
endpoint during a `maxUnavailable: 0` rollout (`09-deployment.md#two-pod-handoff-with-exclusive-reattach`).
A fresh install has no local accounts (`none`) and stays ready. The ownership probe throws are
reported as `pending`, never as `ok`. This is implemented in `services/health/readiness.ts` and
pinned by `apps/api/test/unit/health/readiness.test.ts` and
`apps/api/test/integration/handoff-readyz-rehearsal.test.ts`.

**The `claude` CLI dimension is reported for a second reason:** it matters only to Claude
subscription accounts, so a deployment with none — or with API-key accounts only — is fully
functional without it, and gating on it would withhold traffic from a router that has nothing wrong.
What it answers is *which rung of the resolution ladder won* (`env_override`, `bundled_binary`,
`platform_package`, `path_lookup`, `legacy_install`, or `missing`), because "the wrong `claude` got
picked" is otherwise indistinguishable from any other Agent SDK failure. The resolved **path** is in
the boot log, not the response: this endpoint is unauthenticated. It re-resolves per request, so an
operator who fixes a bad mount sees the answer change without a restart
([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md#9-operational-notes)).

A re-check is **not a synthetic probe**. It clears the account's breaker marks, which is the state
a cooldown expiring produces, so the account becomes eligible as a half-open probe and the next
real request tests it. One recovery path, not two that can disagree — and no unbilled request to a
provider on a button press. The consequence is that a re-check reports eligibility, never a verdict
on whether the account is back.

Joining that path means joining its gate: exactly one request is admitted onto the account, and the
rest are told `429` until it reports
([05-routing-and-failover.md](05-routing-and-failover.md#half-open-bookkeeping-and-durable-recovery-admission)). Otherwise a
button that restores eligibility mid-outage is a button that throws the whole waiting backlog at the
account.

**Claude subscriptions get one extra answer, and it costs nothing.** For those accounts the re-check
also runs `claude auth status` against the account's own config directory — a local file read, no
provider contacted — and returns `auth: {loggedIn, email, subscriptionType}` beside the eligibility
result. That is a different fact from "is the window back", and it is what makes a silently revoked
login visible before every request to the account has already failed. Logged out moves an `active`
account to `needs_reauth`; logged in clears `needs_reauth`. A `disabled` account is never touched,
and a CLI that cannot answer reports *nothing* rather than a definite "logged out". Every effective
re-check writes an `account.rechecked` audit event; a cooldown refusal writes none, because nothing
happened. Rationale: [11-anthropic-agent-sdk.md §3.2](11-anthropic-agent-sdk.md).

To alert on quota from outside, scrape `router_quota_utilization` and `router_quota_reset_seconds`.
There is no quota endpoint on the data plane.

## Metrics

| Name | Type | Labels | Meaning |
|---|---|---|---|
| `router_request_outcomes_total` | counter | `outcome` | Terminal client requests, counted once alongside `router_requests_total`. Every shared `UsageOutcome` starts at zero at boot, independently of runtime labels and the observation series ceiling. Use for deployment-wide request alerts |
| `router_build_info` | gauge | `version`, `revision` | Always `1`; the labels are the payload. First in the exposition. Join on it — `router_build_info * on() group_left(version) …` — to annotate a graph with the build that produced it, instead of putting a `version` label on every other series and multiplying their cardinality to say the same thing once. `revision` is the commit sha the image was built from, because a version is not an identity: a rebuilt `latest`, an rc cut twice and a locally built image all report the same one. `unknown` when nothing stamped the build (`ROUTER_REVISION`) — never a fabricated sha |
| `router_requests_total` | counter | `ingress_dialect`, `model`, `key_id`, `outcome` | Client-facing requests. `model` is the requested name when this deployment serves it, `other` when it is not known to ([label discipline](#label-discipline)). Every request that reaches an inference route counts once, including one refused **before** dispatch — an unknown key (`key_id="none"`), a key store that could not answer — under its own `outcome`, so an alert on this counter sees them (`middleware/requestCounting.ts`), and a body over `MAX_REQUEST_BODY_BYTES` (`outcome="request_too_large"`): the listener has no ceiling of its own to refuse it first (`config/listen.ts`) |
| `router_pool_serving_members` | gauge | `pool_id`, `kind`, `pool_name` | Members of each pool whose account is currently `active` on this replica, health overlaid, computed at scrape time from the warm snapshot. Every pool, no inventory needed. `kind` is `vend` for a vend-only pool, `inference` for an inference-capable pool (absent pool kind is `inference`). `pool_name` is the operator's name for it, for the alert to say. **Alert at `0` on `kind="inference"`**: the pool has no member left to serve, so every request to it fails over or is refused (13.14). A vend-only pool structurally has `0` inference serving members: its keys are leased, not inferred, so a zero there is not an inference outage. The gauge covers inference availability, not vend readiness, so pair the alert with the absent-success alert below |
| `router_pool_roster_drift` | gauge | `pool_id`, `kind` | Drift between the configured deployment roster and live pools — see [Pool roster drift](#pool-roster-drift). Absent when there is none, so alert on `> 0` |
| `router_request_duration_seconds` | histogram | `ingress_dialect`, `model`, `streamed` | End-to-end client request latency, upstream time included |
| **`router_overhead_seconds`** | histogram | `ingress_dialect`, `path` (`passthrough`\|`translate`\|`agent_sdk`\|`claude_fast`) | **Time spent in the router, excluding upstream.** First-class: shown on the dashboard next to upstream latency, because "the router is slow" and "the provider is slow" are different problems. A regression here is a bug, not a tuning opportunity ([06-protocol-translation.md](06-protocol-translation.md)). Kept at exactly two labels: `bin/bench` selects this series by its exact `path` label |
| `router_overhead_by_size_seconds` | histogram | `ingress_dialect`, `path`, `body_size_bucket` | The same router overhead, split by a **closed, six-value** size bucket from the request's byte count. Exists to answer what the production baseline could not: is the translate p99 driven by long transcripts or by a tail that hits short requests too? A parallel series, not a fourth label on the one above, so the budget gate is not fragmented. Observed in the usage drain, off the request path |
| `router_upstream_duration_seconds` | histogram | `provider`, `account_id`, `streamed` | Upstream time alone. Together with the above, the two halves always add up |
| `router_upstream_ttfb_seconds` | histogram | `provider`, `model` | An account's time to its first relayed byte, measured from the attempt's start: no earlier failover, selection or recovery wait, only the account's answer time plus that attempt's own preparation (decrypt, header build, a translated body's conversion, and on a Claude subscription its slot wait at the concurrency gate). It is attempt-to-first-byte, not vendor time alone. The row's `ttfbMs` is measured from the request entering the router, so it also carries every earlier failover and wait; this series does not. `model` is the name the router sent (`upstreamModel`, after the alias map). **Successful attempts only**, so every `model` value is one an account in this deployment served: a client's typo sent to an account that refused it mints no series. Buckets 0.1 s to 120 s |
| `router_upstream_attempts_total` | counter | `provider`, `account_id`, `outcome` | Upstream attempts — one per `UsageRecord` row |
| `router_tokens_total` | counter | `provider`, `account_id`, `model`, `direction` (`input`\|`output`\|`cache_read`\|`cache_creation`) | Tokens consumed. `input` is the uncached remainder — sum all three input directions for prompt size |
| `router_cost_basis_total` | counter | `provider`, `model`, `basis` (`metered`\|`notional`\|`unknown`) | **How much of this deployment's traffic the price table can see.** Every attempt that reached an account, priced or not — a counter that moved only for the priced ones would report 100% coverage of whatever it happened to cover. `basis="unknown"` over the total is the coverage ratio: the fraction of spend nobody here can report. Counted per attempt rather than in dollars, because a dollar sum would answer the question with the very number that is missing. Labelled by model (the name the client asked for, as on `router_tokens_total`; `other` until an upstream has answered for it on this replica) so a table gone stale against a renamed family shows up as one model going unknown rather than as a total quietly drifting |
| `router_price_table_asof_timestamp_seconds` | gauge | — | Unix time of the oldest inherited source snapshot in the shipped price table (`PRICE_TABLE_AS_OF`), not a claim that every vendor was reverified on that date. **Age is the signal** — `time() - router_price_table_asof_timestamp_seconds` past what the deployment tolerates is the alert. Fixed for the life of the process; absent rather than zero if the date fails to parse, because an epoch timestamp would invent a source date |
| `router_price_overrides_loaded_timestamp_seconds` | gauge | — | Unix time the operator's price overrides were last loaded. **Absent until the first successful load.** Read it beside the gauge above: that one says how stale the shipped defaults are, this one says whether the corrections layered over them are arriving at all |
| `router_upstream_errors_total` | counter | `provider`, `account_id`, `status`, `error_class` | Upstream failures by kind; `error_class="success_wall"` counts walls read out of a `2xx`, `error_class="model_unsupported"` models refused by name (until then under `client_error`) |
| `router_failovers_total` | counter | `pool_id`, `from_provider`, `reason` (`rate_limited`\|`exhausted`\|`upstream_error`\|`timeout`) | Times a request moved to the next candidate |
| `router_accounts` | gauge | `provider`, `status` (`active`\|`disabled`\|**`cooling_down`**\|**`exhausted`**\|`needs_reauth`) | Accounts by status. `cooling_down` and `exhausted` are **separate label values and never summed** — one comes back on a clock, the other needs a human. Alert on them differently. An API key the provider refused is **not** `disabled` here (that word is the operator's; through v2.14.0 it read `disabled`): it is a re-tested `cooling_down`, told apart from a spent window by `router_credential_rejected` below |
| `router_breaker_state` | gauge | `account_id`, `phase` (`closed`\|`open`\|`half-open`\|`blocked`) | The breaker's own `phase()`, not the stored `status` above: `router_accounts{status="cooling_down"}` cannot say whether the reset has already passed. One series per account per phase, `1` for the current one and `0` for the rest, cleared and rebuilt every scrape so a deleted account stops reporting rather than reads stale |
| `router_credential_rejected` | gauge | `account_id` | `1` while an account is cooling down because the provider refused its credential — `cooldownReason: "credential-rejected"` ([05-routing-and-failover.md](05-routing-and-failover.md)) — `0` otherwise. **The human half of a cooldown:** such an account reads `router_accounts{status="cooling_down"}` and `router_breaker_state{phase="open"}` exactly like a spent window, because it is re-tested on a clock that doubles per refusal; this is what an alert for "a key needs fixing" keys on (through v2.14.0 the same account read `status="disabled"` / `phase="blocked"`). Read from the same health-overlaid snapshot as `router_accounts`, so an account the operator disabled reads `0`. One series per account, zeroed, cleared and rebuilt every scrape |
| `router_account_needs_reauth` | gauge | `account_id`, `provider`, `account_label` | `1` while an account's status is `needs_reauth`, `0` otherwise. **Alert at `1`**: `router_accounts{status="needs_reauth"}` counts such accounts per provider, this one names them. `account_label` is the operator's own name for the account, cut to 64 characters; whoever may read `/metrics` reads it, so set `METRICS_TOKEN` where that matters. One series per account, cleared and rebuilt every scrape. During a rolling update both processes report it: alert on `max by (provider, account_label)` |
| `router_breaker_probe_admissions_total` | counter | `result` (`admitted`\|`refused`) | Half-open gate decisions (`HealthStore.admitProbe`, pairs with `phase="half-open"` above). `admitted` is the one request that got the hold; `refused` is every other request behind it finding it already taken — not an error, the gate working as designed. Sustained `refused` under sustained `half-open` means requests are queuing behind one probe per recovering account |
| `router_quota_utilization` | gauge | `account_id`, `provider`, `window` (`five_hour`\|`seven_day`\|`seven_day_opus`\|`seven_day_sonnet`\|`overage`\|`spend_limit`) | Fraction (0..1) of a quota window consumed. `spend_limit` is a metered key's own spend cap (OpenRouter's per-key `limit`), read by `plan_quota_read`: absent for a key with no limit or an unreadable answer |
| `router_quota_reset_seconds` | gauge | `account_id`, `window`, `source` (`provider-reported`\|`estimated`\|`unknown`) | Seconds until reset. Absent for `exhausted` accounts — there is no reset to report |
| `router_quota_last_checked_timestamp_seconds` | gauge | `account_id` | When the utilization above was last refreshed. Read the two together or you are alerting on a stale number |
| `router_usage_queue_depth` | gauge | — | Pending `UsageRecord`s awaiting batch write, the batch held for its retry included. Rising depth means reporting lag, not request lag |
| `router_usage_admission_seconds` | histogram | — | Background usage admission transaction duration, including database pool and history-lock wait. Observed on successful and failed attempts; excludes the subsequent account last-used stamp |
| `router_usage_records_dropped_total` | counter | — | Records shed on queue overflow. Non-zero means the reporting path is behind; traffic is unaffected. A **different** failure from the one below, with a different fix: a bigger queue, versus a database that is up |
| `router_usage_write_failures_total` | counter | `disposition` (`retried`\|`discarded`) | Usage records the database refused. `retried` counts refused writes for records kept for retry (bounded by `USAGE_RETRY_BUFFER_MAX`). `discarded` counts records **gone**: a row bisected out as unwritable, or the oldest dropped when the retry buffer overflowed. Do not sum the dispositions for a loss alert |
| `router_claude_accounts_unowned` | gauge | — | Claude accounts this process does not own and so cannot use. Above 0 for the seconds a [release](09-deployment.md#a-release-under-local-same-node-shared-rwo-volume) hands them over. **Alert when it stays above 0 for two minutes**: the process before this one kept them, or this one cannot take them, and `/readyz` stays `200` because everything else is served |
| `router_sdk_subprocesses` | gauge | — | `claude` subprocesses running on this replica right now. Against `CLAUDE_SDK_MAX_CONCURRENCY` this is **memory in use**, not throughput — every one of them is a ~245 MB native binary ([09-deployment.md](09-deployment.md#sizing)). Per replica, like the gate itself. Counts the console's "Test now" probe too: it spawns the same process and takes the same slot |
| `router_sdk_subprocess_queue_depth` | gauge | — | Subscription requests **waiting** for a subprocess slot. Zero at any occupancy is a ceiling that fits; sustained depth is the signal to raise `CLAUDE_SDK_MAX_CONCURRENCY` (if RAM allows) or add a replica. Read it with the gauge above: full-and-empty is saturated-but-sufficient, full-and-queuing is not |
| `router_metric_series_dropped_total` | counter | `metric` | Observations refused because `metric` was at `METRICS_MAX_SERIES_PER_METRIC`. Starts at `0` for every other registered family, even if that family has no samples yet. The counter does not report refusals for itself. An increase means the named metric is under-reporting |
| `claude_fast_fallback_total` | counter | `reason` | Claude subscription requests fast mode handed to the Agent SDK. Each of the three reasons (`credential`, `model`, `profile`) starts at `0` at boot. A continuing increase for one reason indicates repeated fallback; the invoker also warns once per account and reason |
| `router_client_release_lookups_total` | counter | `release`, `outcome` | Lookups of the client release a gated model listing names (`codex-cli`: the latest `@openai/codex` on npm, which the ChatGPT/Codex listing sends as `client_version`), `success` or `failed`. A failed one fails that listing as `client_release_unresolved` and leaves every catalog as it was; the warn line names the URL and the fix. Both series of every release a driver declares exist at `0` from boot, so `increase(router_client_release_lookups_total{outcome="failed"}[2h]) > 0` catches the first failure |
| `routing_catalog_loaded_at_seconds` | gauge | — | Unix time the warm routing catalog last loaded. A failed periodic refresh keeps the last snapshot and logs `warm snapshot refresh failed`; alert when this falls more than a few `CATALOG_REFRESH_SECONDS` behind |
| `model_catalog_loaded_at_seconds` | gauge | — | The same for the warm model catalog |
| `process_resident_memory_bytes` | gauge | — | Resident set size of the router process, per scrape. A leak shows here per replica instead of only through cAdvisor |
| `router_event_loop_delay_seconds` | gauge | `quantile` (`0.5`\|`0.99`\|`1`) | Event-loop lateness **since the previous scrape** (`perf_hooks.monitorEventLoopDelay`, 20 ms resolution; `1` is the maximum). Absent for an interval with no reading rather than repeating a stale one. A blocked loop delays every request on the replica |
| `router_db_pool_connections` | gauge | `state` (`in_use`\|`idle`\|`waiting`) | Postgres connections against the fixed pool ceiling (`DB_POOL_MAX`, one pool for the admin plane, the scheduler's sweeps, and the off-path writers at once). **Approximated**, not read from the driver: postgres.js exposes no reserved/idle/waiting counts, so this counts concurrently in-flight statements instead (`packages/db/src/pool-metrics.ts`) — below the ceiling that is exactly the connections doing work, at or beyond it the excess is the driver's own internal queue admitting them one at a time. Sustained `waiting` is the signal to raise `DB_POOL_MAX` or find the query holding a connection too long |
| `router_task_*` | — | `task` | Background task health — see [Scheduled task visibility](#scheduled-task-visibility) |

**Usage-loss alert.** The queue-drop counter and both write-failure dispositions start at `0`
at boot, so an idle scrape exposes all three samples. A retry alone delays reporting; it is not
loss. Use this complete alert expression:

```promql
increase(router_usage_records_dropped_total[15m]) > 0 or increase(router_usage_write_failures_total{disposition="discarded"}[15m]) > 0
```

`increase()` still needs at least two scrape samples per series in the 15-minute window. To
see the first loss as an increase, Prometheus must scrape the baseline before the loss and
the higher value afterward.

**Failed-share alert.** Page when more than 5% of terminal client requests failed over
15 minutes, including caller, capacity, upstream and router failures:

```promql
sum(increase(router_request_outcomes_total{outcome!="success"}[15m])) / sum(increase(router_request_outcomes_total[15m])) > 0.05
```

This outcome-only counter has a zero baseline for every outcome, so a new runtime model or
key cannot hide the first failure. As with usage loss, Prometheus must scrape before and
after the increment; failures before the first scrape are not recoverable from `increase()`.
With no traffic the ratio is undefined and does not fire. Tune the threshold and window
to the deployment's alert policy.

**Overhead by size.** The serial profiles below show which stages grow with transcript size, but they cannot explain the production tail. `router_overhead_by_size_seconds` adds one bounded dimension, `body_size_bucket`, derived only from the request's byte length (`<32k`, `32k-128k`, `128k-350k`, `350k-1m`, `>=1m`, `unknown`; boundaries at the bench's 350 KB and 1 MB fixtures). It carries no transcript content, prompt text, session id or credential, holds no session state, and is observed from the usage recorder's background drain, so it adds no request work and no time-to-first-token. Compare its per-bucket p99 against the same path's `router_overhead_seconds` p99. A tail concentrated in the large buckets is consistent with size-driven work; a tail in `<32k` too calls for investigating shared overhead. Neither pattern identifies a stage by itself. The original series stays at two labels so `bin/bench` and the cardinality guards keep their exact contract.

**Synthetic session stage profile.** A local serial run on Bun 1.4.4 used the deterministic growing tool-call transcript from `apps/api/bench/transcript.ts`, Anthropic ingress and OpenAI Responses egress. Each size ran 20 warmups and 100 measured iterations; the table gives the median milliseconds of each separately timed stage, not the median of their sum. The staged output was checked byte-for-byte against `createTranslatedRequestBody(...).bodyFor(...)` on every iteration, with default egress options.

| Request bytes | Messages | UTF-8 decode | JSON parse | Ingress validation | Conversion | JSON stringify | UTF-8 encode |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 32,011 | 24 | 0.004 | 0.053 | 0.095 | 0.054 | 0.047 | 0.003 |
| 352,179 | 270 | 0.027 | 0.652 | 0.476 | 0.467 | 0.518 | 0.031 |
| 1,000,203 | 766 | 0.109 | 2.101 | 1.231 | 1.375 | 1.690 | 0.115 |

Parse, validation, conversion and serialization all grow on this fixture. This is not a production session, an end-to-end router profile, or a p99 measurement: it excludes preflight, routing, response processing, concurrency and event-loop contention. It does not explain the production tail or establish a production optimization; the size histogram is a prerequisite for that investigation.

**Claude Code session replay ([#734](https://github.com/developerz-ai/multi-ai-router/issues/734)).** Claude Code 2.1.304 ran with a fresh config and only the `Read` tool. A loopback Anthropic stub asked it to read 36 generated 140-line files, one per turn, then returned a final text response. The CLI assembled 37 streaming requests with the same `x-claude-code-session-id`; the messages were not built with `transcript.ts`. Only fixture bodies were captured. Replay removed `metadata`, replaced the sandbox paths with a fixed fixture path, and used one replacement session ID per sequence. No production traffic or credentials were used or kept.

On Bun 1.4.4 (Linux x86-64, Xeon E5-2630L v3, router `5f4af0a6`), all 37 requests were replayed in order through `POST /v1/messages` using `apps/api/bench/harness.ts` and its OpenAI Responses stream stub (four text deltas, 1 ms first-byte delay and chunk gap). Each of 20 warmup and 100 measured sequences ran serially. All 4,440 responses delivered translated text and `message_stop` without an SSE error, with one successful translate usage record each. The table shows per-stage median milliseconds at five points in the same transcript. Byte counts are for the sanitized bodies.

| Call | Request bytes | Messages | Read + scan | Routing | Decode + parse | Validate | Convert | Stringify + encode | SSE parse + convert | SSE emit + observe | Dispatch to upstream |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1,865 | 1 | 0.148 | 0.109 | 0.025 | 0.066 | 0.014 | 0.015 | 0.358 | 0.125 | 0.673 |
| 7 | 113,650 | 13 | 0.352 | 0.084 | 0.247 | 0.089 | 0.029 | 0.414 | 0.358 | 0.126 | 1.505 |
| 19 | 337,294 | 37 | 1.038 | 0.107 | 0.844 | 0.162 | 0.064 | 1.346 | 0.385 | 0.130 | 4.171 |
| 29 | 523,674 | 57 | 1.684 | 0.127 | 1.359 | 0.210 | 0.090 | 2.147 | 0.418 | 0.136 | 6.171 |
| 37 | 672,778 | 73 | 1.956 | 0.135 | 1.622 | 0.252 | 0.112 | 2.471 | 0.447 | 0.139 | 7.312 |

Temporary in-process timers bracketed `readTrackedRequestBody` in `orchestrator.ts` (including in-memory reads), then model admission through candidate planning and failover setup, before the attempt chain. In `translate-body.ts` the timers split UTF-8 decoding and JSON parsing together, `parseIngressRequest`, `requestFromParsed`, and serialization. Response timings sum the per-chunk and end-of-stream parser/translator and emit/observer spans in `relay-translate.ts`, not time waiting for the stub. Dispatch to upstream runs from `app.fetch` to stub entry and includes work outside the named spans. The column medians are independent and do not add up to that total.

For this read-heavy session, most of the growth was in re-encoding the request, reading and scanning it, and decoding and parsing it again for translation. Conversion itself stayed small (0.112 ms at the largest turn), as did routing. The reply shape was held fixed, so these SSE timings do not characterize long or tool-heavy responses. This isolates the local size effect, not the production p99: the replay had no provider, network on the replay path, database, or concurrent load. Use the size histogram to see whether the production tail follows the same size pattern before targeting an optimization; validation and request behavior are unchanged.

**Absent-success alert.** Use the boot-seeded outcome counter rather than runtime-labelled request tuples. To page when a deployment that normally serves stops serving, use
`sum(increase(router_request_outcomes_total{outcome="success"}[15m])) == 0 and sum(increase(router_request_outcomes_total[15m])) > 0`
(requests arriving, none succeeding). For each pool, the same expression on `router_pool_model_requests_total{result=~"success.*"}` covers the configured pool/model pairs.

<a id="label-discipline"></a>
Label discipline: no unbounded label values. `key_id` and `account_id` are bounded by the
deployment's own inventory; `session_id`, `request_id`, and user-supplied strings are **never**
metric labels — they live on the `UsageRecord` and in logs. `model` is the one label a client can
influence, and routing cannot bound it: an account that declares no models admits any string. On
the request series it is the requested name when an account declares or aliases it, when an
account's upstream lists it, or once an upstream has answered for it on this replica, and `other`
otherwise (`services/dataplane/served-models.ts`), so a typo loop or a hostile key cannot mint
series. A real model that no account declares or lists, and any name with a context tag
(`opus[1m]`), therefore reads `other` until its first answer after a restart. The usage series
(`router_tokens_total`, `router_cost_basis_total`) see only attempts, so there every name waits for
that first answer. An answer is a success, or any measured output: a stream that broke after it
began still names its model. The label is also truncated to 64 characters. `router_upstream_ttfb_seconds`
labels the upstream model name only on a successful attempt, which bounds it by the models the
deployment's accounts actually serve, under the same 64-character cut. Each metric caps
series created by observations at `METRICS_MAX_SERIES_PER_METRIC` (default 4096). Explicit zero
baselines for known counter labels are separately bounded by their label inventories and do
not use that budget or count as refusals. Runtime-labelled request, upstream and failover counter tuples still
appear only when observed. The first refusal logs a `warn` naming the metric; every refusal
counts on `router_metric_series_dropped_total{metric}`.

### Where the numbers come from

Recording is off the critical path by construction, and reading the series correctly depends on
knowing which clock each one is on:

| Series | Fed from | Reads as |
|---|---|---|
| Everything per **attempt** (`router_upstream_*`, `router_tokens_total`, `router_cost_basis_total`, `router_overhead_seconds`, `router_failovers_total`) | The usage recorder's **batch drain** — the same background pass that writes the rows | Lags a scrape by at most one flush interval. Never costs a request anything |
| `router_requests_total`, `router_request_outcomes_total`, `router_request_duration_seconds` | Once per client request, where the request ends | Duration is measured to the response being handed back. A **streamed** body drains after that, so a streamed sample is time-to-response, not time-to-last-token — never average the two `streamed` label values together |
| `router_accounts`, `router_breaker_state`, `router_credential_rejected`, `router_account_needs_reauth`, `router_quota_*`, `router_usage_queue_depth`, `router_sdk_subprocess*`, `router_price_overrides_loaded_timestamp_seconds` | Sampled **per scrape** from the same warm state the request path reads | Cannot disagree with the router about which accounts are cooling down, or about how many subprocesses it is holding. A gauge mirrored on every acquire would put bookkeeping on the path the gate exists to bound |
| `router_price_table_asof_timestamp_seconds` | Set once at construction | The date is compiled into the image; nothing at runtime can move it |
| `router_task_*` | Each settled scheduler tick | `skipped_locked` (held task exclusion, or an interval another replica already covered) and `skipped_capacity` (local session capacity) record no duration/items and leave the failure streak alone |
| `router_pool_roster_drift` | Each settled `pool_roster_check` tick, **replaced wholesale** | The whole of what is drifted right now, not an increment: a repaired drift drops its series on the next run and a clean roster exports none. A **failed** run leaves the previous series in place rather than reporting clean |

Two deliberate absences. `router_overhead_seconds` has no sample for a request rejected before an
egress path was chosen — there is no `path` to report, and inventing another label value to hold
"none" would put router-only failures in the same series operators use to compare passthrough with
translation. And `router_failovers_total` counts a hop only once a **later** attempt of the same
request reaches **another** account and so proves the router moved on: asking the same one again (a
reset, an overload, another `free` model) is no hop. A chain that gave up leaves its final
failure uncounted, and so does the router's own refusal behind it: it moved nowhere. Requests that failed outright are counted by `router_requests_total{outcome}`.

### What "excluding upstream" excludes

`router_overhead_seconds` is `totalMs - upstreamMs - bodyReadMs - recoveryWaitMs` for the request so
far. `recoveryWaitMs` is the time a request slept waiting out the router's own recovery hold
(`RECOVERY_REQUEST_WAIT_MS`, `RECOVERY_PROBE_WAIT_MS`): a deliberate wait, not router work, which
otherwise put prod's passthrough p99 on the waiter's 250 ms grid (plan 101, 12.4). It has no
series of its own yet; the `waiting for a recovery permit` / `riding a recovery probe in flight`
log lines count it. On a streamed reply
**the drain counts as upstream time**. Relaying is waiting, not working: the router is a pipe from
the first byte to the last, and charging a two-minute completion's stream to the router would put
generation time in the one series that exists to keep generation time out. What is left is the work
either side of the wire — key verification, session resolution, the health snapshot, selection, the
egress plan, header swapping, relay set-up, and the usage enqueue.

`upstreamMs` is the sum of one **span per attempt**, and both of its ends are exact. It opens when
the transport is handed the request — *after* the body for that attempt exists — and closes on the
attempt's verdict, or, for the attempt that succeeded, on its last relayed byte. So the conversion a
`translate` candidate needs, the alias rewrite a renamed one needs, and a credential that spent time
failing to decrypt all stay on the router's side of the subtraction. That boundary is what makes the
`path` label mean anything: a span opened at the *attempt's* start would subtract the conversion from
the very number `path="translate"` exists to price, and report the router's most expensive path as
its cheapest. An attempt that never reached a transport at all — an unreadable credential, a body
with no faithful conversion — waited on nothing and charges nothing. The exception is a Claude
attempt that queued for a slot first: that wait is charged, whatever came of the attempt.

The invariant that follows is what the tests assert: a request whose upstream took 400 ms records a
`routerOverheadMs` in single digits, not 400-and-change, and one whose conversion took 30 ms records
those 30. `router_overhead_seconds` and `router_upstream_duration_seconds` are complements over one
wall clock, never two views of the same milliseconds — and if they ever start to double-count, the
overhead number is the one that has gone wrong, because upstream time is the number with an
independent witness.

### Verifying the budget

The budget in [01-architecture.md](01-architecture.md) is two claims, and they need two
measurements, so `bin/bench` reports them as two tables:

| Claim | Measured as |
|---|---|
| **< 5 ms added p99** | Measured per request and unrounded, as how late the router made it: its time before it called the in-process stub upstream, plus the worse of two delays — its time after the upstream's last byte, and the latest any stream token reached the client after the stub released it. Lateness, not CPU: per-token delays are not summed, because a client does not wait for them in series. `router_overhead_seconds` is scraped from `GET /metrics` beside it and must have recorded every request, because the series is what alerts; its sample count and mean are printed as a cross-check, and the verdict is held to the measurement |
| **Zero added time-to-first-token** | How long the client waited for its first byte from the moment it sent the request, less how long the stub took to produce one once the router called it. Its **p95 is held to `--ttft-budget-ms` (default 2 ms)**. A first client byte arriving *after* the upstream's last is the extreme case — a relay that buffered — and fails by that name instead of as a slow percentile |

Every non-SDK egress path is covered, streamed and not: byte passthrough to an Anthropic account,
translation to a Chat Completions account, and translation to a Responses-API account — the wire a
ChatGPT/Codex account answers in, and the most expensive translation in production. The Agent-SDK
path is excluded: it spawns a subprocess per request and is the budget's labeled exception.

The default 1 KB `"x"` prompt is the routing scanner's one fast path, so on its own it proves
nothing about a real request (the 10-02 bench read 5.0 ms where prod read 38–82 ms at the same
size). The scenario list therefore also drives prod-shaped bodies built by `bench/transcript.ts` —
a cached system prompt, tool schemas, and a transcript of `tool_use` edits answered by
`tool_result` source text — at 350 KB (non-streamed, and streamed over 200 chunks), 1 MB, and
translated at 350 KB to both translated wires, plus a ~62 KB non-streamed answer just under the
64 KiB success peek. Two more drive a coding agent's 500 KB conversation on chat completions, which
is most of a busy router's traffic: passed through to an account with provider preferences, and
streamed from a Claude subscription over direct HTTP.

Three more scenarios exist because a one-account, idle router is not what serves traffic. One
gives the app a deployment-sized roster — 31 accounts of one provider in 11 pools, with a key
scoped to those pools — so the candidate intersection of non-negotiable 6 is computed on every
request. One keeps 32 long streams in flight on that roster while short requests are measured: a
request in production shares its event loop with generations being relayed chunk by chunk, and that
is where a tail comes from. The background streams are load, never samples.

The transcript scenarios run at most two requests at a time and a fifth of `--requests` (the
200-chunk stream: four at a time, a tenth). The bench reports per-request cost, which only holds
while offered load sits well under what one event loop retires; a 350 KB body costs milliseconds of
CPU where a 1 KB prompt costs microseconds, so eight of them against a 20 ms upstream is a
saturated loop and what that measures is its queue.

A measurement is only worth reading if it was taken on the runtime this code ships on, so the
`bin/bench` wrapper checks the pinned runtime before the benchmark runs: it calls the repository's own
runtime contract (`bin/lib/require-bun`, which compares `bun --version` against `.bun-version`) and
exits non-zero on a mismatch. A budget is therefore never measured on a Bun the test suite and the
released image never ran on.

**Why the two claims are read at different quantiles.** Both are raw sample series timed
on one event loop. Overhead is a whole-request difference between two long spans, and its p99 is the
number the non-negotiable names. Added TTFT is one short interval across an async relay: its p50 and p95 move under 15% between runs on an idle box, while its **p99 was measured
moving 0.56 → 4.03 ms across four consecutive runs of identical code**. That tail is the scheduler,
not the router, and gating it would fail runs for being unlucky. p95 gives up nothing, because every
way the router can actually add time to a first token — buffering the relay, awaiting Postgres or a
body parse before forwarding, a translation that accumulates before it emits — charges *every*
stream and moves p50 and p95 together.

Two things an earlier form of these measurements could not see, and why each is taken the way it
is. Subtracting the upstream's whole span from a request's wall time hides everything the router
does *between* chunks: translation that finishes before the next chunk arrives does not lengthen
the request, it only delays the token it was done on. So every text delta the stub sends is
numbered, the stub records when it released each and the driver when it read each, and the worst of
those delays is part of the request's overhead. And measuring first-token time from the upstream's
first byte hides everything the router does *before* it calls the upstream — auth, the body scan,
selection, translating the request — which is most of what it does; a router that spent 3 ms there
added 3 ms to every first token and reported zero. It is therefore counted from the request's start.
The arithmetic is `bench/clocks.ts`, pure, and tested with chosen timestamps.

A scenario that names background load must have had it: the stub counts the background streams the
router has open, the driver does not send a measured request until all of them are in flight, and a
scenario whose measured requests met none fails by that name.

Why the verdict stopped reading the histogram. `router_overhead_seconds` is fed
`routerOverheadMs`, an integer column, into eight buckets. A quantile read off it is therefore a
bucket edge: every scenario whose requests rounded to 0 ms reported p50/p95/p99 of
0.250/0.475/0.495 ms whatever it cost, and anything landing in the 2–5 ms bucket read close to
5 ms. That is a stable number that measures nothing — it cannot tell 0.1 ms from 0.9 ms, and it
kept the bench an order of magnitude under what production recorded for the same request shapes.
The measurement is taken with clocks in the bench's own process instead, the same way added TTFT
always was; the series is still scraped, and a scenario whose series recorded nothing fails by
that name. The series also under-reads one thing the measurement sees: a non-streamed answer's body
is read inside the span the router counts as waiting on the upstream, so the cost of observing a
large answer never reaches `routerOverheadMs`.

One honesty note the design keeps. Concurrency against a fast stub is load-shaping, not realism: an
upstream that answers instantly saturates the event loop, and the queueing that follows is
genuinely time in the router. The defaults sit well under saturation; raising `--concurrency` or
dropping `--first-byte-ms` measures the saturation point instead, which is a fair thing to want and
a different thing to read.

`bin/bench` exits non-zero when either claim breaks, which makes it usable as a gate. It is
deliberately **not** part of `bin/check`: a timing measurement on a shared CI runner is a flaky
test, and a flaky gate is one people learn to skip.

### CI: a report, not a gate

`.github/workflows/ci.yml` runs a `bench` job after `test`, on the same shared GitHub-hosted
runner as everything else. It never fails the build — the step is `continue-on-error: true` — for
the same reason `bin/bench` stays out of `bin/check`: a shared runner's jitter is not a signal
worth blocking a merge over, and a gate nobody trusts gets ignored.

What it produces instead:

- **`bin/bench --json --baseline bench/baseline.json`** — runs the harness and prints its normal
  verdict plus a `delta` block comparing every scenario's measured overhead mean and p99, and every streamed
  scenario's added-TTFT p95, against the numbers committed in `bench/baseline.json`. Both halves of
  the budget: a regression that stays under an absolute ceiling still deserves to be visible on the
  PR that introduced it.
- The JSON is written to the job's **summary** (visible on the PR, no log-diving) and uploaded as
  the `bench-report` **artifact** (30-day retention), so a trend across PRs is one download away.

`bench/baseline.json` is a committed, versioned file (`{"version": 3, "budgets", "rows": [...]}`)
— not derived at CI time — so the delta is against a number a human chose to keep, not against
whatever the previous run on a possibly-noisier runner happened to produce. A baseline written by an
older format is **refused**, not silently diffed: a version-1 file predates the added-TTFT ceiling
and carries no p95 to compare, so comparing against one would report "no drift" for precisely the
number that had until then gone unwatched.
A version-2 file is refused for the same reason: its overhead numbers are histogram bucket edges,
and a delta between a bucket edge and a measurement is not a delta.

**Re-baselining**, after an intentional performance change (or before cutting a release, alongside
a `bin/bench` smoke run):

```
bin/bench --write-baseline bench/baseline.json
git add bench/baseline.json
git commit -m "bench: re-baseline after <why>"
```

Run it locally, not in CI — the same "shared runner is noisy" reasoning that keeps the job
non-blocking means a runner-generated baseline would just be next week's false regression. State
*why* the numbers moved in the commit message; the diff itself only ever shows *that* they did.

### CI: the advisory gate

The `advisory` job in `.github/workflows/ci.yml` is the opposite deal from `bench`. It runs
`bin/advisory` — the live OSV.dev assessment over the resolved packages in `bun.lock` — and it
**fails the build**: there is no `continue-on-error` on that step, so an advisory affecting the
dependency set turns the default branch red. The reasoning that keeps `bench` non-blocking does
not apply here: a shared runner's jitter is noise about the measurement, while an advisory is a
fact about the tree — and a fact that changes without a commit is exactly what a gate exists to
catch.

The job writes the report into the **job summary** — its `status` field, read with `jq`, so a
reviewer sees `clean`, `finding` or `unavailable` without reading the log — and uploads the report
file as the `advisory-report` **artifact** with `if: always()`, so every outcome leaves evidence
behind: a clean run, a finding and an assessment that could not complete each write a report.

The authoritative rules — the three outcomes and their exit codes, why an unavailable assessment
is red rather than a clean pass, and why the check is a CI job rather than part of `bin/check` —
live in [07-security.md](07-security.md#dependency-advisories).

## Structured logging

JSON lines to stdout, one object per event. The container logs; shipping them is the operator's job.

| Field | Always present |
|---|---|
| `ts`, `level`, `msg` | yes |
| `requestId` | yes on any request-scoped log — the same id joins client request, every upstream attempt, and every `UsageRecord` row |
| `component` | yes (`transport`, `routing`, `provider`, `translate`, `scheduler`, `admin`) |
| `accountId`, `keyId`, `model`, `attempt`, `durationMs`, `status` | when in scope |
| `actor`, `actorKind`, `says`, `clientIp` | on the transport line of an `/api/admin/**` or `/v1/connect/*` request only — see below |

Every candidate the request chain drops without an upstream attempt logs one `info` line, `candidate dropped without an upstream attempt`, with `accountId`, `attempt`, `reason` (`half-open-probe-in-flight` | `hung-model-held` | `recovery-admission-refused` | `preparation-failed`) and, for a preparation failure, `errorClass` (the error class name or failure kind — never a message). Through v2.22.0 these drops were silent or debug-only, so a request that answered `429` while an account sat in scope could not be explained from the log.

A model held off an account because it stopped answering logs one `warn` line per hold, `event: "model_hung"`, with `accountId`, `provider`, `upstreamModel`, `strikes` and `heldUntil` ([05](05-routing-and-failover.md#a-model-that-takes-requests-and-never-answers)).

| Level | Used for |
|---|---|
| `error` | A request the router could not serve; a failed OAuth refresh; a decrypt failure; a scheduled task that threw |
| `warn` | A failover, a circuit breaker opening, an account entering `needs_reauth` or `exhausted`, a rejected translation, a translation that dropped fields, a shed usage record |
| `info` | Exactly one transport line per client request: `request completed`, or `request failed` at the error handler's level for a request it rendered — never both. A successful request to a `LOG_QUIET_PATHS` path (the Prometheus scrape included) drops to `debug`; a failing one does not. The line is written when the response **settles** — its last byte written, or the client gone (`closedByClient: true`) — never between the handler returning and the headers going out, so its cost is off the time-to-headers path. A `HEAD` has no body to settle and is written at once. `durationMs` is therefore the whole response; a streamed one also carries `streamed: true` and `timeToHeadersMs`. One line per scheduled task run; startup and config summary |
| `debug` | Selection decisions, candidate sets, translation event counts |
| `trace` | **DEFERRED** |

Three lines say *why*, not only *that* — each was once a class name and a status, which in a week
of production told an operator nothing:

| Line | Carries |
|---|---|
| `request failed` (`transport`) | The request's one transport line when it failed — the completion line's `method`, `path`, `status` and timing, plus `errorClass`, `errorCode`, and **`error`**: the thrown `RouterError`'s whole `cause` chain, innermost first, scrubbed and bounded by the logger's `Error` rendering. Every `RouterError` message is router-authored and is already the client-facing body, so the line learns nothing the caller was not told — it just becomes findable. A `translation_failed` line names the field that was refused. A `key_revoked` line carries `keyPrefix`, the eight characters after `mar_live_`, and `keyId`/`keyName` for an expired key. The line also carries what the request said about its body, by allowlist — `content-type`, `content-encoding`, `content-length`, `user-agent`, beside the session and client headers every completed line has — so an empty body, a compressed one, and the wrong content type are told apart without a packet capture. Values are bounded to 200 characters; no credential-bearing header is on the list. |
| `upstream attempt failed` (`transport`) | `accountId`, `attempt`, `status`, `failureKind`, plus **`signal`** (which classifier rule decided — `http-status:429`, `claude-sdk:unclassified`), **`reason`** (the router-authored sentence), and **`upstreamMessage`** (the provider's or the SDK's own words, scrubbed first and then bounded to `LOG_REASON_MAX_CHARS`, as on `upstream stream failure`: the Agent-SDK path hands this line an unredacted message, and a credential cut before scrubbing could leave a fragment. Up to 64 KiB the whole message is scrubbed; past it, the scan ends at the last whitespace before 64 KiB, so no credential's secret part straddles the cut (a message with no whitespace in its first 64 KiB logs only `…`). A cut never splits `[REDACTED]`, and the quote fits the bound after the logger's own pass). The line also carries the **refusal evidence** that tells a real at-once limit from a wrapper problem (#509). Every field is absent where it does not apply, never `null`: **`inFlight`**, the requests in flight on this account when the refusal landed, counting the refused one (per replica): on the Claude fast transport the account gate's held count read inside `refuse()` while the refusal still holds its slot, and on an HTTP driver the health store's count, read before the attempt gives its own back. It is absent everywhere else on Claude (a thrown failure, a non-refusal error `Response`, the Agent SDK), where the slot can be released before the line is written and a lone refusal would read `0`. **`transport`** (Claude only), `fast` or `sdk`: the invoker that produced the outcome, never the code path the log sits on. Each invoker reports when it starts its upstream attempt, and the last report wins, so a fast fallback onto the SDK logs `sdk`. **`model`**, the model name sent upstream: the fast transport's resolved model without its `[1m]` tag, the SDK's `invocation.model`, an HTTP driver's model after the account's alias map. **`upstreamRequestId`** (`request-id`, else `x-request-id`), **`retryAfter`** (raw `retry-after`) and **`rateLimitHeaders`** (every header whose name contains `ratelimit`, plus Codex's `x-codex-primary-*` / `x-codex-secondary-*`; absent when none match): read off the upstream's own response on an HTTP driver, and captured inside `refuse()` on the fast transport, whose synthesized error keeps only `retry-after`. Absent on every other Claude path. A tokens-limiter header (`anthropic-ratelimit-tokens-*`, `x-ratelimit-*-tokens`) keeps its key and logs `[REDACTED]`, because the logger redacts any key naming `token`; the requests limiter and the unified windows keep their values. Header values pass `redactValue`. **`scrubRules`** (Claude only), the names in table order of the harness-fingerprint rules (`scrub.ts`) that changed the system prompt sent: `[]` when the scrub ran and nothing matched, absent when it never ran (no system text was sent, including a fast request whose only system entry is its own native billing header). Since #515 the fast transport scrubs a native request's other system text too, so a native billing header beside harness text logs its rules. Rule names, never prompt text. **The structured-output and server-tool refusals** (`claude-sdk:structured-output-unsupported`, `claude-sdk:server-tool-unsupported`, refused in `readSdkRequest` before any invoker reports) write this line with none of `transport`, `model`, `inFlight` or `scrubRules`. A lease refusal and a client abort before the attempt starts write no such line at all. |
| `upstream stream failure` (`relay`) | `accountId`, `errorClass` (the attempt's closed `errorClass`: a driver hook's signal such as `codex:stream-error:invalid_prompt` or `minimax:base_resp-1008`, or the driver rule that named the error, such as `openrouter:request-refused`, else `upstream_protocol_error`, `upstream_incomplete`, `upstream_error` or `upstream_timeout`), and `upstreamMessage` (the upstream's words, as the driver hook or the error frame states them, redacted by `logging/redact.ts` and then cut to `LOG_REASON_MAX_CHARS`; absent when no frame stated any, e.g. a mid-stream transport failure). One line per failed relay, written after the breaker update and the usage row. The verdict is the first one the relay captured, so a Codex refusal followed by a client cancel logs the refusal, not `client_cancelled`. |
| `translation dropped fields` (`translate`) | `ingress`, `egress`, `dropped` (the full count), and `fields` — up to twenty `<path> <reason>` entries, structural only (field paths, tool names, block types, media types; never a value from the body). One line per conversion, not per field. Rationale: [06 § Known lossy edges](06-protocol-translation.md#known-lossy-edges). |

**An admin request's line names its caller** (multi-ai-router#456). The `request completed` /
`request failed` line of every `/api/admin/**` request that reaches the guard or the sign-in routes
(`/api/admin/auth/**`) adds the fields below. A path no admin route group claims (a `404`) reaches
neither, and its line carries none of them:

| Field | Value |
|---|---|
| `actor` | the audit row's `actor`: the session's username, `admin-api-token`, or `anonymous` on a sign-in route |
| `actorKind` | `session` \| `api_token` \| `anonymous` |
| `says` | the `X-Admin-Actor` header as the audit row stores it (trimmed, redacted, capped at 200); absent when none was sent |
| `clientIp` | the client address, resolved under `TRUST_PROXY` / `TRUST_PROXY_HOPS` as the audit row resolves it |

They are the same strings the audit row stores, taken from the request's audit context, so a log
line and a row join on `requestId` and agree. A request is logged with its caller whatever its
answer — a `409` the route refused writes no audit row, and this line is then the only record of who
tried. A request the guard refused (`401`, a router key presented to the admin plane included) was
never accepted as anyone, so its line carries `clientIp` and no `actor`, `actorKind` or `says`: a
name it declared is not repeated as if it had been. The one exception is a guarded route under
`/api/admin/auth` (`/session`, `/logout`): it runs inside the sign-in context, so a refusal there
logs `actor: anonymous` / `actorKind: anonymous`, with `says` if the header was sent — the same
caller a sign-in attempt's audit row records. Absent fields are absent, never `null`. The
data plane (`/v1/**`) mounts none of this, and its lines are unchanged; the one exception is a client
asking for its first key (`/v1/connect/*` and its discovery document), whose lines carry `anonymous`
and the address. The OAuth callback
(`/admin/accounts/oauth/callback`) is not under `/api/admin/` and carries none of them either.

**Never logged, at any level:** request or response bodies, so no prompt and no answer, with one
exception: a refused request's line quotes the provider's own error message, cut short, and a provider
may repeat part of the request in it ([What is stored, and what is not](07-security.md#what-is-stored-and-what-is-not)).
Also never: router key values,
upstream credentials or tokens, OAuth `code` / `state` / `code_verifier`, cookies, `Authorization`,
`x-api-key`, and `x-goog-api-key` headers. The redactor also catches a credential that arrives under
an honest-looking field name — JWTs, `postgres://user:pass@host` connection strings, a key in a
query string, `Bearer` and `Basic` header values, the vendor key shapes (`sk-`, `AIza`, `ghp_`,
`xai-`, `gsk_`, `csk-`, `oc_sk_`, `nvapi-`, `tgp_v1_`), the bound values of a failed database
statement, and a provider key-management URL's key hash (`…/keys/<32+ hex>`, OpenRouter's
key-limit refusal quotes one; the hash names the credential, so it is credential material). Redaction is default-on and is a tested unit — see
[07-security.md](07-security.md).

**A query-string credential is redacted whole, `@`-tail included.** Both redactors first
scrub ambiguous `scheme://X:Y?…@…` text, preserving only the scheme.
Numeric `Y` is not exempt: `postgres://user:1234?key=1@host` and
`postgres://user:pw?TAIL@host` both become `postgres://[REDACTED]`. This intentionally loses
host:port diagnostics on @-bearing queries without an intervening path: they are indistinguishable
from userinfo. The check runs before query redaction can erase that evidence.

That scrub stops at a nested `scheme://`. A tail that is a URL of its own —
`postgres://u:p?x=@postgres://v:a"…"@db` — carries userinfo of its own, and swallowing it whole
took the `://` with it: the userinfo rule then had no anchor to end on and the nested password
reached the line in the clear, where the previous release's rule had removed it. The nested URL
is handed to the query and userinfo rules instead, so its credential is scrubbed and only its
host survives.

Otherwise the query rule runs before userinfo and consumes credential values whole. Neither later
userinfo rule crosses `?`. No-port `postgres://db?password=Ab:cd@ef` and
`postgres://db?password=x@y` become `postgres://db?password=[REDACTED]`.
Credential parameter names end in `key` / `token` / `secret` / `password` (`api_key`,
`access_token`), or are `passwd` / `pwd` / `code` / `code_verifier` / `state`.

Four properties of the redactor are load-bearing enough to state:

- **A child logger's bound fields are scrubbed once, when it is made.** Redaction is per top-level
  field, so the line is identical to scrubbing the merge on every write. Field-name verdicts and
  short values found clean are remembered (bounded), so the repeated `method`/`path`/header values
  of a transport line cost a lookup, not eighteen regex scans.
- **The whole line is covered, `msg` included.** Every call site passes a constant message today;
  the scrub is there so the day one interpolates an upstream's reply, the guarantee above still
  holds.
- **Field names match with `-` and `_` stripped.** `api-key`, `api_key`, and `apiKey` are one
  field, and so are `encryption_key` and `encryptionKey` — a call site cannot open a hole by
  picking the separator the list happens not to carry. There is deliberately no bare `key` marker:
  `keyId` and `keyName` are on every request-scoped line and are how an operator reads it.
- **It fails closed.** The walk stops at four levels of nesting and redacts whatever is below.
  `Error`, `Map`, and `Set` values keep their payload somewhere `Object.entries` cannot see, so
  each is unwrapped and scrubbed rather than serialized as an empty object.
- **An `Error` field is its whole `cause` chain, innermost first.** Flattening an error to its
  outermost message institutionalizes wrapper-only logging: an ORM wrapper's message names the
  *statement* it refused while the driver's complaint sits one `cause` down. The shared
  `describeError` helper in `packages/core` joins the chain innermost-first — so truncation eats
  the wrapper's statement text, never the root complaint — and reads an `AggregateError`'s
  `.errors` (its own `message` defaults to `""`; a multi-address connect refusal, i.e. a Postgres
  outage, is exactly that shape). Redaction runs before the length cap, so a cut can never split a
  credential and leave its tail. `LOG_REASON_MAX_CHARS` bounds how much of a described chain a
  `reason` field quotes.

### `exhausted` re-test

An `exhausted` account is capacity only a human restores, and the router re-tests it on the bounded
clock rule 7 gives it ([05-routing-and-failover.md](05-routing-and-failover.md#the-bounded-exhausted-re-test)):
first after `EXHAUSTED_RECHECK_FIRST_MINUTES`, then doubling to `EXHAUSTED_RECHECK_MAX_MINUTES` —
stopping one `COOLDOWN_RECHECK_INTERVAL_MINUTES` timer-and-two-runs span (jitter included, plus
bounded task work after an early re-test and before a late successor) below that cap, because both
actual re-tests must still land inside the bound.
Every re-test writes **one `warn` line, `exhausted account re-tested`**; a re-test that could not run
writes `exhausted account re-test failed` at `error`. Alert on the first: a line that keeps coming
back for the same `accountId` is a balance still waiting on a top-up.

| Field | Meaning |
|---|---|
| `accountId` | The account re-tested |
| `provider` | Its provider |
| `retest` | How many re-tests this replica has spent on it since it went `exhausted` |
| `nextRetestAt` | ISO instant of the next re-test if this one does not bring it back |

### Subscription login renewal

A Claude subscription's login (its refresh token) dies roughly four weeks after the last
interactive login, and only a re-login moves it. `login_lifetime_watch` writes **one line per
subscription per day** while it is inside `CLAUDE_LOGIN_RENEWAL_WARN_DAYS` — the scheduler resumes
the daily interval from the last recorded run, and a second replica skips an interval already
covered (`oncePerInterval`), so neither repeats it.
Alert on this line; it is the operator's lead time to plan the browser logins.

| Field | Meaning |
|---|---|
| `msg` | `claude subscription login renewal due` (`level: warn`, `component: scheduler`, `task: login_lifetime_watch`) |
| `accountId`, `label` | Which subscription |
| `renewsAt` | ISO instant a browser login is due |
| `renewsAtSource` | `reported` (the CLI's own `refreshTokenExpiresAt`) or `estimated` (last interactive login + `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS`) |
| `daysUntilRenewal` | Whole days left, floored, `0` once due |
| `lastLoginAt` | The interactive login the estimate counts from, or `null` |

Not warned: `needs_reauth` and `disabled` rows (they have their own signals), blanked credentials,
and subscriptions whose deadline is `unknown`.

The access-token keepalive (`credential_keepalive`) writes, per turn it spends:
`claude credential refreshed by keepalive` (`info`) or `claude keepalive turn did not refresh the
access token` (`warn`, then backed off for `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_RETRY_MINUTES`), each
with `accessExpiresAtBefore/After`, `loginExpiresAtBefore/After` and `loginExpiryMoved` —
timestamps only. The field names avoid `token`, which the redactor masks by name. Each tick with a due
account ends in one `credential keepalive` line: `due` is every due account, `skipped` those whose turn
background admission declined, `probed` the turns that ran, and `deferred` the due accounts nobody
looked at because the batch had run (`outcome: partial`).

Both metadata tasks write `credential owner cannot be launched for this account` (`error`) when an
account's owner process could not be spawned because its directory or the helper is missing, with
`accountId`, `provider`, `reason` (which names the path) and `statusChangedTo` (`needs_reauth`, or
`null` when the row was already parked or disabled). The audit row is an `account.updated` with
`source: "credential_owner"`.

One logger runs before this one exists: the boot-time migration logger in `packages/db` writes
JSON to stderr directly, and it scrubs its own lines (connection-string userinfo, obvious key
material — `scrubCredentials` in `packages/core`) because a connect failure at that moment echoes
`DATABASE_URL` back, credentials included. It applies the same ambiguity guard and query-string rule as the server
redactor: numeric ambiguous userinfo and non-credential query tails are scrubbed, and query
credentials lose their entire @-bearing value. Both take the same parameter names, and both stop
the ambiguity guard at a nested `scheme://`, so a URL inside the ambiguous tail is handed to the
same query and userinfo rules and its own credential is scrubbed. The boot path
also redacts query names it previously ignored (`?job_key=build-42` → `?job_key=[REDACTED]`).
Ambiguous userinfo loses its host and query diagnostics; a DSN with no query string keeps its host.
A port-plus-@ path still loses its host — the price that predates this fix.

## Error tracking (GlitchTip)

Opt-in error tracking against the self-hosted GlitchTip instance — a Sentry-protocol backend, so
the router speaks Sentry to it. `SENTRY_DSN` unset (the default) and the SDK is never initialized:
a dev, test, or CI boot ships nothing and `captureException` is a no-op without a transport. Set
the DSN and 5xx errors leave the process tagged with `release`, `environment`, and the request's
`errorClass` / `status` / `path` / `errorCode`. **4xx never leaves** — an exhausted account, a scope
violation, a rate limit is an operational state, not a defect, and stays in the logs.

The credential-leak rule above applies just as hard here. Automatic collection of user identity,
cookies, HTTP headers/bodies/query parameters, AI inputs/outputs, MCP tool inputs/outputs,
database payloads, queue arguments, frame variables and source snippets is explicitly disabled
with `dataCollection`; Sentry 11's
expanded collection defaults cannot opt those surfaces back in. Explicit capture values still need
scrubbing, so `beforeSend` is the **same redactor**
the structured log uses (`logging/redact.ts`), not a second one; one scrubbing set covers both
surfaces. Unit tests (`test/unit/observability/sentry.test.ts`) preserve stack metadata while
scrubbing credentials; an isolated real-SDK transport test (`test/integration/sentry-transport.test.ts`)
also inspects serialized envelopes, including linked exceptions and explicit capture data, and
`test/integration/failed-query-values.test.ts` sends real failed statements through it. Its
transport writes only to memory, and synthetic HTTP traffic stays on localhost. The redactor's
known boundary carries over unchanged: a credential is caught by field name or by a recognisable
value shape (`sk-`, `Bearer`, JWT, connection string, vendor prefixes), not by guessing at bare
free-text values with no prefix.

Two properties hold the overhead budget ([06](06-protocol-translation.md), non-negotiable #8):

- **Tracing is off** (`tracesSampleRate: 0`, `enableOpenTelemetrySetup: false`), including when
  `SENTRY_TRACES_SAMPLE_RATE` is inherited from the host. `traceLifecycle: "static"` also prevents
  automatic span-streaming integration setup. Trace propagation targets are empty.
  `enableRuntimeChannelInjection: false` prevents NodeClient's independent registration of
  runtime diagnostics-channel injection even when the integration defaults are disabled.
- **Integrations are explicitly allowlisted**, with SDK defaults disabled. `bun.lock` holds
  `@sentry/bun` to one exact version, and the surviving allowlist is named — the transport test pins the same six runtime names:
  `EventFilters`, `FunctionToString`, `LinkedErrors`, `Dedupe`, `Context` (machine context) and
  `Modules` (module versions). The SDK's crash integrations are not among them: the router's own
  handlers log and capture an uncaught exception and an unhandled rejection, where the SDK's took
  the error before a failed statement's values were dropped and printed a rejection raw. The SDK's
  own default set — request data, HTTP, `fetch` and `Bun.serve` instrumentation — is turned off
  with `defaultIntegrations: false`. The client copies the whole init object into its options, so
  the `false` the transport fixture reads back is the router's own option echoed back, not a value
  the SDK resolved on its own. The guard against an upstream default is the **installed**
  integration set, read from the client's own registry and pinned to the same six names, so an
  upstream default that adds or renames a request-path integration fails by name — together with
  the fixture's proof that global `fetch` and `Bun.serve` stay unpatched and no
  `sentry-trace`/`baggage` header leaves the router.
  Framework, AI, database and console instrumentation are excluded. Errors are captured explicitly
  in the Hono error handler on the 5xx path. Stack file/function/line metadata survives; source
  snippets and automatic locals are excluded.

SDK logs and metrics are dropped by their final send hooks, and client reports/session tracking
are disabled. The transport carries error envelopes only. Attachments are not used; `beforeSend`
does not promise to scrub arbitrary attachment bytes. These controls preserve ordinary error
envelopes for GlitchTip; upstream's Sentry self-hosted compatibility statement alone does not
establish support for a particular deployed GlitchTip version.

## Audit events

Append-only. Admin-plane events only; the data plane produces usage records, not audit events. The two
exceptions are key vending, whose `lease.*` events are written under the presenting router key's name,
and `key.delivered`, written when an approved client fetches its key.

| Event | Recorded |
|---|---|
| `account.created` / `account.updated` / `account.disabled` / `account.deleted` | account id, label, provider, actor, timestamp |
| `account.connected` / `account.reauthorized` | a first login and a repaired one, with the flow mode (redirect \| paste) |
| `account.rechecked` / `account.tested` | the outcome of an operator's press; a refused press writes nothing. A test the router ran itself names its `trigger` (`router_recovery`, `cooldown_recheck`, `idle_probe`, `model_discovery`) |
| `account.models_discovered` / `account.supported_models_changed` | that a listing was asked for; the ids added and removed, and what changed them |
| `account.egress_proxy_replaced` | old and new proxy address, never its userinfo |
| `key.created` / `key.updated` / `key.revoked` / `key.deleted` | key id, name, pool binding, actor. A key minted by approving a client that asked for it adds `requestedBy`: its client name, machine and address |
| `key.revealed` | key id — retrievable keys mean retrieval is itself auditable |
| `key.delivered` | key id and name: the client an operator approved fetched its key, as `anonymous` from the address that fetched it. Once per approval, and not a person's reveal ([04](04-api-keys-and-access.md#connecting-a-client-by-url)) |
| `connect.denied` | an operator refused a client's request: the user code, the client and who it said it was. Asking and polling write no row |
| `pool.created` / `pool.updated` / `pool.deleted`, `policy.changed` | pool id, membership change, old policy → new policy |
| `settings.changed` | setting name, old → new (secret-valued settings record the name only) |
| `usage_report.delivered` | an operator's re-send of a weekly report, `sent` or `failed` |
| `admin.login` / `admin.login_failed` / `admin.logout` | source IP, timestamp |
| `admin.password_set` / `admin.password_removed` / `admin.sessions_revoked` | a `bin/admin` command that changed something, as `system` saying the command: whose sessions (`admin` for everyone's) and how many it signed out (`null` when the password changed but the sign-out failed), never the password or its hash |
| `lease.issued` / `lease.reported` | pool, account and lease id, never the leased key; see [14-key-vending.md](14-key-vending.md) |

Rules: append-only — no update, no delete outside the janitor's retention sweep. **Never contains
credential material**: no key values, no tokens, no password hashes. Field-level diffs record names
and non-secret values only.

`subject_id` is text, not a uuid, for the same reason `kind` is text: not every audited subject is a
row. A settings change names the setting it changed (`price_overrides`), an admin login names the
configured operator. A failed login records the source address and whether the attempt named the
configured admin — never the string that was typed, because a password fat-fingered into the
username box, or a probe's guesses, would otherwise be written to an append-only table. Auditing a
login is reporting and never part of the decision: the append is fired, not awaited, so a rejected
write cannot turn a correct password into a `500`, and both branches make exactly one non-blocking
call so the log can never become an oracle for which half of the credential was wrong.

`GET /api/admin/audit` serves the console's feed, newest first, paged by `limit` — see
[Reading it back](#reading-it-back).

### Who made the change

Every row names its caller (multi-ai-router#453, migration 0049). The caller is captured once — per
admin request by the guard, per scheduled task by the runner — and held in an `AsyncLocalStorage`
(`apps/api/src/services/admin/audit-context.ts`). The recorder stamps it on every append, so no
emitter has to remember to.

| Column | Value |
|---|---|
| `actor` | the session's username (the SSO email, or `local-admin`), `admin-api-token`, `system`, `anonymous`, or `unknown` |
| `actor_kind` | `session` \| `api_token` \| `system` \| `anonymous` \| `unattributed` |
| `actor_says` | the `X-Admin-Actor` request header (trimmed, redacted, capped at 200 characters), the scheduled task's name, or the `bin/admin` command |
| `client_ip` | resolved under `TRUST_PROXY` / `TRUST_PROXY_HOPS` exactly as the login throttle resolves it; `unknown` with no peer |
| `user_agent` | capped at 200 characters |
| `request_id` | the request's `x-request-id`, joining the row to its log lines |

- **`X-Admin-Actor` is self-reported.** One `ADMIN_API_TOKEN` is shared by every script and agent,
  so the caller names itself; the header is never read for authentication, a call without it is let
  in, and the IP and the token are what verify the claim. It goes through the log redactor before it
  is stored, so a credential pasted into it is written as `[REDACTED]`; an auth scheme (`Bearer …`,
  `Basic …`) is redacted whatever follows it, since a name never carries one.
- **A console tab never acts under a later sign-in.** Tabs share one session cookie, so a second
  operator signing in replaces the first one's session. As soon as the first tab reads that session
  (on focus a minute after its last read, or when a change is refused) its console closes, open forms included, and sends no
  change until it is reloaded as whoever is signed in then.
- **Background work is `system`.** A scheduled task runs under `{ actor: "system", actor_says:
  <task name> }`, including a tick an operator started with "run now". The credential refresher arms
  its own timers outside the scheduler and runs every refresh flight as `system` /
  `credential-refresher`: a timer inherits the context it was armed in, and without this a refresh
  armed during an operator's request would fire days later stamped with that operator. The router's
  recovery probe, which spends "Test now" when a permit's timer fires, runs as `system` /
  `router-recovery` for the same reason.
- **A sign-in attempt is `anonymous`**, and so is a client fetching the key it was approved
  (`key.delivered`). The login routes run before any credential is accepted;
  their rows (`admin.login`, `admin.login_failed`) record the resolved address and user agent, and
  the detail names whom the login was for.
- **`unattributed` is a bug report, not a state.** A write that reaches the recorder with no caller
  is still written — bookkeeping never blocks an operator's change — as `actor_kind: unattributed`,
  `actor: unknown`, and the router logs one `error` line, `audit event without a caller`, naming the
  kind. `apps/api/test/integration/audit-emitters-attributed.test.ts` lists every emitter with the
  entry point that attributes it and fails on a new one nobody classified.
- **An account connect names who started it** (multi-ai-router#455, migration 0050). A connect
  completes on a request that is not its start: the provider's redirect lands on the unguarded OAuth
  callback, which carries no session, and a device-code attempt is finished by whichever console tab
  or script polls it next. The guarded start stores its caller — all six fields above — in
  `oauth_states.initiated_by`, and the completing `account.connected` / `account.reauthorized` write
  runs under that caller (`apps/api/src/services/accounts/connect/oauth-initiator.ts`), in every
  capture mode. The stored starter wins over a live caller on the completing request: the row answers
  "who connected this account", and that is whoever began it, so a paste or a device poll by someone
  else still names the starter (its `request_id` is the start's). A state with no starter — minted
  before 0050, or one whose stored value does not parse — completes as before: under the completing
  request's own caller, or, on the redirect callback, `unattributed`.
- **Old rows stay null.** Nothing is backfilled; a row from before migration 0049 names no caller.
- The data plane (`/v1/**`) sets no context and writes no audit row.

### Reading it back

"Who removed Din from the reviewer pool" is one read (multi-ai-router#456), in three places.

**The audit API.** Every event `GET /api/admin/audit` returns carries `actor`, `actorKind`,
`actorSays`, `clientIp`, `userAgent` and `requestId` — always present, `null` on a row from before
migration 0049. The query takes `limit` (1–200, default 50; out of range is a `400`, never a clamp),
`kind`, `subjectId` (a uuid) and `actor`: the stored `actor`, matched exactly (no prefix, no case
folding), at most 254 characters — the longest email address, since an SSO username is one; empty or
longer is a `400`. Every filter is a predicate in SQL before the limit, so an actor's older rows are
never hidden behind newer rows of anyone else; `actor` alone rides `audit_events_actor_created_idx`,
`kind` alone `audit_events_kind_created_idx`, and with `subjectId` the read rides
`audit_events_subject_idx` and narrows by the rest.

**The console.** The audit log's **Who** column shows what the caller called itself (`actorSays`),
else the credential's name (`actor`), else "not recorded" for an old row. A long name is cut inside
its cell; the tooltip holds it whole, with the actor, its kind, the address and the user agent — the
fields that verify a self-reported name.

**The request log.** An `/api/admin/**` request's one transport line names its caller — see
[Structured logging](#structured-logging). That is the only record of a request that wrote no audit
row: a refused or failed change (the two 409 `DELETE /api/admin/pools/…` calls of 2026-11-18), a
`401`, or a read.

### What changed

Membership and key scope are written as whole sets, so a row that recorded only a count could not
say what moved (on 2026-11-18 `pool.updated` said `memberCount: 0` and nothing about whom it
removed). These rows name it, as ids with their names, never a key or credential value
(multi-ai-router#454):

| Event | Detail fields |
|---|---|
| `pool.created` | `members: [{ accountId, name }]`, the initial membership |
| `pool.updated` (body sent `members`) | `membersAdded` and `membersRemoved`, each `[{ accountId, name }]`, diffed by `accountId` between the membership held before the write and the set after it; `memberCount` stays |
| `pool.deleted` | `members: [{ accountId, name }]` the pool had, read before the delete's cascade; `keys: [{ keyId, name }]` whose scope named it — only revoked keys on the operator's delete, which refuses a pool a live key is scoped to. The reaper's delete adds `fate` to each key (`revoked`, `detached`, `already_revoked`) and keeps `revokedKeyIds` / `detachedKeyIds` |
| `key.updated` (body sent `scope`) | `scopeBefore` (beside `scope`, so a `pools` → `all` widen does not read as a narrowing), `poolsAdded` / `poolsRemoved` as `[{ poolId, name }]`, `accountsAdded` / `accountsRemoved` as `[{ accountId, name }]` |
| `account.disabled` / `account.deleted` | `pools: [{ poolId, name }]`, the pools the account was a member of at that moment (read before a delete's cascade) |
| `account.egress_proxy_replaced` | `vendor`, `from`, `to` (`host:port`), `reason` (the check outcome), `failures`, `country`. Two `warn` alert lines go with the sweep: `egress proxy replaced` and `egress proxy has no replacement` (`accountId`, `label`, `vendor`, `from`, `to`, `reason`) |

An account `name` is its label. A name that no longer resolves is written as `null`, keeping the id.
The account rows are read outside any transaction (the accounts service has none), so a membership
edit racing a disable can be missed by that row.

## Scheduled task visibility

Background work runs as **in-process jittered interval timers coordinated by Postgres advisory
locks** — no BullMQ, no Redis/Dragonfly, no worker container, no system cron. Every task is
idempotent, resumable, and works in bounded batches; the rationale is in
[09-deployment.md](09-deployment.md). What belongs here is that **a task which silently stops running
is the failure this surface exists to catch.** Each run appends to `scheduled_task_runs` — task name,
started/finished, outcome, items processed, and on failure the error's whole `cause` chain,
innermost message first, redacted and bounded (the wrapper's statement text is what a tight budget
truncates, never the driver's complaint) — and `/settings` renders the latest row per task in plain
language (*"janitor last ran 4 min ago, deleted 812 rows"*), served by `GET /api/admin/tasks`. A task
with no recent successful run is called out, not left to inference: the health it reports is
`never_run`, `running`, `ok`, `stale` or `failing`, judged against the cadence *this process is
actually running* — the intervals come from the same registry the scheduler was built from, so the
screen cannot call a task healthy on a schedule nobody configured. A run left open past its own
interval reads `stale`, which is what a wedged task looks like from the outside.

| Task | Cadence |
|---|---|
| Janitor / retention sweeps (`janitor_sweep`) | `JANITOR_INTERVAL_MINUTES` (hourly) |
| Circuit-breaker half-open probes | scheduled per account when its reset passes — not a fixed interval |
| Quota refresh for idle subscription accounts (`quota_floor_refresh`) | `QUOTA_FLOOR_INTERVAL_MINUTES`, a slow floor only; active accounts refresh from `rate_limit_event` traffic |
| Expired OAuth `state` / PKCE verifier purge (`oauth_state_purge`) | `OAUTH_STATE_PURGE_INTERVAL_MINUTES` |
| Expired console session purge (`admin_session_purge`) | `ADMIN_SESSION_PURGE_INTERVAL_MINUTES` |
| Orphaned `CLAUDE_CONFIG_DIR` reap (`config_dir_reap`) | `CONFIG_DIR_REAP_INTERVAL_MINUTES`; removes only unclaimed directories past `RETENTION_ORPHAN_CONFIG_DIR_HOURS` |
| SDK transcript sweep (`sdk_transcript_sweep`: `projects/**/*.jsonl` per subscription account) | `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES`; removes only session transcripts idle past `RETENTION_SDK_TRANSCRIPT_HOURS`, never credentials or settings |
| Idle account probe (`idle_account_probe`) | `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` (6 h); free logged-in check on every subscription account. A billed turn on accounts idle past `IDLE_ACCOUNT_AFTER_DAYS` only with `IDLE_ACCOUNT_PROBE_PAID_TURN=true` (off by default) |
| Model catalog refresh (`model_catalog_refresh`) | `MODEL_CATALOG_REFRESH_INTERVAL_MINUTES` (hourly); a free listing per account, then at most `MODEL_DISCOVERY_TRIES_PER_DAY` requests a day to find models newer than the image. `info` lines: `models learned from traffic`, `new model answered and is listed`, `new model not served` (with `retryInMs`), `model no longer served` |
| Subscription credential keepalive (`credential_keepalive`) | `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS` (3 min); one small turn per subscription whose access token the CLI would refresh now — see [11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md) |
| Subscription login lifetime watch (`login_lifetime_watch`) | `LOGIN_LIFETIME_WATCH_INTERVAL_MINUTES` (daily); one `warn` per subscription inside the renewal window — see below |
| Weekly usage report (`usage_weekly_report`) | `USAGE_REPORT_INTERVAL_MINUTES` (hourly check); one report per UTC week once its anchor has passed — see [Weekly usage report](#weekly-usage-report) |
| Cooldown recheck (`cooldown_recheck`) | `COOLDOWN_RECHECK_INTERVAL_MINUTES` (hourly) |
| Plan quota read (`plan_quota_read`) | `PLAN_QUOTA_READ_INTERVAL_MINUTES` (15) |
| Balance read (`balance_read`) | `BALANCE_READ_INTERVAL_MINUTES` (30); `skipped` lines at info, a failed read at warn, never an alert |
| Vend lease sweep (`lease_sweep`) | `LEASE_SWEEP_INTERVAL_MINUTES` (5); returns expired leases, deletes rows past `VEND_LEASE_RETENTION_DAYS` |
| Vend refill (`vend_refill`) | `VEND_REFILL_INTERVAL_MINUTES` (15); reads the balance of each spent vend key, one `warn` line per account returned |
| OpenRouter price refresh (`openrouter_price_refresh`) | `OPENROUTER_PRICE_REFRESH_HOURS` (12); built only with a price ceiling or `SUBSCRIPTION_ONLY_MODELS` configured |
| Empty pool reap (`pool_reap`) | `POOL_REAP_INTERVAL_MINUTES` (hourly); deletes Pools memberless past `RETENTION_EMPTY_POOL_DAYS`. Two `warn` alert lines: `empty pool reaped` (`poolId`, `poolName`, `emptySince`, `revokedKeyIds`, `detachedKeyIds`) per Pool, and `key revoked: every pool it was scoped to was reaped` (`keyId`, `poolId`) per revoked key — a client holding that key starts failing `401` |
| Egress proxy check (`egress_proxy_check`) | `EGRESS_PROXY_CHECK_INTERVAL_MINUTES`; built only when the proxy sweep is wired. `itemsProcessed` is accounts checked; `partial` when the batch overflowed, a vendor was unavailable for an `on-failure` account, or shutdown interrupted it |
| Roster drift check (`pool_roster_check`) | `POOL_ROSTER_CHECK_INTERVAL_MINUTES` (15); **constructed only when `POOL_ROSTER_PATH` is set**, read-only, never reconciles — see [Pool roster drift](#pool-roster-drift) |

`usage_rollup` is a removed task ([Usage is counted once](#usage-is-counted-once)). Its past runs stay in
the table for `RETENTION_TASK_RUNS_DAYS`. The console and the `router_task_*` metrics cover only tasks
this process runs, so they never report it as stale or failing.

### The catalog refresh is not a scheduled task

Two background timers run in this process and they are **deliberately different things**. Confusing
them is how someone "fixes" the catalog by putting an advisory lock on it and breaks every replica
but one.

| | Scheduled tasks (janitor, sweeps, purge) | Catalog refresh |
|---|---|---|
| Coordination | One `pg_try_advisory_lock` per task — **exactly one replica** runs it | **None. Every replica runs its own** |
| Why | The work mutates shared state; running it twice is waste at best | The work populates *this process's* memory. A replica that skips it serves stale routing forever |
| Recorded | A `ScheduledTaskRun` row per run | No row. It is a cache load, not a unit of work |
| Failure | Recorded, surfaced, alertable | Swallowed; the previous snapshot stays in place and the next tick retries |
| Cadence | Task-specific, jittered | `CATALOG_REFRESH_SECONDS`, jittered ±20% so replicas that started together do not refresh in lockstep |

What the interval actually bounds: **how long this replica may lag a write made by another
replica.** A write by *this* replica refreshes it immediately and before the response is written, so
in a single-replica deployment the interval is nearly irrelevant. Detail:
[01-architecture.md](01-architecture.md#the-warm-routing-catalog).

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `router_task_last_success_timestamp_seconds` | gauge | `task` | Unix time of the last successful run. **The alert that matters**: age beyond a task's expected cadence means wedged or not scheduled |
| `router_task_duration_seconds` | histogram | `task` | Run time. Replaces the janitor-specific histogram |
| `router_task_items_total` | counter | `task` | Items processed — rows deleted, records rolled up, accounts probed, config directories reaped |
| `router_task_consecutive_failures` | gauge | `task` | Resets to zero on success. Non-zero and climbing is a task failing quietly |
| `router_task_runs_total` | counter | `task`, `outcome` (`success`\|`partial`\|`failed`\|`skipped_locked`\|`skipped_capacity`) | Each configured task starts with `outcome="failed"` at `0`; other outcomes appear when observed. Held task exclusion keeps its usual interval; local capacity pressure retries after `SCHEDULER_LOCAL_CAPACITY_RETRY_MS`. Neither skip is a task failure |

### Pool roster drift

A deployment may declare its expected pools in a version-1 JSON roster named by
`POOL_ROSTER_PATH`; the format, the overflow rule and what is *not* drift are in
[05-routing-and-failover.md](05-routing-and-failover.md#the-deployment-roster-and-the-check-that-reports-drift).
The check compares that declaration against live state and **reports**; it never creates, edits or
deletes a Pool, a membership or an Account. What an operator watches:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `router_pool_roster_drift` | gauge | `pool_id`, `kind` | Count of drifted items for that pool and kind. Absent when there is no drift — see below |

The five `kind` values, one per line in [05-routing-and-failover.md](05-routing-and-failover.md#the-drift-check):

| `kind` | Meaning |
|---|---|
| `pool_missing` | The roster names a Pool no live Pool carries |
| `missing_member` | A roster member that resolves to no Account, or to an Account the Pool does not hold |
| `unexpected_member` | The Pool holds an Account the roster does not name |
| `no_overflow` | The roster names an overflow and the live Pool engages none — no member of last resort |
| `overflow_mismatch` | The live overflow is not the member the roster names as overflow (or is not a member) |

`pool_id` carries the **roster name** on a `pool_missing` series — that Pool has no id, and the
name is the only handle a dashboard or runbook has to point at. Every other kind carries the live
Pool's id. The value is a count, so two missing members in one pool are one series reading `2`, not
two series: the label set stays bounded by the roster.

**Every series is rebuilt per run, so absence means clean.** The collector `setRosterDrift()` clears
the gauge and re-sets one series per (pool, kind) present in this run's diff — a repaired drift does
not linger as a stale non-zero series; it disappears on the run after the fix. The one case that
stays stale is a **failed** run: a read that threw leaves the previous values in place, because
clearing them would report "no drift" for a check that did not run. Watch
`router_task_consecutive_failures{task="pool_roster_check"}` beside it.

**Alert lines.** Each drifted item emits one `logger.warn("pool roster drift")` carrying `pool`,
`poolId`, `kind` and `account` (the roster label, or the Account id when no Account answers it).
Labels and Account ids only — **the line never carries a credential**: no token, no refresh token, no
`CLAUDE_CONFIG_DIR` path. The `warn` lines are the per-item detail; the gauge is the aggregate.

**Monitoring condition:**

```
router_pool_roster_drift > 0
```

Any series above zero is a declaration and a database disagreeing about which accounts serve a
pool — somebody retired an Account the roster still names, or added one it does not. It is a
*warning*, not a page: routing still works, and the correction is an operator's edit to the roster
or the pool.

## Retention

Raw rows (attempts and request terminals) are kept for `RETENTION_USAGE_DAYS`, by whole UTC day, so the
oldest day never has only some of its rows. The day counters are kept for
`RETENTION_USAGE_DAILY_DAYS`, which must be at least as long. Both use the database's clock and delete
in batches, oldest first.

Stored [weekly usage reports](#weekly-usage-report) use `RETENTION_USAGE_REPORTS_DAYS`, swept on
`period_start` and refused below 14 days. The other windows, the batch size and the cadence are in
[09-deployment.md](09-deployment.md).

### Usage is counted once

A usage row is written and added to its day's counters by **one SQL statement**. The insert skips an id
that is stored already, and only the rows it did insert reach the counters. So the raw row's own
primary key is what makes a batch that is delivered twice count once. Nothing else records that a row
was counted, and nothing catches up later.

| Table | Holds | Kept for |
|---|---|---|
| `usage_records`, `usage_request_terminals` | One row per attempt, one per request | `RETENTION_USAGE_DAYS` (90) |
| `usage_attempt_daily_v2`, `usage_request_daily_v2` | Counters per UTC day x key x account x pool x model | `RETENTION_USAGE_DAILY_DAYS` (730) |
| `usage_history_state` | One row. `raw_before_day`: raw rows of earlier UTC days are deleted, or are being deleted. NULL until the first is | always |

`raw_before_day` only moves forward, and both retentions keep to it. Raw retention moves it before it
deletes. Counter retention never deletes a day from it on, whatever its window: hours would then show
traffic that the day's total denies.

**An event of a day before `raw_before_day` is refused** (`UsageHistoryExpired`). Its row may have been
counted and then deleted, and nothing could tell. The writer drops that one row and counts it as lost;
the rest of its batch is kept. It takes an event that is delivered more than `RETENTION_USAGE_DAYS`
after it happened.

**What a read gets**

| Asked for | Read from |
|---|---|
| A whole UTC day | The counters |
| Part of a day, or its hours | The raw rows |
| Part of a day whose raw rows are gone | The counters of the whole day. `coverage.wholeDays` is `true` and the series is drawn in days: more than was asked for, never a silent zero |

Deleting an account, a key or a pool changes no figure: raw rows and counters keep the ids, and have no
foreign key.

**Decided on 2026-12-26** (owner: "the router stores no prompts and no request data, only counters,
credentials and configuration, and it does so the simple way"). Until 2.103 every usage row also wrote
a receipt of about 650 bytes, kept as long as the counters. Receipts were over half of a production
database, 40 to 75 MB more each day. What they did, and what does it now:

| The receipts gave | Now |
|---|---|
| A redelivered row counts once | The primary key of the raw row |
| That, for years after the raw row is gone | Dropped. An event older than raw retention is refused instead |
| An error when an id comes back with other facts | Dropped. The first write of an id stands. The ids are random and made by the router, so this only ever meant a bug |
| Hours and part-days for as long as the counters | Dropped. After `RETENTION_USAGE_DAYS` a day is one figure, and `coverage.wholeDays` says so |
| Rows from before 2.16 found and counted by an hourly task (`usage_rollup`), up to a watermark | Migration 0073 counts what was left, once. The task, the watermark and their two variables are gone |
| Which days had lost raw rows before the upgrade | Migration 0073 sets `raw_before_day` once. A counted day before the oldest raw row has none left, and the oldest row's own day has lost some when it counted more than it holds. Attempts are also checked by receipt, because 2.103.0 left an attempt without one where it was and deleted newer ones |
| Days counted before 2.16, in a table of their own (`usage_daily`) | Moved into `usage_attempt_daily_v2` with basis `legacy`. `coverage.legacy` says when a window holds such a day: its requests are the old figure, and its unpriced attempts were never measured |

### Usage upgrades and rollback

Migration `0073`, shipped in 2.104.0, saved sealed-day totals before emptying the old tables: a day
whose raw rows were already gone kept its counters, including legacy totals moved from `usage_daily`.
The compatibility behavior below belongs to that migration and release, before `0074` is applied:

- **Rows written by a 2.15 or older replica** while a newer one runs are stored but never counted. The
  summary then finds more raw attempts than counted ones and sets `incomplete`. Stop such replicas
  before upgrading.
- **2.104.0 kept the emptied tables for rollback to 2.103.0**, because 2.103.0 still writes to them.
  On that schema, it counts new requests correctly, once, and shows whole past days
  correctly. Part of a day, today included, shows only what it counted itself since the rollback, and is
  marked incomplete. Upgrading again brings the rest back.
- **Triggers from 0073 hold 2.103.0 to the rules above**, beside 2.104.0 and after a rollback from it. Its
  receipt is skipped for a row that is stored already and for an event of a day before `raw_before_day`,
  and without a receipt it counts nothing. That also skips, without a log line, an event of such a day
  that arrives for the first time. Accepted: it cannot be told apart from a replay, it is as old as raw
  retention while the writer's queue lives in memory, and an error would fail the live rows of the same
  batch. Whatever its own retention deletes, raw rows or counters,
  moves `raw_before_day` past that day in the same transaction, never past today. A `DELETE` by hand
  does the same, so it costs the hours of every day up to the last one it touched.

**Migration `0074`, in the successor to 2.104.0, removes the compatibility schema.** It drops
`usage_contributions`, `usage_daily`, the four horizon triggers, their three named functions, and six
obsolete columns. Retained history remains in `usage_records`, `usage_request_terminals` and the v2
daily counters. Neither those figures nor `usage_history_state.raw_before_day` is discarded or reset;
the current repositories continue to enforce the horizon and advance it explicitly during retention.

**Before this upgrade, fully upgrade every replica to 2.104.0, or stop every 2.103.0 replica.** A rolling
upgrade straight from 2.103.0 applies both `0073` and `0074` while old replicas may still be draining;
their usage writes require the removed `usage_contributions` table.

**2.104.0 is the supported rollback floor after `0074`. Do not start 2.103.0 against the successor
schema:** it requires the removed accounting objects. The 2.103.0 rollback behavior described above
applies only before `0074`, not to the successor schema. Historical migration tests keep testing `0073`
at its own boundary; the `0074` regression separately checks preserved totals, retired objects,
replay safety and unchanged 2.104.0 admission, reads and retention against both schemas.

## Read next

| Doc | Covers |
|---|---|
| [01-architecture.md](01-architecture.md) | Request id propagation and where usage is written |
| [04-api-keys-and-access.md](04-api-keys-and-access.md) | Per-key attribution and limits |
| [05-routing-and-failover.md](05-routing-and-failover.md) | `cooling_down` vs. `exhausted`, failover, circuit-breaker events |
| [06-protocol-translation.md](06-protocol-translation.md) | The passthrough performance rules `router_overhead_seconds` measures |
| [07-security.md](07-security.md) | Redaction rules and what never reaches a log |
| [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | The `rate_limit_event` stream that feeds every quota figure here |

### Interrupted response accounting

A response whose transport reader fails records failed usage with its original upstream HTTP status and partial token counts. It is never retried after output starts. Client cancellation is recorded as `client_error` with `client_cancelled` where distinguishable and does not strike upstream health; pre-response cancellation returns 499 if a response can still be sent. A cleanly delivered protocol error frame inside an HTTP-200 stream is not yet uniformly recognized across providers.

### Protocol evidence and request lifetime

Usage is observed from bounded upstream JSON/SSE structures, in the actual egress dialect.
Content text cannot manufacture usage or errors. Anthropic input excludes cache; Chat and
Responses input includes cache, which is subtracted once. Invalid or out-of-domain counts do not
poison persistence. The observation ceiling bounds retained protocol state, not relayed bytes:
chunks remain immediately available, and oversized observation becomes unavailable without an
invented provider fault or missing-terminal claim. Count-tokens remains an unpriced measurement.

**Observation cost.** The observer runs synchronously on the event loop that relays every other
request, so its cost is bounded per byte, not per frame. Line breaks are found with a native
`indexOf`; a partial line is held as chunk slices and decoded once when it completes; a JSON body
is held as chunk copies up to the ceiling and parsed once at end of body; an over-ceiling frame's
salvage scan skips the inside of strings it does not capture. Frames that cannot move a fact are
not parsed: Anthropic `content_block_*` and `ping` events by name, Responses `response.*.delta`
events by name, and any SSE object frame whose text holds none of the member names the usage and
terminal reads look at (`"usage"`, `"error"`, plus `"message_stop"` / `"response"` / `"status"`
by dialect). A driver's `inspectPayload` hook, or an `onPayload` tap, sees every parsed frame, so
skipping applies only when there is none or its descriptor declares `contentFrames: "skip"`.
Measured on the reference host (`apps/api/src/services/usage/response-framing.ts`, 2026-11-10):
Anthropic SSE 3.5 ns/byte with content frames skipped and 10 ns/byte with every frame parsed
(was 110–120); a non-stream JSON body 0.002–0.05 ms per 16 KB chunk at any size (was 0.6–1.4 ms).

The first observed terminal cause controls accounting. Explicit HTTP-200 protocol failure remains
a failure after a later caller abort; caller cancellation first is client_error with
errorClass client_cancelled, no health strike and uncertain recovery. Intentional output-limit
incompletion is upstream_error with upstream_incomplete, preserved partial counts and no account
strike. Required completion markers are checked only for descriptors that declare them, and
unavailable evidence cannot prove truncation. Clean completion followed by later abort remains
success, and completion is the upstream's own last event reaching the client (`message_stop`,
`[DONE]`, `response.completed`), not the end of its connection: a caller that hangs up, an upstream
that resets or goes idle, or a shutdown after it changes neither the row nor the account's health.
`response.incomplete` is such a last event too: the row stays upstream_incomplete, and a break behind
it sends the client no error event.
Upstream/client statuses and response bytes are preserved after commitment.
An upstream error status received before caller cancellation retains its provider verdict;
an SDK deadline that fires first remains 504 after a later caller abort. Pre-relay cancellation
retains any received upstream status, returns 499 and releases its request lease without awaiting
body cancellation. Upload waits still outstanding at forced shutdown are excluded from router
processing overhead, while their elapsed time remains part of request latency.

Selecting an account or constructing an idle SDK guardian is not proof an upstream attempt began.
HTTP transport admission and the SDK guardian's confirmed B/start evidence establish attribution;
pre-start refusal retains null account/provider/pool facts. Internal request UUID joins attempts,
caller request-id is only a trace label, and stable event UUID makes persistence retry idempotent.
Idempotence does not use correlation UUID: separate failover/restart attempts remain separate rows.

The bounded authenticated-request registry closes admission immediately at shutdown. A request
leaves it when its answer ends, also when a later `free` model gives that answer. Existing
HTTP drain runs first; the producer phase settles remaining accounting before aborting work and
draining usage writers. A request abandoned between attempts (an overload pause, a recovery wait)
has no attempt to record: only its terminal says router_shutdown. Shutdown abandonment records
router_error with router_shutdown, observed
partial counts, no account strike and uncertain recovery; it does not claim provider completion
or persistence when the writer budget expires. No new whole-runtime shutdown deadline is implied.

### Explicit pool/model inventory

`METRIC_POOL_MODEL_INVENTORY` is a JSON object mapping pool IDs to arrays of client model names. It defaults to `{}` and accepts at most 256 pairs, with nonempty labels of at most 128 characters, no duplicate models, and at most 65,536 JSON characters. Configure only the pool/model pairs that operators intend to monitor; arbitrary caller model names cannot create these series.

`router_pool_model_requests_total{pool_id,model,result}` counts each configured requested pool once when the logical request terminates. `success_here` means that pool served the successful terminal result, `success_elsewhere` means another requested pool served it, and `failure` includes failed or cancelled terminal responses. Account-scoped and all-account requests remain unpooled. Streaming duration runs through terminal settlement rather than successful response headers.

For each configured pair whose pool exists in the warm catalog, the scrape exposes
`result="failure"` starting at `0` if no failure has been recorded. Success series appear
only when observed. An unknown or deleted pool gets no new baseline, and scrapes do not
reset existing totals.

`router_pool_model_available_accounts{pool_id,model,admission}` is rebuilt from warm catalog and health on each scrape, using the same scope intersection and candidate filter as routing, the installation's billing rule included ([03-providers.md](03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles)): an account that may not be billed for the model is not capacity for it. A price ceiling counts only when it covers every key (`*`), because the gauge has no key. `ordinary` counts currently selectable ordinary accounts; `recovery` counts currently selectable half-open accounts, including only an actual locally available recovery capability. Pending or foreign-owned recovery does not invent capacity. Scrapes neither acquire permits, publish recovery hints, nor query the database. Counts are replica-local; a fleet-wide dashboard must aggregate replicas rather than treating one replica's zero recovery count as a fleet-wide absence. Deleted membership is reflected on the next scrape. A deleted or unknown configured pool has no availability series; an existing empty pool reports zero. After a scrape observes a pool absent, terminal samples do not create new counters for it; existing counters retain bounded historical totals. Removing configured pairs requires reloading the process configuration.

`router_session_binding_wait_seconds` measures elapsed awaited session-binding reads without request or session labels. It includes database pool queue time, the indexed query, and promise wait; it is not a measurement of JavaScript CPU. The wait remains part of reported router overhead rather than being subtracted to improve that metric.

### Measured session-binding contention

`bin/bench-binding` characterizes the real dispatcher, indexed PostgreSQL session lookup and warm session cache against offline HTTP/SDK stubs. Its default matrix uses 100 measured requests after 20 discarded warmup requests for each combination of 1,024/280,000-byte prompts, HTTP passthrough/translation, stream/nonstream, indexed miss/negative cache hit, and a free or deliberately occupied single-connection main pool. Positive bindings belong to SDK accounts and are measured separately with an offline SDK invocation stub rather than being presented as HTTP placement.

The local PG18 run recorded 3,200 measured HTTP requests and 200 measured SDK positive-cache requests with no HTTP failures or buffered streams. Indexed misses performed exactly one query each; positive and negative cache hits performed none. Free misses reached a worst per-scenario advertised overhead p99 of 9 ms; holding the main-pool connection for 20 ms raised it to 33 ms. The session-binding performance finding L16 remains open: measuring the cause does not satisfy the overhead budget. Cache-hit scenarios reached at most 3 ms HTTP overhead p99 in this run.

Binding wait, upload wait, terminal duration, advertised overhead and added streaming TTFT are reported separately. The worst free-miss overhead of 9 ms occurred with the 280,000-byte translated nonstream request, whose binding-wait p99 was approximately 3.986 ms. Independent percentile summaries cannot be subtracted or summed to claim per-request CPU or queue attribution. This evidence uses a disposable local database and does not claim production fleet performance; the raw characterization artifacts were internal audit evidence removed from the public tree under developerz-ai/multi-ai-router#390.

An offline pipeline profile identified unnecessary scanning of a long prompt string after the routing fingerprint prefix was already full. The routing scanner now settles that bounded prefix before string-handling branches continue, then exits once its required routing facts are complete. It still reads fields that remain unresolved; this optimization does not turn the scanner into a full JSON validator. In the 280,000-character synthetic prompt microprofile, scanner mean time fell from approximately 1.424 ms to 0.038 ms and p99 from 3.478 ms to 0.112 ms across 1,400 measured iterations after 200 discarded warmup iterations. The after-profile used an isolated candidate with the same early-prefix logic now in production; final router and real binding measurements remain separate acceptance checks; the before/after microprofile numbers above are the measured record (its raw profile artifact was internal audit evidence removed under developerz-ai/multi-ai-router#390). The historical binding misses above remain open evidence rather than being erased by this scanner improvement.

The identical actual PG18 binding matrix was rerun after the scanner fix. It again completed without failures or buffered streams, with exact indexed-miss and cache-hit query counts. Residual worst per-scenario overhead p99 was 15 ms for free indexed misses and 48 ms with the deliberate 20 ms connection hold; corresponding binding-wait p99 maxima were approximately 11.889 ms and 46.827 ms. Negative-cache scenarios had worst overhead p99 of 5 ms free and 3 ms held, with zero SQL queries. The separate runs show that a scanner improvement does not establish an improvement in database queue or query latency, and L16 remains open. Both measurements are retained without subtracting independent percentiles; the post-scanner characterization artifact was internal audit evidence removed under developerz-ai/multi-ai-router#390.
