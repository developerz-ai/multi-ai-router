# 11 — Claude subscriptions via the Claude Agent SDK

The SDK and CLI own login and refresh in every mode. By default, [fast mode](claude-fast-mode.md)
sends warm requests directly over HTTP on a verified build. The SDK handles fallback before
inference unless fast-only mode requires account failover. The SDK-only statements below apply
when both `CLAUDE_FAST_MODE` and `CLAUDE_FAST_ONLY` are false or a request uses SDK fallback.

Status: **built and served end to end.** `anthropic-oauth` has a driver
(`providers/claude-sdk/driver.ts`) — a *separate* interface from `ProviderDriver`, because three of
that interface's five members would be lies here (§9). A request routed to such an Account is
**served**, not refused: `resolveEgress` returns an `agent-sdk` decision,
`planCandidates` resolves the Account's `CLAUDE_CONFIG_DIR` instead of a URL, and `chain.ts`
dispatches through `runSdkAttempt`, which answers with the same `AttemptOutcome` an HTTP attempt does
— so the failover loop, the health store, the relay, and the `UsageRecord` are written once for both
transports.

The **launch** half: `providers/claude-sdk/options.ts` builds the `Options` for one
`query()` — `settingSources: []`, `strictMcpConfig: true`, `skills: []`, `tools: []`, a bounded
`maxTurns`, `includePartialMessages: true`, a server-controlled `cwd` — the shared neutral
`workspace/` under `CLAUDE_CONFIG_ROOT`, never the Account's config directory, because the CLI
advertises its cwd to the model (#296, [07-security.md](07-security.md)) — and one `AbortController`
per request bridged to the attempt deadline (with a `detach()` so a finished query stops retaining the
signal). `allowlist.ts` is the reviewed constant naming the tools permitted to execute on this host
— empty, because passthrough is the only supported mode — applied both as `allowedTools` and as a
deny-by-default `canUseTool` gate under `permissionMode: "dontAsk"`. `env.ts` strips the
`ANTHROPIC_*` family (by prefix, so a new variable cannot slip through), `CLAUDE_CODE_OAUTH_TOKEN`,
and the router's own secrets before the spawn, then sets `CLAUDE_CONFIG_DIR` last.
`concurrency.ts` is the semaphore pair — per-Account acquired **before** global, so a bursting
Account queues on its own budget instead of parking global capacity and starving the Pool.

The **transport** half: `providers/claude-sdk/invoker.ts` implements the `SdkInvoker` seam that
`invoke.ts` declares, and it is where every piece above is finally held at once — one body read
(`request.ts`), one prompt built from the lineage plan (`prompt.ts`), one concurrency slot, one
launch, one render. `composition/index.ts` builds it, so a subscription Account selected by routing
is dispatched rather than refused. Together with the renderer in §6 it turns SDK messages back into
Anthropic Messages — streaming and non-streaming alike. §4 (sessions), §5 (quota), §6
(re-synthesis), §7 (tools), and login/reconnect are all implemented and covered by integration tests
(`test/integration/claude-sdk.test.ts`) that drive the **real** invoker with `query()` and the
executable ladder injected, asserting the streaming byte shape, `UsageRecord.egressMode:
"agent-sdk"`, and a `rate_limit_event` driving `cooling_down` — with no HTTP call, no subprocess,
and no credential ever touching the wire. This page remains the contract that implementation must
continue to satisfy.

Two decisions the seam already commits to, both taken from §6:

- **There is no passthrough mode on this path.** `resolveEgress` never reports one for a
  subscription, even for `POST /v1/messages`, because the SDK yields message objects and the answer
  is re-synthesized rather than relayed.
- **One renderer, not one per dialect.** The SDK is rendered into the driver's own dialect
  (`anthropic`) and any other ingress dialect is then served by the *ordinary* translation pair — the
  same one an `anthropic-api` Account would have used. An Account that pins a different surface does
  not move that target.

How `anthropic-oauth` Accounts (Claude Max/Pro subscriptions) are served. Extracted from
[Meridian](https://github.com/rynfar/meridian), a working single-user proxy on this exact path;
files are cited as `tmp/meridian/src/proxy/x.ts` so every claim is checkable. Meridian's vocabulary
is *profile*; ours is **Account** — close, not identical (§10).

See also [03-providers.md](03-providers.md), [05-routing-and-failover.md](05-routing-and-failover.md),
[06-protocol-translation.md](06-protocol-translation.md).

---

## 1. Why the SDK path

This section is about the SDK path only. It is not the default for warm accounts:
[fast mode](claude-fast-mode.md) sends those requests to `api.anthropic.com` over HTTPS with the
account's own access token.

On the SDK path, requests to a Claude subscription Account go through
`@anthropic-ai/claude-agent-sdk`'s `query()` — the documented, first-party programmatic entry point.
**On this path no access token is read for inference, no HTTP request is built by the router, and no
binary is patched.**
Anthropic keeps control of authentication, prompt caching, context management, compaction, and rate
limiting because we depend on their mechanisms rather than routing around them.

The reason to keep it is account safety: the product only works if a team's subscriptions keep
working, and this is the entry point Anthropic documents. An operator who weighs that above latency
sets both fast-mode flags to `false` and gets this path for every request.

What it costs:

| Cost | What it means | Evidence |
|---|---|---|
| Subprocess per request | Every `query()` spawns `node` running the `claude` CLI (a ~245 MB native binary, measured — see [09-deployment.md](09-deployment.md#sizing) and [10-roadmap.md](10-roadmap.md#open-questions)). A process, not a socket | `query.ts:252` |
| Concurrency is memory-bound | A semaphore, not a connection pool. Meridian defaults to 10 in flight, queues the rest | `server.ts:599-623` |
| The `claude` CLI ships in the image | Plus a libc-matching native binary and a PATH shim (§9) | `Dockerfile` |
| Protocol re-synthesis | The SDK yields its own message objects; responses are **rebuilt**, not relayed — even same-dialect | §6 |
| Tool handling dominates | ~40–45 % of request-path code is tool-related, most of it forcing an autonomous agent loop to behave as a single-turn endpoint | §7 |
| No passthrough fast path | The zero-loss "same dialect → forward bytes" shortcut in [06](06-protocol-translation.md) does not exist here | §6 |
| Sampling knobs are inert | `temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `n`, `logprobs` have no `query()` equivalent — accepted and ignored | §6 |

Anthropic **API-key** Accounts are unaffected: plain HTTP with an API key is ordinary sanctioned
usage and keeps the normal driver. Only *subscription* Accounts take this path.

---

## 2. How a request flows

```
client (Claude Code / OpenCode / Cline / …) ─ POST /v1/messages + mar_live_… ─┐
                                                                             ▼
 ingress: key auth → key scope ∩ Pool → policy → Account       (doc 05)
                                            │  provider == anthropic-oauth
                                            ▼
 1 client detect · 2 Session resolve (header | fingerprint)
 3 lineage verify (continuation|compaction|undo|diverged) · 4 prompt · 5 tools
                                            │  concurrency semaphore
                                            ▼
 query({ prompt, options })
   env: CLAUDE_CONFIG_DIR = <this Account's dir>        ← the whole trick
   spawn node → claude CLI subprocess → Anthropic
                                            │  async-iterable of SDK messages
                                            ▼
 re-synthesis → Anthropic SSE (or OpenAI chunks)
   + block-index remap · tool-name un-prefixing · block filtering
   + rate_limit_event → Account quota state (never forwarded)
   + result.usage → UsageRecord
                                            ▼
 SSE to client · Session mapping persisted · circuit breaker updated
```

Claude Code posts to `/v1/messages?beta=true` (and to `/v1/messages/count_tokens?beta=true` before
a turn). Routing matches the path only, so the query changes nothing about admission, account
choice or relay — pinned by `apps/api/test/integration/beta-query.test.ts` on both a passthrough
account and a subscription account.

Walkthrough, grounded in `server.ts` (`handleMessages`, from :625):

1. **Admission** — request id, then a FIFO semaphore (`server.ts:602`); queue wait measured.
2. **Abort wiring** — one `AbortController` per request, linked to the HTTP signal, passed as `options.abortController` (`query.ts:259`).
3. **Validation** — non-empty messages; Anthropic *server* tools rejected `400`, the SDK cannot produce them (`tools.ts:63-98`).
4. **Account selection** — ours: Pool ∩ key scope → policy. Meridian's: profile resolution (`profiles.ts:181`) + optional priority failover (`server.ts:543`).
5. **Env assembly** — inherited `ANTHROPIC_*` credentials stripped (`server.ts:767-782`).
6. **Session + lineage** (§4) → `resume` / `forkSession` / `resumeSessionAt`, or nothing.
7. **Prompt** — verified resume sends only the *delta*; divergence sends a framed flat replay.
8. **Tool plan** (§7) — blocklists, in-process MCP registration, `PreToolUse` hook.
9. **`query()`** — `includePartialMessages: true` when streaming.
10. **Stream** — discriminate on `message.type`, re-synthesize (§6). The retry ladder applies **only before any byte reaches the client** (`server.ts:2333`).
11. **Finalize** — persist the Session mapping, write the `UsageRecord`, emit terminal frames.

### As built

`createSdkInvoker` (`providers/claude-sdk/invoker.ts`) is steps 5 through 11 in one function, and
the order above is the order it runs in. Decisions taken while building it, each narrower than the
walkthrough:

| Decision | Why |
|---|---|
| The body is decoded **once**, into the four things a launch needs — prompt, tools, system prompt, response shape (`request.ts`) | This path is the labeled exception to "never parse a passthrough body" (CLAUDE.md non-negotiable 8), and an exception that costs four parses of the same megabyte is a different exception than the one that was granted |
| The prompt is one **user** message, sent as streaming input rather than a string | A string prompt cannot carry an image or a document, and degrading either to a text note is a fidelity loss nothing forces on us — the SDK's `SDKUserMessage.message` is a Messages API `MessageParam`, so `image` and `document` blocks cross as real content. The SDK closes the subprocess's stdin once the iterable is exhausted, which is what makes a single-turn endpoint out of a bidirectional protocol |
| A conversation the SDK has never held is replayed **framed**, and a single user turn is not (`prompt.ts`) | The framing is the anti-imitation guard §4 and §10 both name; applying it to a turn that needs no replay would put a transcript preamble in front of every first message |
| The executable ladder is walked **once** per process, and only a *successful* resolution is cached | A binary does not move under a live container, so re-walking it per request is a filesystem walk on every subscription turn. A failed resolution is not cached, so an operator who fixes a mount recovers without a restart |
| The concurrency slot, the abort bridge, and the session report are all tied to the end of the **message stream**, not to `query()` returning | `query()` returns immediately; the answer arrives over the following seconds. Releasing on return would make the semaphore count calls rather than subprocesses, leak an abort listener per request, and write a session binding before the SDK had named one. **One exception, the early stop (§7):** the client has its whole answer while the subprocess is still exiting, so the session report fires when the filtered stream ends. Waiting for the exit lost the binding, because the turn's claim goes back with the response, and every tool round then replayed the history cold |
| The session is reported **once**, at the end, carrying the assistant uuid | The id arrives in `system`/`init` and the uuid only once the turn produced one, so reporting on arrival would write the row twice and the first write would have no rollback point (§4) |
| The subprocess's stderr tail is attached to a throw that carries none, never replacing one that does | It is what `errors.ts` reads to tell a crash from an auth failure, and a crash misread as an auth failure marks a working Account `needs_reauth` until a human logs in (§9) |
| A router with no usable `claude` binary fails the attempt as `unknown` → `502` + failover, before taking a slot | It is a router misconfiguration, not this Account's fault, and another transport in the same Pool may still serve the request |

---

## 3. Multi-account via config directories — the crux

`CLAUDE_CONFIG_DIR` tells the `claude` CLI where *its own state and credentials* live. Point two
subprocesses at two directories and you have two accounts in one container with no shared state.
Directory isolation is the foundation, with the ownership lifecycle below fencing every access.
The SDK and CLI own login and refresh. Fast mode may read and attach the selected account's
access token under that ownership fence; it never independently rotates refresh tokens.

| Lives in an Account's config dir | Notes |
|---|---|
| `.credentials.json` | OAuth access + refresh token, `expiresAt`, scopes, `subscriptionType`. **Linux/container only.** Must be **compact** JSON — the CLI's parser reads pretty-printed JSON as "logged out" (`tokenRefresh.ts:89`) |
| CLI settings | per-account `settings.json` and friends |
| Session transcripts | what `resume: <sdkSessionId>` reads |

### Where the directory comes from

`<CLAUDE_CONFIG_ROOT>/<accountId>`, assigned by the router and allocated only after acquiring the
account's lease. `apps/api/src/providers/claude-sdk/config-dir.ts` defines the layout. The operator
never types an account path and neither write body has a field for one; `CLAUDE_CONFIG_ROOT`
defaults to `/data/claude` on the persistent volume. The storage authority must distinguish first
allocation from lost assigned storage before any directory is created.

| Decision | Why |
|---|---|
| Keyed on Account **id**, never `label` | A label is the operator's disambiguator between five near-identical subscriptions and is renameable. Keying on it would mean a rename orphans a logged-in directory and hands the Account a fresh, logged-out one. The id is the row's identity for its whole life |
| Router-assigned, not operator-supplied | Every path an operator could type is either this one or a mistake, and one mistake is unrecoverable — see the `$HOME/.claude` trap below. A root at or under the CLI's own config directory is refused at boot for the same reason |
| Created `0700` | The contents are cleartext OAuth credentials the CLI owns. `mkdir` applies its mode only to what it creates and the umask can clear bits from it, so the mode is re-asserted on every provision — a directory left behind with looser permissions is tightened, not trusted |
| Lease before first allocation, readiness afterwards | Acquisition must not depend on the directory that first allocation creates. Persistent allocation history prevents an absent assigned directory from being recreated empty. Removal waits for fenced operations and native writers to drain |
| Removal names `<root>/<id>`, not the stored path | Bounded by construction. A path this router did not mint is not this router's to `rm -rf` |
| A directory no Account claims is reaped under ownership | Interrupted deletion can leave cleartext OAuth credentials behind. `config_dir_reap` requires fenced authority before removing an orphan; it never treats a foreign owner's directory as locally abandoned. See below |
| Unique index on `accounts.config_dir` | Two Accounts sharing a directory is exactly the cross-contamination isolation exists to prevent, so it is a write the database refuses rather than an invariant code has to remember |

### Traps, all load-bearing

| Trap | Rule |
|---|---|
| **macOS Keychain** | On macOS credentials live in the Keychain, not on disk; service name is `Claude Code-credentials` for the default `~/.claude` and `Claude Code-credentials-<sha256(abspath)[0:8]>` otherwise (`tokenRefresh.ts:42-47`). Mounting a dir from a macOS host carries **no credentials**. Our container is Linux, but host tooling must know |
| **Never set `CLAUDE_CONFIG_DIR=$HOME/.claude`** | Setting it *even to the default value* changes the Keychain lookup key and breaks OAuth (Meridian #453 / claude-code#20553). To use the default, **unset** it (`query.ts:27-33`) |
| **Token-based Accounts still need a pinned dir** | With `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) an isolated dir is still required, or the SDK's 401-recovery silently falls back to host credentials and masks the failure (`profiles.ts:217-227`). That dir holds SDK state only, never the credential |
| **`settingSources` must be explicitly `[]`** | Omitting it makes the CLI load user + project + local settings and slurp the **router host's** `CLAUDE.md` into the system prompt (`query.ts:296-302`) — a **cross-tenant context leak** for us |
| **Env leakage** | Strip `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` before spawning, or the subprocess can loop back through our own router |
| **claude.ai org connectors are a separate door from `strictMcpConfig`** | The CLI fetches the subscription's claude.ai-hosted MCP connectors over HTTP whenever the OAuth token carries `user:mcp_servers` — its eligibility check (CLI 0.3.220) reads env, safe mode, auth precedence, and scopes, **not** `strictMcpConfig`, which only governs filesystem config. Every `query()` launch forces `ENABLE_CLAUDEAI_MCP_SERVERS=false` (`env.ts` `QUERY_ENV_OVERRIDES`), or one Account's connector catalog is injected into another key holder's request |
| **The CLI's scratchpad block advertises a router-host path** | The injected "# Scratchpad Directory" context block names the subprocess cwd — a **router** path (since #296 the shared neutral `workspace/`, before it the Account's `CLAUDE_CONFIG_DIR`, which also leaked the Account id) — to a model whose tools execute on the *client*. `CLAUDE_CODE_SESSION_KIND=bg` (forced with the override above) suppresses it; the CLI's other `bg` effects are TUI rendering or `CLAUDE_JOB_DIR`-gated (Meridian #627/#628, audited against the bundled CLI). Known cost: a `bg` session registers as a running background agent, so a concurrent resume is refused — recovered by the busy-session fork retry (§9) |
| **The CLI compacts a resumed session behind the client** | Auto-compact is on by default in the bundled CLI and summarises the transcript a `resume` continues, so the model's context silently diverges from the history the client holds and resends. `DISABLE_AUTO_COMPACT=1` is forced with the overrides above (`env.ts`); a full context fails as the upstream's prompt-too-long, which the client compacts and resends. `DISABLE_COMPACT` stays unset so a client's own `/compact` still runs (developerz.ai plan 101 slice 09, R8) |
| **Root** | The SDK refuses permission-skipping as root unless `IS_SANDBOX=1` (`query.ts:335`). Prefer a real UID |

### Replica ownership over local directory ownership

The per-account Postgres TTL lease is an outer fence over existing native `flock` directory
ownership, not a replacement for it. Each acquisition carries a process-unique incarnation,
monotonic bigint generation, storage identity and lifecycle state. Database-time compare-and-set
renew/release operations cannot affect a successor. Local admission uses conservative monotonic
deadlines measured before renewal starts, without SQL on the warm request path.

Every account operation requires ownership: provisioning, login, status and model probes,
metadata reads, SDK inference, warm fast-mode inference, refresh/keepalive, revocation, reaping
and directory sweeps. SDK/CLI still exclusively owns subscription login and token refresh.
Neither the refresh-coalescing gate's fail-closed admission nor a cached fast-mode token bypasses
this outer fence. A non-owner must not launch a CLI or mutate the directory. Check ownership again
after preparation and before upstream start; loss during a stream terminates it, never retries
onto a different account after bytes have been sent.

Native supervision must enforce expiry and control-channel loss independently of JavaScript
timers, terminate and reap descendants, and reject stale tokens without leaving an owner marker.
Uncertain drain remains fenced. The existing named tool allowlist, `settingSources: []` and
inherited-environment stripping remain mandatory for every SDK launch.

Ownership is not readiness. Serving requires the same persistent account storage, verified
exclusive attachment and local guardian fencing. A TTL cannot fence a paused host: cross-node
takeover needs storage-enforced exclusion of the old host. Independent local disks, empty
replacement directories, copied live credentials and arbitrary RWX NFS are unsupported.
Close admission before drain. Await operations, streams and every metadata callback, including
callbacks started by an expired generation; terminate and reap native guardians and children
before releasing the matching lease. Drain is a completion barrier, not an abort request or a
timer elapsing. A rejected or uncertain drain prevents release and successor readiness.
Invalidate generation-bound caches, then re-attach the same storage. Missing identity,
attachment or confirmed drain fails closed.

All these paths share one writer fence: SDK turns, fast-mode credential reads and inference,
login and CLI-owned refresh, metadata probes, keepalive, transcript retention and directory
maintenance. A generation captured before an await must still be current at activation and at
filesystem use. Stale activation or cleanup cannot leave an owner marker or executable child.
Losing the outer lease closes admission even if a local lock or cached credential remains valid.

Initial provisioning is a distinct leased operation: acquire before creating the first persistent
directory, then validate storage and publish readiness. It cannot require an already-ready lease
whose attachment itself requires that directory. Only persistent allocation authority may declare
an account new; a missing previously assigned directory must never be silently replaced.
The deployment attachment adapter must actually be constructed in production, not only supplied
by tests. Local single-node allocation remains supported without granting remote takeover;
cross-node attachment requires storage-enforced exclusion, never just a helper path or local flock.

SDK transcripts are node-local files on that storage, not made portable by a database binding.
Omit nonlocal subscription candidates; a session bound to a foreign owner must fail explicitly,
never silently cold-start. Re-attachment preserves credentials and transcripts but does not make
in-flight session coordination shared. The overall single-replica deployment constraint remains;
see [account ownership and storage handoff](09-deployment.md#account-ownership-and-storage-handoff).

The lifecycle descriptions below apply only under that ownership fence. A foreign owner's
account is omitted from background login-status, refresh and keepalive work, credential metadata
reads, transcript retention and directory reaping; an explicit operation refuses rather than
touching its files. Session carry needs authority over both source and target storage. Its
ordinary missing-transcript fallback is not permission to read a foreign owner's transcript or
silently restart a session bound to that owner. Cold reattachment retains the original files,
not a copy of live credentials or a newly initialized transcript directory.

### Credential lifecycle per Account

| Operation | How |
|---|---|
| Provision | `<CLAUDE_CONFIG_ROOT>/<accountId>` at `0700`, created with the Account row — see above. Idempotent, so re-provisioning is never a way to lose a login |
| Connect | Drive the `claude` CLI's own login against the Account's dir — see [§3.1](#31-connect--driving-the-clis-login). The CLI mints the PKCE verifier and `state`, exchanges the pasted code, and writes `.credentials.json` itself; the router scrapes the authorize URL out of its output and writes the pasted `code#state` back to its stdin |
| Health probe | `claude auth status --json` with the dir set returns `{loggedIn, email, subscriptionType}` — cheap, first-party, no token handling. Implemented in `providers/claude-sdk/login/status.ts`; it rides on **Re-check now** rather than getting a button of its own — see [§3.2](#32-the-credential-probe) |
| Completion probe | **Test now** (`services/accounts/test-now.ts`) is the other end of the spectrum from the health probe above: a real, opt-in `query()` turn that actually spends a turn and a subprocess. Never fires without `confirmed: true` on the request, and its own cooldown, longer than Re-check now's — see [05-routing-and-failover.md](05-routing-and-failover.md#test-now) |
| Refresh | **Not ours.** The SDK / `claude` CLI refreshes inside the config directory. The router does **not** schedule, mint, or write subscription tokens — see the box below |
| Refresh-token expiry | **A Claude subscription hard-expires ~30 days after login, however much it is used.** Verified in production (2026-09-05): every account's `refreshTokenExpiresAt` sat at exactly login + ~30 d — on accounts that had served traffic daily for weeks. Use refreshes the *access* token; nothing slides the refresh token, and when it expires the CLI blanks the tokens in `.credentials.json` (the file stays, `claude auth status` says `loggedIn: false`, a turn answers `Failed to authenticate: OAuth session expired and could not be refreshed`). No keepalive, probe, or traffic can prevent it — **only a re-login can**, so plan on reconnecting every subscription monthly. What the router does: the six-hourly `idle_account_probe` tick runs the free `claude auth status` check over **every** subscription account, idle or not, so an expired one flips to `needs_reauth` within a sweep (`scheduler/tasks/idle-account-probe.ts`); the request path classifies that sentence `auth` → `needs_reauth`, never a `502`; and every admin account read carries the expiry itself — see the row below |
| Expiry visibility | The router reads **metadata, never the token**, out of `.credentials.json`: `refreshTokenExpiresAt`, `subscriptionType`, `rateLimitTier`, and whether the two token fields are non-empty (`providers/claude-sdk/credential-metadata.ts`). The Zod schema names exactly those fields, the tokens are consulted for presence only and dropped before the parsed value leaves the function, and nothing returned, thrown, or logged can carry one — non-negotiables 1 and 13 still hold: we do not touch, refresh, or use the tokens; we read when the login expires so the console can warn before it does. `withCredentialMetadata` (`services/accounts/credential.ts`) overlays it on every admin account read as `credential: { expiresAt, subscriptionType, rateLimitTier, present }` ([04-api-keys-and-access.md](04-api-keys-and-access.md#admin-api-route-groups)), cached per account for `ADMIN_CREDENTIAL_METADATA_TTL_SECONDS`, admin plane only. A read that finds blank tokens against an `active` row parks it `needs_reauth` through the same conditional write the auth probe uses; a read that *fails* reports `null` and parks nothing |
| Login lifetime | Every subscription read also carries `accessTokenExpiresAt`, `lastLoginAt`, `renewsAt`, `renewsAtSource` (`reported` \| `estimated` \| `unknown`), `daysUntilRenewal`, `renewalRequiredSoon` and `renewalWarnDays` (`services/accounts/login-lifetime.ts`, pure). `renewsAt` is the CLI's own `refreshTokenExpiresAt` when the file carries it — CLI 2.1.289 persists it from the token endpoint's `refresh_token_expires_in`, and keeps the previous value across a refresh response that omits it — and otherwise the last **interactive** login plus `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS` (default 28; measured lifetimes run ~27.5–29.5 d, the low end warns early). The last interactive login is the newest `account.connected` / `account.reauthorized` audit event that does **not** carry `detail.source` — the auth probe's own `account.reauthorized` (`source: "claude_auth_status"`) is an observation, not a login. One audit query per read; an audit read that fails degrades the estimate to `unknown` and never fails the read. A login older than `RETENTION_AUDIT_DAYS` has no estimate. `renewalRequiredSoon` is true inside `CLAUDE_LOGIN_RENEWAL_WARN_DAYS` (default 5) while tokens are present. The console prints "Login renews in N days (reported\|estimated)" on the account card and in the account dialog, raises an Overview attention row over the same window, leads that card with **Reconnect** (unless the card's state leads with another press: **Top up** for an exhausted card, whose Overview row stays "out of credit", **Enable** for a disabled one, **Re-check** for a cooling or spent one — Reconnect is then in the card's menu), and offers **Reconnect expiring (N)** on the provider group's header, or once above the lanes on a phone — the same guided `ReconnectSequence` as "Reconnect all", over just those accounts (a disabled account is never in it; its card's menu is the path). The console follows `renewalRequiredSoon` when the API sends it; its 7-day fallback is only for an older API. The `login_lifetime_watch` task writes one `warn` line per such account per day for alerting ([08-observability.md](08-observability.md#subscription-login-renewal)) |
| Reconnect | Re-run login against the **same** directory: Account id, Pool membership, and usage history survive |
| Delete | Remove the directory with the Account row |
| Reap | A scheduled task (`scheduler/tasks/config-dir-reap.ts`) removes what a crash left on the volume: a directory named after an account id that no row claims, once it is older than `RETENTION_ORPHAN_CONFIG_DIR_HOURS`. It surveys the directories *before* it reads the accounts — a directory minted after the survey cannot be in it, while a row inserted after it is still read — and it never touches a name that is not an account id. Both rules exist because the failure it prevents (a stale credential nobody will rotate) is milder than the failure a careless sweep would cause (a working subscription logged out for good) |

**The 2026-09-06/07 deauthentications — three readings, and the one the evidence supports.**
Between 2026-09-06 21:44 and 2026-09-07 12:10 UTC every one of the six production subscription
Accounts had its `.credentials.json` blanked (509 B → 281 B, both tokens `""`), each with a month
left on `refreshTokenExpiresAt`. This section was rewritten twice on the way to the cause, and the
ledger stays because the two wrong readings were plausible and each shipped a fix:

| Reading | Shipped as | What falsified it |
|---|---|---|
| Two subprocesses crossed the refresh instant and double-spent the rotating token; the loser blanked the file | 2.11.0, `credential-freshness.ts` | Reconstructed request intervals: peak concurrency 2 all day, **one** process on the directory at each death |
| Anthropic invalidates a refresh token left unused; only a real turn refreshes, so idle Accounts go cold | 2.12.0, the keepalive | The busiest Account in the pool (615 req/day, used eight minutes earlier) died on 2026-09-07 12:10 by the same sequence as the idle ones |
| **A turn-free idle query is ended before the CLI persists the rotated refresh token** | 2.13.0, this section | — |

**The mechanism, read out of the bundled CLI (2.1.261) and the pod's own timeline.** The CLI
refreshes an access token at startup whenever the token is expired or inside its own lead
(`qO(expiresAt)`: `Date.now() + 300000 >= expiresAt`, pinned as `CLI_REFRESH_LEAD_MS`). Its
refresh takes a directory lock (`<CLAUDE_CONFIG_DIR>.lock`, which is why the *root's* mtime
moves at each death), POSTs the refresh token to the token endpoint — at which point the server
has rotated it — and only then compare-and-swaps the new tokens into `.credentials.json`. A
turn-free idle query (`idle-query.ts`: the hourly model-catalog sweep, the usage gauge) wants
nothing but the `initialize` handshake, so it closed the query the moment the handshake answered,
and the SDK ended the subprocess (SIGTERM, then SIGKILL) before that write. The refresh token on
disk was now spent. The next process to refresh — a client's turn, the keepalive, or the next
probe — presented it, the endpoint answered `invalid_grant`, and the CLI's dead-token handler
(`R1e`: `refreshToken:"", accessToken:"", expiresAt:0`) blanked the file.

Every death on the 2.12.2 pod sits on that sequence, and nothing else was on the directory:

| Account | Idle query crossed the CLI's lead | Blanked by | Gap |
|---|---|---|---|
| `afbee92b` | 08:11:30 (catalog probe, token ~4 min from expiry; nothing else touched it) | 09:21:10 — the *next* catalog probe, `invalid_grant` on the token the 08:11 probe had spent | 70 min, zero data-plane requests |
| `27ae4129` | 11:20:27 (catalog probe, token ~10 min expired) | 11:44:08 — the next client turn, 401 `OAuth session expired and could not be refreshed`, `.credentials.json` mtime 11:44:08.017 | 24 min |
| `426a1d04` | 12:10:11 (catalog probe, token ~5 min expired) | 12:10:43 — the next client turn, same 401, file mtime 12:10:43.299, `/data/claude` mtime 12:10:43.303 (the lock directory) | **31 seconds** |

And the control: the two refreshes on the same pod that *succeeded* (03:05 for `27ae4129`, 04:01
for `426a1d04`) were both inside a real turn — a `usage_records` row starts at the same instant
the freshness gate logged the window — and each produced an access token that lived its full
eight hours. The Accounts that survived a day were the ones a client's turn happened to reach
before a probe did. 2.12.0's busy/idle split was real; it was the *probes* that made idle Accounts
die, not the idleness. `../claude-task-master` wraps the same SDK against the same subscriptions
and has never lost one: it runs real turns only and never ends a subprocess at the handshake.

**The rule, and where it lives: a subprocess that will be ended early must never be the one that
refreshes.** `CredentialFreshness.wouldRefresh` (`credential-freshness.ts`) answers "would a spawn
now refresh this Account's token" — metadata, one boolean, no field that could hold a token — and
is `true` inside `CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS` (default 600) of the access token's
expiry, or past it. Every turn-free spawn asks it **before taking a slot and again after**, and
`openIdleQuery` refuses with `IdleQueryColdCredentialError` rather than spawn. The margin is
floored at the CLI's lead at the env boundary, because a narrower margin is this bug reinstated
by configuration. Downstream, a cold Account is its own answer rather than an absence: the model
lister reports `{ kind: "cold" }` and the catalog refresh writes nothing (the previous rows stand,
`agent-sdk:credential-cold`); the usage-gauge probe answers `"cold"` and the reading is not taken.

<a id="never-ended-while-it-renews"></a>

**And one that is renewing is not ended until the login is saved.** The rule above keeps turn-free
queries out of the window; a real turn inside it can still be ended by a client that hangs up, a
timeout, a shutdown. Measured with the bundled CLI (2.1.x) against a provider that takes a refresh
token once: told to end (`SIGTERM`) while the token endpoint has its request, it waits two seconds for
the answer and then exits without it; the endpoint itself gets 30. What it holds from before it spends
the token until the new login is on disk is a lock in its config directory, `.oauth_refresh.lock`.

| What ends a CLI in between | What keeps the login |
|---|---|
| A hang-up, a timeout, closing admission, the SDK's own `SIGTERM` and `SIGKILL` | All of them reach the CLI through its guardian (`native/config-owner.c`), which passes nothing on while a fresh lock is there: no `SIGTERM`, no `SIGKILL`, at most 35 s. `login-renewal.test.ts` also fails when a new CLI stops using that lock |
| A second `SIGTERM` or `SIGINT` to the router, which stops waiting for the rest of the shutdown | The exit waits for a renewal in progress and for nothing else (`login/renewal.ts`), at most 35 s. A third signal exits at once |
| A shutdown with no traffic left | The runtime stops only after the hand-over, which waits for background turns (`services/shutdown/phases.ts`), up to `BACKGROUND_SHUTDOWN_DRAIN_MS` |
| A volume with no room, over its quota, or read-only | The CLI spends the token, cannot save, and answers as if nothing had happened. So the refresh window opens only after a megabyte was written and flushed in that directory (`login/savable.ts`); otherwise no CLI is started, the login stays good, and `claude login not renewed: a new one could not be saved` is logged at `error` |
| A sign-in cancelled while the provider has the pasted code | The code is good once, too: the exchange is let finish (`login/spawn.ts`), up to `CLAUDE_LOGIN_EXCHANGE_TIMEOUT_SECONDS` |

What can still cost a login, when it happens in the seconds between spending the token and saving:

- **Postgres out of reach for longer than the lease lives.** Another process may own the login by
  then, so the guardian ends the CLI at the deadline.
- **The container killed outright**: `--force`, `--grace-period=0`, a node that dies.
- **A stop grace shorter than the whole shutdown budget**
  ([09-deployment.md](09-deployment.md#shutdown--draining)), which ends the same way.
- **The router process dying alone**, by a crash of the runtime or the OOM killer. The image runs it
  under `tini`, which exits with it, and the kernel then ends everything in the container. Outside a
  container the guardian outlives the router and holds on.
- **The OOM killer taking only the CLI.** Nobody can hold that signal back.
- **A third signal to the router**, and Ctrl-C where the router runs in the foreground of a terminal
  without a container: the terminal signals the CLI itself, past its guardian.
- **A provider that needs longer than the CLI's own 30 s.** The CLI gives up on an answer that may
  carry the new login.

**The keepalive, re-cut to what it can actually do.** A real turn refreshes only when the CLI
would — inside that same lead — so 2.12.x's "warm anything expiring before the next sweep" spent
turns that refreshed nothing (the 10:51 keepalive turns on `426a1d04` and `27ae4129` ran with
34 and 14 minutes of token life left, changed no file, and both Accounts died on the next probe).
`idle_account_probe` now uses the one definition of *cold* every spawn site shares, and the order
per Account is fixed: the free `claude auth status` check, then — if the token is cold — one small
real turn, which runs to completion and persists the refresh, and **only then** the turn-free
gauge read. A turn answered "the subscription window is spent" is an expected outcome, logged at
`info` with its reason rather than as a failed keepalive: the process still ran to completion, so
the sweep asks again whether the credential is cold and reads the gauge if it is now warm. It
writes no status and retries nothing — the Account's `cooling_down` is its own clock's business.
A cold Account that could not be warmed (keepalive off, no probe model, batch full,
turn declined or failed) is not read at all and is named in the log; its gauge and catalog stand
still until a client's turn refreshes it, which is strictly better than the alternative. With
`CLAUDE_SDK_CREDENTIAL_KEEPALIVE=false` no probe ever spends a refresh token; the cost is
staleness, never a login.

**An account whose owner cannot be launched (2026-11-18, #447).** Every subprocess against an
account directory is launched through the credential-owner helper, with that directory (or the
neutral workspace) as its working directory. When no guardian process comes to exist the launch
fails as a named, per-account error (`CredentialOwnerLaunchFailed`) with one of three reasons:
`helper_unavailable` (the helper is not an executable file), `directory_missing` (the account's
directory is gone, e.g. after a volume move; the runtime reports this as `ENOENT` on the *helper's*
path, so it is diagnosed from the filesystem rather than from the error), or `spawn_failed`
(anything else, such as a spent process table). It never reaches the process as an uncaught
exception, and a launch that failed leaves no owner for shutdown to wait on. The two metadata tasks
(`credential_keepalive`, `login_lifetime_watch`) park an account `needs_reauth` on the first two
reasons, because they stay true until someone acts and routing to the account could only fail;
`spawn_failed` is logged and never parks, because it clears by itself. The exits are the ordinary
ones: a login re-provisions the directory, and `claude auth status` finding a login recovers the
row once the helper is back. A missing helper is refused at boot first
([09-deployment.md](09-deployment.md)).

**The keepalive, on the token's own cadence (`credential_keepalive`, 2026-10-04).** The six-hourly
sweep above could only ever find an idle token *already expired*: the access token lives ~8 h, the
CLI refreshes only in the last five minutes, and a six-hour tick lands in that window ~1 % of the
time. Between ticks the hourly catalog sweep logged "access token inside the CLI's refresh window,
left for a real turn" and the gauge stood still. The same keepalive (`keepAlive` → background
admission → the admin plane's "Test now", sharing its per-account cooldown and audit kind) now also
runs as its own task every `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS` (default 180): it
reads every `active` subscription's metadata — timestamps only, a page-cached ~500-byte read — and
spends one small Haiku turn on exactly the accounts the CLI would refresh *now* (inside
`CLI_REFRESH_LEAD_MS`, or already expired). Never earlier, because a turn outside the lead refreshes
nothing; never for `needs_reauth`, `disabled`, cooling or exhausted rows (the background admission
gate refuses those anyway, and a lapsed access token on them costs nothing — the first real turn
after the window resets refreshes it, in fast-only mode the first tick after it, and the login clock
is unaffected); never again for
`CLAUDE_SDK_CREDENTIAL_KEEPALIVE_RETRY_MINUTES` (default 60) after a turn that did not move the
expiry; at most `IDLE_ACCOUNT_PROBE_BATCH_SIZE` turns per tick, run concurrently so one tick cannot
stretch the gap past the lead. The batch counts turns that ran: an account whose turn background
admission declines (a spent window, a recovery in progress) hands its place to the next one due, soonest
expiry first, until the batch has run or nobody is left. After an error or a shutdown no further
account is taken, and the run ends only when its turns have. The six-hourly sweep's warming counts
the same way. Counted by accounts, five spent subscriptions held all five places on every tick, because their
expiry stays the oldest, and a sixth that was serving was never renewed (prod, 2026-12-28: 464 requests
failed in 2.5 days). The env boundary refuses an explicit cadence whose jittered gap
(`interval × (1 + SCHEDULER_JITTER_FRACTION)`) could step over the 300 s lead, and shrinks the
default under a wide jitter. A keepalive never refreshes beside another turn: the refresh window
above admits one at a time. One that waited there behind a client's refresh still spends its small
turn on the token that turn just refreshed, at most once per tick. This
is **not** a refresh timer of ours: it reads instants and hands the CLI a turn inside its own
window, exactly as a client request would; it never touches, reads, or writes a token. After each
turn it re-reads the metadata and logs `claude credential refreshed by keepalive` with
`accessExpiresAtBefore/After` and `loginExpiresAtBefore/After` plus `loginExpiryMoved` — the open
question whether a rotation ever extends `refreshTokenExpiresAt` (Meridian logs the same pair; the
production evidence so far says it does not). A turn that did not refresh logs a `warn` and backs
off. Field names avoid the word `token` because the log redactor masks any field so named.
Residual gap, accepted: with the default single scheduler lock connection
(`SCHEDULER_LOCK_POOL_MAX_CONNECTIONS=1`) a tick waits out a long-running sweep (the six-hourly
probe), so on rare ticks a token can lapse for a minute or two — the next tick finds it expired,
which is still *due*, and refreshes it.

**What the 2.11.0 gate became: claims.** The serialization it shipped stays. `ensureFresh` still
admits one *real turn* at a time across the window (`CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS`):
the first caller is not delayed and refreshes inside its spawn as always, while the rest wait until
the credential file shows the new token, capped by `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS`. A waiter
that reads a fresh token proceeds at once, as a newcomer would, even while the winner is still
answering and holds the lease: nothing is left to refresh. A file read mid-write, or one without an
expiry, proves nothing, and that waiter still needs the lease. That
closes the real hazard of the CLI's own directory lock turning into a five-retry `lock_busy`,
though it was never what killed these six. Turn-free spawns are still refused at the window's edge
and do not enter it at all. Admission now carries an **exit**: it resolves to a claim
(`CredentialRefreshClaim`) whose idempotent, synchronous `release()` the spawning turn calls when
it ends, so ownership lives exactly as long as the process that holds it. Three races the older
form carried are proven in code and closed. *Admission before the slot wait*: a caller was admitted,
queued for a `query()` slot, and spawned on grant without asking again, so a token that crossed the
CLI's refresh lead while queued refreshed uncoordinated. The window is now re-asked after the slot
is granted, and a queued caller re-enters it rather than spawning past it. *Timeout erasure*: a
waiter that exhausted the cap used to delete the holder entry on its way out, clearing the path for
a second refresher while the first could still be mid-refresh. The entry now stays intact and the
timed-out waiter refuses. *Interrupted owners*: nothing released the entry a winner set, so an
interrupted turn left a holder only the staleness clock could clear. Takeover is now restricted to
released or older-than-cap entries, and the displaced holder is *not* erased by the takeover: it
leaves the record only when its own `release()` runs, so an owner that was taken over from and never
released stays on the record beside the newcomer. A local holder entry alone never grants a
refresh: the cross-replica credential lease is the authority.

That authority is the per-account credential-refresh advisory lock
(`packages/db/src/credential-refresh-lock.ts`, namespace `0x7265_6672`) that the OAuth refresher
has held around its own token exchange all along
(`services/accounts/refresh/refresher.ts:194`), exposed as `tryAcquire`/`tryRun` and wired into
`refresh-window.ts`. The replica lease attachment and the local holder record are context for the
gate, never a substitute for that lock. **Refresh is fail-closed.** Window closed, the
overwhelmingly common case, the claim is a no-op and the cost stays one ~500-byte metadata read.
Window open, the winner takes the lease and holds its claim until `release()`, and the lock pool
self-releases the lease on abort, pool stop, or connection loss. A non-owner replica cannot admit a
refresh: a lease someone else holds (`busy`), a lease the pool could not hand out (`capacity`), a
lock that throws, an unwired lock, an aborted wait, a timed-out wait, a stale entry and an unusable
ownership snapshot all refuse or wait. No `warn` and no local holder turn any of them into a grant.
Refusal surfaces as one `CredentialRefreshLeaseUnavailable`
(`providers/claude-sdk/ownership-errors.ts`) before any `query()` starts. The dataplane maps an
unstarted admission refusal to an admission-refused attempt, drops the candidate with a
`recovery-admission-refused` log line, never fails it over onto another account and never answers
`2xx`. With no servable candidate the chain ends in `NoHealthyAccountError` (`503`); a dead
credential stays `credential-expired` (auth). Exactly one refresh-token exchange per account is the
contract across the fleet: two router instances sharing one lease cannot both refresh it, and one
instance cannot refresh while the OAuth refresher holds the same credential's lock. Contention the
gate cannot prevent stays a retryable `claude-sdk:credential-refresh-contended` (`503`). Neither
unverified thing becomes verified by this rewrite: what actually triggered the
2026-09-06/07 deauthentications, and what presenting a stale token does downstream, have no
production evidence. The races are proven in code, not attributed to the incident. The gate still
sits **beside** `concurrency.ts` rather than inside it, because that gate is a memory bound that
only the `query()` paths hold; freshness is still taken first and the slot second. The re-ask
carries the caller's first claim (`ensureFresh(accountId, signal, held)`, `turn-admission.ts`):
while that claim still owns the window it is answered with a no-op claim at once, however long the
slot took: the lease keeps everyone else out until `release()`, and the queue wait (60 s by default)
outlasts the cap a takeover is measured on. A claim whose lease Postgres dropped meanwhile owns
nothing (`CredentialRefreshLease.held`): it is released, and its caller rejoins behind whichever
replica took the window. This re-admit rule
from 101 finding 05.1 survives the fail-closed lease. Before that finding the re-ask could not tell
its own holder from a foreign one, so the **first** request into every refresh window waited the
full `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS` (20 s) on itself, then logged that the refresh had not landed and spawned anyway. Prod logged that
line 7 of 7 cycles at each ~8 h expiry
(10.10), with 5–13 queued requests behind it. That line described the superseded spawn-on-timeout
path and no longer exists: a caller that does *not* own the window waits, with the slot in hand,
for up to the cap and then refuses. Sizing concurrency must count contended window time as slot time. Each
admission's `release` is built from its own claims and slot (101 finding 05.5): a busy-session retry
takes a second admission, and the first attempt's late epilogue can only release the first one,
never the retry's claim mid-refresh. The fixed order still cannot deadlock: every wait is bounded,
a freshness waiter exits at the cap by refusing, a slot holder always finishes its turn and hands
both permits back, and no two callers can end up each holding what the other waits for.
`CLAUDE_SDK_MAX_CONCURRENCY_PER_ACCOUNT` is untouched: it is throughput the pool is sized on.

Recovery from a blanked file is an interactive re-login per Account. Nothing the router can do
reverses it, which is why this is prevented rather than detected.

**Still unguarded, deliberately:** `claude auth status`, which `idle_account_probe` runs every sweep over
every Account and the console's "Re-check now" runs on demand. Its contract says it contacts nobody
and only reads the file the CLI wrote, and it had not run at all in the window containing the three
deaths — so there is no evidence it refreshes. Threading an Account id and a signal through
`ClaudeAuthCheck` to cover it would be a change made on a guess. If a blanking is ever seen with
only `auth status` in flight, that is the evidence, and this is the seam.

> **Credential refresh for subscription Accounts is not ours to do.** Meridian implements its own
> refresh loop — proactive expiry timers, a background scheduler, direct `.credentials.json` writes
> (`tokenRefresh.ts`). **We do not.** The SDK owns those credentials inside the per-Account
> `CLAUDE_CONFIG_DIR`; our only job is to notice an auth failure from the SDK and move the Account
> to `needs_reauth`, dropping it from routing until an operator reconnects. `tokenRefresh.ts`
> remains useful only as *background on how the credential files are shaped* (compact JSON, the
> Keychain naming rule) — never as an implementation to port. This is a **skip**, not a copy;
> anyone reimplementing it has misread the design.

### 3.1 Connect — driving the CLI's login

Implemented in `providers/claude-sdk/login/` (the CLI half) and
`services/accounts/connect/claude.ts` (the checks). Two admin calls with a live subprocess between
them:

1. **`begin`** provisions `<CLAUDE_CONFIG_ROOT>/<accountId>`, spawns the CLI's login against it with
   the isolated environment from `env.ts`, and reads the authorization URL out of the child's
   output. That URL goes to the operator.
2. **`complete`** takes the pasted `code#state`, checks it against this Account's pending login, and
   writes it to the child's stdin. The CLI exchanges the code and writes `.credentials.json`. The
   live CLI handle and its subprocess stay process-local to the replica that ran `begin`; the paste
   must land on that same replica. After exchange, credential verification uses the config directory
   retained by that login attempt and acquires ownership for that directory's account.

| Rule | Why |
|---|---|
| The **CLI** mints the PKCE `code_verifier` and the `state` | The verifier never crosses back to the router — there is no field on this side that could hold it, which is a stronger guarantee than "kept server-side" ([07-security.md](07-security.md)). The router never builds an authorize URL, never calls a token endpoint, and never holds a subscription token (CLAUDE.md non-negotiable 1) |
| The **router** owns the one-shot, expiring handle bound to the Account row | For URLs exposing `state`, the router compares it and burns the pending login on mismatch. Claude Code 2.1.334 and 2.1.341 emit `https://claude.ai/oauth/authorize?<opaque-reference>`. For this exact short-link shape, the router relays the paste to the original subprocess and the CLI's PKCE exchange binds the code to the attempt. The opaque reference is redacted from diagnostics |
| The live pending login is in memory, but its **claim is durable** | The handle *is* a running subprocess: a restart kills it, so persisting the `state` or the code would preserve a value no CLI is waiting for. What is persisted is ownership only — the replica UUID and the lease generation from this Account's ownership lease, plus the `pendingLoginMinutes` expiry, in a table shared by every replica (`PendingClaudeLoginRepository`). No state value, code, token or credential material is stored |
| `begin` needs a valid lease token for this Account | It checks the token before provisioning a directory or spawning anything, claims with `{ accountId, owner, generation }`, and refuses `409 login_owned_by_another_replica` if no token exists, this replica is not the token's owner, or the claim cannot be won. Claim and clear are fenced by owner and generation, so a stale generation can neither claim over nor clear a newer one |
| A paste on the wrong replica is refused, not forwarded | There is no owner-forwarding or proxy seam on the admin route. `complete` checks the durable claim against its own lease token; a foreign owner (no token, a different owner, or a different generation) gets the stable `409 login_owned_by_another_replica` and never calls `login.submit` there. An expired claim is not returned by the repository and leaves no pending login, so that paste is refused as `no_pending_login` instead. Cross-replica paste does **not** complete transparently: the operator must paste on the owning instance or start a new login |
| The claim is cleared on every exit | Success, expiry, malformed paste, state mismatch, submit failure, cancel and the superseded `begin` all leave no pending row |
| The router's credential repair is atomic (`credentials.ts`) | `CredentialFs.replace` stages contents at a unique sibling UUID temp path and renames it over `.credentials.json`; a rejected write or rename removes the temp file and leaves no truncated credential. The CLI, not the router, mints and writes the login credential itself |
| `begin`, `complete`, and `cancel` are **serialized per Account** (`connect/turns.ts`) | Each reads this Account's one pending login and then replaces it, with a directory provision, a subprocess handshake, or a stdin write in between. Overlapping calls interleaved through that window: two CLIs against one `CLAUDE_CONFIG_DIR`, the first **orphaned** — nothing held its handle, so no cancel, no shutdown and no TTL could reach it — and its expiry timer still armed, firing later against the login that replaced it. A queue, not a single-flight: a second `begin` *supersedes* the first, which is only well defined if it runs after it. Per Account, because five subscriptions side by side must still connect at once |
| A `begin` still starting when the router stops is refused (`409 shutting_down`) | `stop()` is synchronous and cannot reach a CLI that has not printed its URL yet, so that login reads the flag when its handle appears and terminates itself. Otherwise the one subprocess shutdown cannot see is the one that outlives the router |
| TTL is `RETENTION_OAUTH_STATE_MINUTES` | The same 10-minute window as the reverse-engineered flows, and config rather than a constant (non-negotiable 11). Its timer terminates the subprocess, so an abandoned login is not a leaked process |
| Manual paste is the **only** mode here | The CLI owns its redirect URI; a router callback would mean intercepting a code meant for the CLI. The mode that needs no reachable `PUBLIC_URL` is the mode that gets the checks |
| `.credentials.json` is settled afterwards through the atomic replace above | Absent means the login did not land. Pretty-printed is re-minified in place through the same temp-and-rename path, because the CLI's parser reads indentation as *logged out* — the worst shape a bug can take here, since the tokens are valid and every request still fails |
| Only `needs_reauth` is cleared | A connect is not a way around a `disabled` Account. Reconnect is this same call against the existing row: id, directory, Pool membership, and usage history all survive |

The admin surface is four calls (`04-api-keys-and-access.md`): `POST /:id/connect`,
`POST /:id/connect/complete`, `DELETE /:id/connect` to abandon a pending login early, and
`POST /:id/reconnect` — the same start against the same row, distinguished only so the audit log can
tell a first login (`account.connected`) from a repair (`account.reauthorized`). Which of the two it
was is *declared*, not detected: "does this directory already hold a credential" is a question only
the CLI can answer, and spawning it to label an audit row would double the cost of every connect.

### 3.2 The credential probe

`claude auth status --json` against an Account's directory answers the one question the breaker
cannot: not "is the window back" but "is this Account logged in at all". Implemented in
`providers/claude-sdk/login/status.ts` (the subprocess) and `services/health/claudeAuthProbe.ts` (the
one status transition it may drive).

| Rule | Why |
|---|---|
| It rides on **Re-check now**, not a button of its own | `services/accounts/recheck.ts` refuses to send a synthetic request because a provider would bill it and a second recovery path could disagree with the first. Neither objection applies to reading a local file, so this joins that call instead of adding a path beside it — one code path, as the half-open transition already is |
| Silence is reported as silence | A missing binary, a timeout, or unrecognised output returns *nothing*. `loggedIn: false` is only ever the CLI's own word, because the alternative is a bad mount marking healthy Accounts `needs_reauth` |
| `needs_reauth` is the only status it writes, in either direction | Logged out moves an `active` Account to `needs_reauth`; logged in clears `needs_reauth` back to `active` and audits `account.reauthorized`. A `disabled` Account is never touched, and a cooldown is left alone — being rate limited says nothing about being logged in |
| The re-check cooldown bounds it | One subprocess per Account per cooldown window, server-side. A held-down button cannot fork the container |
| It runs on the admin plane only | Per-Account, it spawns a process; on `/readyz`, which is unauthenticated by design, that would be a way to fork the container to death. `services/health/accountProbe.ts` stays a warm-memory read |

This is the answer to [§11, question 7](#11-open-questions-and-risks) for the operator-driven case: because the router
never refreshes subscription tokens, a revoked credential is otherwise invisible until every request
to the Account has already failed. It also runs *periodically*, daily, over every subscription
(`scheduler/tasks/idle-account-probe.ts`) — one process per Account per day, which is cheap enough
to pay without asking.

**Checking whether a subscription is alive never spends usage.** Three things follow, all built:
the sweep's billed keepalive turn is opt-in (`IDLE_ACCOUNT_PROBE_PAID_TURN`, default `false`) — a
turn refreshes only the *access* token and cannot move the refresh-token cliff, so it was cost with
no benefit for a subscription; the sweep's usage-gauge read and the model listing use a turn-free
query (`idle-query.ts`: the initialize handshake, no prompt, closed right after); and a completed
login triggers no probe and no test — only the turn-free model listing (`onConnected`). The one thing
that does spend is the operator's own **Test now**, by name and with a confirmation.

A completed login also lifts the **whole** `needs_reauth` verdict: the request path parks a dead
subscription in the row *and* in the health store's breaker, and the accounts read overlays the
latter — so clearing only the row left reconnected accounts reading `needs_reauth` until Re-check.
`connect/claude.ts` now calls the same `HealthStore.reset` Re-check does and refreshes the warm
catalog, and logs `claude login started` / `completed` / `rejected` / `cancelled` per account.

### Container layout

The `claude` CLI, its config directories, and the router share one container; PostgreSQL is a
separate service ([09-deployment.md](09-deployment.md)). One directory per Account, keyed by
Account id (stable; a label is not):

```
/data/accounts/           ← named volume, mounted into the router container
  acc_01H…/               ← CLAUDE_CONFIG_DIR for "claude-max-seb"
  acc_01J…/               ← CLAUDE_CONFIG_DIR for "claude-max-team-2"
```

- **N subscriptions, one container.** No per-account container. Meridian confirms the shape with
  `MERIDIAN_PROFILES` plus one mount per profile (`docs/deployment.md:126-140`).
- Those directories are **live credential material** — same handling rules as encrypted
  `authMaterial` in [07-security.md](07-security.md), though the CLI owns their format. They are
  the one piece of Account state that does *not* live in Postgres, which makes the volume a backup
  and restore concern in its own right.
- The root also holds one shared **`workspace/`** directory — the cwd every inference subprocess
  runs in (#296, [07-security.md](07-security.md)), because the CLI advertises its cwd to the
  model. It is not per-Account state, holds no secrets, is created at provisioning and self-healed
  at spawn, and is excluded from the reaper's foreign-entry sweep.
- They grow (transcripts). The `claude` CLI writes `projects/<cwd-slug>/<session>.jsonl` (and a
  `<session>/` directory of tool results and subagent transcripts) per SDK session and never removes
  them — production measured a quarter of a gigabyte per Account. The slug encodes the subprocess
  cwd: one shared workspace slug per Account since #296, legacy account-id slugs before it (both
  are carried; the legacy shape ages out with the sweep). The `sdk_transcript_sweep` task
  (`scheduler/tasks/sdk-transcript-sweep.ts`, `providers/claude-sdk/transcripts.ts`) removes those
  two artifact shapes, and only those, once older than `RETENTION_SDK_TRANSCRIPT_HOURS` (default
  24 h, the same window as the `sessions` row that could resume them). It never looks at anything
  else in the directory — credentials, settings, `memory/`, the CLI's own state — never follows a
  symlink, and rebuilds every path it removes from validated parts. A resume that lands on a swept
  transcript is the `stale-session` class below: binding evicted, one replay in place, never a
  failed request. Listed beside the other sweeps in [09-deployment.md](09-deployment.md).
- Adding an Account must not need a restart; Accounts resolve from Postgres per request anyway.

---

## 4. Session management

**Why a naive proxy breaks.** The Messages API is stateless — the client resends everything each
turn. The SDK is *stateful* — it owns the conversation, and you either `resume` the right SDK
session id or re-send the whole history as flat text. Getting it wrong means a cold prompt cache
every turn (Meridian measured ~3× TTFB and ~3× tokens for one analogous cache-invalidating change,
`betas.ts:11-14`), and flattened tool history teaches the model to fabricate tool syntax and
self-play transcripts (`messages.ts:97-113`).

| Cache | Key | Used for |
|---|---|---|
| Session cache | client session header, **scoped by Account** | Clients that send one |
| Fingerprint cache | `sha256(clientCwd + "\n" + firstUserText[0:2000])[0:16]`, **scoped by Account** | Headerless clients |

Both are LRU with **coordinated eviction** — evicting from one removes every entry in the other
pointing at the same SDK session id (`session/cache.ts:43-69`); otherwise a half-evicted pair
resurrects a session the other cache abandoned. The fingerprint seed includes the working directory
(unrelated projects routinely open with the same first message) and excludes the system prompt (it
carries per-request file trees that change every turn). Meridian scopes by profile; **we must scope
by Account id** — resuming against the wrong Account is both a cache miss and a leak of one
subscription's conversation into another's.

The HTTP binding key and the SDK fingerprint alias are different identities. The HTTP key
uses router-key-scoped, bounded raw bytes from the first nonempty user item, including Responses
string input; the SDK alias uses parsed opening text and the optional reported client cwd.
Neither can infer unique boundaries from identical openings. Without a usable user opening and
without an explicit session header, the request gets a fresh key and bypasses both durable binding
reads and SDK session mapping writes. An explicit header still permits binding and lineage handling.

### A turn that stopped mid-answer is a failure, not a completion

**As built** (`render/envelope.ts`, `finish`). When the SDK's message stream ends with content
blocks still open **and nothing ever stated a stop reason**, the blocks are closed — a client's
parser is owed sound framing whatever happened — and what follows them is an `error`, not a
`message_delta` and a `message_stop`. Those two are the sentence "this is the whole answer", and it
is not: the model was still writing.

Measured 2026-09-06 under fleet load: ~1.4% of requests, and each one killed an entire agent turn.
Reproduced with a plain tool-free request — one run answered in 2 chunks and 11 s where the next
gave 3,892 lines and 122 s for the same prompt — so it is not tools, not a harness fingerprint, not
session binding, and not an idle timeout anywhere in the path. The upstream simply stops sometimes.

What made it fatal rather than merely disappointing is that **the router was the only component that
knew, and the only one that said nothing.** It logged the truncation and handed the client a normal
completion: a truncated answer that looked whole, or a `tool_use` block whose arguments never
arrived — `arguments: ""` on the openai wire, which is not JSON, so the client's reader threw before
it could run anything. Now the client gets a failure it can act on, and a *non-streaming* turn of
the same shape becomes a real status before any byte is out, so the failover chain tries the next
account instead of the caller ever seeing it.

**The stop reason is what separates the two shapes**, and only one of them is this failure. An
upstream that stated `end_turn` and merely dropped a `content_block_stop` sent a whole answer with
one framing event missing: that is repaired and finishes cleanly, exactly as it always did.

**Whether a truncated turn can be failed over is a fact about the shape, not a policy.** A block can
only be *open* if its `content_block_start` was forwarded, and on the streaming path a forwarded
frame is a written byte — so by the time a turn can be called truncated, the client already holds
part of it and "never retry after bytes are on the wire" applies with nothing left to decide. The
non-streaming path answers the same question the other way for the same reason: nothing is written
until the whole object is, so a truncated fold is still free to be a real status, and it is — which
is what lets the chain try another account there. Two paths, one rule, opposite outcomes.

`sdk turn ended mid-answer` carries what the renderer knew — the block kinds, the last SDK message
and wire event, whether a `result` arrived at all, and how many messages and client frames the turn
produced — plus the two facts only the launch holds: how many tools the client declared, and whether
a passthrough was built. That set exists because the question the line has to answer is *which*
early ending it was: the query iterator completing, a `result` landing mid-block, or the subprocess
dying under it.

**Read `lastSystemSubtype` for what it is.** It is the subtype of the last `system` message seen
*anywhere* in the turn, not the message that ended it — a turn whose stream stops long after a
`system` still reports that subtype, and reading it as an ending has already sent one investigation
after a thinking budget that was never involved.

`flushedBlocks` is the third: it says what the flush actually closed on its way out. Three plausible
reproductions of the production shape — a stream that ends after a `user` message, one that throws
after the block opened, one that throws immediately — all close their blocks correctly, so the line
has to be able to say which of them production is *not*. Non-zero means the rewriter held that block
and closed it, so anything the renderer still had open was never the rewriter's to close.

The tool fields separate the two live explanations for a turn that ends on a `tool_use` block that
never closed, and they have opposite fixes. A client that **declared tools** has a passthrough, so
`ToolRewriter.flush` should already have closed that block and something upstream of it is wrong. A
client that declared **none** has no passthrough and no flush at all — and a `tool_use` block
appearing at all in that case would mean the built-in catalog `tools: []` elides was not fully
elided, which is a different bug in a different file.

One cause is ours and is fixed at the source rather than reported: a `tool_use` block's arguments
are buffered until its `content_block_stop` (§7), and the early stop ends the loop the instant every
emitted call has been denied — a race the stop sometimes wins, taking the held arguments with it.
`ToolRewriter.flush` now empties that hold when the loop ends, preferring the input the `PreToolUse`
hook was handed **assembled** over a buffer that may hold only a truncated prefix of it.

**A flushed event is wrapped explicitly as a `stream_event`, never against the loop's last message.**
The renderer discriminates on the SDK message's `type`, and the first cut of that flush reused the
filter's `rewrap` helper with whatever message the loop happened to end on. When that was an
`assistant` message — routinely the last thing the SDK sends — the flushed `content_block_stop` came
out typed `assistant` with a wire event stapled to it, the renderer never looked inside, and the
block stayed open exactly as if the flush had never run. It cost two releases to find, because every
part of the machinery was working and only the last inch undid it: the alarm read
`blocks: 1, kinds: ["tool_use"], lastMessage: "assistant", declaredTools: 12, passthrough: true`,
and it was `declaredTools`/`passthrough` — added for precisely this question — that named the half
of the tree it was in.

### One conversation, one turn at a time

**As built** (`session/inflight.ts`, applied in `session/store.ts`). Resolving a turn also *claims*
its session key; the claim is released when the subprocess is finished with, which the invoker
states through `SdkInvocation.onTurnEnd` because a streaming answer is handed back long before its
SDK session is free.

A second request arriving on the same key while the first still holds it is served **detached**: a
fresh SDK session (`FreshReason: "session-busy"`), and it records nothing.

Both halves are load-bearing. Coding-agent clients fire hidden one-shot requests — a conversation
title, a summary — carrying the **same** session header as the visible turn and often in parallel
with it; opencode does exactly this, and Meridian's own opencode plugin detaches them by rewriting
the session-affinity headers before they reach the proxy. Without the detach, both requests resolve
to one SDK session and the second asks the CLI to resume a session the first is running. The CLI
refuses — `Session <id> is running as a background session` — and on 2026-09-06 that refusal
arrived as an `exit 1` on stderr, classified as a subprocess crash, answered `502`, and failed the
user's conversation over onto a cold account mid-turn.

Forking is *not* the fix, which is why the busy-session recovery is the backstop rather than the
answer: a fork would serve the one-shot, but the fork's new session id is what the turn then records
against the conversation's key, so a throwaway "write me a title" request would take ownership of
the durable lineage and the next real turn would resume from it. A hidden one-shot is not the
conversation and must not advance it. The cost of detaching is one cold prompt cache on a request
the user never sees.

The claim is now **durable across replicas**. `claimSessionTurnDurable` (`session/inflight.ts`) wraps
the synchronous local gate with an advisory lease held on the conversation key (and, for a resume,
the account-scoped SDK session key). `SessionTurn.prepare` awaits that lease before any CLI launch.
A lease already held on another replica is a refusal (`durable-busy`), reported as a structured log
line, and maps to the same explicit `fresh:session-busy` plan; a lock outage is `unavailable` and
refuses too. Nothing ever degrades into a quiet cold start. The dedicated SDK session-claim lock
class is distinct from the scheduler and credential-refresh classes; its pool is constructed in
composition and closed on shutdown. The CLI's own refusal — now matched in both its spellings —
stays the backstop for a collision the lease cannot see.

### Lineage classification

Every request re-verifies the incoming messages are a legal descendant of what we stored: fast path
is one aggregate prefix hash, slow path is per-message hashes with prefix/suffix overlap
(`session/lineage.ts:214`).

| Class | Condition | Action | Why it exists |
|---|---|---|---|
| **continuation** | prefix hash matches and the conversation grew | `resume`, send delta only | The common case. Without it every turn is a full replay |
| **continuation** echo | the delta opens with an assistant message and something follows it | skip that one message | It is the session's own answer echoed back. Re-sending it framed it as an unresumable "prior conversation" every turn, and the model began claiming it had lost the context |
| **modified continuation** | partial prefix overlap **and** growth, the last stored message still at its index | `resume`, restate hashes | Clients mutate earlier messages harmlessly (`cache_control`). Without it these read as divergence |
| **rewrite** | ≥60 % prefix overlap, then the stored **tail is replaced** by new content | `forkSession` + `resumeSessionAt` at the last shared answer, delta from there; no uuid → fresh | Claude Code's hidden one-shots (prompt suggestion) run *after* the turn, so they resume and advance the session. The real next turn replaces that tail; the old modified-continuation math sent only what lay past the stored end — the bare `<total_tokens>` reminder — and dropped the user's message (prod, 2026-10-05) |
| **compaction** | contiguous stored **suffix** found after position 0, minimum length | `resume` | The client summarized its own history. Without it a compaction abandons a warm session |
| **undo** | prefix preserved, suffix gone, conversation **shrank** | `forkSession` + `resumeSessionAt: <uuid>`, delta from just after that answer | User edited/retried a turn. Without it the model answers a question that no longer exists. The fork drops everything after the uuid, so all of it is sent again, not only the last message |
| **diverged** | no meaningful overlap | drop mapping, start fresh | Correctness backstop |
| **replay / retry** | prefix matches but no growth | treat as diverged | An identical resend would otherwise resume and re-send the last user message, accumulating ghost context (`lineage.ts:232`) |

Undo needs per-message SDK assistant UUIDs stored beside the hashes to name the rollback point.
Compaction needs *positional* overlap, not set membership — Meridian regressed twice on duplicate
messages matching at unrelated positions (`lineage.ts:110-174`).

**Never resume** (`server.ts:940-980`): a headerless request whose last message is a `tool_result`
(a client running its own tool loop — concurrent loops share a fingerprint and would resume each
other); requests marked as a fork or subagent child; anything after the SDK reports the session gone.

**Except a client that names its own agent session.** Claude Code sends `x-claude-code-session-id`
and ends every agentic step in a `tool_result`; under the rule above each step ran fresh with the
whole history replayed as text, so `cache_read` stayed pinned at the tools+system floor while the
full transcript was re-written to cache every round (prod 2026-10-07: 240 k cache-write tokens a
turn on one conversation; Meridian measured the same shape in their #820). The header lifts the
rule and is mixed into the fingerprint ([05](05-routing-and-failover.md)) — it is never the key on
its own, because the CLI reuses it on its one-shots and subagents. Lineage still guards the resume:
a history that does not extend the stored one forks or starts fresh as before. Every SDK attempt
logs `sdk session plan` with the plan kind and, for `fresh`, its reason. Its subagents carry the same header and the same `metadata.user_id.session_id` as the parent, so what separates them is the opening task text: the fingerprint window skips the shared `<system-reminder>` blocks ([05](05-routing-and-failover.md)), giving the parent and each subagent its own key and lineage. Two subagents launched with byte-identical prompts still share one key; concurrent turns on it detach as below.

Lineage hashes string content as the single text block it abbreviates. Claude Code sends its
mid-conversation `system` message as a marked block array on the turn it is newest and as a bare
string afterwards; hashed apart, every Claude Code conversation read `diverged` on its second turn.

### For us

- `Session → (Account, sdkSessionId, lineage state)` is a new obligation on an entity
  [02-domain-model.md](02-domain-model.md) already has.
- **Sticky routing becomes correctness, not optimization.** An SDK session id is only resumable
  where its transcript file is. A turn that lands on another Account must **carry the transcript
  there first** or start fresh — never resume an id the new Account has never seen (below,
  "Carrying a session to another Account").
- Meridian persists mappings in a JSON file guarded by advisory **lock files** — a scheme that exists
  only because a JSON file has no cross-process coordination. We have **PostgreSQL**: the mapping is
  a real table with real transactions, the in-memory LRU pair sits in front of it, and any sweep that
  touches it takes a `pg_try_advisory_lock` so exactly one replica runs it
  ([09-deployment.md](09-deployment.md)). Their hardest storage problem is a primitive we get for free.
- Meridian applies **no time-based expiry** to the mapping (SDK sessions live for weeks upstream;
  dropping it forces a destructive replay). The 24 h idle-session sweep in
  [09-deployment.md](09-deployment.md) needs re-examination for *this* table specifically (§11).
- Coordinated LRU eviction is **per process and in-memory** — it is a cache invariant, not a job.
  Nothing about it is scheduled or brokered; the durable mapping in Postgres is the shared truth,
  and a cold replica simply re-reads it.

### As built

`apps/api/src/providers/claude-sdk/session/`: `conversation.ts` (request → one hashable string per
message), `fingerprint.ts`, `lineage.ts` (the seven classes), `plan.ts` (the never-resume rules and
the plan), `cache.ts` (the pair, with coordinated eviction), `store.ts` (Postgres behind both),
`turn.ts` (prepare → launch → remember for one turn). The transcript carry is
`providers/claude-sdk/session-carry.ts`. The binding reaches
routing through `services/dataplane/session-binding.ts`, which populates the `SelectionRequest.binding`
`services/routing/` already consumed.

**Under fast mode** (`CLAUDE_FAST_MODE=true`) a direct-HTTP turn carries the client's full history
and resolves no lineage at all: no binding read, no parse or hash, no claim. Only a turn that falls
back to the SDK resolves it, lazily, through `SdkInvocation.resolveSession`
(`services/dataplane/sdk-deferred-turn.ts`): one binding read (cache, else one indexed query), the
usual resume / fork / fresh plan and claim, and the SDK session id it names recorded as on the SDK
path. Selection reads no binding in fast mode, so a fallback landing on another Account carries the
transcript (`CLAUDE_SDK_SESSION_CARRY`) or starts fresh. Through 2.90.0 every fallback launched
`fresh/no-session` and recorded nothing, so a fleet-wide `profile` fallback re-sent each whole
transcript every turn (prod, 2026-12-11: cache writes 10-17M against reads of 2-3M).

Decisions taken while building it, each narrower than the spec text above:

| Decision | Why |
|---|---|
| The row is keyed by `(apiKeyId, sessionKey)`; the fingerprint is an **alias** into it, not a second row | One truth to invalidate. The header key names the row, the Account-scoped fingerprint finds it again when a headerless client's byte-level key shifts underneath it |
| The binding lookup is **gated on the key's scope reaching a subscription Account** | Only this path ever writes one. Without the gate a router serving plain HTTP — or a key scoped to HTTP accounts or pools beside subscriptions elsewhere — would pay an indexed query per new session for a table that is empty for it (plan 101, 02.8). Edge, accepted: a session bound earlier to a subscription that is now out of the key's scope is not read, so its turn carries no `x-router-session-restart` header; selection could not have honored that binding anyway |
| Misses are cached, with their own shorter TTL (`SESSION_CACHE_NEGATIVE_TTL_SECONDS`) | A subscription-serving router still carries HTTP traffic whose sessions will never have a row. The short clock is what still lets a binding minted on another replica appear |
| A binding is written only once the SDK **names a session id** | An Account with no session id to resume is a pin with no payoff, and pinning one costs the next turn a failover that a cooling-down Account would otherwise still have |
| `assistantUuids[i]` is written one **past** the end of the hashes it accompanies | That is the index the client will send this answer back at next turn — the position an undo has to be able to name. Absent, an undo starts fresh rather than forking at a guessed point. A compaction moves every message, so its turn drops the uuids it inherited: an undo to before that turn starts fresh |
| A read or write failure degrades to "no binding" and is logged, never thrown | A slow session table costs a cold prompt cache. Turning it into a `500` would fail requests over a cache |
| `resolve()` runs **per attempt**, not per request | A failover to a second subscription Account plans against *that* Account: a binding elsewhere becomes a carry (`carryFrom`), never a bare resume of an id the second Account has never seen |
| A refused binding is **kept**, not cleared | Selection refusing the bound Account changes where this turn runs, not where the conversation lives. Clearing it was what turned every quota-driven rebind into a full-history text replay on a cold Account (prod, 2026-10-05: ~670k tokens re-sent per turn). Only `remember` — a turn that answered — re-points the row; a failed turn's report is withdrawn (below, "Failed turn") |

#### Carrying a session to another Account

A local `claude` user whose quota runs out mid-session runs `/login` with another subscription
and carries on: the transcript lives at `~/.claude/projects/<cwd-slug>/<session>.jsonl`, and
logging in swaps only `.credentials.json` beside it. The router keeps one `CLAUDE_CONFIG_DIR` per
Account, so the same session on another Account is the same file in another directory. Carrying it
is the router's `/login`.

| Step | What happens |
|---|---|
| Plan | `store.resolve` for Account B finds the key's binding on Account A. It classifies lineage exactly as it would on A and returns the resume/fork plan with `carryFrom: A` |
| Carry | `SessionTurn.prepare()`, before the slot and the subprocess: under A's owner hold, find `projects/<slug>/<session>.jsonl` (≤ `CLAUDE_SDK_SESSION_CARRY_MAX_BYTES`) where the slug is the shared workspace one (#296) or — until the sweep retires them — a legacy slug containing A; under B's, write it to `projects/<same slug, A→B>/` with A's config-dir path rewritten to B's (the CLI stamps its cwd into every line — a workspace-slug transcript stamps the identical shared path on both Accounts, so both rewrites are no-ops), via a sibling temp file and `rename` |
| Launch | The unchanged plan: `resume` (or `forkSession` + `resumeSessionAt`) on B, sending only the delta — the same warm-transcript turn A would have run. The session id stays the same; the carried uuids still name the same messages, so a later undo still forks |
| Record | `remember` on B re-points the row to B. Failure on B records nothing; the row still names A and the next turn carries again |
| Failed turn | A turn that fails before any byte reaches the client is not part of the lineage. The CLI names its session at `init` before it learns the window is spent, and the invoker reports it on its failure path, so the attempt releases its turn `failed` (`SessionTurn.release("failed")`, `sdk-attempt.ts`) and the report is **withdrawn**: the binding is restored to what the turn found, or cleared if it found none. Recording it moved the binding onto the refusing Account and marked the unanswered message as seen, so the client's retry classified as a `replay` and started fresh instead of carrying (prod, 2026-10-06 23:15–23:17) |
| Fallback | Any carry failure (`not-found` — swept or never written, `too-large`, `target-missing`, `owner-unavailable`, `io-error`) turns the plan `fresh` (`carry-failed`), which replays history as the framed text it always did, with no uuids carried. A carried id the CLI still cannot find is the `stale-session` row in §9: evict, replay once in place |
| Surface | `x-router-session-restart` is set only when the answering turn did **not** carry: a carried session lost nothing |
| Log | Every turn that leaves its bound Account logs exactly one of: `session carried to another account` (info, `bytes`), `session carry failed; the turn starts fresh` (warn, the carrier's `reason`), or `bound session not carried; the turn starts fresh` (info, `reason` ∈ the plan's `FreshReason` ∪ {`carry-disabled`}). All three carry `fromAccountId`/`toAccountId` and nothing from the transcript |

Bounds, each a decision:

- **Transcript only.** Never `.credentials.json` or anything else at the config-dir root — the
  carry reads exactly one `<uuid>.jsonl`, with the same closed-by-construction rules as the sweep
  (§3): ids validated as uuids, symlinks refused on both sides (`O_NOFOLLOW`, `lstat`), paths
  rebuilt from validated parts. Non-negotiable 1 is untouched: the file is the conversation, not
  the login.
- **Not the `<session>/` directory.** Tool results and subagent transcripts are read back only by
  host tools, and none run here (non-negotiable 2).
- **Direct key only.** A fingerprint alias is Account-scoped; an alias naming another Account's
  session outlived its binding and is never carried.
- **Owner holds on both Accounts**, so a carry never writes into a directory being deleted, and
  never reads one the deletion has already revoked.
- **Off the HTTP path entirely**, and on the SDK path only on the turn that changes Account — the
  labeled exception to the overhead budget, a few-MB copy before a subprocess spawn.
- `CLAUDE_SDK_SESSION_CARRY=false` restores restart-on-failover.

---

## 5. Quota and rate-limit signals

The SDK emits `rate_limit_event` messages in the query stream. They are **never forwarded to the
client** — they are Account state (`rateLimitStore.ts`).

| Field | Meaning | Feeds |
|---|---|---|
| `status` | `allowed` \| `allowed_warning` \| `rejected` | circuit breaker |
| `rateLimitType` | which window | bucket key |
| `resetsAt` | epoch ms, when the window refills | `cooling_down` until |
| `utilization` | 0..1 spent | `quota-aware` |
| `overageStatus` / `overageResetsAt` / `isUsingOverage` | paid-overage state | policy + admin UI |
| `surpassedThreshold` | threshold that triggered the event | diagnostics |

Windows: `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage`. Events without a
`rateLimitType` land in an internal `default` bucket that must never be rendered as a real window —
and a `rateLimitType` this build does not know gets its own unrendered bucket under the SDK's word
for it, because naming a window we cannot name is the one way to report a limit that does not exist.
Either way a `rejected` still cools the Account down: the refusal is the fact, the window is detail.
The exception is a model-scoped window (`seven_day_opus`, `seven_day_sonnet`): it is recorded, never
the account's verdict, and counts as spent only with a reset
([05-routing-and-failover.md](05-routing-and-failover.md)). A refusal with no reset clears when the
upstream next allows a request; one with a future reset keeps its clock.

Two readings are dropped rather than passed on, both because the alternative is a fabricated fact.
A **reset instant already in the past** — late delivery, clock skew, or a value reported in seconds —
would set a cooldown that has already elapsed, so the breaker's own backoff takes over, labelled
`estimated`. And the **`overage` window never blocks by itself**: it carries its reset and the
`isUsingOverage` flag for the console, while whichever included window actually refused decides
whether the Account can serve. Implementation: `apps/api/src/providers/claude-sdk/quota.ts`, whose
store is created per runtime and keyed by Account — never a module-level singleton.

**The critical caveat: `utilization` is only populated near the limit** (`oauthUsage.ts:5-8`). It is
an *alarm*, not a gauge — a `quota-aware` policy built only on SDK events sees `null` headroom for
most of every window and degrades to round-robin. **This is why the console and `status.ts` show
`—` for an actively used subscription's `five_hour` / `seven_day` / `overage` windows**: the windows
themselves are reported, persisted, and reloaded (their names and resets are what prove the events
arrive), but a percentage is only ever a threshold-triggered reading. Verified against the 0.3.261
CLI: it reads `anthropic-ratelimit-unified-<claim>-utilization` off the API response, which the API
sends only past a threshold. `—` means "no reading", by design, not a dropped event. Fast mode reads
the same headers itself on every response and marks its readings `utilizationSource: "continuous"`
(`claude-fast/quota.ts`); `ingest` stores those as a gauge, not an alarm, and a later reading
without the header keeps the last value (101 finding 05.11).

**The continuous source, as built: the SDK's own usage gauge** (`providers/claude-sdk/usage-gauge.ts`).
SDK 0.3.261's query object exposes `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` —
the structured answer behind the CLI's `/usage`: `rate_limits_available`, `subscription_type`, and
per-window `{ utilization: 0–100, resets_at: ISO }` for `five_hour`, `seven_day`, `seven_day_opus`,
`seven_day_sonnet` (plus `seven_day_oauth_apps` and `model_scoped`, which have no window kind here and
are ignored). Calling it is sanctioned under non-negotiable 1: it is the SDK asking, inside the
Account's own `CLAUDE_CONFIG_DIR`, with a credential this router never sees. How it is wired:

- **Off the response path, on the turn already being served.** `turn-lifecycle.ts` fires the gauge
  only after the turn's first content message has been handed to the renderer (TTFT is untouched by
  construction), keeps the one-message prompt open past `result` so the CLI stays alive for exactly
  one bounded control request (the SDK closes stdin — and the CLI exits — when the prompt ends), and
  ends the *consumer's* stream at `result` so the client's last frame never waits on the reading. The
  subprocess slot is held until the reading settles: a live process is a process the memory bound
  counts. Bounded by `CLAUDE_SDK_USAGE_GAUGE_TIMEOUT_MS`; every failure costs the reading and nothing
  else.
- **Turn-free for idle accounts.** The daily `idle_account_probe` reads the gauge for every
  logged-in subscription through `idle-query.ts` — the SDK's initialize handshake and *no prompt* —
  so an account nothing routed to today still shows real percentages. Nothing is billed; the test
  asserts zero user messages reach the SDK. The same shape serves `supportedModels()` (§3).
- **Coalesced** to one reading per account per `CLAUDE_SDK_USAGE_GAUGE_MIN_INTERVAL_SECONDS`,
  counted from the start of a reading, so parallel coding agents on one subscription ask once.
- **Validated tolerantly** (`quota-reading.ts`, Zod `looseObject`, every field degrading to null):
  the API's own name says it may change, so a shape surprise is a `debug` line and a dropped
  reading, never a failed turn. `rate_limits_available: false` (API key, or a login without the
  `user:profile` scope) is logged once per account at `info`.
- **Folded as a reading, never a verdict.** `SdkQuotaStore.ingestGauge` writes the same per-window
  buckets a `rate_limit_event` fills, labelled `utilizationSource: "continuous"` (the domain's
  existing value for exactly this source); the snapshot it returns is never `limited`, so applying
  it to the health store records windows and touches no breaker. Merge rule per window: an alarm
  that carried no utilization leaves the gauge's number standing; an alarm that carried one wins
  (fresher, nearer the limit); a gauge never lifts or sets `rejected`. The reading reaches the
  console and `quota_windows` through the one existing channel — `HealthStore.applyRateLimit` →
  `onQuotaWindows` → the quota writer — so `quota-window-spent` and `quota-aware` ranking see it
  with no new path. `CLAUDE_SDK_USAGE_GAUGE=false` turns all of it off.

**The dispatch-level wire.** `SdkInvocation.onRateLimit` (`invoke.ts`) is the seam a launcher calls
for every `rate_limit_event`, the `onSession` of quota. `runSdkAttempt` (`sdk-attempt.ts`) folds each
call through the injected `SdkQuotaStore` and carries the account's whole reading afterwards as this
attempt's `AttemptOutcome.rateLimit` — on **both** the success and the failure branch, since the
event may arrive on a turn that otherwise completed fine. `runChain` (`chain.ts`) then applies that
reading **after** `recordSuccess`/`recordFailure`, never before: applying it first would have
`recordSuccess`'s unconditional reset to `active` erase the very cooldown a `rejected` reading on an
otherwise-200 turn just recorded. This is the same property an HTTP driver's rate-limit headers need
and get from the identical ordering — the Agent-SDK transport is not a special case here, only a
different source for the same `RateLimitSignal`.

**Where the named windows go.** The reading carries its windows on the same `RateLimitSignal`
(`RateLimitSignal.quotaWindows`), which is the *only* channel by which an Account's `quotaWindows`
are ever written. The health store folds them per kind — a turn that reported `five_hour` says
nothing about `seven_day`, so what it did not name is left standing — and `overlayHealth` merges the
result over the rows the catalog hydrated. Everything quota-driven reads what lands there:
`quota-window-spent` in the pure filter, `quota-aware`'s ranking, `router_quota_utilization`, and the
console's per-window gauges and countdowns. An HTTP driver leaves the field **absent**, not empty:
`requests` and `input-tokens` have no `QuotaWindowKind`, so they travel as limiter readings under the
provider's own names, and an empty array would be the different claim that the Account holds no
windows at all.

**And where they are persisted.** `HealthStore` is this replica's memory, so a fold also hands the
reading to `createQuotaWindowWriter` (`services/dataplane/quota-writer.ts`), which coalesces per
Account and upserts on a `QUOTA_WRITE_INTERVAL_MS` timer — off the request path, never awaited by
one. Not a scheduled task: those hold an advisory lock so exactly one replica sweeps, and a reading
lives in the memory of the replica that *observed* it. Deliberately no history and no queue either —
a quota window is state, so the newest reading supersedes the older one and there is nothing to shed.

The optional secondary source closes that gap: `GET https://api.anthropic.com/api/oauth/usage` with
`anthropic-beta: oauth-2025-04-20` returns **continuous** percentages for every active window
(0..100 → normalize to 0..1), an `extra_usage` block (`isEnabled`, `monthlyLimit`, `usedCredits`,
`currency`), and model-scoped weekly limits. It reads the access token from the Account's config dir.
Merge rule worth copying verbatim: **OAuth values win for `utilization` / `resetsAt`; SDK events
fill in overage detail and any window the endpoint omits; a `rejected` SDK status is never
downgraded** (`server.ts:4096-4114`). Hygiene for both: 30 s TTL cache per Account, concurrent
readers share one in-flight request, and a transient failure serves the last-good snapshot within a
bound (15 min) rather than blanking the routing view.

| Signal | Consumer |
|---|---|
| `status: rejected`, or a 429-classified error | Circuit breaker → Account `cooling_down` until `resetsAt` (capped); exponential backoff when no reset is reported. The half-open probe is **scheduled per Account for when its reset passes**, never a fixed-interval sweep ([09-deployment.md](09-deployment.md)) |
| `utilization` per window | `quota-aware`: prefer the Account with the most headroom |
| `extra_usage` exhausted | Distinguish "out of subscription" from "out of paid overage" — separate error classes (`errors.ts:198`) |
| Per-Account snapshot | Admin UI headroom, `/metrics` |

Note the scheduling shape: because `rate_limit_event` rides responses we are already making, an
actively used Account needs **no polling at all**. Only idle Accounts need the slow background floor
that reads the OAuth usage endpoint — an in-process jittered timer holding a Postgres advisory lock,
not a queue or a worker.

---

## 6. Protocol re-synthesis

There is nothing to proxy. **Even `POST /v1/messages` against a Claude subscription is a
re-synthesis, not a passthrough.**

| SDK `message.type` | Contains | What we do |
|---|---|---|
| `system` (`subtype: "init"`) | `session_id` | Capture for the Session mapping |
| `stream_event` | a raw Anthropic wire event in `.event` | The **only** type whose payload reaches the client — after field stripping, index remapping, block filtering |
| `assistant` | full message + `uuid` + `usage` | Non-stream: the content source. Stream: UUID capture for undo, early-stop arming. Its `usage` covers only the last internal iteration — **not authoritative** |
| `user` | tool results the SDK produced internally | Early-stop bookkeeping (§7) |
| `result` | aggregate `usage`, structured output | **Authoritative** usage for the `UsageRecord` |
| `rate_limit_event` | `rate_limit_info` | Account quota state (§5) |

### SSE out — Anthropic dialect

| Client-visible frame | Source | Also synthesized for |
|---|---|---|
| `message_start` | first forwarded `stream_event`, **once** | structured output, tool-only turns |
| `content_block_start` / `_delta` / `_stop` | forwarded `stream_event`s | passthrough tool_use blocks, error recovery |
| `message_delta` (`stop_reason`, `usage` — `output_tokens` always, input/cache counts when the stream stated them) | forwarded or synthesized | early stop, tool_use termination, error close |
| `message_stop` | exactly one, after the loop | always terminal |
| `error` | classified failure | — |
| `: ping` | every 15 s | keep-alive |

- **Block indices are ours** — the SDK restarts them per internal turn; a monotonic
  SDK→client index map is required (`server.ts:2516`).
- **The index map is keyed on `(parent_tool_use_id, index)`, not on the index alone.** A subagent
  numbers its blocks from zero exactly as the main turn does and the two interleave, so an
  index-only map lets a dropped subagent block evict the mapping of the answer's own block 0 —
  after which the rest of the real answer is silently discarded.
- **Intermediate `message_stop`s are dropped** — the SDK emits one per internal turn; the contract is one.
  So are intermediate `message_delta`s: their stop reason is remembered and stated once, at the end.
- **Block filtering must skip the whole start/delta/stop triple**, not just the start.
- **Heartbeats hide upstream stalls.** Our `: ping` resets the client's idle timer, so a separate
  **upstream** idle guard (90 s in Meridian, `streamIdleGuard.ts`) must race each `next()` → `504`.
  The window measures **model progress**: a wire `ping` or an SDK `keep_alive` does not re-arm it,
  or a stalled model whose connection keeps pinging never times out (Meridian #1177). A deadline
  that fires more than 2 s late — a blocked event loop — gets one I/O turn to deliver bytes already
  in the pipe before it is a `504`, once per window and never for a ping (Meridian #1222).
- **The status is decided before the first byte.** The response is not constructed until the first
  client frame exists, so a stall or a death on the way to it is a real `504`. After it, a failure
  is a terminal SSE `error` frame inside the `200` — a response in flight cannot retract its status.
- **A stop reason nobody stated is `null`.** Absence is reported as absence, exactly as a token
  count nobody measured is; claiming `end_turn` for a turn that never said so is the same class of
  invention as the canned fallback sentence.
- **The terminal usage fallback merges every count the stream stated, field-wise.** The SDK splits
  one turn's counts across events — `message_start` carries input and cache, each `message_delta`
  the output so far — and the authoritative `result` usage is deliberately absent on an
  early-stopped tool-call turn (§7). Falling back to the last `message_delta` alone therefore lost
  input+cache on the dominant agent-traffic shape and systematically under-reported every such
  `UsageRecord`. The envelope now keeps the newest non-null value per field; a count no event
  stated stays absent, never a zero (`render/envelope.ts` `mergeUsage`).
- **`context_management` is stripped from every forwarded frame**, at the event level and inside
  `delta`. The SDK/CLI attaches it; the real Anthropic API never emits it on a plain request, and
  stock clients crash treating it as a typed field (observed against langchain-anthropic —
  Meridian #525). A narrow named deletion in the envelope, same spirit as tool-name un-prefixing;
  everything else in the frame stays byte-identical.
- **A force-closed block is an alarm, not only a repair.** `finish` closes any block the upstream
  left open so the client's parser stays sound — and counts it, reporting through the render
  observer (`onForcedBlockClose`) so a regression that eats a `content_block_stop` lands in our
  logs instead of only in user transcripts.
- **Unknown `content_block_delta` kinds fold like they stream.** The streaming path forwards a
  delta kind this build has never seen; the non-streaming fold used to drop it, so the two response
  shapes diverged for every future block type. The fold now carries the delta's own fields onto the
  block verbatim, newest value winning (`render/message.ts`).
- **A `tool_result`'s nested images and documents are hoisted to sibling blocks** when a
  conversation is rendered into the prompt (`prompt.ts`): the SDK's user message has no
  `tool_result` block to carry them in place, and folding them into the bracketed transcript line
  erased them — a screenshot/PDF/chart tool's output, every turn. The transcript line names how
  many of each follow; the `image/jpg` misspelling is normalized to `image/jpeg`, and an image
  that still fails the source schema is omitted **by name** (`[image omitted: unsupported source
  type …]`), never as a bare `[image block]`.
- **A `document` block is delivered to the model, or the model is told it was not** (issue #298).
  A base64 `application/pdf`, a `text/plain`, or a `url` source crosses the `query()` boundary as a
  real `document` block — the SDK's input message is a Messages API `MessageParam`, which carries
  documents exactly like images. Before this, every document was flattened to a transcript line,
  so Claude Code's Read-tool output reached the model as a bare "PDF file read: note.pdf (614
  bytes)" mention with no content, and the model could not quote the file it was told about. A
  source this transport cannot forward — a `file` id, which names a file uploaded to the
  *client's* API account that the subscription's CLI cannot see, or a nested-`content` source — is
  omitted **by name** (`[document omitted: unsupported source type …]`), so the model can ask the
  client to extract the text instead of guessing from a mention.
- **Message ids are CSPRNG-backed** (`crypto.randomUUID`), never clock-derived — see the fidelity
  table below.
- **One renderer, both response shapes.** `includePartialMessages: true` is unconditional, so
  `stream: false` folds the identical frame sequence into one body rather than reading the SDK a
  second, differently-shaped way. Two readers would eventually disagree about where a block began.

### OpenAI dialect out

Meridian translates OpenAI requests into the Anthropic shape and re-enters `/v1/messages`
**in-process** (`server.ts:3789`, `:3930`) — one re-synthesis engine, two front doors. Right call
for us: **render SDK → Anthropic Messages once, then reuse the Anthropic → OpenAI translator from
[06](06-protocol-translation.md).** Do not write a second SDK → OpenAI renderer. Two boundaries stay
distinct: OpenAI ⇄ Anthropic is ordinary translation; Anthropic ⇄ `query()` is where the loss is.

Costs of the internal hop, and three things not to copy:

- Account selection must happen **once at ingress and be carried structurally**, never re-derived
  from forwarded headers — Meridian's two front doors already forward different header sets.
- Its chat-completions path deliberately **bypasses session resumption**, flattening prior turns
  into a `<conversation_history>` system block (`openai.ts:7-17`): fresh SDK session per request,
  cold cache every turn, earlier images degraded to the literal text `[Image attached]`. Its
  Responses path does the opposite and is the pattern — session keyed on the client's
  `prompt_cache_key`, so signed thinking and cache survive *by session identity*.
- Its Responses output reports `status: "completed"` unconditionally, so `max_tokens` truncation is
  invisible.

Worth stealing verbatim: a Responses SSE payload must carry its own `type` **inside the JSON data
object**, not only on the `event:` line, or Codex's tagged deserializer reports "stream closed
before response.completed" though every event was sent (`openaiResponses.ts:343-352`).

### Where fidelity is lost

| Loss | Why |
|---|---|
| **Sampling parameters** (`temperature`, `top_p`, `max_tokens`, `stop`, `top_k`, penalties, `seed`, `n`, `logprobs`) | `query()` has no equivalents. Accepted and **ignored** — document per field. OpenAI's `reasoning_effort` is dropped by the translator before the Anthropic body exists ([06](06-protocol-translation.md)), so only an Anthropic-dialect `output_config.effort` reaches the SDK (row below) |
| `n > 1`, `system_fingerprint`, determinism guarantees | Never surfaced |
| Ids, event boundaries, byte parity | Constructed by us. Avoid Meridian's `msg_${Date.now()}` — it collides under concurrency |
| Fields the SDK does not surface | Cannot be re-synthesized; "new upstream features survive" does not hold here |
| Client `cache_control` hints | Caching is the SDK's, not the client's |
| `usage` decomposition | SDK `input_tokens` **excludes** cache reads, so naive `prompt_tokens` under-reports context. `cache_creation` sub-breakdown, `prompt_tokens_details.cached_tokens`, and reasoning-token counts are unavailable. **This is the cost basis of a `UsageRecord`** |
| Thinking signatures | A block reconstructed from client text is unsigned; continuity must come from session identity |
| `pause_turn`, `refusal` | No OpenAI target — collapse to `stop`; no `content_filter` path |
| `tool_result.is_error` | OpenAI's `tool` role has no error channel; failures read as successes |
| Anthropic **server** tools, citations, code execution, computer use | The SDK cannot emit `server_tool_use`. A declared server tool (any `tools[i]` whose `type` is neither absent nor `custom`: Claude Code's `web_search_20250305` when WebSearch is on, the advisor, `web_fetch_*`, `computer_*`) is refused before a slot is taken, naming the field, as `claude-sdk:server-tool-unsupported` (`request.ts`, `rejectServerTools`): retryable and request-attributable, so the chain fails over to an account that relays it natively (fast mode, an API key) without striking this one, and a chain with none ends as the typed `400` request wall. It is never registered or executed here — the allowlist is untouched. Through 2.83.1 it was a plain `400` with no failover. Do **not** advertise these in `GET /v1/models` |
| Beta opt-ins | The SDK owns the request; only a filtered subset passes as `betas` (§7). **Not built yet**: the `anthropic-beta` header stops at the data plane and never reaches the SDK seam, and the SDK's `betas` option types one value (`context-1m-2025-08-07`) |
| A client tool named `constructor`, `toString`, `__proto__` or another `Object.prototype` member | The SDK keeps registered tools in a plain object and reads the name as already taken. Refused by name before launch (`tools/register.ts`); fast mode and API-key accounts carry it |
| `output_config.format`, `output_format` (structured output) | No carrier: refused before a slot is taken, `claude-sdk:structured-output-unsupported` (`request.ts`), retryable and request-attributable, so the chain fails over without striking the account ([06](06-protocol-translation.md#agent-sdk-egress-claude-subscriptions)). The SDK's `outputFormat` is not used: it is an end-turn tool the CLI executes, outside the allowlist |
| `thinking`, `output_config.effort` | Carried to `query()`'s `thinking` (`adaptive` / `enabled{budgetTokens}` / `disabled`, `display` `summarized` / `omitted`) and `effort` (`low`…`max`) only when the client sent them (`reasoning.ts`). A value outside the SDK's vocabulary — a display the CLI does not know, an unknown type or effort — is **dropped and reported** (debug log), never a `400`: the same body is accepted on an API-key Account, and an unknown `--thinking-display` makes the CLI exit before the turn starts. Thinking blocks stream back as `thinking_delta`s |
| Mid-conversation `role: "system"` messages | Accepted. Rendered as `[system]`-marked text beside the turn they follow (a trailing one joins the live user turn), hidden once `clear_at: "next_user_message"` has been passed, hashed as their own role for lineage. `output_config` on them is ignored; `tool_addition` / `tool_removal` are named in text only — tools register from `tools` alone |
| `POST /v1/messages/count_tokens` | The SDK exposes no token-count call, and the one way to get one — forging an `api.anthropic.com` request out of the subscription's own credentials — is the thing this whole document exists to refuse. A subscription account is therefore **not planned** for that route: no upstream is addressed and no subprocess is spawned on its behalf. A mixed pool counts off an Anthropic-dialect account whenever one can be planned. A scope with no account that can count (subscriptions, with or without OpenAI-dialect accounts beside them) has no provider to ask, so the router answers with its own **labelled** estimate (`estimated: true`, `estimate_basis`) rather than with a `503` — the number is the router's approximation, not a measurement, and it says so. The estimate counts a tool call's input and a tool's schema **whole, delimiters included**, because this path renders them into the prompt as JSON — a tool call becomes `[the assistant called plot with {"…"}]` (`prompt-text.ts`) — so their structure is text the model reads. The estimate addresses no account, so a held-back account that could have counted does not stand in its way; with no candidate left at all, its health verdict is the answer. See [06-protocol-translation.md](06-protocol-translation.md#counting-tokens) |

Meridian injects a canned fallback sentence when the SDK returns no content (`server.ts:2068-2074`).
**A router must never fabricate model output** — return an empty completion with an honest stop reason.

---

## 7. Tool handling — the genuinely hard part

Roughly **40–45 % of Meridian's request-path code (~3,300 of ~8,000 LOC) is tool-related**, split
about 40/60 between "which toolkit wins" and "stop the agent loop from running autonomously."

**The root problem.** The SDK subprocess is a full agent with its own built-ins (Read, Write, Edit,
Bash, Glob, Grep, Task, WebFetch, TodoWrite, …). The client *also* sends `tools[]` and expects
`tool_use` blocks matching *its* names and schemas. Two toolkits, one model: if both are live the
model calls `Read(file_path=…)` and the client — which knows `read(filePath=…)` — cannot execute it.

| Category | Contents | Why |
|---|---|---|
| Blocked built-ins | SDK tools the client has an equivalent for | Force the model onto the client's version (`tools.ts:13`) |
| Client-only SDK tools | no client equivalent, or a colliding schema | Prevent calls the client cannot answer (`tools.ts:27`) |
| Anthropic server tools | dated `web_search_*` / `web_fetch_*`, the advisor — any non-`custom` `type` | Unsupportable here — refused retryably (`claude-sdk:server-tool-unsupported`), so fast mode or an API-key account serves them (§6) |
| Deliberately **not** blocked | `ToolSearch` | The SDK needs it for deferred tool loading |

Two execution modes exist. **Internal MCP** — the SDK calls an in-process server that really runs
`bash`/`read`/`write` **on the router host** — is a non-starter for a multi-tenant router: arbitrary
command execution on behalf of any key holder. Meridian ships it because it is a single-user local
proxy. **We support passthrough only, and say so.**

In passthrough the client's tools are registered on an in-process MCP server whose handlers are
**no-ops** — they exist only so the model emits well-formed `tool_use` (`passthroughTools.ts:75-137`).
A `PreToolUse` hook then denies and captures every call, and the captures are emitted to the client
as synthetic blocks with `stop_reason: "tool_use"`.

| Mechanism | Why it exists |
|---|---|
| `tools: []` in the options | `disallowedTools` blocks *invocation* but leaves the ~25 k-token built-in catalog in the upstream payload; only `tools: []` elides it (`query.ts:274`). For us it is the **second** lock: the first is the named allowlist in `allowlist.ts`, enforced by `canUseTool` under `permissionMode: "dontAsk"`, because "we did not offer it" is an argument about what the model is shown, not about what the harness will run ([07-security.md](07-security.md)) |
| Deterministic (alphabetical) registration | Registration order changes the SDK system prompt, which blows the prompt cache |
| `maxTurns` ≈ 3–4 (vs 200 internal) | After each deny the SDK still runs a "digest" turn; the budget bounds it (`query.ts:154`) |
| Early stop | That digest turn is fully billed, and on always-thinking models costs a thinking pass per tool step. Abort once every denied call is observed (`passthroughEarlyStop.ts`) |
| Deny-hold | A deny landing while later parallel blocks still generate makes the CLI cancel the in-flight request and truncate them — hold denies until `message_delta` |
| Turn-2 suppression | Drop everything after the second `message_start`; force `stop_reason: tool_use` |
| `max_turns` → `tool_use` recovery | Budget exhaustion becomes a clean tool-use stop, not a 500 |
| Name un-prefixing | The SDK is **inconsistent** about whether a stream event carries `mcp__<server>__`; handle both |
| Param-name repair | Claude Code's prompt teaches `snake_case`, clients often use `camelCase` — repair only when a *required* param is missing |
| Deferred tool loading | Above ~15 tools, non-core ones are deferred behind `ToolSearch` — costs one extra turn |
| Envelope-integrity assertions | Assert per response that no captured tool call was dropped and no tool input is empty; these bugs are otherwise silent |

Subagents: a client's `Task`-style tool is opaque to the SDK, so agent definitions are synthesized
from its description text and registered as SDK `agents` with `model: "inherit"` (subagent traffic
returns through the router). The SDK validates `subagent_type` **before** hooks can rewrite it, so
name variants must be pre-registered and invented names need fuzzy repair (`agentDefs.ts`).

Beta headers are filtered, not forwarded blindly: on a subscription Account billable betas (extended
cache TTL) are stripped while prompt caching, 1 M context, and fine-grained tool streaming pass
through. An earlier unconditional strip cost a cache miss every turn (`betas.ts:11-14`). For us this
is **per-Account billing safety**.

### As built

`apps/api/src/providers/claude-sdk/tools/`: `schema.ts` (the client's JSON Schema → the Zod raw
shape MCP registration demands), `passthrough.ts` (the in-process server, handlers that refuse),
`register.ts` (deduplication, alphabetical order, the deferral decision, and the one seam a launch
consumes), `names.ts` (the `mcp__client__` prefix, on and off), `repair.ts` (the case-only rename),
`rewrite.ts` (the two edits a `tool_use` block needs on the wire), `early-stop.ts` (the hook, the
deny-hold, the stop). `createQueryLaunch` takes the result as one optional `passthrough` field and
turns it into `mcpServers` + `hooks`; it changes nothing else about a launch.

Decisions taken while building it, each narrower than the spec text above:

| Decision | Why |
|---|---|
| The client's declared tools stream through as real `content_block_start`/`_delta`/`_stop` triples; the hook's captures are **not** re-emitted as synthetic blocks | The model already emitted the blocks. Synthesizing a second copy would either duplicate them or require suppressing the first, and "never fabricate model output" (§6) is easier to keep when nothing is fabricated |
| A `tool_use` block's `input_json_delta`s are **buffered** and re-emitted as one repaired fragment | Argument JSON splits mid-key, so no per-chunk rewrite is possible: the input is not a document until `content_block_stop`. Text and thinking are untouched, so time-to-first-token is unaffected — and this path is already the labeled exception to "never buffer a stream" (non-negotiable 8) |
| Argument JSON is forwarded **verbatim** unless a key was renamed, and so is unparseable or oversized JSON | Re-serializing respells numbers, so an untouched call keeps the model's own bytes. A renamed one is parsed with `parseExactJson` ([06](06-protocol-translation.md)), as is the request, so an integer past 2^53 keeps its digits there and in a replayed history. The exception is a turn that ends while the block's JSON is still incomplete: the hook's copy of the input stands in for it, and the SDK has already parsed that one, so such an integer arrives rounded. A client that can make sense of broken JSON still can; swallowing it would turn a fidelity gap into a lost tool call |
| Early stop terminates the subprocess and yields a synthesized `result` with `stop_reason: "tool_use"` and **no usage** | The stop reason is a fact — the calls were emitted and the turn is over. The counts are not ours to invent, so they fall back to the last `message_delta`'s: the tokens for the turn the client actually received |
| Turn-2 suppression is conditioned on the turn having emitted a tool call | Without one, a second `message_start` is the SDK doing something we have no reason to truncate |
| Deferred loading is implemented but **gated on `allowlist.ts` naming `ToolSearch`**, which it does not | Deferring the tail behind a search the model is not permitted to run hides it entirely, which is worse than a long prompt. The threshold is honoured the day that grant is reviewed in ([07-security.md](07-security.md)) |
| A client's own `defer_loading` on a tool wins over our threshold | It knows which of its tools this conversation is about; we do not |
| Registration is sorted by **code point**, and duplicates keep the first declaration | `localeCompare` would make the system prompt depend on which replica served the turn, and a prompt that differs by a line is a cache miss on the whole prefix |
| A client that sent no tools gets no MCP server, no hook, and no stream wrapper | A plain chat request must not pay for machinery that exists to bound a tool loop |
| Nothing registered here reaches `allowedTools` | The MCP server is a *declaration* surface. Execution is still the reviewed allowlist's decision alone, and the handler refuses if both gates are somehow passed |

Not built here, and deliberately: **subagent `agents` synthesis**. A client's `Task`-style tool is
registered as an ordinary passthrough tool, so the model asks for it and the client runs it, which
is the correct answer for a router — synthesizing SDK agent definitions would put subagent traffic
back on this host's loop.

---

## 8. Per-client adapters

Meridian carries ten adapters (`adapters/`) plus a parallel transform registry (`transforms/`). The
intended split: an **adapter** is identity (detect the client, find its session id and working
directory, name its MCP server, normalize content for hashing); a **transform** is behavior, a
`{ onRequest, onResponse, onTelemetry }` chain over a `RequestContext`, which doubles as the plugin API.

**The split did not hold, and that is the most useful finding.** The behavioral half of
`AgentAdapter` was never removed after the transform migration — the server reads the pipeline
context instead. A 232-line parity suite exists solely to keep the two mirrors in sync, and it still
missed the obvious failure: the `claude-code` adapter has **no registry entry**, so its
`usesPassthrough`, `supportsThinking`, and tool lists appear never to take effect, silently, with no
failing test. Six near-identical copies of file-change extraction differ only in `filePath` vs
`file_path`; three adapter names map to the same transform set.

Adapter surface (`adapter.ts`) — read as a *catalogue of axes that vary*, not an interface to implement:

| Method | Controls |
|---|---|
| `getSessionId(c, body)` | Which header carries the Session key |
| `extractWorkingDirectory` / `extractClientWorkingDirectory` | SDK subprocess `cwd` (**must exist on our host**) vs. the client's own path, used for fingerprinting and a prompt note |
| `normalizeContent` | Stable string for lineage hashing |
| `getMcpServerName` | Tool prefix `mcp__<name>__` |
| `getBlockedBuiltinTools` / `getAgentIncompatibleTools` / `getAllowedMcpTools` / `getCoreToolNames` | Tool policy (§7) |
| `usesPassthrough` / `prefersStreaming` / `supportsThinking` | Execution mode, SSE, thinking blocks |
| `getSettingSources` | Whether the SDK loads `CLAUDE.md` / user settings |
| `buildSdkAgents` / `buildSdkHooks` / `buildSystemContextAddendum` | Subagents, hooks, prompt addenda |
| `leaksCwdViaSystemReminder` / `extractFileChangesFromToolUse` | `<system-reminder>` stripping; cosmetic file-change summaries |

**Detection is header sniffing only** — explicit override header, then a `User-Agent` prefix table
(`opencode/`, `factory-cli/`, `Charm-Crush/`, `claude-cli/`, `litellm/`), then a default. Never body
shape. Several clients have **no reliable signal** (Cherry Studio, ForgeCode, Pi — which impersonates
`claude-cli/`), and **Cline and Cursor have no adapter at all**; they fall through to the default.
That caps how much per-client behavior is even reachable.

**Our recommendation: one generic path parameterized by request-derived flags, not N adapters.** The
real axis of variation is a handful of orthogonal booleans, most derivable from the request itself.

| # | Genuinely mandatory | Failure mode |
|---|---|---|
| 1 | **Passthrough mode** | The most load-bearing bit: a tool-executing client in internal mode waits forever; a chat client in passthrough loops on blocks it cannot execute. Derivable from whether the client sent `tools` |
| 2 | **`settingSources: []`** | Cross-tenant leak of the router host's `CLAUDE.md` (§3) |
| 3 | **Server-controlled subprocess `cwd`** | A client path that does not exist here fails the spawn with a misleading error. Every client is remote for us, so treat the client cwd as advisory only — *simpler* than Meridian's four cwd-parsing regexes, which exist because it is a local proxy |
| 4 | **Tool-name collision blocking** | Generic rule: if the client sent tools, block colliding SDK built-ins plus all client-only SDK tools. No per-client config |
| 5 | **Env stripping** | Subprocess loops back through our own router (§3) |
| 6 | **Session keying** | Cache-miss storm. One router-defined header plus fingerprint fallback covers most clients |
| 7 | **No silent model substitution** | Meridian collapses every model string onto seven tier aliases (`gpt-4o` → Sonnet, silently). Our invariant is the client picks the model — pass it through or fail clearly |

Polish, safe to default: thinking forwarding (default *strip*), file-change summaries (default *off*
— Meridian's sanitizer has to strip its own summary back out next turn), deferred tool loading,
subagent name repair, and the Claude Code system-prompt preset (a real ~28 KB decision, but a
per-Account **setting**, not a detected client behavior).

Keep one seam — a small `ClientProfile` resolved by detection with defaults for everything, plus one
request hook for genuine one-offs. The three per-client parsers worth porting encode facts about
clients we cannot change: Claude Code's session id buried as JSON in `metadata.user_id`, Droid's
working directory hidden in `<system-reminder>` blocks, and LiteLLM's `x-litellm-*` headers.

### The one edit a client's system prompt receives — harness fingerprints

**As built** (`apps/api/src/providers/claude-sdk/scrub.ts`, applied in `options.ts` where the prompt
crosses into `query()`). The client's system prompt is otherwise passed through verbatim, and the
Claude Code preset is still never substituted for one. What is removed is a small, named set of
*fingerprints*: the lines by which a competing harness announces itself inside a request the Agent
SDK is making as Claude Code.

The reason is billing, not tidiness. Anthropic meters a subscription request partly by who appears
to be asking, and a prompt that names another harness is read as a third-party app wearing Claude
Code's credential: the account is gated behind Extra Usage rather than its plan, and the request is
refused with `400 Third-party apps now draw from your extra usage, not your plan limits. Add more at
claude.ai/settings/usage and keep going.` The strongest tell is a **duplicate** — Claude Code's own
preset already injects `Here is some useful information about the environment you are running in:`
followed by an `<env>` block, so a harness that appends its own copy makes the preamble appear twice.

Measured 2026-09-05 against this router: the same 56 KB opencode system prompt fails with that
section present and succeeds with it removed, on `default`, `opus`, `sonnet`, `haiku` and
`claude-opus-5` alike, and on every account in the pool — so it is neither model- nor
account-specific, and no amount of failover routes around it. Meridian's
`@rynfar/meridian-plugin-opencode-scrub` bisected the same block independently (its issue #516).

Three properties, each pinned by a test: the rules are **independent** (a missing pattern is a
no-op), **idempotent** (scrubbing twice equals scrubbing once), and **conservative** — tool policy,
tone rules, task guidance and any user `CLAUDE.md` content the harness appended all survive verbatim.
A prompt that was *only* a fingerprint scrubs to nothing, and nothing means the option is omitted,
exactly as for a client that sent no system prompt at all.

**Both Claude subscription transports are in scope.** The Agent SDK scrubs as the prompt crosses into
`query()`; the native direct-HTTP fast path scrubs system text in place in `prepareFastRequest` before
the rebuilt body is integrity-stamped. The fleet rule is in
`docs/standards/harness-fingerprint-scrubbing.md`. API-key accounts are excluded, being plain HTTP
under the caller's own credential with no impersonation to detect, and every other provider is a
passthrough where rewriting the caller's prompt would be the router substituting words the client
never wrote.

---

## 9. Operational notes

**The glibc/musl trap.** The `claude` CLI is a *platform-native* binary. Build on Debian/glibc, run
on Alpine/musl, and the file is present but cannot exec — `ENOENT` despite existing, because the
dynamic loader path differs. `@anthropic-ai/claude-code` acquires it in a postinstall
(`install.cjs`), so a build that wants that package must pass `--ignore-scripts` in the build stage
and run `install.cjs` **in the runtime stage** so the binary matches the runtime libc; a separate
musl platform package exists (`@anthropic-ai/claude-code-linux-<arch>-musl`). Either way the binary
belongs on `PATH` as `claude` — a *symlink* or the real executable, never a shell wrapper, which the
SDK's launcher rejects on some paths — so `claude auth status` and the SDK resolve the same file.

**How our image actually does it, and why it differs.** `@anthropic-ai/claude-agent-sdk` (0.3.220+; pinned to one exact version in `apps/api/package.json`, no caret and no range, because fast mode is calibrated against the CLI it bundles; the resolution ladder, the security gates, and the `auth login` / `auth status` shapes were last re-verified in full against `0.3.319`, CLI 2.1.319)
ships the same binary as its *own* prebuilt optional dependency
(`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`, glibc and musl variants), and its internal
resolution says so: it fails with "Reinstall `@anthropic-ai/claude-agent-sdk` without
`--omit=optional`, or set `options.pathToClaudeCodeExecutable`". So we install **no** second CLI
package: `bun install` already puts a lockfile-pinned binary in the tree, at a version that cannot
skew from the SDK calling it, with no network fetch or postinstall at image-build time. The builder
stage stages that exact file (found by running our own resolver — never a hard-coded store path,
which would drift the moment bun changes its layout) and the runtime stage copies it to
`/usr/local/bin/claude` and runs `claude --version`, so the libc trap fails the **build** instead of
the first subscription request. `--ignore-scripts` stays on both builder installs as a security
floor. This makes the builder and runtime bases share a libc — the invariant the `RUN` enforces.

**Executable resolution is a ladder and must be observable**: env override (`CLAUDE_CLI_PATH`, and a
set-but-unusable pin *fails* rather than falling through to a binary nobody named) → bundled binary
(`@anthropic-ai/claude-code`'s `bin/claude.exe` — that one filename on every platform, skipping the
~500-byte stub a skipped postinstall leaves) → SDK platform package (same candidate order the SDK
walks, resolved from the SDK's own directory because bun installs a package's deps beside it) →
`PATH` lookup → legacy native-installer paths. `/readyz` reports **which rung won**; "the wrong
`claude` got picked" is otherwise indistinguishable from any other SDK error. The path is logged,
not returned: `/readyz` is unauthenticated. Implementation:
`apps/api/src/providers/claude-sdk/resolve-cli.ts` (pure ladder) + `cli-probe.ts` (host facts).
The **runtime** that would launch a JS-file rung is pinned the same way: `Options.executable` is
set to `bun` explicitly (`options.ts`) rather than left to the SDK's autodetection, which spawns
`bun cli.js` whenever `process.versions.bun` exists — wherever `bun` may or may not be on the
child's PATH (Meridian pins `node` after embedded-Bun hosts broke on exactly that). Our image
ships Bun as the runtime, so `bun` is the decision; the point is that it is written, not detected.

| Concern | Design |
|---|---|
| Concurrency | A semaphore over `query()`, sized to memory not CPU. Ours is **global and per-Account** (`CLAUDE_SDK_MAX_CONCURRENCY`, `…_PER_ACCOUNT`), see `concurrency.ts`. The per-Account gate is taken **first**: reversed, a bursting Account would hold global capacity while it waited and starve the Pool, which is the failure the per-Account limit exists to prevent. Excess callers queue FIFO up to `CLAUDE_SDK_QUEUE_WAIT_MS` per request, then account-full or router-full (`gate-wait.ts`; [05-routing-and-failover.md](05-routing-and-failover.md#account-full-and-router-full-the-routers-own-gate-is-full)); the probes and the credential keepalive take no budget and queue unbounded. A caller aborted while queued throws the signal's own reason, so a deadline stays a `TimeoutError` and a disconnect stays an `AbortError`. **One instance per replica, shared by every path that spawns**: the dispatcher's invoker and the console's "Test now" probe (`test-probe.ts`) both take slots from it, because the ceiling bounds this container's memory and a bound only one caller honours is not a bound. "Test now" has its own cooldown but that cooldown is per Account, so it would not stop ten Accounts being tested at once. Occupancy and queue depth are exported: `router_sdk_subprocesses`, `router_sdk_subprocess_queue_depth` ([08-observability.md](08-observability.md#metrics)) |
| Cancellation | One `AbortController` per request, wired to the HTTP signal and the SDK; aborting terminates the subprocess. No separate `interrupt()`/`kill()` in Meridian. Ours is bridged in `options.ts`: the data plane's composed signal (deadline ∪ client) drives a controller the SDK owns. The SDK answers that abort with **its own echo, not the signal's reason** — a plain `Error("Operation aborted")` from its transport's `write()`, stamped `errorClass: "aborted"` — which is neither an `AbortError` nor identifiable by reason, so `dataplane/sdk-cancellation.ts` recognizes the echo (`providers/claude-sdk/errors.ts`: `isSdkAbortEcho`) **only while the composed signal is actually aborted**, and attributes it to the first cause like any wrapped abort: a client disconnect records the `499` `client_cancelled` row the HTTP relay writes for a hang-up (`chain-cancellation.ts`) and never touches account health; a deadline records a timeout. Before that rule, a Claude Code client cancelling in flight — which it routinely does around `/context` and other background requests — read as `claude-sdk:unclassified`: a `502`, `outcome: upstream_error`, and a breaker strike against an account that had done nothing wrong (production, 2.25.8, #297). The same wording on a **live** signal is the SDK aborting on its own and stays an upstream error |
| Client disconnect | Detect closed-stream writes, stop the loop, abort, detach. Never orphan a subprocess — and never retain the signal either, which is why `QueryLaunch` exposes `detach()` alongside `abort()` |
| Orphan reaping | A subprocess per request makes PID 1's other job load-bearing: anything the `claude` process spawns is re-parented to PID 1 when it outlives its parent, and a PID 1 that never calls `wait()` leaves a zombie entry behind each one. `bun` is not an init, so the image's `ENTRYPOINT` runs it under `tini -s`, which reaps and still forwards `SIGTERM` to the router's own drain ([09-deployment.md](09-deployment.md#pid-1-and-the-claude-subprocess)) |
| Timeouts | Client keep-alive ≈ 15 s; **upstream** idle guard ≈ 90 s → 504. Independent, both needed. Config, not constants: `CLAUDE_SDK_STREAM_HEARTBEAT_SECONDS` (15, must stay under `SERVER_IDLE_TIMEOUT_SECONDS`), `CLAUDE_SDK_STREAM_IDLE_SECONDS` (90), `CLAUDE_SDK_DENY_HOLD_SECONDS` (60, the `PreToolUse` hold, rounded up to whole seconds), `CLAUDE_LOGIN_URL_TIMEOUT_SECONDS` (30), `CLAUDE_LOGIN_EXCHANGE_TIMEOUT_SECONDS` (60), `CLAUDE_AUTH_STATUS_TIMEOUT_SECONDS` (15). **Teardown** is bounded too: closing a turn's SDK iterator waits at most `CLAUDE_SDK_TEARDOWN_TIMEOUT_MS` (30 s; an idle query uses its own `timeoutMs`), then the subprocess is killed and the slot and claims are handed back — before 101 finding 05.8 a `return()` that never settled kept the permit for the process lifetime |
| Retries | Bounded, and **forbidden once bytes are on the wire** — the same rule as [05-routing-and-failover.md](05-routing-and-failover.md) |

**Error classification.** SDK failures arrive as strings — a throw out of `query()`, or a `result`
message with `is_error: true`, which the renderer raises as `SdkResultError` (`result-error.ts`)
carrying the SDK's structured `api_error_status` and `terminal_reason` beside the sentence — so
classification is substring matching on the message plus the subprocess stderr tail, with the
structured status read **after** every phrase. A status the CLI writes at the head of its sentence
(`API Error: 400 …`) counts as stated (the table's rows live in `failure-rules-request.ts`,
`failure-rules-quota.ts` and `failure-rules-account.ts`, their shared vocabulary in
`failure-rules-vocabulary.ts`, and `failure-rules.ts` composes them). Classes worth naming as our own
error types:

| Class | Signal | Response |
|---|---|---|
| Expired credential | `oauth token has expired`, `oauth session expired`, `could not be refreshed`, `refresh token is no longer valid`, `failed to authenticate`, `not logged in`, `please run /login`, `invalid api key`, `authentication failed` (message only), `authentication_error` (not under a stated 400/404/413/422, whose sentence can list ids the client chose), or `api_error_status` 401/403, or, with no status stated, a bare `401` in the message | Account → `needs_reauth`, drop from routing, fail over to the next Account in the Pool. The status is **written through to the row** off the request path, because the router never refreshes this token: noticing the failure and parking the Account *is* the whole mechanism, so a verdict that died with the process would be nobody ever being told to log back in ([05-routing-and-failover.md](05-routing-and-failover.md#circuit-breaker)). **We do not refresh-and-retry** the way Meridian does — the SDK owns the token (§3) |
| Uncarried request field | Our own throws in `request.ts`, before a slot is taken: `STRUCTURED_OUTPUT_UNCARRIED` (`output_config.format`, `output_format`) and `SERVER_TOOLS_UNCARRIED` (a declared server tool — web search, the advisor) | **400**, `server-error`, request-attributable and permanent for the request: `claude-sdk:structured-output-unsupported` / `claude-sdk:server-tool-unsupported`. Fail over with no cooldown and no breaker strike — fast mode and API-key accounts carry both natively; a chain where every account refused ends as the typed `400` request wall ([05](05-routing-and-failover.md)) |
| Credential refresh contended | `another claude code process is refreshing`, `exited mid-refresh`, `holding the refresh lock` — the CLI lost its own credential-refresh lock ("Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh…", production v2.13.1; the SDK reports it as `server_error`). Matched on the contention half only, and ordered **before** Expired credential, because one spelling contains `could not be refreshed` | **503**, `server-error`, retryable: fail over to the next Account. **Never** `needs_reauth` and never `exhausted` — the credential is alive, the token is the CLI's to refresh, and the next process to take the lock does. The fast transport files a `401` on a token inside the CLI's lead here too ([claude-fast-mode.md](claude-fast-mode.md)). Before this row it fell to `unknown` and the operator read "a reason this router does not recognize" |
| Rate limited | `api_error_status` 429 (or a bare `429` with no status stated), `rate limit`, `usage limit reached`, `hit your … limit` (session, weekly, monthly spend, fast), `you've reached your <tier> limit` (one to three qualifier words — the credits-era per-tier banner), `you're out of usage credits` (a member's spent top-up; the included window still refills) | 429 + circuit breaker; fail over to the next Account |
| Subscription billing | Claude Code reports it cannot use the subscription because the plan may have ended or payment may be past due. Match the complete sentence in the provider message only. | Both transports classify it as `claude-sdk:subscription-billing`. Inference fails over, marks the Account `exhausted` for bounded rechecks and reports `402` if no other account can serve. Idle keepalives report the cause without changing account status. |
| Credits exhausted | `credit balance is too low` (the CLI's own error constant, 0.3.220 and 2.1.261), `organization is out of usage credits`, `usage limit is set to $N` (an admin-provisioned cap) or `api_error_status` 402 | `402`, Account → `exhausted` — skipped for inference until operator action or a successful bounded recheck (CLAUDE.md non-negotiable 7). Fail over: the next Account may be funded |
| Stale SDK session | `No conversation found with session ID`, `No message found with message.uuid` (a fork whose rewind point is gone — same recovery, and before it was named here it fell to `unknown`, which does not retry, so the binding survived to fail the next turn too). Also the backstop for a carried transcript the CLI could not find (§4) | Evict the Session mapping, replay once |
| Busy session | `is currently running as a background agent` (0.3.x), `is running as a background session` (2.1.x, on **stderr** behind an `exit 1` — listing only the older phrase sent this to `subprocess-exit` and cost a conversation its account mid-turn, 2026-09-06), `is running in the background` (2.1.289, same stderr path, as `"<title>" is running in the background (<job>).` — or `That session …` only when the session is untitled; matching the untitled subject alone left titled Claude Code sessions at 502 when a resume arrived while the previous turn's process was still exiting, prod 2026-10-07). Should now be rare rather than routine: the concurrent-turn case is detached before it reaches the CLI (§4) | **One in-place retry as a fork** (`invoker.ts`): same Account, `forkSession: true` at the tip — the fork inherits the full transcript warm, where a failover would replay it cold. Legal because the refusal is thrown before any stream output and the renderer never throws after the first byte. A fork that comes back busy is a real `503` for the chain |
| Extra Usage gated | `third-party apps now draw from your extra usage`, or `extra usage` together with `claude.ai/settings/usage`, or `out of extra usage` together with `ask your workspace admin` (the same refusal worded for a workspace member, prod 2026-12-26) — Anthropic's answer to a request it metered as a third-party app (production, 2026-09-05) | **429**, `rate-limited`, marked request-attributable: fail over to the next Account with **no cooldown and no breaker strike** — the refusal is provoked by the request's content, not the account. A second Account answering it in the same chain ends the chain as a request wall (`wall: "request"`), never a router `429` (plan 101, 05.14, ruled; `routing/failover.ts`). Through 2.55.0 this cooled every Account the chain tried. Ordered **before** the bare `api_error_status` 400, which had it reading as `invalid-request` — not retryable, so the chain stopped with five healthy subscriptions unasked and the client was told its request was malformed. The client-facing sentence names Extra Usage and `claude.ai/settings/usage`, because that is the remedy; the fix that stops it arising is the fingerprint scrub (§8). The classification carries `requestAttributable: true` (101 finding 05.14): the refusal is the request's, not the account's capacity, so the attempt failure must not cool or strike the account; the routing side reads it in `toAttemptFailure` |
| Overage required | `extra usage` + `1m`, or the CLI's verbatim long-context sentences (`Extra usage is required for long context`, `Usage credits are required for long context`, `out of extra usage` in neither wording of the row above) | Drop the extended-context variant, cool down — the included window still refills on a clock, so this is never `exhausted` |
| Subprocess crash | `exited with code N` + stderr | 502. Meridian maps a generic exit-1 to 401 on a heuristic — **do not copy that**; classify honestly and log the stderr tail |
| Oversized prompt | `prompt is too long`, `context_length_exceeded`, `exceed context limit`, or `terminal_reason: prompt_too_long` | **400**, `invalid-request`: waiting does not fix it, and an identical retry would burn a full turn on every account in the pool and strike every breaker to fail identically (Meridian #919). No failover, no breaker strike |
| CLI too old for the model | `Claude Code <v> does not support this model` | **400**, `invalid-request`, naming the *router image* as the thing to upgrade. Every account shares the binary, so a failover would spend the whole pool on a fact about the image (Meridian 3ce6a57) |
| Overloaded | `overloaded`, `api_error_status` 503/529, or a bare `529` with no status stated | **`503` `upstream_overloaded`**, kind `overloaded` (the classification keeps Anthropic's `529`), retryable: an overload is about the upstream, not this credential. No breaker strike, the overload wait applies, and the client reads the `Retry-After` the router sets (the upstream's own `retry-after` when it stated one, which the fast transport reads as delay-seconds or an HTTP-date, a date becoming the seconds left on the attempt's clock and one already past stating no wait; else `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS`), as for an HTTP driver's overload. Through 2.80.0 it was `server-error` and answered an envelope-less `529`. Before this row it fell to `unknown`, which does not retry — one overloaded answer failed the request with healthy accounts unasked |
| Model not served | `issue with the selected model`, `may not exist or you may not have access to it`, `404` `not_found_error` `model: …`, or a `403` `permission_error` about a model | **404**, `model-unsupported`: ask the next Account, no strike. Read before every other row, because the sentence echoes the name the client chose, and a model named `prompt is too long` is still only a model this Account does not serve |
| Structured status | `api_error_status` 400/413/422 → 400; any 5xx → 502 | The fallback for a sentence nobody has recorded yet; strictly better than `unknown`, never better than a phrase |
| Upstream idle | Guard expiry | 504 |

The table is matched in order, most specific phrase first, and two rules keep it from lying
(`apps/api/src/providers/claude-sdk/errors.ts`). A **bare status number is read from the message
only, never from the stderr tail** — that is the mechanical form of "do not copy that": a `401` in a
megabyte of a crashed subprocess's output is not evidence about *this* failure, and acting on it
marks a working Account `needs_reauth` until a human logs in again. It is read only when no status
was stated, and never inside a field path: `messages.401` is a place in the client's history. And **the SDK's own words never
become a client-facing error**; every class carries a router-authored sentence, with the raw text
kept only for the log line. Nothing matched is `unknown` — a `502` and a failover, never a guess.

The classes are values of the shared `UpstreamFailureKind` vocabulary rather than a private enum, so
one failover chain reads both transports; `stale-session`, `busy-session`, and `subprocess-crash`
were added there for this path. Only `stale-session` reaches the failover planner by name, because
its recovery is a replay on that same Account. The other two have spent their own recovery — the
bounded waits, the fork — by the time the chain sees them, so what is left is one Account that could
not serve, which is what `server-error` already means.

---

## 10. Copy · skip · do differently

| Copy | Skip | Must do differently |
|---|---|---|
| The `CLAUDE_CONFIG_DIR`-per-Account isolation model, wholesale | Internal MCP tool execution — arbitrary bash on the router host disqualifies it for us | **Per-Account rate-limit state.** Meridian's `rateLimitStore` is a process singleton *cleared on profile switch* (`rateLimitStore.ts:87`). Unusable for us: we need `Map<accountId, windows>` with no cross-Account clearing |
| Two-cache session resolution + the full lineage table, incl. replay-guard and modified-continuation | The plugin system — out of scope for v1 | **Sticky routing is correctness.** An `sdkSessionId` is resumable only on its own Account; a policy that moves a Session must invalidate the mapping |
| Coordinated LRU eviction across both caches | The 4.5 k-line handler — our SRP rules cap files at 300 LOC | **Per-key scoping and accounting.** Meridian has one user and no keys. Every request carries `(ApiKey, Account, Session)` into a `UsageRecord`; the candidate set is always Pool ∩ key scope |
| `rate_limit_event` → circuit breaker, plus the OAuth usage endpoint as continuous secondary source with Meridian's exact merge rule | Ten per-client adapters on day one (§8) | **Concurrency accounting.** A single global semaphore is fine for one user; we need global **and** per-Account limits |
| Passthrough in full: `tools: []`, deterministic registration, deny hook, deny-hold, early stop, turn-2 suppression, envelope-integrity assertions | **`tokenRefresh.ts` in its entirety** — expiry timers, background scheduler, direct credential writes. The SDK owns subscription tokens; we only observe auth failure and set `needs_reauth` (§3). Keep it as reference for the *file format*, never as an implementation | **Credential handling.** Drive the `claude` CLI for login and let it own the credential format; the router never mints, schedules, or writes a subscription token |
| `settingSources: []` and env stripping, verbatim — both are isolation guarantees | Anthropic *server* tool support (impossible) | **Storage.** Their JSON file + advisory *lock files* → a **PostgreSQL** table with the LRU pair in front. Their lock-file scheme exists only because a JSON file has no cross-process coordination; `pg_try_advisory_lock` gives us the same guarantee for free, and it is also how any sweep over that table elects a single replica |
| Executable-resolution ladder + `/health` source reporting; the Dockerfile build-vs-runtime libc split | Meridian's OpenAI chat path, which bypasses session resumption and pays a cold cache every turn | **Model naming.** No collapsing onto tier aliases; the client picks the model unless the Account defines an alias map |
| Beta-header filtering as billing safety; the anti-imitation framing for unavoidable flat replays | Time-based expiry decisions inherited from a local tool | **Never fabricate model output**, and document the ignored sampling parameters per field in [06](06-protocol-translation.md) rather than letting users discover them |

Meridian's *profile* is close to our **Account**: a named auth context resolved per request with
header > sticky > active > default precedence. The differences that bite — a profile has no
lifecycle, health state, weight, or usage history; there is one globally *active* profile, which has
no meaning for us; and profile switching clears global state we must keep per Account. Take the
mechanism, not the model.

---

## 11. Open questions and risks

1. **Subprocess cost at team scale.** What are the real memory and startup costs of one `claude` CLI
   subprocess, and how many can one container sustain? Does that make a per-Account concurrency cap
   a routing *input* rather than a safety valve?
2. **Can a subprocess be reused** across several HTTP requests, and would that break the per-request
   abort contract?
3. **Session-mapping retention.** Meridian applies no time-based expiry because SDK sessions live
   for weeks upstream. Does the 24 h idle sweep in [09-deployment.md](09-deployment.md) apply to
   this table at all, and what bound is right?
4. **Config-directory growth.** Transcripts accumulate per Account. Who prunes them, on what signal,
   and can pruning break `resume`?
5. **Does `quota-aware` work without the OAuth usage endpoint?** SDK `utilization` is only populated
   near the limit. If the endpoint stays strictly optional, does the policy degrade to round-robin
   in practice — and is the endpoint therefore effectively mandatory?
6. **Concurrent `query()` calls against one config directory** share a credential store and a
   session directory, and the CLI may rewrite credentials underneath them. Is that safe, or does an
   Account need a serialization point of its own?
7. **Auth-failure detection.** Since we never refresh subscription tokens ourselves, `needs_reauth`
   depends entirely on recognizing the SDK's auth failures — which arrive as substrings (§9).
   *Partly answered:* `claude auth status` is the probe, and it runs on the operator's **Re-check
   now** ([§3.2](#32-the-credential-probe)). Still open: whether to run it on a *timer* as well, and
   at what interval — each run is a process per Account, so a sweep across five subscriptions every
   few minutes is not free.
8. **Detection without adapters.** Can one generic path plus a session-header list actually serve
   Claude Code, OpenCode, Codex, Cline, and Cursor, or does the first integration force a per-client record?
9. **Tool-loop fidelity.** *Partly answered (developerz-ai/multi-ai-router#85):* `tool_choice` is
   now honoured on the subscription path. `"none"` launches with no passthrough at all — the same
   hard guarantee a client with no tools gets — which **diverges from Anthropic's own semantics**:
   the API keeps the tool catalog visible-but-uncallable, while this path withholds it entirely,
   because registering the tools and denying the calls would forward captures to a client that
   forbade them; withholding is the only hard enforcement this SDK's paradigm offers. `"tool"`
   narrows registration to the named tool only (`tools/register.ts`), throwing if the client never
   declared it, so the model has nothing else to call. A recognized variant carrying a payload the
   schema refuses (`{"type":"tool"}` with no `name`) is the client's `400`, never a silent
   `"auto"` — Anthropic's own API rejects the shape; a genuinely foreign shape still costs only the
   field (`request.ts`). `"any"` and `"tool"` both mark the turn `required`; for a
   **non-streaming** turn, the invoker refuses (rather than silently returning free-form text) if
   the drained turn produced no captured call — and only if the turn actually completed: one that
   ended in an upstream `error` frame is that error, never a mislabelled refusal. A turn that stopped
   before it could call (`refusal`, `max_tokens`, `model_context_window_exceeded`, `pause_turn`) is
   returned with its stop reason: another account would stop the same way. A non-streaming
   turn is fully drained before a byte is on the wire, so a throw there is still a real status
   (`request.ts`, `tools/register.ts`, `forced-tool.ts`).
   Still open, and named rather than silently dropped: the refusal is **not attempted on a streaming
   turn** — a chosen v1 scope decision, not a technical impossibility (a terminal SSE error frame
   after `message_stop` would be implementable; this issue does not build it) — so a forced call a
   streaming turn never produces goes undetected. `disable_parallel_tool_use` on an
   otherwise-valid choice is silently stripped by the strict parse (`request.ts`): the force
   survives, only the parallel hint is dropped, and the SDK could not enforce the hint anyway.
   Parallel tool calls and interleaved thinking remain undocumented gaps, unchanged by this issue.
10. **Cost attribution.** The SDK `result` message is authoritative, but a stream closed early never
    delivers it to the client. Do we bill from `result` regardless, and how do we reconcile that in the UI?
11. **Multi-arch.** Does the `claude` CLI ship a working `linux/arm64` (and musl-arm64) binary for
    every version we might pin? A missing platform package degrades silently to a `PATH` lookup.

## Session and lifecycle isolation

Fingerprint aliases are scoped by router-key identity and Account. Alias resolution verifies that the target belongs to that key. In-flight claims cover the explicit session key and the actual Account/SDK-session identity, so alternate client headers cannot resume the same in-flight session. Independent fresh conversations sharing an opening remain independent; moving a fingerprint alias never removes an existing direct binding. Aliases are memory-only; restart every replica when deploying this fix to remove old unscoped entries.

All query entry points share explicit isolation options, including the Bun executable, empty built-in tool allowlist, denied host tool execution, and `settingSources: []`. Provider-switch variables, cloud credentials, and `SENTRY_DSN` are stripped. Messages require a nonempty user/assistant array and typed content blocks. Native server/computer tools are rejected with a field-specific 400 before any concurrency slot or CLI lookup; client custom tools retain passthrough behavior.

A rejected quota bucket blocks only until its reported reset. Expired resets cannot be inherited by new events or revived by usage gauges. Several simultaneously rejected buckets remain blocked until the latest reset among them.

An actual failed SDK result remains a failure even after `message_start` or closed content blocks. Non-streaming calls fail before responding; streaming calls emit one terminal error without a normal stop or retry. The synthetic successful client-tool early-stop remains supported. Idle failure and downstream cancellation abort the subprocess before closing its iterator, and each retry owns its own concurrency permit. Session identity and lineage are saved synchronously at answer completion, before any delayed quota-gauge cleanup; the subprocess permit remains held until that cleanup finishes. Transport reader failures are recorded as failed usage; recognizing every provider's error frame within an otherwise clean HTTP-200 stream remains separate work.
