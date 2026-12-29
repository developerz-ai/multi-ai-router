# Claude subscription fast mode

Set `CLAUDE_FAST_ONLY=true` (default `false`, takes precedence over `CLAUDE_FAST_MODE`) to prevent user inference from starting the Agent SDK.
If a credential, model, or profile is unavailable for direct HTTP, the router tries other eligible accounts.
The CLI still owns login, background credential keepalive, and model discovery.

`CLAUDE_FAST_MODE=true` is the default. Set both flags to `false` to force every Claude
subscription request through the Agent SDK. Fast mode uses direct Messages HTTP
for warm Claude subscription inference, avoiding a Claude subprocess for each request.
This is a router transport setting; it does not select Anthropic's paid fast inference tier.

## Verify a rollout

Open **Settings → Retention and boot settings** to check the Claude subscription transport.
Read `claudeTransport` from authenticated `GET /api/admin/settings` on the serving replica.
`fastMode` and `fastOnly` are the parsed flags. `profile` reports the same boot decision
used by the dispatcher. `verified` means direct HTTP is available, `disabled` means
neither flag requested it, and any other value gives the reason verification failed.
In fast-only mode an unverified profile prevents subscription inference on that replica.
The check never starts a CLI or reads account credentials. For evidence of actual requests,
inspect `egressMode` in `/api/admin/usage/recent` or the `claude_fast` and `agent_sdk`
paths in `router_overhead_seconds_count`.

## Authentication and fallback

The SDK fallback descriptions below assume `CLAUDE_FAST_ONLY=false`. With fast-only
enabled, an unavailable direct transport leads to account failover instead.

Continue setting up accounts through the existing SDK/CLI login flow. The SDK alone owns
refresh and background credential keepalive. Fast inference reads the selected account's
`.credentials.json` and `.claude.json` under its metadata ownership fence, never HOME or another
account directory. Credentials are read after concurrency admission so a queued request cannot reuse a stale
pre-queue snapshot. The access token is used only for the fixed Anthropic HTTPS endpoint.

The fenced read spawns the `config-owner` guardian plus `/bin/cat` (measured 2.9 ms p50 / 13.6 ms
max), so it is not paid per request (`claude-fast/credential-cache.ts`). A warm request does one
`stat` of `.credentials.json` and reuses the last fenced read while the file's `(ino, size,
mtimeNs)` is unchanged. A rewrite (the CLI's refresh, a re-login), a different config
directory, less than 30 s left on the token, a `401`/`403` answer, or a revoked Account
(`AccountCliOwnership.isRevoked`) forces the fenced read again; a revoked Account is refused before
any read. The token stays in process memory and is never logged.
Client authentication headers are discarded; redirects are refused and provider error prose
is replaced with safe router-authored messages.

Missing identity, missing credentials, expiry within the CLI's five-minute refresh lead,
unresolved model aliases, or a native request whose version suffix does not verify cause SDK
fallback **before** HTTP inference starts. SDK fallback answers that request; the following warm request can be direct.
A request-preparation failure (an uncalibrated profile, a missing checksum) is the same
pre-inference `profile` fallback, logged once with its error class. There is no SDK retry after
direct inference begins. A transport failure (DNS, TLS, reset) throws `FastTransportError`: the
client sees the router's sentence, the warn line carries only the error name or errno code, and
normal router failover handles it. Failover never retries after response bytes reach the client.

**The end of a token's life.** With the SDK fallback, a token inside the CLI's five-minute lead is
not sent: the fallback's turn renews it. In fast-only mode nothing on the request path renews a
token, the credential keepalive does ([11](11-anthropic-agent-sdk.md)), so the token serves until 30 s
before it expires (`TOKEN_EXPIRY_MARGIN_MS`). The margin covers clocks that disagree and a slow
connection. It leaves the keepalive 270 s of the lead, more than the widest gap between two of its
ticks (216 s at the defaults). Until this rule each account was out for up to one keepalive interval
every eight hours.

Requests now start while the keepalive renews the login, and one can reach Anthropic with the token
that was replaced a moment before. Whether Anthropic still takes it then is not known. So a `401` on a
token inside the lead is `claude-sdk:credential-refresh-contended`: the next account is asked, and the
account is not parked `needs_reauth`. A `401` on a token with more time left still parks it.

Every fallback calls `onFallback(reason, accountId)` (for the `claude_fast_fallback_total{reason}`
counter) and warns **once per Account and reason**. An Account whose `.claude.json` lacks its
identity, or whose alias never resolves, falls back on every request, and debug logs alone hid it.

The calibrated profile is CLI `2.1.358`, SDK `0.3.358`, Bun `1.5.0`. A custom CLI override,
a different Bun version or SDK manifest, or a binary SHA-256 differing from the captured Linux x64
glibc build disables
the direct transport at boot and emits a warning. The check accepts the image's staged PATH copy
after dependency pruning and hashes in bounded chunks, once at boot. The build stages the SDK
manifest alongside the bundled artifacts because workspace package links are absent in the image;
a final-image gate checks availability before publication. Boot logs distinguish verified direct
inference from SDK fallback and include safe fallback reason codes. Recalibrate before upgrading these pins.
The 2026-11-24 recalibration adds the observed first-party request-class header; the uncalibrated
`x-cc-atis` header is intentionally omitted. See the wire record for measured differences.
**Native clients on other CLI builds.** Claude Code auto-updates almost daily, ahead of the npm
`latest` SDK the router pins. On 2026-12-11 developers on `2.1.345` sent every request of a `2.1.341`
router to the SDK fallback, about 415 in 3 h. The router's outgoing identity is always its pinned
build. The only field of a native billing header that depends on the client's build is the 3-hex
version suffix: a hash of the original first user text and the version. So a native request
from another build is checked first: its suffix must equal `versionSuffix(first user text, its
cc_version)`. A match proves the router samples the same text the CLI hashed, under an unchanged
algorithm. The request is then re-issued under the pinned identity, with the suffix recomputed
for the pin and `cch` stamped with the pin's seed. A mismatch is the `profile` fallback, as
before. The pinned build keeps its native suffix verbatim. `SEEDS` also lists builds whose own
captures verified (`2.1.345`), so the trace tooling can check them. The router does not stamp those
builds.
Concrete `claude-*` model IDs pass through; aliases require a live SDK catalog resolution.
The `[1m]` model suffix becomes the corresponding beta header, without model substitution.

## Histories, agents and caching

Clients must resend complete histories, including their own compacted summaries. A direct turn
does not resume SDK transcripts or execute an agent loop on the router. Client-managed subagents can
run concurrently with independent histories; the existing global/per-account concurrency bounds
still apply. A direct turn resolves no SDK session lineage. It reads no binding, takes no claim
and does no Postgres I/O. A turn that **falls back** to the SDK resolves its lineage then: it hydrates the
binding (cache, else one indexed read), chooses resume, fork or fresh, and records the SDK session id
it names. The next fallback therefore sends only the delta since the last SDK turn, not the whole
transcript. Until 2.90.0 every fallback was forced `fresh`. With the 2.1.345 profile fallback that
meant 10–17M cache-write tokens against 2–3M reads, and windows spent about 10× faster. Selection
reads no binding in fast mode. A fallback that lands on another account carries the transcript
(`CLAUDE_SDK_SESSION_CARRY`) or starts fresh. Account selection, key scopes, request deadlines,
usage accounting and quota cooling retain the shared router pipeline.

Tool definitions, names, calls/results, thinking signatures, per-turn system messages and unknown
protocol fields are preserved, except for a forced tool choice
([Forced tool choice](#forced-tool-choice)). A tool named by `type` alone (`computer_toolset_20260801`,
`mcp_toolset`) is relayed as sent. Tools execute at the client; no host tools are added or run. The
`x-claude-code-sandy-plover` header lists the names of tools already used; a character past Latin-1,
which no header can carry, goes out as its JSON escape. An integer past 2^53 in a replayed call's
`input` keeps its digits: only a history holding one is parsed a second time, exactly.
Native attribution preserves subagent markers, task-notification origins, previous-request IDs
and omitted helper origins. Generic requests receive the captured interactive CLI envelope.
Session identity is derived from account, router key and client session, so replicas agree and
separate tenants do not share upstream identities. This differs from replaying a native session
identifier. Missing native counters are derived from history and cannot reproduce hidden CLI state.

Explicit cache controls survive unchanged, including helper `5m` TTLs. If none are supplied,
fast mode adds up to three native-style `1h` breakpoints to the identity/system prefix and last
message. Existing thinking blocks are not assigned cache controls. Upstream cache usage counters
remain available to normal accounting. Streaming calls relay upstream SSE without folding;
nonstream calls fold it to a Messages response, with what Anthropic states beside the last event's
`delta` (`context_management`), and refuse incomplete or malformed event
lifecycles. Both paths require an SSE media type and a response body before accepting HTTP success;
proxy HTML/JSON cannot masquerade as successful inference. Valid streaming bodies remain unchanged.
A completed upstream refusal, including empty content and zero output tokens, remains a valid
Messages response with its refusal stop reason/details; it is not retried as a transport fault.

**Refusals.** The classification of a refused request travels by `onRefusal`, never on the
`Response`, because wrappers rebuild the `Response` (through 2.76.1 the ownership wrapper dropped
it, and one request the subscription would not serve cooled the whole account). A
request-attributable refusal reports no account verdict from its headers. An error frame inside a
`200` is answered to a non-streaming client with the status it would have had before the stream. A
`403` about one model is `claude-sdk:model-forbidden`; an HTML `403` is `claude-sdk:edge-forbidden`;
any other `403` is the credential's. A `404` for the model is `claude-sdk:model-unsupported`: the
next account is asked and none is struck.

The verdict is read from the HTTP status, Anthropic's error type and its sentence with every quoted
value removed (`refusalWording`), never from the raw body. A `400` naming `messages.401` is the
client's `400`, and a model or block type spelled like a dead balance exhausts no account
([03-providers.md](03-providers.md), "A wording rule never reads the client's own words"). The
attempt log keeps the whole redacted text.

**Caching.** When the client marks its prefix but no message, the history has at least one assistant
turn and fewer than four breakpoints are set, the router adds one five-minute breakpoint on the last
block. One-shots, native Claude Code requests and a top-level `cache_control` are left alone.

## Evidence and rollout

Interactive wire calibration should use `bin/claude-trace pty --model <concrete-model>` or the
manual `tty` scenario. PTY launches the native interactive CLI, retains its system prompt,
removes inherited entrypoint overrides, and verifies `cc_entrypoint=cli` in captured requests.
Use `--prompt-stdin` for a scripted one-turn prompt and `--private-wire` for exact private bodies.
Print/SDK traces are separate comparison arms. Direct fast inference already emits `cli`;
SDK fallback can still emit an SDK entrypoint. The entrypoint reports in
[Claude Code #97074](https://github.com/anthropics/claude-code/issues/97074) motivate checking the
actual wire label, but do not establish quota parity for this router. See the
[capture procedure](../research/claude-wire.md#repeat-after-an-sdkcli-update) for startup
requirements, completion checks and private artifact handling.

The [wire record](../research/claude-wire.md) distinguishes observed TTY, print, SDK, tool,
subagent, notification and compaction behavior from reconstruction. The checksum matched 22/22
private captures for CLI `2.1.301`, 15/15 for `2.1.319`, 16/16 for `2.1.331`, and
16/16 for `2.1.334` and 17/17 for `2.1.341`, using the same seed and suffix algorithm, and
10/10 native `2.1.345` captures (not pinned; served under the `2.1.341` identity). Three independent loopback requests from `2.1.353` also verified with synthetic credentials.
A local CLI/Bun comparison matched ClientHello fingerprints
and header order. These results do not establish identical production behavior or
account-enforcement outcomes.
The initial RSS observation was about 265 MiB for the CLI process; a controlled router memory/
latency benchmark across accounts is still required before claiming a measured improvement.

The request builder's own event-loop cost is measured by `bun apps/api/bench/claude-fast.ts`:
`readFastRequest` + `prepareFastRequest` over synthetic Claude Code histories of 4 KB, 850 KB and
3 MB. Since 101 finding 05.6 the history is serialised once (the integrity projection and the wire
body share each top-level value's JSON), the generic prompt id hashes only the human prompts,
only the mutated last message is copied, content blocks are type-checked in place rather than
rebuilt, and the `cache_control` walk is skipped when the raw body never names it. Interleaved
against 2.56.0 on one loaded host (load 7–12), p50 per request fell from 7.0–8.3 ms to 4.5–5.7 ms
at 850 KB and from 19–23 ms to 13–15 ms at 3 MB, roughly a third. What remains is the one
`JSON.parse` and the one `JSON.stringify` of the history the wire body needs.

Each infrastructure repository pins the released image and explicitly configures
`CLAUDE_FAST_MODE`. Publish and verify the image using each repository's normal GitOps process,
then validate the selected deployment's cache hits, quota headers, tool rounds, truncations and
concurrent-history behavior. The local MITM/HTTP canary evidence is recorded in the
[wire research](../research/claude-wire.md#fast-mode-recalibration-2026-11-07); deployed health
and inference checks remain necessary after enabling the flag.
To roll back to SDK inference, set both flags to `false` and roll out normally. No credentials need migration.

## Live direct canary, 2026-10-16

Two production-invoker calls against the explicitly selected debug account and `claude-opus-5-5`
returned HTTP 200. The model emitted a synthetic `trace_echo` call, the client supplied its result,
and the second response retained `TRACE_42`. The first call created 12,929 one-hour cache tokens;
the second reported 12,929 cache-read tokens and zero cache creation. Four quota-window readings
were delivered. No host tools or SDK inference were used. This is an invoker canary, not an
end-to-end deployed-router benchmark or a cross-account soak test.

That model rejected `tool_choice: tool`/`any` with 400; automatic choice completed the round trip.
Through 2.54.2 fast mode forwarded the caller's choice anyway. Since 2.55.0 it adapts the choice
([Forced tool choice](#forced-tool-choice)). The separate offline tests cover streaming byte
preservation, cancellation, truncation, errors, identity isolation and SDK fallback.

## Forced tool choice

**Evidence.** A prod replay ran on 2026-11-09 against router 2.54.2 through fast mode, with one
attempt per row, using a key scoped to one subscription account (issue #370, checkpoint 1):

| Request | opus-5-5 | sonnet-5 | sonnet-5-5 |
|---|---|---|---|
| `/v1/messages`, `tool_choice {type:"tool"}` + `thinking {type:"disabled"}` | 400 | 200 `tool_use` | 400 |
| the same without `thinking` | 400 | | |
| `tool_choice {type:"auto"}` | 200 `tool_use` | 200 | 200 |
| `output_config.format` json_schema, no tools | 200 JSON text | 200 | 200 |
| `/v1/chat/completions` + `response_format` json_schema | 400 | 200 | 400 |

The force itself is what is refused, not `thinking`. Every 400 reached the client as "the upstream
rejected the request as malformed", with no `error.router` and with Anthropic's own text logged
nowhere.

**Behavior** (`tool-choice.ts`, a pure function `prepareFastRequest` calls after it copies the
client's fields):

- Haiku 5.5 accepts native named and `any` tool choice (CLI 2.1.331 live replay,
  2026-11-24). Preserve both, all declared tools and thinking fields. Native forcing
  also works with adaptive thinking; incompatible enabled/budget thinking reaches
  upstream validation unchanged. The internal structured-output carrier still uses
  the JSON adaptation below. The remaining models retain the calibrated adaptation, and
  so does a model released after the image.
- Anthropic's own list of models that answer `400` to a forced tool "regardless of thinking
  settings" (`define-tools` page, read 2026-12-25) names Opus, Sonnet 5.6 and 5.5 and Fable 5.2 and
  5.1, which is what the replay above found for the 5.5 models. No forced call to a 5.6 model was
  replayed on this transport.


- For other models, `{type:"tool", name}` keeps only that tool. `{type:"any"}` keeps every declared tool. Both send
  `{type:"auto"}` (keeping `disable_parallel_tool_use`) and remove a `thinking {type:"disabled"}`,
  which only existed to permit the force. Fast mode never adds one.
- The router's structured-output tool `router_structured_output` (the openai-chat `response_format`
  carrier, `translate/shared/structured-output-anthropic.ts`), when it is the only tool, is sent as
  native `output_config.format` `{type:"json_schema", schema}` instead, but only when every object
  node of the schema states `additionalProperties: false` (`native-schema.ts`: the root and every
  schema under properties, items, combinators, `$defs`/`definitions` and `additionalProperties`).
  It is merged into any existing `output_config`, and sent with `tools: []` and no `tool_choice`.
  The answer is ordinary text, which the openai-chat renderer returns as `message.content`.
- The schema is first reduced to the subset Anthropic's native structured output compiles
  (`translate/shared/anthropic-output-schema.ts`, the subset Anthropic's own SDKs send). Unsupported
  keywords (numeric and string-length bounds, `maxItems`, `minItems` above 1, `uniqueItems`,
  `pattern`, tuple, conditional and dependent keywords, unsupported `format`s) are removed and
  restated in the node's `description`, so the model still reads the bound. `oneOf` travels as
  `anyOf`. Each restated constraint is reported as a translation drop. The client validates against
  its own full schema. A schema too deep or too large to reduce stays on the adapted tool.
- Native is an optimisation, never a requirement, so `native-schema.ts` then checks the **reduced**
  schema and errs towards the tool. The schema rides the tool when an object node is left open,
  when a `$ref` is recursive, remote or dangling, or when it exceeds the complexity budget:
  Anthropic's published 24 optional and 16 union-typed properties, plus a 200-node ceiling of our
  own. Prod 2026-11-09…10 (101 finding 10.4): 13 × `400 … 'maxItems' is not supported` in 0.2 s
  (now reduced and served natively), and 46 × `Schema is too complex.` plus 2 × `Grammar
  compilation timed out`, each after a ~180 s compile that held the client.
- A native request waits at most `CLAUDE_FAST_NATIVE_SCHEMA_TIMEOUT_SECONDS` (default 20 s) for
  response headers, since Anthropic compiles the schema before it answers. On that timeout, or on a
  `400` naming the schema (`Schema is too complex`, `Grammar compilation …`,
  `output_config.format…`), the request is re-sent **once** on the adapted tool, carrying the
  client's original schema. It is the same
  Account and slot, and no byte has reached the client yet. One `UsageRecord`, one warn line
  (`header-timeout` or `schema-rejected`). The schema's hash is remembered in process (bounded,
  oldest out), so a repeat goes straight to the tool. Any other `400` is relayed as before. When the
  token has 30 s or less left by then, nothing is re-sent: the request takes the `credential` fallback.
- Any other structured-output schema stays the adapted forced tool from the first bullet. That
  includes `json_object`, whose schema is a bare `{type:"object"}`. Anthropic refuses such a
  schema natively: a local 2.55.0 router against a real subscription (claude-opus-5-5, 2026-11-09)
  got `400` `output_config.format.schema: For 'object' type, 'additionalProperties' must be explicitly set to false`. The tool's `tool_use` input still returns as `message.content` with
  `finish_reason: "stop"`, and the non-streaming forced-tool-unmet check applies.
- Unchanged, so the upstream refuses them as before: a forced name the request does not declare,
  and `any` with no tools. `auto`, `none` and an absent choice are byte-unchanged.
- A non-streaming answer to a relaxed force with no tool call in it (`tool_use`, or the
  `server_tool_use` and `mcp_tool_use` of a tool Anthropic runs itself) fails as
  `claude-sdk:forced-tool-unmet`: `502`, retryable on another account, the same sentence and rule
  as the Agent-SDK transport. A turn that stopped before it could call (`refusal`, `max_tokens`,
  `model_context_window_exceeded`, `pause_turn`) is not that failure: the answer is relayed with its
  stop reason. Streaming answers are not checked, also matching the SDK. On a model
  that would have honored the force (sonnet-5), that means a streaming turn loses the hard
  guarantee.

The choice is made here, not at translation. The translator runs before the invoker chooses direct
HTTP or its SDK fallback, and the SDK transport enforces a forced tool itself (`createPassthrough`).
Only the vendor `thinkingOnByDefault` drivers keep their own forced-tool handling, and it is
unchanged.

**Refusals.** A fast-path `invalid-request` reaches the client as the router's
`InvalidRequestError`, carrying `error.router` with `wall: "request"`, in every dialect. Anthropic's
text, with the account's token and pattern-shaped credentials redacted, goes only to the attempt
warn line, as `upstreamMessage`, beside its classifier rule as `signal`. Other statuses keep their
status-shaped verdict and also log that text and signal. A classification marked
`requestAttributable` or `permanentForRequest` carries the flag onto the attempt's failure on this
transport as on the Agent SDK's, so a fast-path `claude-sdk:extra-usage-gated` (`400` or `429`)
fails over without cooling the account (2.70.1). That classification limits the blast radius: the
same prompt is refused on every account, so a chain of them is a retry storm.

Native fast-path system text is now scrubbed in place for `scrub.ts` harness fingerprints inside
`prepareFastRequest`, before the rebuilt body is integrity-stamped, so the refusal is prevented at
the source instead of only classified after an upstream rejects it. Conservative text and the
native attribution header survive; the SDK path and the scrub rules themselves are unchanged.
This is the same fleet rule every Claude subscription transport follows
(`docs/standards/harness-fingerprint-scrubbing.md`).


### Thinking request refusals

A Claude upstream `400` for unsupported adaptive thinking carries
`claude-sdk:adaptive-thinking-unsupported`. An enabled thinking request missing its token budget
carries `claude-sdk:thinking-budget-required`. Both return a request wall with the correction in
`error.message`. The caller can choose a supported thinking mode or provide the required budget.


## Guard against automatic SDK fallback

In 2.90.0, Claude Code 2.1.345 auto-updated ahead of the router's 2.1.341 profile.
The exact version gate diverted those requests to the Agent SDK. The fallback
also discarded session lineage, so consecutive turns repeatedly wrote the
transcript into the prompt cache. Each SDK turn also required a Claude process.
The two regressions were fixed together in #711.

Before changing the CLI pin, request profile, or fallback planning:

- Capture the native TUI with `bin/claude-trace pty --model MODEL --type-on-keypress`.
  For a follow-up that reuses history, use the manual `tty` trace. Use the SDK trace as a comparison.
  Check the observed entrypoint, request shape, and prompt cache counters. A
  matching version suffix alone cannot establish compatibility for a new build.
- Keep the mocked transport test for a newer native CLI build and verify that
  it reaches direct HTTP with structured output intact. Keep the consecutive
  fallback test that resumes the prior account's SDK session, and the direct
  turn test that reads or writes no session binding.
- After rollout, compare the rate of `claude_fast_fallback_total` by reason with
  the pre-deploy baseline on each cluster. A jump in `profile` after a CLI
  update points to calibration. Group live subscription usage by
  `egress_mode` and model. Older rows can label direct Claude turns as `agent-sdk`.
  New rows label observed direct turns `claude-fast`. Compare cache writes and reads per successful
  attempt for equivalent conversation lengths. A raw token sum can move with
  traffic volume or model mix.
- Compare router working-set memory and peak concurrent Claude processes
  during the same window. An idle snapshot cannot measure the memory impact
  of fallback. In fast-only mode, check the direct-inference refusal warnings
  and request success rates as well, since blocked fallbacks do not increment
  the SDK fallback counter.

Typed PTY diagnostics preserve the native interactive entrypoint. The caller supplies the thinking-display beta when requesting updates. Compare auxiliary and main traffic separately as described in [the wire notes](../research/claude-wire.md).
