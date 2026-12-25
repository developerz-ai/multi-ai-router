# Claude wire research and repeatable MITM workflow

Observed 2026-10-16, extended 2026-11-07. This is a research record, not a claim that a replacement
transport is indistinguishable from Claude Code or immune to account enforcement. The router
transport is described in [fast mode](../idea/claude-fast-mode.md); `CLAUDE_FAST_MODE` defaults to
`true`, while every deployment still configures it explicitly.

## Versions and evidence

- Agent SDK: `0.3.301`, upgraded from `0.3.289` in `apps/api/package.json` and `bun.lock`.
- Claude Code: `2.1.301`, Linux x64, the native executable published by Anthropic.
- The observed executable's SHA-256 matches the SDK manifest:
  `bc1aad9982c7b59c7d889ff92595d61cf46e0a6eae074cb551d932a989bcd222`.
  Size: `267955384` bytes. No binary modification was performed.
- Runtime reported by the native client: Node `v26.3.0`; Stainless package `0.128.0`.
- MITM proxy: `12.2.3`, bound to loopback. Extra CA trust applies only to the traced process;
  TLS verification is not disabled and no CA is installed system-wide.
- Active local research: `tmp/claude-http/`. This directory is gitignored. The older scratch
  contents were removed at the user's request (255 entries, approximately 989 MB beforehand).
- `cli.jsonl` is the initial local capture, `*-events.jsonl` holds SDK events, and
  `wire-bodies.jsonl` holds later exact bodies without authentication headers. These initial
  files contain private prompts/identifiers and must not be committed or shared.
- New reproducible runs use `tmp/claude-http/runs/<timestamp>-<mode>/manifest.json`,
  `flows.jsonl`, `proxy.log`, and optionally `private-bodies.jsonl`.

The pins in this section record the 2026-10-16 observation. The
[2026-11-07 recalibration](#fast-mode-recalibration-2026-11-07) supersedes them with CLI `2.1.319`
and SDK `0.3.319`.

The first capture buffered responses in the debugging proxy. It establishes request and
response shape, not native timing. The committed capture addon forwards each response chunk
immediately, unchanged, while keeping a bounded copy for analysis. Even its timings include
the proxy and cannot establish the router's production overhead.

## Repeat after an SDK/CLI update

The order, start to finish:

1. Bump `@anthropic-ai/claude-agent-sdk` in `apps/api/package.json` and `bun.lock`.
2. The owner runs the billed `bin/claude-trace` captures on one model: `pty`, `print`, `sdk`,
   `conversation`, `subagents`, `autocompact`, `fast`.
3. `analyze` must match integrity 100%.
4. Update `integrity.ts` (`CLAUDE_FAST_CLI_VERSION`, `SEEDS`).
5. Update `availability.ts` (`VERIFIED_BINARY` sha256 of the linux-x64 binary,
   `CALIBRATED_BUN_VERSION`).
6. Update `profile.ts` (`FAST_BETAS`, Stainless package and runtime versions, header order).
7. Re-verify `CLI_REFRESH_LEAD_MS`, the failure phrases and the quota header claims.
8. Update the pins in this file and in `docs/idea/claude-fast-mode.md`.
9. Run `claude-profile-check` on the image.

`calibration.test.ts` fails until steps 4 and 5 are done.

`bin/claude-trace --help` describes the live diagnostics. They require Bun, Python 3, `uv`,
`claude` and an existing Claude login. `uv` obtains the pinned proxy in its own tool environment;
no Python dependency is installed into the router. Set `UV_PYTHON` for the trace proxy
if your default interpreter needs to build its dependencies from source (for example,
`UV_PYTHON=3.12 bin/claude-trace conversation --model claude-opus-5-5`).
These commands make real, billed requests.
They are deliberately absent from CI and `bin/test`.

Choose the same concrete model for comparisons. Model names are explicit; the diagnostic
never quietly selects a smaller model. Keep the account, tool catalog, settings, prompt,
thinking/effort and cache TTL constant when testing an entrypoint hypothesis.

```sh
bin/claude-trace pty --model claude-opus-5-5
printf '%s\n' 'Remember TRACE_42. Reply briefly.' | bin/claude-trace pty --model claude-opus-5-5 --prompt-stdin
printf '%s\n' 'Remember TRACE_42. Reply briefly.' | bin/claude-trace pty --model claude-opus-5-5 --prompt-stdin --type-on-keypress
bin/claude-trace print --model claude-opus-5-5
bin/claude-trace sdk --model claude-opus-5-5
bin/claude-trace conversation --model claude-opus-5-5
bin/claude-trace subagents --model claude-opus-5-5
bin/claude-trace autocompact --model claude-opus-5-5
bin/claude-trace fast --config-dir /absolute/selected/debug-account --model claude-opus-5-5
bin/claude-trace tty --model claude-opus-5-5
bin/claude-trace analyze tmp/claude-http/runs/<run>/flows.jsonl
```

Prefer `pty` when reverse engineering interactive requests. It launches the regular `claude`
inside a Python standard-library PTY with terminal stdin/stdout/stderr, using a positional initial
prompt, never `-p`, `--print`, or the SDK. `--prompt-stdin` reads one complete prompt in the harness;
Claude itself still sees a terminal. The default is one small synthetic marker prompt. It keeps
Claude's native system prompt and disables model tools and MCP servers. Only a run-local Stop
hook is installed to detect completion; no persistent settings are changed. The process group is
terminated after that hook, or after a 120-second deadline, and reaped on interruption too.
With `--type-on-keypress`, the trace prints the Claude PID for debugger attachment.
Wait until the Claude input is ready, then press Ctrl+] to send the prompt as
terminal keystrokes followed by Enter. This mode requires a controlling terminal
and a single printable line. It uses the same 120-second trace deadline.

Inherited `CLAUDE_CODE_ENTRYPOINT` and nested-session variables are removed, rather than setting
an interactive label on a headless process. Successful PTY captures must contain Messages requests
with observed `cc_entrypoint=cli`; an SDK label or no Messages traffic fails the run. The existing
`print`/SDK modes remain explicit comparison arms, not interactive calibration evidence.
`pty-result.json` records completion and cleanup status. Terminal output is discarded by default;
`--private-wire` additionally saves `private-terminal.log` (0600), which can contain prompts,
replies, and login details. No login/trust dialog is automatically approved; a blocked startup
times out with a failure. When launched from a terminal, the driver displays the TUI and forwards
keyboard input so you can handle startup dialogs yourself (Ctrl-C aborts and restores the
terminal). With piped stdin and the default positional prompt, inspect the private terminal log for blocked startup.

Research references: [AgentPTY](https://github.com/quietforgelabs/AgentPTY) uses PTYs and hooks for
turn completion; [claude-tmux](https://github.com/NoahHakansson/claude-tmux) drives the native TUI
and documents paste/Enter timing; [cctty](https://github.com/Pyiner/cctty) bridges interactive PTY
sessions to SDK-shaped output. This diagnostic takes the smaller one-turn path: a native initial
prompt avoids simulated paste and Enter timing, while the MITM records HTTP rather than scraping
answers from terminal rendering.

The reports in [Claude Code #97074](https://github.com/anthropics/claude-code/issues/97074)
associate SDK entrypoints with higher subscription quota consumption. Their measured ratios vary
by account, workload and quota window; a `cli` capture alone does not establish quota parity or
prove a particular multiplier. Compare token/cache usage and server quota readings on the same
account and workload. Direct fast mode already emits `cc_entrypoint=cli`; SDK fallback remains
a separate transport and may use an SDK entrypoint. This diagnostic does not change fallback.

Use `--config-dir /absolute/path` to select one isolated account. Omit it to use the CLI's
normal login; do not point it at a different directory and expect the same credential lookup.
`--cli /absolute/path/to/claude` pins the executable. Record the installed SDK and CLI versions
from the run manifest every time; upgrading one does not prove the other was upgraded.

Default captures redact prompt/reply text, private headers, account/device identifiers,
request IDs, tool inputs and signatures. Stable local surrogate IDs preserve equality and
parent/child correlations without publishing real identifiers. Cache controls, usage,
quota headers, protocol roles, billing field names and entrypoint enums remain inspectable.

For checksum work, explicitly add `--private-wire`. The additional file contains exact request
body bytes as base64, including private prompts and metadata, but never authentication headers.
Files are mode `0600`, run directories `0700`. Do not upload private-wire artifacts. Login and
OAuth token-exchange payloads are outside the capture allowlist.

The diagnostic denies shell/filesystem tools. Its optional MCP tool only echoes a synthetic
marker. The arithmetic subagent has an empty tool list. This research does not relax the
router's production tool allowlist or subprocess isolation.

## Keyboard scenario

Run `tty` in a real terminal, not `-p` with an artificial flag. Type these separately:

1. `Remember marker TRACE_42. Reply briefly.`
2. `Reply with only the remembered marker.`
3. `/context`
4. `/usage`, then Escape to close the panel.
5. `/compact Keep marker TRACE_42.`
6. `After compaction, reply with only the remembered marker.`
7. `Use the trace echo_marker MCP tool to echo TRACE_42 and report its result.`
8. `Use Agent to ask trace_worker for 19 + 23. Actually delegate, then report its result.`
9. Ask for two independent arithmetic subagents and wait for both (verified in the initial TTY
   investigation: both completed, each returned 42, and the marker survived).
10. Exit normally after all background agents finish.

For TTY autocompaction, use a dedicated process with a deliberately lowered threshold; never
change the user's persistent settings. The initial investigation set the CLI's own
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1` only in that process, supplied synthetic context, then ran
a tool round trip. The reproducible `autocompact` SDK scenario uses that same process-local
threshold and multiple turns. A threshold crossing before enough message groups exist emits
`too_few_groups`; that is a refusal to compact, not evidence of a successful compact.

In PTY automation, bracketed paste followed by a separate Enter was reliable. A pasted carriage
return sometimes triggered the CLI's invisible-character review instead of submitting, so
waiting for an actual HTTP request matters. Sending text is not proof it was processed.

## Confirmed entrypoint differences

All three main paths posted to `https://api.anthropic.com/v1/messages?beta=true` and used
OAuth Bearer authentication from the same logged-in account.

| Field | Keyboard TTY | `claude -p` | Agent SDK `query()` |
|---|---|---|---|
| User-Agent suffix | `(external, cli)` | `(external, sdk-cli)` | `(external, sdk-ts, agent-sdk/0.3.301)` |
| Billing `cc_entrypoint` | `cli` | `sdk-cli` | `sdk-ts` |
| Human-submitted turn origin | `human` | `sdk` | `sdk` |
| Initial prompt index | `1` | `0` | `0` |
| Identity prefix | Official Claude Code CLI identity | Claude Agent SDK identity | Claude Agent SDK identity |

TTY identity text was `You are Claude Code, Anthropic's official CLI for Claude.`
The noninteractive custom-system-prompt traces used
`You are a Claude agent, built on Anthropic's Claude Agent SDK.`

The identity also depends on whether the caller uses an appended system prompt or a replacement
system prompt; the current binary contains three recognized identity variants. The table
records the options actually tested, not every SDK configuration.

Other observed request headers include `anthropic-version: 2023-06-01`, `x-app: cli`,
`anthropic-dangerous-direct-browser-access: true`, `X-Claude-Code-Session-Id`,
`x-claude-code-prompt-id`, `x-client-request-id`, and `X-Stainless-*` runtime details.
Record their presence and their relationships, not a copied set of somebody else's IDs.

The beta set is dynamic: the observed main requests included OAuth, Claude Code, interleaved
thinking, thinking token count, context management, prompt caching scope, per-turn control,
mid-conversation tool/system changes, effort, thinking binding, extended cache TTL and cache
diagnosis. Some calls added thinking display updates, dangerous-tool-use safeguards or AFK.
Subagent, compaction and title-helper requests can have different subsets. A single hardcoded
beta string is not evidence of parity across all request classes.

Main request envelopes contained `model`, `messages`, `system`, `tools`, `metadata`,
`max_tokens`, `thinking`, `context_management`, `output_config`, `diagnostics`, and `stream`.
Some CLI modes also added `safeguards`. Main requests streamed SSE even when `-p` returned
one final JSON object to its caller. That final CLI JSON is a harness result, not the upstream
Messages response.

## Back-and-forth and prompt caching

- Follow-up requests carried conversation history, including assistant messages and tool results.
  A session ID alone does not instruct the Messages endpoint to restore hidden history.
- `system` is also a mid-conversation message role in this CLI version. Environment/date,
  per-turn output configuration and token-budget updates appeared there; they were not all
  flattened into the top-level system prompt.
- Explicit cache controls appeared on stable system blocks and the newest cacheable message
  block. Earlier message markers were removed as the boundary moved forward. The main trace
  used `{type: "ephemeral", ttl: "1h"}`.
- The changing billing attribution block was not itself an explicit cache breakpoint.
- Native thinking blocks/signatures, tool schemas and ordering must survive a round trip.
  Flattening tool results into text or rewriting the history changes the cached prefix.
- Reuse was measured, not inferred from the presence of markers: one follow-up reported
  `cache_read_input_tokens=27256` and `cache_creation_input_tokens=421`; a later short-history
  follow-up reported `cache_read_input_tokens=1721` and `cache_creation_input_tokens=89`.
- A TTY `/usage` panel reported a warm one-hour prompt cache. Small cold requests can report
  no cache reads; that alone does not establish broken caching.
- A direct HTTP experiment returned `200` with `DIRECT_OK`. Its tiny prompt had zero cache
  reads/writes. This proves one accepted request, not parity or production readiness.

## Subagents and asynchronous completion

Both SDK and TTY subagent tests actually invoked Agent, computed `19 + 23`, and returned `42`.
The TTY also completed a synthetic MCP call with a matching `tool_use` / `tool_result` pair.

Important: in the TTY trace, the subagent's `metadata.user_id` decoded to the **same**
`device_id`, `account_uuid`, and `session_id` as its parent. It had a separate, shorter
message history and `cc_is_subagent=true` in billing attribution. Parent and child shared the
prompt ID for that delegation. Never assume `metadata.session_id` uniquely identifies a
subagent conversation.

The parent emitted `tool_use` for Agent. A background launch first returned a placeholder
`tool_result`; completion arrived later as a task notification. The additional parent request
used `cc_turn_origin=task_notification`, with the prompt index unchanged and the turn index
advanced. A user-origin request can therefore create more than one API turn.

A router serving a concurrent agent harness must preserve each supplied history, tool-call
correlation and model, while keeping account selection within key scope. Do not merge separate
histories just because they share metadata. Do not execute the client's tools on the router.
These requirements also cover Hive Mind-style coordinators and parallel workers; private
application implementation details are not part of this public research record.

## Manual and automatic compaction

- `/compact` caused an additional Messages call. It carried summary instructions and the old
  conversation, then later requests used the summary plus a preserved suffix.
- The summary call's attribution omitted `cc_turn_origin`, prompt index and turn index in the
  observed case. It retained linkage to the previous request. It was not another human turn.
- A successful SDK manual compact emitted a `compact_boundary` with `trigger: manual`.
- A successful forced SDK autocompact emitted `trigger: auto`, `pre_tokens: 27737`,
  `post_tokens: 909`, `cumulative_dropped_tokens: 26828`, and a list of preserved message UUIDs.
- A real TTY autocompact completed during the synthetic MCP round trip; the tool result and
  remembered marker survived. Manual TTY compaction also preserved its marker.
- Compaction calls used a five-minute cache segment in the observed summary request while
  ordinary turns used one-hour markers. Preserve per-call TTL and thinking/output differences.
- Compaction is harness behavior, not an automatic consequence of sending a session ID over
  HTTP. A direct transport must relay client-managed compaction, or explicitly own and test
  its own context-management behavior. It must not silently summarize a caller's history.

## Quota hypothesis and memory

The captured `anthropic-ratelimit-unified-5h-*`, `7d-*`, overall status and reset values
reported the same windows for TTY, `-p`, and SDK traffic from this account. Utilization advanced
as calls were made. These successful samples do **not** prove identical enforcement near a
limit, nor support a claim that setting `human` raises a limit. No limit-exhaustion experiment
was performed.

One idle-after-turn TTY process measured `VmRSS=270880 kB`, `VmHWM=282768 kB`, 18 threads.
The synthetic MCP's Bun process measured `22028 kB`. These are one process snapshot, not a
controlled comparison with a deployed direct transport or a guarantee of per-request savings.
Avoiding a Claude subprocess per inference is the proposed memory saving; benchmark it after
implementation under concurrent requests.

## Dynamic billing fields: verified canonical projection

The billing text contains `cc_version=<version>.<three hex chars>`, `cc_entrypoint`, `cch`,
and optional workload, subagent, previous-request, prompt, origin and turn-position fields.
The current binary's readable source constructs a `cch=00000` placeholder; captured requests
contain a changing five-hex-character checksum instead.

Read-only inspection confirmed the current version-suffix function samples positions `4`, `7`,
and `20` of the first non-meta user message, uses `0` for missing positions, and hashes
`59cf53e54c78 + sample + version` with SHA-256, taking the first three hex characters. Which
pre-normalized message reaches that function is important; the final wire message may already
contain added context. Reproduce this against captures before treating it as verified end to end.

An older published whole-body hash hypothesis failed against the current captures. A subsequent
read-only deep dive of [Dario](dario.md) supplied the missing canonical projection. Independently
reimplementing that projection with Bun's built-in xxHash64 reproduced **22/22** captured
`2.1.301` checksums, including TTY, print, tool results, subagents, background notifications and
manual/automatic compaction. The current seed matched Dario's previously calibrated `2.1.177`
seed; that is an observed result, not permission to assume every future version shares it.

Verified procedure:

1. Parse the exact request body. Find the top-level text system block beginning with the billing
   attribution prefix; set only that block's checksum token to `cch=00000`.
2. Set the top-level `model` value to the empty string.
3. Remove top-level `max_tokens`, `fallbacks`, and `fallback_credit_token`.
4. Serialize compactly with JavaScript `JSON.stringify`, preserving property order.
5. Compute xxHash64 of those UTF-8 bytes with seed `0x4d659218e32a3268`.
6. Take the low 20 bits and format as five lowercase hexadecimal characters.

The router's `stampIntegrity` (2.56.x, 101 finding 05.6) assembles the projection and the final
body around one serialisation of each top-level value instead of calling `JSON.stringify` twice
over the whole body. The bytes are unchanged: `test/unit/claude-fast/integrity-layout.test.ts`
keeps the two-pass implementation as its oracle and asserts byte identity, including bodies
without `model`, with `fallbacks`, `undefined` values and an own `__proto__` key.

The three-hex version suffix was also reproduced from one original user-text block in every
one of the 17 later private TTY/helper captures checked. Ignoring CLI-injected system-reminder
blocks matters. After compaction, the first user text can be the summary, so the suffix changes.
Do not replace it with a random or merely plausible stable value.

`bin/claude-trace verify-bodies <private-bodies.jsonl>` performs the checksum comparison offline
and returns nonzero on a mismatch or an uncalibrated version. It outputs only version, checksum,
byte counts and match results, never body text. Future versions must be added only after capture
verification. A user message quoting a billing tag must not be rewritten or mistaken for the
actual top-level attribution block.

Dario's current source comments that newer versions omit `cch`; our `2.1.301` captures
contradict that generalization. Its current version table lacks `2.1.301`, so replaying its
uncalibrated-version branch would omit a field this CLI actually sends. Copying that branch
would not reproduce the observed request.

Changing only `cc_turn_origin=human` also mislabels subagent notifications and compaction
calls. Checksum correctness clears one protocol gate; it does not prove identical enforcement,
TLS/header-order parity or safe deployment of a reconstructed transport.

## Next parity checks before fast-mode rollout

1. Keep checksum/suffix calibration tests and rerun them on each new CLI version. Expand the
   parity corpus to non-ASCII inputs, simultaneous clients and multiple selected accounts.
2. Match session/device/account metadata to the selected SDK-authenticated account. Never copy
   another account's metadata or read the host's default credential store for a routed account.
3. Compare normalized TTY/native request classes field by field; identify intentional differences
   explicitly. Do not claim byte-for-byte parity after redacting or reserializing a body.
4. Verify direct streaming/cancellation, native tool round trips, model aliases and context tags,
   quota/cooling/billing classification, and prompt-cache counters through the router.
5. Verify client-managed subagents and compaction without introducing server-side tool execution.
6. Keep SDK login/refresh ownership, single-flight refresh fencing and per-account config-directory
   lifecycle. Do not independently rotate refresh tokens from the inference path.
7. Measure RAM and time to first token with concurrent histories on one and multiple accounts.
8. The router flag now defaults on. Both infrastructure ConfigMaps still configure it explicitly.
   The live direct tool/cache canary and remaining rollout limits are recorded in
   [fast mode](../idea/claude-fast-mode.md#live-direct-canary-2026-10-16).

## Upgrade and transport checks

Run `bin/claude-trace versions` to compare installed SDK with the npm registry;
`bin/claude-trace update-sdk` updates its dependency/lockfile without silently recalibrating fast
mode. The updater records the selected SDK version as an **exact** dependency in
`apps/api/package.json` (and `bun.lock`) — the version it selects, never a `^`/`~`/`>=` range — so
the manifest keeps the same exact-pin contract a hand edit would leave behind. Capture the new CLI
version before extending the calibrated version table. Run
`bin/claude-trace transport --model <explicit-model>` for the isolated local TLS/header-order
comparison; it uses fake credentials and a local HTTPS stub, with no provider inference.

With DNS `localhost` and SNI, CLI 2.1.301 and Bun 1.4.2 matched JA3
`1523504b38f0fae0d881d4b6554aac1b`, ALPN `http/1.1`, signature algorithms and header order.
Leave Host, Connection, Accept-Encoding and Content-Length to Bun; explicitly replaying these
framing headers changed their order. This local result does not prove production equivalence.

Recalibrated for Bun 1.4.3 on 2026-10-24: `bin/claude-trace transport` with the same CLI 2.1.301
binary (SHA-256 `bc1aad99…d222`) reported `sameJa3` and `sameHeaderOrder`, and the JA3 is still
`1523504b38f0fae0d881d4b6554aac1b` — unchanged from Bun 1.4.2.

Recalibrated for Bun 1.4.4 on 2026-10-27: the same `bin/claude-trace transport` run against the same
CLI 2.1.301 binary reported `sameJa3` and `sameHeaderOrder`; the JA3 is still
`1523504b38f0fae0d881d4b6554aac1b`.

Recalibrated for Bun 1.5.0 on 2026-12-19: `bin/claude-trace transport` against the packaged CLI
2.1.341 binary (SHA-256 `7ed57593…baaa`) reported `sameJa3` and `sameHeaderOrder`, ALPN `http/1.1`; the
JA3 is still `1523504b38f0fae0d881d4b6554aac1b`.

The same native CLI used a different profile against the local API-key stub: no `cch` or private
origin headers and bare ephemeral cache controls (5m). Real OAuth/canonical-endpoint requests
included checksums, origin diagnostics and 1h TTLs. Endpoint/auth context explains this difference;
do not diagnose a version change from a stub trace alone.

## Follow-up MITM audit, 2026-10-16

The workstation CLI had advanced to 2.1.302 while the router dependency remained 0.3.301.
A separate conversation/compaction capture explicitly selected the router's bundled 2.1.301
binary; all four captured request checksums matched the calibrated projection. Do not use
a PATH CLI capture as evidence for the bundled version without checking the run manifest.

`fast` runs the real direct invoker through the same loopback MITM collector. It requires
an explicit debug account directory, never selects an account silently, never refreshes tokens
and fails if SDK fallback would be necessary. It performs a client-side synthetic echo tool
round trip and a completed streaming turn, reporting only status/usage/assertion summaries.
The live direct run returned HTTP 200 for all three requests, preserved `TRACE_42` through
the client tool round trip, reported 10,416 cache-read input tokens on each folded turn and
six quota-window readings, and released every permit. All three captured direct request
checksums matched. These are invoker diagnostics through MITM, not deployed-router or
cross-account soak measurements.

This diagnostic reads the explicitly selected debug credential directly; production retains
its account metadata-owner fence. Use a dedicated debug account, never a live managed account
whose credential directory may be mutated concurrently.

MITM success and checksum agreement establish protocol observations, not permission or account
safety. Anthropic's [authentication guidance](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)
states that identity misrepresentation and routing third-party traffic against subscription
limits are prohibited and may be enforced against. No capture can establish that a subscription
router deployment will avoid account restrictions. API-key authentication is the documented
route for products and tools for others.

### Packaged-image follow-up

The v2.39.4 deployed profile warning exposed a packaging failure missed by the source-level
MITM canary: the runtime copies root node_modules and bundles the SDK, so the SDK's workspace
package link is absent. Resolving its manifest by package name fails even when Bun and the
staged CLI checksum match. v2.39.5 stages the manifest before dependency pruning, checks the
final image layout during Docker build and logs the active profile explicitly.

A production canary must also constrain its key scope and verify the usage record's provider.
An unrestricted key's `claude-opus-5` request was successfully served by a MiniMax alias; that
is valid configured routing, but it provides no evidence about Claude subscription inference.
Use a temporary key scoped to Claude accounts, verify `anthropic-oauth` usage and revoke the
key afterwards. Do not count a model name or a 200 alone as proof of the transport tested.

### Deployed v2.39.5 verification

The deployed amd64 pod logged `Claude subscription inference uses direct HTTP` with
`profile=verified`. A fenced metadata probe found all six selected Claude accounts had
valid identities and access tokens outside the refresh lead; no credential value left the pod.

A temporary router key restricted to Claude accounts passed five real HTTP requests on
`claude-opus-5`: a client-side addition tool round trip (19 + 23 = 42), a completed streamed
answer, and two concurrent independent arithmetic histories (43 and 44). All five usage
records reported successful `anthropic-oauth` attempts. The temporary key was revoked.

The earlier synthetic echo fixture's tool-result follow-up returned an explicit upstream
`stop_reason: "refusal"`, empty content and zero output tokens. A separate fenced invoker
probe reproduced it, so it was not a lost stream or a router-generated empty answer.
Preserve this valid response and its stop details; do not automatically retry a refusal as a
transport failure. Anthropic documents this shape in
[refusals and fallback](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback).
The ordinary calculator task passed without changing the requested model, transport headers,
identity profile or refusal handling.

## Fast-mode recalibration, 2026-11-07

The workstation and the SDK moved again: CLI `2.1.319` (from `2.1.301`), SDK `0.3.319` (from
`0.3.301`). The SDK's `0.3.319` manifest names CLI `2.1.319` and the Linux x64 binary checksum
`dabafec82ca1319fa43d8be36a10fc61b1d11821cb98ad5df04ad95e199b8eed` (`340226576` bytes). The
router's staged binary was re-resolved through its own ladder and its SHA-256 matched that value;
no binary modification was performed.

Five `--private-wire` runs with the explicit model `claude-opus-5-5` recorded print, sdk,
conversation, subagent and autocompact request classes:
`tmp/claude-http/runs/2026-11-07T12-48-04.022Z-print` and the `12-50-*` sdk/conversation/
subagents/autocompact runs. **15/15** captured bodies reproduced their `cch` under the same
xxHash64 seed (`0x4d659218e32a3268`) and the canonical projection, and **15/15** reproduced their
three-hex version suffix. The `2.1.301` seed therefore carries forward to `2.1.319`; the table
keeps both versions so older artifacts remain verifiable.

The suffix still samples the original user prompt block at offsets 4, 7 and 20, not the injected
`<system-reminder>` block that precedes it. Sampling the wrong block yields a plausible but wrong
suffix, which is why the rule is asserted with a second, version-pinned vector.

Wire changes observed in `2.1.319`:

- `anthropic-beta` adds `tool-provenance-2026-10-26`, ordered after
  `mid-conversation-tool-changes-2026-07-01` and before `thinking-token-count-2026-05-13`.
- A new `x-claude-code-sandy-plover` header accompanies it: a JSON array of descriptors for tools
  **already used in the history**, for example `[]` on a first turn and `[{"name":"Agent"}]` on the
  subagent follow-up. It is derived from assistant `tool_use` blocks, not the available tool
  schema. The binary caps it at 64 entries and 7168 bytes, client tools before built-ins, with the
  sentinel `unreadable-tools-used-before-summary` first when the list is truncated.
- `X-Stainless-Runtime-Version` moved from `v26.3.0` to `v26.12.1`. The Stainless package version
  remains `0.128.0`.
- The request envelope, system blocks, cache controls, thinking/effort/output config,
  context management, diagnostics and quota response headers were unchanged across the same
  request classes.

The collector now records `x-claude-code-sandy-plover`; it contains tool names only and no prompt,
credential, account or session value. Everything else about the capture workflow — loopback proxy,
per-process CA trust, redaction defaults, explicit model selection — is unchanged.

These are local invoker and CLI observations, not evidence of deployed-router behavior,
cross-account concurrency safety or account-enforcement outcomes. Live captures remain opt-in,
billed and absent from CI.

## Fast-mode recalibration, 2026-11-24

Registry SDK `0.3.331` ships CLI `2.1.331`. The workstation's unmodified Linux x64/glibc
binary matches its manifest: SHA-256
`4c00839cf46beb2b38ec310105f2d538f7f9321fe46c636299b74bcab94626b1`, 398622992 bytes.
The initial six private captures under `tmp/claude-http/runs/2026-11-24T12-23-*` and
`12-24-*` cover interactive PTY, print, SDK, conversation/manual compaction, subagents
and automatic compaction. All **16/16** request checksums and suffixes match the existing
projection, seed and prompt sampling. Old calibrated versions remain available to the
offline verifier. Private bodies, identifiers and credentials remain outside git.

The local TLS stub comparison reports `sameJa3: true` and `sameHeaderOrder: true` with
Bun `1.4.4`. Stainless remains `0.128.0`, native runtime `v26.12.1`; the base beta list,
cache controls, billing envelope and quota header vocabulary remain unchanged. Interactive
thinking-display updates remain an additional beta when the caller requests that display.
The CLI now adds `x-claude-1p-request-class` before the prompt-id header. The collector
retains known class enums only. Interactive and compaction requests use first-party `main`;
foreground Agent requests use `blocking-subagent` while their code request class is `subagent`.
The router preserves an allowlisted incoming first-party class and otherwise derives these two
observed classes from the request kind. It also observes `x-cc-atis`, which stays redacted and is
intentionally not reconstructed or replayed: its semantics have not been calibrated. These
checks establish transport compatibility, not complete native equivalence or quota parity.

A direct invoker canary on the explicitly selected local research account and
`claude-opus-5-5` returned 200 for a client-executed echo tool round trip and streaming.
The second turn read all 10,416 cache tokens created by the first; three quota readings
were delivered and no concurrency permit remained held. This is local inference evidence;
production rollout still requires both deployments' own health and smoke checks.
The same three-leg direct canary also passed with explicit `claude-haiku-5-5` and
`claude-fable-5-2`; each upstream `message_start.model` matched the requested ID.

The SDK's no-inference handshake resolves `haiku` to `claude-haiku-5-5`, `sonnet` to
`claude-sonnet-5-5` and `opus` to `claude-opus-5-5`; its Fable row is
`claude-fable-5-2[1m]`, resolving to `claude-fable-5-2`.
Published [Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview) and
[Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview) pages confirm
1M context / 128k output. Fable is $8/$40 per MTok, $0.20 cache read, $10/$16 cache
writes (5m/1h). Haiku is $0.10/$0.50 through 100,000 prompt tokens and $0.50/$2.50
above it, including the published cache cards. Prices describe API spend or subscription
notional cost; availability and extra-usage requirements remain account-specific.


### Subagent and forced-tool follow-up, 2026-11-24

A fresh `bin/claude-trace subagents --model claude-opus-5-5 --private-wire`
capture actually started the arithmetic Agent, completed its child turn and returned
to the parent: three 200 responses and **3/3** matching checksums. The child
retained `cc_is_subagent=true`; first-party/code classes remain
`blocking-subagent` / `subagent`. The worker has no tools; all other host tools
remain explicitly denied.

Selected-account direct HTTP replays of the calibrated 2.1.331 envelope tested
native `tool_choice:any`, named forcing and the adapted form independently:

| Model | Native any | Native named | Auto adaptation with explicit tool prompt |
| --- | --- | --- | --- |
| Opus 5.5 | 400 | 400 | 200 tool_use |
| Sonnet 5.5 | 400 | 400 | 200 tool_use |
| Fable 5.2 | 400 | 400 | 200 tool_use |
| Haiku 5.5 | 200 tool_use | 200 tool_use | 200 tool_use |

The refusals name tool choice, without a thinking block. Haiku's native any also
returned 200 with disabled and adaptive thinking; enabled thinking with an explicit
1024-token budget returned 400 naming both thinking and tool choice. Preserve
Haiku's native force and let upstream validate incompatible combinations; do not
weaken every model based on the other families' refusal. These are live operator
diagnostics, never CI tests. Private captures remain outside git.

A real SDK client using an isolated empty config directory and a temporary
Claude-account-scoped router key also completed Agent delegation through the
deployed router: task-started observed, tool-free child computed 42, parent
returned 42. Agent execution stayed in the diagnostic client; the router only
forwarded inference/tool traffic. The temporary key was revoked afterward.


## Fast-mode recalibration, 2026-12-02

Agent SDK `0.3.334` ships CLI `2.1.334`. The packaged Linux x64/glibc executable matches
the CLI on the workstation and the SDK manifest, with SHA-256
`38f89b5acce0c658cd0145adb53b27bcd26fa046f068d858f2df98c9f0467b05` and 417153592 bytes.

Opus 5.5 returned HTTP 200 on all 16 native requests across PTY, print, SDK, conversation,
subagents and automatic compaction. The conversation included a follow-up after manual
compaction, the automatic compaction trace completed five turns, and the delegated arithmetic
agent completed its child turn and returned to the parent. The existing checksum projection and
seed matched all 16 requests; the interactive prompt suffix was `f92`. Stainless remained
`0.128.0` with runtime `v26.12.1`. The native header order, baseline beta list and first-party
main and blocking-subagent classes match the existing profile. The local TLS stub matched JA3 and
header order with Bun `1.4.4`.

The router integration test exercises the fast invoker with a stub upstream. It relays a client
tool call, preserves the call ID and result in the next request, then streams the final message
and records both usage events. Native CLI traces and the stub test cover their respective
transports. The production pod was on `2.83.1` during the log review.

## Fast-mode recalibration, 2026-12-11

The latest npm release, Agent SDK `0.3.341`, ships Claude Code `2.1.341`. The packaged
Linux x64/glibc CLI has SHA-256
`7ed575937424744e244f16560d71438c1f4e77f3d1487b24d153d2750eb4baaa`.
Seventeen native Opus 5.5 requests across PTY, print, SDK, conversation, subagents and
automatic compaction returned HTTP 200 and matched the existing checksum projection and
seed. The standard synthetic prompt produced the suffix `57b`. The local TLS harness
matched ClientHello and header order with Bun `1.4.4`. Stainless remains at `0.128.0`
with runtime `v26.12.1`.

The native client varies the thinking-display beta by request shape. The router retains
its calibrated base betas and forwards caller betas through the existing header path.

## Native CLI 2.1.345 (2026-12-11)

Claude Code on developer machines auto-updated to `2.1.345` while the router stayed pinned to
`2.1.341`. v2.90.0 rejected every native request whose `cc_version` differed from the pin, so
each one took the `profile` fallback to the Agent SDK (about 415 in 3 h). There, every turn
launched a fresh session and re-sent the whole transcript, and Haiku 5.5 requests with
`output_config.format` failed, because the SDK transport does not carry structured output.

Offline binary diff, linux-x64 CLI `2.1.341` (SHA-256
`7ed575937424744e244f16560d71438c1f4e77f3d1487b24d153d2750eb4baaa`, the verified pin) against
`2.1.345` (`@anthropic-ai/claude-agent-sdk-linux-x64@0.3.345`, the same file as the local
native install, SHA-256 `ae700e8ead0ca546017716bb07d708b13647de63e0cb9218eed14f3ec59139d6`):

| Check | Result |
| --- | --- |
| xxHash64 seed bytes (LE `68 32 2a e3 18 92 65 4d`, a `movabs` imm64) | once in each, same offset, identical surrounding bytes |
| Suffix salt `59cf53e54c78` | once in each |
| Billing `cc_*` template | identical apart from the version |
| The 14 `FAST_BETAS` | present in both; no beta string added or removed |
| Stainless package / runtime | `0.128.0` / `v26.12.1` in both |
| `x-claude-code-*` / `x-cc-*` header names | none added or removed |
| Embedded Bun | `1.4.6` in both |

Live captures with the local CLI `2.1.345` (`bin/claude-trace` pty, conversation and
subagents on `claude-haiku-5-5`, `--private-wire`, default login) recorded 10 Messages
requests. All 10 checksums matched seed `0x4d659218e32a3268` under the existing projection,
and all 10 version suffixes equal `versionSuffix(first original user text, "2.1.345")`.
User-Agent was `claude-cli/2.1.345 (external, cli)`; Stainless values were unchanged. The
main-turn `anthropic-beta` was the 14 `FAST_BETAS` plus `thinking-display-updates-2026-08-18`
(with `thinking: {type: "adaptive", display: "updates"}`), and the body carried a top-level
`diagnostics` object. Both were already recorded for earlier builds (see the 2026-11-24 and
2026-12-11 recalibrations and the envelope keys above), and caller betas are forwarded. Two
more shapes appeared: `role: "system"` entries inside `messages[]`, and, after compaction, the
billing fields `cc_prev_msg`, `cc_prev_prompt_index` and `cc_prev_turn_index`. The router does
not reproduce those three fields. No `2.1.341` capture of the same shapes exists to diff, and the
billing template naming them is byte-identical in both binaries, so they are not evidence of
a `2.1.345` change. The subagents scenario exits 1 on a stale harness
expectation (`scenario ended after 2/1 results`, `sdk-scenarios.ts:133`: the background
Agent's `task_notification` now starts a second turn); its 4 requests are complete and valid.

Consequence: the router keeps its own `2.1.341` identity and re-issues native requests from
other builds under it. Of the native billing fields, only the 3-hex version suffix depends on
the client's build. `prepareFastRequest` first checks that the client's suffix equals
`versionSuffix(first user text, client version)`; if it does, the suffix is recomputed for
`2.1.341`, so `cc_version`, suffix, User-Agent and `cch` describe one build, and every other
`cc_*` attribution field is mirrored as before. A suffix that does not verify means the router
is not sampling the text the CLI hashed, or that build changed the algorithm; the request takes
the `profile` fallback before inference. Same-version native requests keep their suffix
verbatim. Each re-issued build is logged once per process at `info` (`nativeVersion`,
`calibratedVersion`). That line is the cue to recalibrate the pin by the procedure above.
`2.1.345` is in the integrity seed table so `inspectIntegrity` and
`bin/claude-trace verify-bodies` can check its captures. It is not the pin.

## Fast-mode recalibration, 2026-12-20

Agent SDK `0.3.353` ships CLI `2.1.353`. The Linux x64/glibc executable matched the SDK
manifest SHA-256 `6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399`.
With Bun `1.5.0`, `bin/claude-trace transport --model claude-opus-5-5 --cli <packaged-cli>`
matched header order and JA3 `1523504b38f0fae0d881d4b6554aac1b` (ALPN `http/1.1`).

The standard transport stub uses an API key and a custom base URL, so the CLI omits
`cch`. For the subscription comparison a local CONNECT fixture routed the CLI's
default Messages origin exclusively to the loopback stub with a synthetic OAuth token.
Three independent CLI print requests matched the existing checksum projection in
`verify-bodies` (excluding their Bun replays). The standard marker suffix was `e0e`.
The fourteen base betas, Stainless `0.128.0` and runtime `v26.12.1` were unchanged.
The proxy also saw ancillary connections. Pairing TLS captures by Messages socket
confirmed matching JA3 and header order for the CLI request and Bun replay.

The executable still contains the unified quota status, reset, representative claim
and overage headers and the billing, rate-limit and authentication error markers.
The router's refresh-window, quota and failure-rule tests passed. This was local
verification only. Live account refresh timing, billed multi-turn scenarios and
provider acceptance were not measured.

## CLI 2.1.354 (2026-12-21)

The Linux x64 glibc CLI matched the Agent SDK 0.3.354 manifest and the router
reported a verified boot profile. On loopback, the first Messages request for
`opus` selected `claude-opus-5-6` with Stainless 0.128.0 and runtime v26.12.1.
For the explicit model, `bin/claude-trace transport` matched header order and
JA3 `1523504b38f0fae0d881d4b6554aac1b` with Bun 1.5.0. This API-key stub
does not exercise subscription authorization or the OAuth checksum.

The isolated CLI initialize response identified Opus 5.6 at $4/$20 per million
input/output tokens. With one input and one output token, the CLI reported
$0.002024 for 10,000 additional cache reads and $0.050024 for 10,000 default
cache writes in separate synthetic responses. Both reported a 1,000,000-token
context and 128,000 maximum output.

A separate local HTTPS CONNECT fixture compared the subscription request from
2.1.353 (Opus 5.5) with three 2.1.354 print runs (Opus 5.6). Each CLI ran in an
empty temporary home with a synthetic OAuth token. The proxy terminated TLS
locally, returned synthetic Messages events and rejected other destinations.
All three new Messages requests used bearer authorization, the same fourteen
betas and passed the existing integrity verifier. The repeated captures matched
the prior header names and order and top-level body keys, including
`context_management` and `diagnostics`. Both versions sent adaptive thinking
with omitted display, medium effort and 128,000 max tokens. This verifies
request compatibility locally. Live subscription entitlement remains untested.

The initialize response of the same CLI, read on 2026-12-25 with an empty home, no login and no
network, resolves `default` and `opus` to `claude-opus-5-6`, `sonnet` to `claude-sonnet-5-6`,
`fable` to `claude-fable-5-2` and `haiku` to `claude-haiku-5-5`. It lists the aliases alone: no
concrete id has a row of its own. CLI 2.1.358 answers the same.

## Interactive versus print on 2.1.354

Use an isolated debug account. These commands make live requests and can spend quota.
For the first command, wait for Claude's input prompt and press Ctrl+] once.
The PTY writes one character at a time and then Enter. The delay is in milliseconds.
The second command uses the same default marker in print mode.

```sh
bin/claude-trace pty --model claude-opus-5-6 --key-delay-ms 70 --config-dir /absolute/selected/debug-account
bin/claude-trace print --model claude-opus-5-6 --config-dir /absolute/selected/debug-account
```

Compare the main turn separately from auxiliary requests by request class, model,
request bytes and returned usage. Byte counts do not measure quota. Keep raw traffic private.

On 2026-12-21, with synthetic OAuth and local replies, interactive Opus 5.6 sent
`(external, cli)`, adaptive thinking display `updates` and the additional
`thinking-display-updates-2026-08-18` beta. Print sent `(external, sdk-cli)`,
display `omitted` and the fourteen base betas. The same short prompt produced
10,137 and 9,851 main-request bytes respectively. The PTY also sent Haiku 5.5
summary-extraction requests. Stub replies can trigger retries, so these counts
cannot establish a live usage difference.

## CLI 2.1.358 recalibration (2026-12-25)

The Agent SDK 0.3.358 Linux x64 glibc executable matched the SDK manifest
(SHA-256 `b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5`).
Compared 2.1.354 and 2.1.358 on Opus 5.6 using temporary homes, synthetic OAuth
and a loopback HTTPS CONNECT server that rejected other destinations and
returned local errors. Three additional 2.1.358 print requests passed
`inspectIntegrity`. No live account or successful inference was tested.

Across versions, header names and order, static profile values apart from the
CLI version, top-level request keys and thinking settings matched within each
mode. Node remained v26.12.1 and Stainless 0.128.0. Request identifiers and
authorization values were excluded from the comparison.

- Print (`external, sdk-cli`) with `ENABLE_TOOL_SEARCH=false` sent the fourteen
  base betas. Default print added `advanced-tool-use-2025-11-20`.
- Interactive (`external, cli`) also sent `dangerous-tool-use-2026-09-03`,
  `thinking-display-updates-2026-08-18` and `afk-mode-2026-01-31`, with
  `safeguards` and thinking display `updates` instead of print's `omitted`.

Keep the mode-specific betas client-supplied. The router merges them after
the base set, so their order can differ from the CLI.
