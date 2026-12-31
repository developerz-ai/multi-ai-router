# Security

Status: **implemented** — AES-256-GCM at rest, the tested log redactor, plane separation, generic admin OIDC *or* an optional local admin password (argon2id in Postgres, off by default) + bounded session + CSRF, login throttling, per-key rate limiting, and a `METRICS_TOKEN` on
`/metrics`. **Not built:** per-IP request rate limiting (logins, and clients asking for a key, are bounded per address). Deployment-side settings live in
[09-deployment.md](09-deployment.md); key semantics in
[04-api-keys-and-access.md](04-api-keys-and-access.md).

The router moves your own accounts through your own server. By default, Claude subscriptions use
[fast mode](claude-fast-mode.md): the router sends requests directly to Anthropic over HTTPS with the
account's own access token, shaped like the Claude CLI's. Set `CLAUDE_FAST_MODE` and
`CLAUDE_FAST_ONLY` to `false` to use only the documented first-party Claude Agent SDK
([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md)). Fast mode and the ChatGPT/Codex OAuth flow
depend on behavior observed in the official clients and can break when a provider changes them. Check
your providers' terms for shared and programmatic access.

## Threat model

| Actor | What they might try | Mitigation |
|---|---|---|
| **Client key holder** (a developer, an agent) | Use a key beyond its pools; enumerate other keys or accounts; read an upstream credential | Keys are bound to pools; the data plane exposes no admin routes; no endpoint returns a credential, except the raw key of an opt-in vend account to a key scoped to its pool ([Key vending](#key-vending)); `GET /v1/models` and `GET /v1/models/:id` are scoped to the key's reachable accounts — an out-of-scope id renders the same `404` as one that does not exist anywhere, never a distinguishable "exists but not yours"; per-key rate limit and body cap |
| **Any router key holder, against the Agent-SDK path** | Induce the model to call a host-executing built-in tool (`bash`, `read`, `write`, `edit`, `glob`, `grep`) and run commands on the router host — reading `ENCRYPTION_KEY` and the Postgres credentials out of the environment, and every Account's `CLAUDE_CONFIG_DIR` off the volume | The SDK is invoked in **passthrough-only tool mode**: host-executing built-ins are disabled by an **explicit allowlist naming them**, and tool calls are forwarded to the client to execute. See [Tool execution on the Agent-SDK path](#tool-execution-on-the-agent-sdk-path) — this is the highest-severity item in this document |
| **Compromised agent** (its key is stolen) | Burn subscription quota; exfiltrate the upstream credential it is using | Revoke that one key — no upstream credential rotates. The agent never holds one: credentials exist only inside the driver's outbound request, or inside the SDK subprocess's own config directory. Per-key rate limits bound the burn |
| **Router key scoped to a vend pool** (stolen, or a careless app) | Lease every key in that pool and use it directly against the platform, outside the router's view | See [Key vending](#key-vending): only `pools` scope may lease, only that pool's keys are reachable, every lease is audited; revoking the router key stops new leases, and rotating the platform key is the only way to take back one already handed out |
| **A stranger with no credential** | Get an operator to approve a key for them; fill the router with requests that wait for one | The approval page shows the code to compare, who asks and from where, and what approving grants; every approval is a named, revocable, audited key; requests are bounded in total and per address. See [Connecting a client by URL](#connecting-a-client-by-url) |
| **Read access to the Postgres database** (dump, replica, stolen volume) | Lift upstream tokens and router keys | Every credential column and every key value is AES-256-GCM ciphertext. The key is `ENCRYPTION_KEY` from the environment, never in the database, never in a dump |
| **Read access to the `CLAUDE_CONFIG_DIR` volume** | Lift live Claude subscription credentials | This is the one credential store the database does *not* hold. It is secret material: restricted file mode, non-root owner, backed up and permissioned like the DB dump. See below |
| **Read access to logs** | Harvest secrets from request/error output | Redaction is on by default and is a tested unit. Bodies are not logged; an upstream's error message is, [cut short](#what-is-stored-and-what-is-not). No credential appears in any error returned to a client |
| **Network attacker** | Intercept keys or tokens in flight; forge admin requests | HTTPS assumed in front; `Secure` + `httpOnly` + `SameSite=Strict` cookies; CSRF token on every mutating admin request; upstream calls are TLS to pinned hosts |
| **Operator** (you) | Mistakes: leaking `ENCRYPTION_KEY`, exposing the admin plane, losing the volume | Boot-time validation with loud failure; hardening checklist below; audit events for every admin-plane mutation |

## Tool execution on the Agent-SDK path

**The Claude Agent SDK executes tools on the machine it runs on, and that machine is the router.**
Its built-ins — `bash`, `read`, `write`, `edit`, `glob`, `grep` and the rest — are real operations on
the host filesystem and shell, not model output. Left reachable, they are **arbitrary command
execution on the router host for anyone holding any router key**: `ENCRYPTION_KEY` and the Postgres
credentials out of the process environment, the database behind them, and every Account's
`CLAUDE_CONFIG_DIR` off the volume. No admin credential, no network position, and no other bug is
required — one prompt that gets the model to call `bash` is the whole compromise.
[Meridian](https://github.com/rynfar/meridian) ships host tool execution because it is a single-user
local proxy, where running commands on the user's own machine is the feature. For a multi-tenant
router it is remote code execution, and the two situations must not be confused
([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §7).

| Rule | |
|---|---|
| Mode | **Passthrough-only.** The SDK never executes a tool on our behalf, in any configuration, for any Account, for any key |
| How built-ins are disabled | An **explicit allowlist that names the tools permitted to run** — never a blocklist, never a default, never "we don't pass tools so it won't". A blocklist fails open the day the SDK ships a new built-in; a default is not a decision. The allowlist is one reviewed constant, and adding a name to it is a security change. It lives in `providers/claude-sdk/allowlist.ts`, is **empty** today because passthrough is the only supported mode, and is applied twice in `options.ts`: as `allowedTools`, and as a deny-by-default `canUseTool` gate. `permissionMode: "dontAsk"` closes the third path — a call that reaches neither is denied rather than parked on a prompt nobody is there to answer |
| Where tools run | On the **client**. Captured `tool_use` calls are forwarded to the caller exactly as on the HTTP path, and the caller executes them. This is what a router should do regardless of security: the client is the thing that owns the user's filesystem, working directory, and consent |
| How the client's own tools are offered | Registered on an **in-process MCP server whose handlers refuse and do nothing** (`providers/claude-sdk/tools/`). The registration is a *declaration* surface — it exists so the model emits a well-formed `tool_use` — and it reaches `mcpServers`, never `allowedTools`. A `PreToolUse` hook denies and records every call before the SDK dispatches it; `canUseTool` denies the same names independently, because a hook's deny bypasses it and must therefore add to that gate rather than replace it. The SDK's *internal MCP* execution mode, where the in-process server really runs `bash`/`read`/`write` on this host, is disqualified permanently, not deferred |
| Anthropic server tools | Not reachable either — the SDK cannot emit `server_tool_use`, and a declared one is never registered. The SDK transport refuses the request naming the field (`claude-sdk:server-tool-unsupported`), retryably, so the chain may serve it on an account that relays it to Anthropic natively (fast mode, an API key); none of this touches the allowlist |
| Regression gate | A test asserts that a request attempting to invoke a host-executing tool is **rejected**. It is a **security regression gate, not a nicety**: it fails the build, and it is not skipped, quarantined, or relaxed to make an unrelated change pass |

### Subprocess isolation — `settingSources: []`

The SDK subprocess is launched with `settingSources: []` **explicitly set**. Omitted, the CLI loads
the host's user, project, and local settings and pulls the **router host's own `CLAUDE.md`** into the
system prompt — ambient configuration from our machine, or from one tenant's context, entering
another key holder's request. That is a cross-tenant leak, not untidiness. It reads like dead code
because its effect is an absence; it is an isolation guarantee and must not be deleted as cleanup.
Same class as stripping inherited `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`
from the subprocess environment, which also prevents it from looping back through our own router.

The subprocess environment is an **explicit allowlist** (`providers/claude-sdk/env.ts`
`ALLOWED_ENV_NAMES` / `ALLOWED_ENV_PREFIXES`): path and identity (`PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`), locale and time zone (`LANG`, `LANGUAGE`, `LC_*`, `TZ`), `TERM`, temp
directories, the CA bundle (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`) and the proxy
settings the CLI needs to reach Anthropic. Everything else is dropped by default. It used to be a
strip list, and it passed `USAGE_REPORT_DISCORD_WEBHOOK_URL` plus any operator-level secret it did
not name (`PGPASSWORD`, `GITHUB_TOKEN`, `NODE_OPTIONS`; 101 finding 05.3). The `ANTHROPIC_*` prefix
and the named router secrets are still stripped on top, so the two mechanisms fail independently.
A test asserts that no variable the router's own env schema reads reaches the child. The proxy
variables are the one deliberate pass-through of operator configuration, and a proxy URL with
userinfo carries that credential to the child. Each `query()` call site is enumerated by a second
gate (`test/integration/claude-sdk-query-sites.test.ts`): every value import from the Agent SDK is
named by file, every `query()` importer builds its options from `isolatedOptions` /
`createQueryLaunch`, and no source passes `bypassPermissions`, `allowDangerouslySkipPermissions` or
a non-empty `settingSources`.

Every SDK query also sets `verbatimPrompts: true`: client messages stay literal, without CLI
slash-command dispatch or `@path` host-file expansion. On the shipped CLI this also skips turn-start
attachments such as MCP resource mentions, nested `CLAUDE.md` files, and skill listings. This option
requires Claude Code 2.1.248 or newer, including custom CLI overrides; the pinned SDK ships 2.1.358.
It does not disable attachments between tool calls, so the independent tool-denial and
environment-isolation gates remain required.
The subprocess `cwd` is one **neutral workspace** — `<CLAUDE_CONFIG_ROOT>/workspace`, shared by
every inference launch — and never an Account's `CLAUDE_CONFIG_DIR`. The CLI stamps its working
directory into the environment context it advertises to the model, so running in the config
directory disclosed a router path and the Account's internal id to the client's model, and
misdescribed where the client's tools run. Isolation lives in the `CLAUDE_CONFIG_DIR` *environment
variable*, which stays per-Account and which every spawn fence enforces (`owner-launch.ts`; the
guardian child no longer `fchdir`s into it either — `native/config-owner.c`). Login spawns still run
in the Account's own directory: no model sees their output. A regression test asserts the
advertised context contains neither the Account id nor the config-dir path
(`test/unit/claude-sdk/advertised-workdir.test.ts`, issue #296).

Dispatch, idle queries, and account test probes share these options and assert them in regression
tests.

## What is stored, and what is not

**The router stores counters, credentials and configuration. It never stores prompts or answers** (owner
ruling, 2026-12-26). No table has a column for either.

| Where | What it holds |
|---|---|
| Usage rows, one per upstream attempt | Ids of the key, account and pool; provider and model name; API surface; token counts; estimated cost; timings; status, outcome and error class. Also two values the client chose: its session header and its `x-request-id`, as sent |
| Session rows | Which account holds a conversation. For Claude subscriptions also SHA-256 hashes of its messages, to tell a continued conversation from an edited one. A client that sends no session header is known by a hash of the conversation's opening. Never text. Removed after `RETENTION_SESSIONS_HOURS` without use |
| Configuration | Accounts, pools, keys, price overrides. Credentials and key values are encrypted ([below](#secrets-at-rest)) |
| Audit events | Who changed what in the admin plane, from which address and browser |
| Key leases | Which key leased which vended key and when, and up to 500 characters the app sent about it, with credentials scrubbed |

What expires when: [09-deployment.md](09-deployment.md#cleanups--retention).

**Conversation text can still end up in these places:**

| Place | When | Limit |
|---|---|---|
| Claude transcripts on the `claude-config` volume, in cleartext | A Claude subscription request goes through the Agent SDK. The `claude` CLI writes the conversation to `projects/` under that account's `CLAUDE_CONFIG_DIR`, to resume it on the next turn. When another account takes over, the transcript is copied there | Deleted once `RETENTION_SDK_TRANSCRIPT_HOURS` (24) pass without a turn; the sweep runs every `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES` (60). Direct HTTP ([fast mode](claude-fast-mode.md)) writes none, and with `CLAUDE_FAST_ONLY=true` no client request uses the SDK. Fast mode needs the amd64 image: on arm64 every subscription request uses the SDK |
| The log | An upstream refuses a request. Bodies are never logged, but the line quotes the upstream's own error message, and an upstream may repeat part of the request in it | Credentials are scrubbed first, then the quote is cut to `LOG_REASON_MAX_CHARS` (200). An error object in a line is cut at 500 characters |
| Your error tracker | Only with `SENTRY_DSN` set, for `5xx` errors | Scrubbed like the log. No headers, bodies or variables are collected |
| Memory | The last translated turn of a conversation, so the next one is not translated again | `TRANSLATION_REUSE_IDLE_SECONDS` (600) without a turn, `TRANSLATION_REUSE_MAX_BYTES` in all; `0` keeps none |

What the provider keeps is between you and the provider. [Free hosts](../free.md) often train on prompts.

## Secrets at rest

| | |
|---|---|
| Algorithm | AES-256-GCM, unique random nonce per record, authenticated |
| Key source | `ENCRYPTION_KEY` — 32 bytes, base64-encoded, from the environment only |
| Encrypted (in Postgres) | Upstream credentials (API keys, access tokens, **refresh tokens**) **and** router API key values |
| Not encrypted | Labels, model alias maps, pool membership, usage records, audit events, key display prefixes |
| Outside the database | The per-Account `CLAUDE_CONFIG_DIR` volume, which holds live Claude subscription credentials in the SDK's own format. We do not encrypt or manage it — we permission and back it up as the secret it is |
| Boot | Zod-validated at startup. Missing, malformed, or short → the process exits non-zero naming the variable. Never generated on the fly, never defaulted |

**The trade-off, stated plainly:** because router keys are encrypted rather than hashed (see below),
`ENCRYPTION_KEY` protects both halves of the system — the credentials going out *and* the keys coming
in. **It is the single most important secret in the deployment.** A database dump alone is not a
compromise; a database dump *plus* `ENCRYPTION_KEY` is a total one. Store it outside the database and
its backups, keep it out of the compose file if your environment offers a secret store, and treat
losing it as losing every credential in the router.

**Claude subscriptions have no bearer-token database column.** The SDK owns login and refresh
inside the selected Account's `CLAUDE_CONFIG_DIR`. Inference uses fast mode by default
(`CLAUDE_FAST_MODE=true`). Set both fast flags to `false` for SDK-only inference. In fast mode the router reads only
that Account's access token, expiry and device/account identity under the metadata ownership fence,
uses it only at the fixed HTTPS Messages endpoint and caches the read in memory under the
[fast-mode ownership and invalidation rules](claude-fast-mode.md#authentication-and-fallback). It never follows
redirects or forwards client authentication.
Missing/near-expiry credentials trigger SDK fallback or, with fast-only enabled, account failover.
The router replaces raw provider errors with its own messages. Only the CLI rotates refresh tokens.
The config-directory volume remains live credential material. See [fast mode](claude-fast-mode.md).

**A conversation's last translated turn stays in memory after its request**, for at most
`TRANSLATION_REUSE_IDLE_SECONDS`, so the next turn does not translate the transcript again. It is
never written or logged, and it serves only a request that already carries the same content itself
([06-protocol-translation.md](06-protocol-translation.md#the-next-turn-of-a-conversation)).
`TRANSLATION_REUSE_MAX_BYTES=0` keeps nothing.

### Subscription storage ownership

Production constructs the configured storage adapter, not just an injected test adapter. Every
subscription operation requires a ready account lease and its fencing generation. First allocation
acquires that lease and allocates persistent storage before native directory provisioning; it does
not require an already-ready directory. Reattachment retains the assigned directory and credentials,
not an empty replacement. Local guardians and metadata callbacks drain before attachment or lease
release. Uncertain retirement refuses readiness and release.

Lease authority and filesystem exclusion are distinct, and the lease is the outer fence over the
local one: the Postgres row decides which replica may own an account, the native `flock` decides
which process on this host writes the directory. Neither substitutes for the other. Database-time
mutations compare the owner and generation while holding the row lock, and expired owners cannot
renew, mark ready, drain or release. A session bound to a foreign owner is refused without reading
that owner's credential, transcript or session: the non-owner path drops the candidate before
selection rather than reaching the CLI. Release preserves the generation for the next acquisition.
Local admission uses a conservative monotonic deadline; native supervision must independently
enforce its deadline and control-channel loss, refusing stale activation before CLI execution and
retiring descendant writers. Neither JavaScript cancellation nor a Postgres lease can revoke a paused
remote host's filesystem access. That requires the storage authority below.

Default `CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT=local` generates a persistent volume identity in
`.replica-storage-identity` and holds a root-wide local kernel lock through the native guardian.
That lock protects single-node use only. It is never proof that a remote writer is excluded;
shared RWX storage, a configured identity and lease expiry are not remote fencing. The lock file
is validated before it is trusted: a regular file owned by the router uid at mode `0600` with
`nlink` 1, so a symlink, hardlink or group/world-readable lock is refused rather than shared.

`exclusive-reattach` constructs an executable adapter from
`CLAUDE_OWNERSHIP_ATTACHMENT_HELPER_PATH`, with the configured storage identity. The executable runs
without arguments or inherited environment. Its stdin receives one newline-terminated JSON object:

```json
{"version":1,"operation":"confirm","root":"/persistent/claude","accountId":"<account UUID>","owner":"<lease owner UUID>","generation":"42","identity":"<persistent storage identity>"}
```

`operation` is `confirm` for attachment or `allocate` for first allocation. `generation` is a decimal
string, not a JSON number. The helper must exit successfully within
`CLAUDE_OWNERSHIP_OPERATION_TIMEOUT_MS` and write one JSON receipt on stdout within 2048 bytes,
echoing `version`, `operation`, `accountId`, `owner`, `generation` and `identity`, plus
`"exclusive":true`. Extra diagnostic stdout is invalid. Stderr is discarded; no credential belongs
in either stream. Timeout, failed exit or mismatched receipt refuses attachment.

The helper is a trusted storage authority, not a script that merely echoes the input. It must
enforce external writer exclusion for that generation before confirming, and retain persistent
allocation history so `allocate` cannot replace previously assigned storage with an empty directory.
Attachment proof (an externally enforced receipt) is what authorizes takeover: a TTL, an expired
row, a shared path or an echoing helper is never proof of exclusive attachment, because a paused
host keeps writing after its lease lapses. Allocation must create the anchored account directory
and its matching `.storage-identity` marker; the router validates both and reconfirms exclusion
before publishing readiness. The receipt alone cannot implement these storage guarantees.

Deployments remain **single-replica** pending the broader distributed-state proofs described in
[09-deployment.md](09-deployment.md). This contract does not claim live two-replica validation or
completion of sibling distributed-state work.

That is also why a directory outliving its Account is a security defect and not a housekeeping one.
Deleting an Account removes its directory, but interrupted deletion can leave live subscription
credentials behind that nothing will rotate, revoke, or notice. The `config_dir_reap` scheduled
task removes them only under the account's ownership fence, guarded so
the sweep can never cost more than the leak it prevents: only names that are account ids are ever
candidates, only after `RETENTION_ORPHAN_CONFIG_DIR_HOURS` unclaimed, and the volume is surveyed
before the accounts table is read, so a row written mid-sweep can only ever *save* a directory.
See [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md#credential-lifecycle-per-account).

Envelope format — every ciphertext record carries its own metadata. Five dot-separated segments,
unpadded base64url (`.` never occurs in base64url, so the split is unambiguous):

```
v1.<keyId>.<nonce>.<authTag>.<ciphertext>
```

Stored in one `text` column. An earlier draft of this doc specified a JSON object with an `alg`
field; the implementation is the compact string above and it is what the code does.

- **The key id is present from day one** even though only one key exists. **Key rotation is
  `DEFERRED`** — but the envelope must never be simplified away, because rotation without a key id
  means re-encrypting blind.
- **`v1.<keyId>` is bound as the GCM additional authenticated data.** A record therefore cannot be
  re-labelled with a different version or key id and still verify.
- **There is deliberately no `alg` field.** The version tag already pins the algorithm, and a
  caller-selectable algorithm is a downgrade vector.
- An unknown version or key id is **refused before decryption is attempted**, rather than tried
  against the one key we hold.
- Segment shapes are validated (and nonce/tag byte lengths checked) before any bytes reach the
  cipher, so malformed input fails as a `CredentialDecryptError` rather than inside OpenSSL.

## Secrets in transit

| Concern | Rule |
|---|---|
| Front door | HTTPS terminated by a reverse proxy in front. The container speaks plain HTTP on its own port and is not meant to be published directly |
| `TRUST_PROXY` | When set, `X-Forwarded-For` / `X-Forwarded-Proto` are honored for client IP (rate limiting, throttling, audit) and scheme. Off by default — an untrusted forwarded header is a rate-limit bypass. The client IP is the entry `TRUST_PROXY_HOPS` (default 1) from the **right** of `X-Forwarded-For` — the one our own proxies appended — never the leftmost, which an appending proxy leaves client-chosen; a header with fewer entries falls back to the socket peer, and the port a proxy appends to an entry (`203.0.113.7:4711`, `[2001:db8::1]:4711`) is dropped, so a new connection is not a new throttle bucket (`services/admin-auth/clientIp.ts`) |
| Cookies | `httpOnly` + `SameSite=Strict` always; `Secure` + `__Host-` by default, dropped together only under `SESSION_COOKIE_INSECURE` for a plain-HTTP LAN install (warned at boot — see [04-api-keys-and-access.md](04-api-keys-and-access.md#session-cookie)). No cookie on data-plane routes |
| Upstream | TLS to the pinned base URLs in [03-providers.md](03-providers.md). Plaintext only where the operator configured an `http` endpoint (a local `ollama` or `*-compatible`). No proxy-through of client-supplied upstream URLs. A stored credential stays with the origin it was given for: an edit that moves the account to another origin must bring the credential |
| Egress proxy | `accounts.egress_proxy` holds one proxy URL per Account, sealed with `ENCRYPTION_KEY` like `auth_material`. Views, audit rows and errors carry `host:port` only, and a proxy failure is reported with a fixed message because a fetch error can quote the URL. `WEBSHARE_API_KEY` is an operator secret, stripped from every subprocess |

## Outbound webhook URLs (Discord delivery, #229)

`USAGE_REPORT_DISCORD_WEBHOOK_URL` is a credential by a different route: anyone holding
`/webhooks/<id>/<token>` can post to the channel. It is never stored in the database — it lives in
the environment only, like `ENCRYPTION_KEY` — and the rules below hold it:

- **Redaction by shape.** The log redactor recognizes the URL whole — id and token path segment
  included — across `discord.com`, `discordapp.com`, the `ptb.`/`canary.` hosts, an optional
  `/api/v<N>/` prefix and the `?wait=` / `?thread_id=` query suffixes. A delivery failure is exactly
  where a URL likes to appear (a fetch error message, a Discord error body), so the shape is
  scrubbed from log lines, HTTP error bodies, `usage_reports.last_error`, scheduler persisted-error
  text, and the Sentry event (`beforeSend` runs the same `redact()`). A table-driven redaction test
  pins every host/path/query form, and an end-to-end leak test asserts the full URL appears in none
  of those surfaces when the stub webhook throws a fetch error naming it.
- **Never echoed, never foreign.** Env validation accepts only an `https` URL on `discord.com`,
  `discordapp.com`, `ptb.discord.com` or `canary.discord.com` whose path starts with
  `/api/webhooks/` — exactly the shape the redactor recognizes. An `http` URL, a proxied or
  otherwise non-Discord host, or a wrong path refuses boot by name, with a static message that
  never interpolates the value: a URL the redactor cannot recognize would otherwise leak
  unredacted into `last_error`, log lines and Sentry.
- **Never rendered.** The Settings screen shows whether a webhook is configured (yes/no) and the
  last delivered time. The URL never enters a view, an API response, or the audit log.
- **No real call in CI.** Tests stub the webhook; no suite contacts Discord.

## Router API keys

| Property | Decision |
|---|---|
| Name | Required, human-chosen ("sebastian-laptop", "ci-agent-3"). A key you cannot name is a key you will not dare revoke |
| Format | `mar_live_` + a random suffix from a CSPRNG, ≥ 128 bits of entropy, printable/copy-safe |
| Storage | AES-256-GCM ciphertext, plus a short **display prefix** stored in clear and indexed |
| Verification | Prefix lookup selects one row → decrypt → constant-time compare. One decrypt, not a table scan, not a linear sweep |
| Accepted as | `Authorization: Bearer mar_live_…` and `x-api-key: mar_live_…` |
| Retrievable | Yes — the admin can view and copy a key again at any time |

**Named and retrievable, not hashed — deliberate, and here is what it costs.** An operator running a
fleet of agents needs to look a key up later, by name, without rotating it and reconfiguring every
agent; the admin can view and copy any key at any time. That convenience means the router can
reconstruct plaintext keys, so the strength of every key reduces to the strength of `ENCRYPTION_KEY`
— a hash-only design would survive a database leak even with that key compromised. **This is the
decision that makes `ENCRYPTION_KEY` the single most important secret in the deployment: it now
protects the upstream credentials going out and the router keys coming in.** We take the trade
knowingly and pay for it with encryption at rest for key values, an audit event on every view
(`key.revealed`), per-key rate limits, and revocation: at once on the replica that serves it, within
a bound on the others ([how fast](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect)). The UI still shows a
newly minted key inline with a copy button — retrieval is the recovery path, not the normal one.

## Admin plane

Login attempt budgets live in Postgres, shared across replicas and restarts, separately for local
passwords, OIDC starts and OIDC callbacks. Atomic admission charges before work; storage failure
refuses authentication without a memory fallback. Keys are hashed IPs (IPv6 /64). Tracking capacity
is shared per namespace; live failures are never evicted to admit new sources. Password hashing
concurrency remains a per-process CPU guard, reserved before awaiting shared admission.

| Element | Rule |
|---|---|
| Identity | One principal. OIDC admits the configured emails, or whoever carries the required claims, all as that one admin; the local password runs as `local-admin`. No user table |
| Authentication | Generic OIDC discovery + authorization code + PKCE S256 — the signed ID token must match issuer, audience, nonce, timestamps and a verified email, plus the configured gates: the list of admin emails, the required claims, or both, and an optional subject pin — **or** the optional local admin password: an argon2id hash in Postgres set by `bin/admin set-password`, off by default. Boot requires at least one. See [13-admin-oidc.md](13-admin-oidc.md) |
| Break glass | `ADMIN_API_TOKEN` authenticates the same admin API without a browser and is audited separately as `admin-api-token` |
| Session | Either login issues an httpOnly, `SameSite=Strict`, `Secure`, `__Host-` cookie with a bounded lifetime — the *same* session record; the password door is a second way to obtain it, not a second model. Logout invalidates server-side. `SESSION_COOKIE_INSECURE` drops `Secure`+`__Host-` for a plain-HTTP install and nothing else |
| CSRF | A token is required on every mutating admin request. `SameSite=Strict` is the belt; the token is the braces |
| Throttling | Local-password attempts are throttled per client IP on the login-throttle seam and lock after `ADMIN_LOGIN_MAX_ATTEMPTS`. Every rejection — wrong password, unconfigured door, locked address — returns one sentence, byte-identical to the OIDC callback's, so a prober cannot tell them apart |
| MFA | For OIDC, enrollment and MFA policy belong to the IdP. The local password has no second factor — which is exactly why it is loopback-only by default |
| Console assets | The built SPA is served from `WEB_ROOT` at the root, mounted **last** and never for a path under `/api`, `/v1`, `/healthz`, `/readyz` or `/metrics`. Only a console screen's path (`routes/console-paths.ts`) gets the page, always from one fixed filename, and only `/assets/*` is read from disk by the request's path. Everything else is a `404`: a `200` for `/env` or `/credentials.json` told every scanner the file existed, and a stale tab importing a vanished bundle needs a `404` to know to reload. A path that escapes the root, or that the filesystem cannot name at all (a NUL byte, past `PATH_MAX`), is a `404` too — never a file outside the root, and never a `500` an unauthenticated caller can mint on demand |
| Page headers | Every page a browser renders from the router carries `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` (`routes/page-headers.ts`). The console may load its own origin's files and nothing else (`default-src 'self'; img-src 'self' data:`, the `data:` being its icon): no inline script and no inline style, so neither may be added to `apps/web/index.html`. The two callback pages admit only their own style and their own redirect script, by hash. Both forbid framing, `<base>` and plugins. The data plane and the admin API render nothing and carry none of these |

### Admin OIDC

The browser starts at `GET /api/admin/auth/oidc/start`. The router fetches the issuer's discovery document, requires advertised PKCE S256 support, creates one-shot state with a nonce and encrypted verifier, and redirects to the authorization endpoint. The callback consumes state before validating the principal, exchanges the code with the same redirect URI and verifier, verifies the RS256 ID token against the issuer's JWKS, then applies the email list, the required claims and the optional subject pin, whichever are set.

The callback route is public by necessity: a cross-site top-level redirect cannot carry the `SameSite=Strict` admin cookie. Its authority is the high-entropy, short-lived, single-use state plus PKCE and nonce — not an existing session. Every rejection is collapsed to one operator-facing sentence. The server may log a bounded diagnostic kind, but never a token, code, state, verifier, client secret, or claim payload.

The IdP must put `email` and `email_verified` in the signed ID token. A provider that serves those claims only from userinfo must enable its “userinfo in ID token” setting; accepting a second, unsigned-or-differently-bound principal response would widen the security boundary for no benefit.

The admin plane may be internet-facing when HTTPS and this OIDC contract protect it. That posture does not turn the router into multi-tenant SaaS: everyone the configured emails or claims admit is the same one admin, with no roles.

### The local admin password, and what enabling it costs

`bin/admin set-password` opens a second door: a password-only login at `POST /api/admin/auth/login`, whose credential is an argon2id hash in the `admin_credentials` table. Enabling it buys independence from an IdP; what it costs, stated plainly:

- **It is a guessing surface OIDC does not have.** An OIDC login is a signed assertion from a third party an attacker must compromise; a password is a secret an attacker can grind at from the network. The bounds on that grind are the argon2id cost per attempt, the per-IP throttle and lockout, the one generic failure sentence, and the `admin.login_failed` audit trail — mitigations, not removal. An IdP-issued session carries none of this surface.
- **It has no MFA.** Whatever second-factor policy the IdP enforces stops existing the moment the password door is open: the two doors are peers, and an attacker takes the weaker one. This is the entire reason for the fail-closed rule — boot refuses while a hash row exists and `PUBLIC_URL` is not loopback, with `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC` as the named, boot-warned opt-out.
- **A database dump now contains something grindable.** Every other credential column is AES-256-GCM ciphertext, useless without `ENCRYPTION_KEY`; the argon2id hash is deliberately one-way instead, so a dump yields a hash to attack offline at argon2id cost rather than plaintext. A weak password shortens that attack — the verb's 12-character floor exists for this.
- **It never appears anywhere else.** Not in `.env`, a compose file, an image layer, a log line, or an API response — asserted by a redaction test. That is the specific flaw that killed `ADMIN_PASSWORD` (#42), and the design exists to keep it dead.

Recovery is re-running `bin/admin set-password`; `bin/admin delete-password` closes the door. Neither touches `ADMIN_API_TOKEN`, which remains the script break-glass.

**The two credential spaces are completely separate.** A router key authenticates the data plane and
nothing else: it is never accepted on an admin route, cannot mint or read keys, cannot list accounts,
and cannot reach `/api/admin/**`. There is no scope, no flag, and no configuration that promotes a router
key into the admin plane. Conversely, an admin session is not accepted on `/v1/**`.

## Redaction

| Rule | |
|---|---|
| Default-on | The redactor runs on every log record, not at call sites. Forgetting to redact is not a possible mistake |
| Catches by field name | `Authorization` / `Proxy-Authorization` / `Cookie` / `Set-Cookie` / `x-api-key` / `x-goog-api-key` / `x-goog-user-project`, anything containing `password`, `secret`, `token`, `credential`, `verifier`, OAuth `code`, `state`, `code_verifier` |
| Catches by value shape | `mar_live_…`, `sk-…`, `sk_live_…` / `sk_test_…` (Kubeez, the first vend platform), `Bearer …`, any JWT (`eyJ….….…` — a ChatGPT/Codex access token is one), URL userinfo (`postgres://user:pass@host`; a password holding an unencoded `/` too, up to 256 characters and holding none of `:` `?` `#` `&` `=` `"` except base64 `=` padding before the `@`), a credential in a query string (a parameter name ending in `key` / `token` / `secret` / `password` — `api_key`, `access_token` — or `passwd` / `pwd` / `code` / `code_verifier` / `state`; a whole OAuth callback URL logged as one value), `AIza…`, `gh[pousr]_…` / `github_pat_…`, `xai-…`, `gsk_…`, `csk-…`, `oc_sk_…`, `nvapi-…`, `tgp_v1_…` / `tgo_v1_…` (Together), and a provider key-management URL's key hash (`…/keys/<32+ hex>` → `…/keys/[REDACTED]`; OpenRouter's key-limit refusal quotes `https://openrouter.ai/workspaces/<ws>/keys/<64 hex>`). The hash identifies the credential, so it is credential material under non-negotiable 3; the provider and workspace path stay. A key is found right after a JSON or percent escape too (`\n`, `\u0022`, `%22`), as in an upstream error quoted raw |
| Query before userinfo | Both redactors first scrub ambiguous `scheme://X:Y?…@…` text, keeping only the scheme. `Y` may be numeric: `postgres://user:1234?key=1@host` and `postgres://user:pw?TAIL@host` both become `postgres://[REDACTED]`. This also sacrifices host:port diagnostics for an @-bearing query with no intervening path, since it cannot be distinguished safely from userinfo. The scrub stops at a nested `scheme://`: a tail that is a URL of its own (`postgres://u:p?x=@postgres://v:a"…"@db`) is handed to the query and userinfo rules, so its own credential is scrubbed and only its host survives — swallowing it whole took the `://` with it and left the nested password in the clear, where the previous release had removed it. Otherwise the query rule runs before userinfo and consumes credential values whole, including their @ tails; neither later userinfo rule crosses `?`. No-port inputs `postgres://db?password=Ab:cd@ef` and `postgres://db?password=x@y` keep their endpoint and no secret tail. A DSN without a query keeps its host |
| Keeps the diagnostic | A connection string keeps its host and a URL keeps its path — only the credential inside is replaced. Everything else is replaced whole. One price: a URL with a port and an `@` later in its path (`https://host:8080/a@b`, `https://registry.npmjs.org:443/@scope/pkg`) loses its host and port, because a password may hold an unencoded `/`. The boot-path scrubber (`scrubCredentials` in `packages/core`) pays one more: it now redacts query parameter names it ignored before, so a `?job_key=build-42` on a migration line is logged as `?job_key=[REDACTED]` — over-redaction, and the house's accepted trade. Both redactors take the same parameter names, so what one scrubs the other cannot expose |
| Failed statements | A database error quotes the values its statement was bound to, which may be an OAuth `state` or a credential envelope. The error handler drops them from the error and every cause before anything is logged or captured (`logging/query-error.ts`); the statement and the stack stay. Text that was already flattened loses everything after `params: `, because a value may hold a newline or a line shaped like a stack frame |
| Tested unit | Pure function, its own test file, with one assertion per secret shape and a nested case three levels deep. A new provider credential shape means a new fixture. `apps/api/test/unit/redact-differential.test.ts` freezes the pre-fix pattern sets of both redactors and compares old against new over a seeded corpus, so a rule change that quietly drops coverage fails the build |
| Bodies | Request and response bodies are never logged, at any level. Prompts are user data. The one way text gets in is an upstream's own error message, cut short: [What is stored, and what is not](#what-is-stored-and-what-is-not) |
| Client-facing errors | No credential, no token fragment and no decrypted material ever appears in an error returned to a client. Accounts are named by an opaque id (`acct_…`) and a provider id, and by their label where the error's own sentence says it, so a person knows which one is out or needs a new login. Only accounts in the key's scope are named. Do not put anything private in a label — see [06-protocol-translation.md](06-protocol-translation.md) |

## OAuth flow safety

The connect and reconnect flows are described in [03-providers.md](03-providers.md). Their security
rules:

| Rule | |
|---|---|
| PKCE | Every authorization-code flow uses PKCE. The `code_verifier` is generated and kept **server-side** and never reaches the browser |
| `state` | One-shot, single-use, high-entropy, generated server-side, bound to a specific pending account row |
| TTL | `state` + verifier expire after **10 minutes**; the janitor purges them (see [09-deployment.md](09-deployment.md)) |
| Rejection | A mismatched, expired, already-consumed, or unbound `state` is rejected outright — no partial exchange, no retry with the same value |
| Pending rows | The pending account row exists before the redirect and is cleaned up if the flow never completes. No half-created accounts |
| Both modes | Redirect capture and manual `code#state` paste converge on the same server-side exchange step and the same checks |
| Display | Tokens, refresh tokens, and codes are never rendered in the UI after exchange |
| At rest | The verifier is an AES-256-GCM envelope; the `state` is stored as-is, because it is the lookup key a callback presents and a value the database must match cannot also be ciphertext |
| Uniform rejection | Unknown, consumed, expired, unbound, and bound-elsewhere all answer the same sentence. A callback that explains *why* it refused is a probe oracle |

Claude subscription login uses a separate, admin-authenticated paste flow. The account-bound
subprocess owns PKCE and performs the exchange. The router compares exposed `state` on legacy URLs
and relies on the original subprocess's PKCE session for the CLI's opaque short URLs.

**The redirect callback is unguarded, and that is the design.** A provider's redirect is a
cross-site top-level navigation, so the `__Host-`/`SameSite=Strict` admin session cookie is not sent
with it and a guard would refuse every real callback. The one-shot `state` is the authorization: 256
bits minted server-side minutes earlier, bound to one Account row, redeemable once. It is mounted at
its own published path (`PUBLIC_URL + /admin/accounts/oauth/callback`), it reaches exactly one
service call, and the page it answers escapes everything it renders.

Consume **then** check: the `state` is redeemed before the binding is judged, so a wrong guess burns
it rather than leaving it available for another try. Claude subscriptions do the same with their
pending login ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §3.1).

## Dependency advisories

The router ships a resolved dependency tree, and a tree is a supply chain: every package in it runs
inside the API process, with `ENCRYPTION_KEY` and the Postgres credentials in reach. `bin/advisory`
asks the live advisory database — OSV.dev, `https://api.osv.dev` — about the resolved packages in
`bun.lock` (npm ecosystem). Workspace entries are excluded: `…@workspace:packages/core` is this
repository, not a published dependency, and querying it would be asking about ourselves.

**The assessment is live.** No committed report stands in for it: the answer comes from the
database at the moment the check runs, so an advisory published today is visible to the next run
without anything in this repository changing.

Three outcomes, three exit codes, never conflated:

| Outcome | Exit | Meaning |
|---|---|---|
| `clean` | 0 | The assessment completed and found no advisory |
| `finding` | 1 | The assessment completed and found at least one advisory — **any** advisory fails, whatever its severity and whatever fix is available |
| `unavailable` | 2 | The assessment did not complete: a network error, a non-2xx after the retries, an unparsable body, a query/result count mismatch, or an unparsable lockfile |

**An unavailable assessment is red, and it is never a clean pass.** Exit 2 is not exit 0 with a
warning attached: a gate that could not reach the database has proved nothing about the
dependencies, and reporting it as clean would let a broken network read as a safe tree. A red
"unknown" beats a green "clean". The three outcomes stay apart in the exit code, in the report's
`status` field and in the printed summary.

The report file is written on **every** outcome — clean, finding and unavailable alike — so each
run leaves evidence of what was assessed and of what was found. CI uploads it as the
`advisory-report` artifact, and the job summary names the assessment status.

**The check needs the network, and is deliberately not part of `bin/check`.** `bin/check` is the
local gate — lint, typecheck, tests, build — and none of it needs an outbound call, so it keeps
working on a machine with no internet. The advisory assessment is a CI job of its own
(`advisory` in `.github/workflows/ci.yml`) instead, where a network failure is a red job and not a
developer's afternoon.

The three outcomes are covered by tests against a local fixture server, using a synthetic package
name and a synthetic advisory id. No real vulnerable dependency was added to `bun.lock` or to any
manifest, and no test reaches the real OSV service.

**The `overrides` block in the root `package.json` is the remediation half of this gate.** It holds a
transitive package on a version the advisory database records as clean where its consumer's own
declared range resolves to a flagged one:

| Pinned | Advisory that holds below it | Leaves when |
|---|---|---|
| `@sentry/bundler-plugins>glob` `15.0.15` | GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq, GHSA-w4g8-mp59-hhc3 | Sentry accepts a patched glob release in its own range. Starting with 15.0.16, Ignore.ignored calls isDirectory(), which Sentry 11.24.0’s upload filter omits. |
| `parse5` `8.1.1` | GHSA-wp8c-jm64-5g84 | the Solid Babel plugin accepts a patched version; it requires 7.x |
| `@modelcontextprotocol/sdk>hono` `4.13.26` | GHSA-fchq-xxfc-3c5m: path confusion in the AWS Lambda adapters, which the router does not use; fixed in 4.13.26 | the MCP SDK's range resolves to a patched 4.x |
| `@esbuild-kit/core-utils>esbuild` `0.25.12` | GHSA-67mh-4wv8-2f99: any website can send requests to the dev server and read the responses; fixed in 0.25.0 | `drizzle-kit` drops that toolchain |

A pin may jump out of the range its consumer declares, because the fix can lie outside it. Reverting
one "back into range" re-opens the advisory, and this gate is what catches that.

Twelve more pins left on 2026-12-22: without them the kept lockfile resolved the same versions, a
fresh resolve was `clean` too, and six of them held a package below its latest patch.

Two rules keep the block honest:

- **A pin is never silent.** It arrives with a row above, or a CHANGELOG entry naming its advisory.
- **A pin leaves when the range clears.** When a consumer's own declared range resolves only clean
  versions again, the pin goes and ordinary resolution takes over. `bin/advisory` after any manifest
  change is what proves the tree stayed clean either way.

## Key vending

Owner ruling 2026-12-06 (`sebyx07`) amends non-negotiable 3: the raw key of an opt-in
`generic-key` account leaves the router in the `POST /v1/leases` `201` body, to a router key whose
scope is `pools` and contains that pool. Spec: [14-key-vending.md](14-key-vending.md).

| Boundary | Holds because |
|---|---|
| Only non-LLM keys vend | Only `generic-key` is vendable; it has no driver, vend accounts are left out of the warm routing catalog at load, and egress refuses `vend` besides. An LLM credential has no path to a lease, and a vend key no path into inference |
| Only narrow keys lease | A key not scoped to `pools` is refused `403` before any lookup, so it cannot even learn whether a pool exists; then unknown pool `404`, then pool outside the scope `403`. The same order guards `status` and `events`. A pin (`accountId`) must name a vend account of that pool, else `403`; a pin on a non-ready account needs a lease this same key held on it within `VEND_LEASE_RETENTION_DAYS`, else `403`, so a pin cannot be used to pull a parked key a key never had |
| One place on the wire | The `201` body. Errors, logs, audit `detail`, admin routes (`/api/admin/pools/:id/leases`, `/vend-status`) and the console carry account ids and labels only. A test asserts a lease issuance logs no credential, and the redactor carries the platform's value shape |
| Audit trail | `lease.issued` and `lease.reported` in `audit_events`, `actor` = the router key's name, `actorKind: "router_key"`: pool, account, lease id, and on a report the new `accountState`. A report's free-text `detail` is app input and may quote a platform error that echoes the key, so it is redacted before it is stored: the account's own credential first, then the redactor's value patterns. Who held which key when is answerable after the fact |

Threat notes:

- **A leaked router key scoped to a vend pool exposes every key in that pool.** Keep those scopes
  narrow: one router key per app, scoped to the one vend pool it needs, never mixed with LLM pools
  it does not need. Revoking the router key stops new leases; it cannot recall a leased key.
- **A lease is not a revocation handle.** The TTL is cooperative — an app that ignores it keeps a
  working key. Containment after a leak is rotating the key at the platform and editing the account.
- **Reports are trusted input from a key holder.** Only the key that holds an *active* lease can
  report on it (`410` otherwise, `404` for another key's), but a hostile or buggy app can still park
  a good key (`exhausted`, `invalid`). The blast radius is availability inside that pool only; `vend_refill`,
  the bounded re-test, Re-check now and re-keying are the exits, and every report is audited with its key.
- **The refill probe is a GET of the balance only.** It never spends credit and never sends the key
  anywhere but the account's own `baseUrl`, directly — it ignores any egress proxy. Moving a vend
  account's `baseUrl` to another origin without a new `credential` is refused, so the console cannot
  redirect a stored key to a host of its choosing.

## Connecting a client by URL

`/v1/connect/*` ([04](04-api-keys-and-access.md#connecting-a-client-by-url)) is unauthenticated by
nature: a client asks there for its first credential. It has no off switch. An anonymous caller can
only cause a bounded entry in memory; a key exists only once a signed-in operator approves one, which
the same operator could do on the Keys page with the same effect. Where nobody can sign in, the paths
are a `404`.

| Boundary | Holds because |
|---|---|
| Only an operator mints | The approval is an admin route: session and CSRF token, or `ADMIN_API_TOKEN`. A router key is refused there as on the whole plane |
| Only the asking client gets the key | It is handed to whoever presents the **device code**, 256 random bits only that client was given, together with the `client_id` that started. The router keeps a lookup slice and a SHA-256 digest, and compares in constant time |
| It is handed over once | The poll that finds the approval ends the request before it answers, so two polls cannot both have the key |
| The value is nowhere on the way | Between approval and poll only the key's id is held. The approval's answer, the log and the audit rows carry no value; every answer here is `Cache-Control: no-store` |
| The trail | `key.created` under the operator, naming the client, machine and address that asked (`requestedBy`); `key.delivered` as `anonymous`, from the address that fetched it; `connect.denied`. Asking and polling write no row: an anonymous caller would control how many |

Threat notes:

- **Phishing is what is left, and the page is the defence.** Anyone can start a login and send an
  operator its link; the operator's own sign-in then makes the approval genuine
  ([RFC 8628 §5.4](https://www.rfc-editor.org/rfc/rfc8628#section-5.4)). So `/connect` shows the code
  to compare with the terminal, the client and machine **as claimed**, the address the router itself
  saw, and when; it says to approve only a login you started. **The page opens with everything chosen**
  (owner decision 2026-12-25; 2.100.0 preselected nothing). A forced choice is not what stops this
  attack: an operator who did not start a login and approves it anyway picks a scope as readily as they
  press a button. Comparing the code is, so that stays first on the page. What a mistake costs is bounded
  instead: the key ends after `CONNECT_KEY_TTL_DAYS` unless the approver says otherwise, is under the
  OpenRouter price ceiling where one is configured, and cannot lease a vend pool's keys. The names
  are the stranger's to choose: 80 characters, none of them control, invisible, blank or text-reordering, so
  they cannot dress up the page around them. A key approved by mistake is on the Keys page and on the
  audit log, and revoking it ends it.
- **Guessing a user code gains nothing.** Eight letters of twenty are 2.5 × 10¹⁰ codes, but the bound
  is not the size: only a signed-in operator can look one up or decide it, and it never yields a key.
  Unknown, decided and expired codes are one answer.
- **A code cannot be fixed on a victim in advance.** The router draws both codes, never the caller. A
  user code still held is not drawn again, and what a request says about itself is frozen when it
  starts, so the page cannot be shown one client and approve another.
- **Flooding is capped, not prevented.** `CONNECT_MAX_PENDING_PER_ADDRESS` (an IPv6 /48, what one line is
  handed at most, counts as one address) and `CONNECT_MAX_PENDING` bound memory; expired requests are swept by the next one that
  asks, with no timer. An attacker with enough addresses can hold every place, and then new logins
  get `429` until they expire: minting on the Keys page still works, and so does every existing key.
  Without `TRUST_PROXY` behind a proxy, every client counts as the proxy.
- **The answer that carries the key can be lost.** A connection that drops there leaves a key nobody
  holds. It is not sent again: the operator sees it on the Keys page, never used, and revokes it.
- **Discovery repeats the request's `Host` when `PUBLIC_URL` is unset.** A caller that forges it
  misleads itself alone, and no cache may keep the answer. Set `PUBLIC_URL` on a published router.

## Blast radius

| If this leaks | Then |
|---|---|
| One router key | That key's pools can be used until it is revoked, and through another replica for a bounded time after ([how fast a revoke takes effect](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect)). Revocation affects nothing else. No upstream credential rotates — unless the key is scoped to a vend pool: then every key in that pool may already have been leased, and each is rotated at the platform |
| **A host-executing SDK tool becomes reachable** (the allowlist regresses) | Everything, from any valid key, without touching the admin plane: `ENCRYPTION_KEY` and `DATABASE_URL` read from the process environment, the database decrypted with them, every Account's `CLAUDE_CONFIG_DIR`, and code execution on the host itself. Strictly worse than any leak below it, because it produces them all. This is why the allowlist is explicit and why a test gates it |
| The database alone (dump, replica, volume) | Metadata, usage history, and audit trail are exposed. Credentials and key values are ciphertext — not usable |
| `ENCRYPTION_KEY` alone | Nothing, without the database |
| **Database + `ENCRYPTION_KEY`** | Total compromise: every upstream credential and every router key. Rotate upstream credentials, re-auth every OAuth account, mint new keys, and rotate `ENCRYPTION_KEY` |
| The `CLAUDE_CONFIG_DIR` volume | Every Claude subscription it holds, immediately and without `ENCRYPTION_KEY` — the credentials are live in the SDK's own format — and the recent [Agent-SDK transcripts](#what-is-stored-and-what-is-not). Recovery is re-running the SDK login for each affected Account, which invalidates the old directory |
| A compromised IdP admin or the configured OIDC principal | Full control of the admin plane: keys can be read and minted, accounts read (but not their credentials — no endpoint returns them). Revoke the IdP session/credential and rotate the OIDC client secret if the client was affected |
| The local admin password | The same full control of the admin plane as a compromised OIDC principal. Rotate with `bin/admin set-password` (or close the door with `bin/admin delete-password`); both delete every password-login session in the same run. A restart does **not** end sessions — they are Postgres rows. Running replicas drop a deleted session within `ADMIN_SESSION_REVALIDATE_SECONDS` |
| Logs | Request ids, session ids, model names, token counts, key names, account ids and labels, client addresses on admin lines. No credentials and no bodies; at most the first characters of an upstream's error message |
| An admin session cookie | Admin-plane access until the session expires or is invalidated: logout, `bin/admin revoke-sessions [--user <email>]`, a password change for `local-admin`, or removing the email from `ADMIN_OIDC_ADMIN_EMAIL` (re-checked on every request) |

## Hardening checklist

For operators, at deploy time:

- Publish the admin plane only behind a reverse proxy that terminates HTTPS. An internet-facing console
  is supported when the documented OIDC flow protects it; a private network, VPN, or IP allowlist is
  optional defense in depth, not an architectural requirement. Do not publish the container port.
- Register the exact OIDC callback URI, require PKCE S256, and make the IdP include verified email in
  the signed ID token. Set `ADMIN_OIDC_ADMIN_SUBJECT` as an additional immutable pin when practical.
  Gate on `ADMIN_OIDC_REQUIRED_CLAIMS` alone only when the IdP client itself restricts who can
  authenticate and the claim is IdP-controlled — otherwise keep `ADMIN_OIDC_ADMIN_EMAIL` set too.
  Enforce MFA and account-recovery policy at the IdP. See [13-admin-oidc.md](13-admin-oidc.md).
- Reach for the local admin password only when an IdP is genuinely not available, and treat it as
  own-machine scope: leave `PUBLIC_URL` unset or loopback so the boot refusal stands, pick a password
  well over the 12-character floor (a database dump of its hash is grindable offline), and never set
  `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC` for an internet-facing console — that combination is precisely the
  guessing surface OIDC exists to avoid. See the cost statement in
  [07-security.md](#the-local-admin-password-and-what-enabling-it-costs).
- Keep `ADMIN_API_TOKEN` in a secret store and prove the break-glass path before an IdP outage. Rotate
  it by changing the value and restarting.
- Generate `ENCRYPTION_KEY` from a CSPRNG (32 bytes, base64). Store it in a secret store if you have
  one. Never commit it. Never reuse it across deployments.
- Back up the Postgres database (`pg_dump` or a volume snapshot) — and back up `ENCRYPTION_KEY`
  separately, somewhere the database backup is not. A backup of one without the other is useless; a
  backup of both in one place is the whole compromise in one file.
- **Back up the `CLAUDE_CONFIG_DIR` volume as secret material, not as data.** It holds live Claude
  subscription credentials, and `ENCRYPTION_KEY` does not protect it. Mode `0700` on the directory
  tree, owned by the non-root container user, excluded from any log or metrics collection path.
  Restoring such a backup onto a database that no longer has those Accounts re-creates exactly the
  orphans `config_dir_reap` exists for; leave `RETENTION_ORPHAN_CONFIG_DIR_HOURS` long enough to
  notice, not so long the credentials sit there indefinitely.
- Do not expose the Postgres port outside the compose network; run the container as a non-root user.
- Set `TRUST_PROXY` only when a proxy you control is actually in front.
- Leave `SESSION_COOKIE_INSECURE` unset. It is only for a plain-HTTP LAN install, where the
  hardened session cookie is discarded by the browser and login silently fails; the moment HTTPS
  is in front, unset it. The router logs a `warn` naming the risk on every boot while it is on —
  and, in the other direction, a `warn` naming the variable when it sets a `Secure` cookie on a
  request that arrived over plain `http://`, so neither mistake is silent.
- Give every key a name and the narrowest pool binding that works. Revoke keys you no longer
  recognize — see [04-api-keys-and-access.md](04-api-keys-and-access.md).
- Watch the audit log and the account health panel; an unexpected `needs_reauth` or `exhausted`
  account is worth a look ([08-observability.md](08-observability.md)).
- Pin the router image by **digest**, not by tag, if your orchestrator supports it. `1.0.0` is
  immutable by convention; a digest is immutable by construction. `docker buildx imagetools inspect`
  prints the one you pulled, and the image's own `org.opencontainers.image.revision` label names the
  commit it was built from — the same sha `router_build_info{revision}` reports from inside.

### What the build itself does

Not operator actions — properties of the image, listed so a reviewer can check they still hold:

| Control | Why |
|---|---|
| `bun install --ignore-scripts`, both passes | A `postinstall` in any transitive dependency would run with the build's full context. Nothing this image ships needs one — the `claude` binary arrives as a prebuilt platform package, not as a postinstall download |
| `--frozen-lockfile` | The image resolves the dependency tree CI tested, or it fails. Never a silently different one |
| `oven/bun` pinned by version **and** index digest, both stages | A floating `:1` ships a runtime nothing tested; a mutable version tag makes a rebuild of an old release tag non-reproducible. `ci.yml`'s `BUN_VERSION` is held to the same value by a test, and each stage re-asks its base `bun --version` so a mismatched digest/tag pair fails the build |
| Non-root (`USER bun`), `CLAUDE_CONFIG_ROOT` at `0700` | See the Agent-SDK section above — that tree is cleartext subscription credentials |
| `.dockerignore` excludes `.env*`, `*.sql`/`*.dump`, `.git/`, `.claude-config/` | A build context is not a private place: everything in it is readable from the resulting image's layers |
| OCI labels declared in the `Dockerfile`, not only in CI | A locally built image still names its source, licence, version and revision — that is the image least able to explain itself later |

## Read next

| Doc | Covers |
|---|---|
| [01-architecture.md](01-architecture.md) | Where auth, decryption, and redaction sit in the request lifecycle |
| [03-providers.md](03-providers.md) | OAuth constants, refresh, and the `needs_reauth` state |
| [04-api-keys-and-access.md](04-api-keys-and-access.md) | Key lifecycle, scopes, pool binding, rate limits |
| [09-deployment.md](09-deployment.md) | Env validation, volume layout, retention knobs |
| [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | Why the database holds no Claude bearer token, how the per-Account config dirs work, and the tool-passthrough mechanics in full (§7) |

## Transport and authentication boundaries

Upstream HTTP requests use manual redirect handling. Any 3xx ends that attempt as a transport failure; credentials and prompts never follow a redirect, including a same-origin redirect. Only `accept`, `content-type`, `anthropic-beta`, `anthropic-version`, `openai-beta`, and `x-request-id` client headers may reach a provider; driver-owned authentication and account headers are applied last. Responses expose only `content-type`, `retry-after`, and `cache-control`, plus router-owned headers. Connection-nominated hop-by-hop fields are dropped even when otherwise allowlisted.

Error bodies are read up to `UPSTREAM_ERROR_MAX_BYTES` (64 KiB by default). Oversized bodies are cancelled and replaced entirely, so a truncated credential prefix cannot escape. Both dialect paths redact known credential patterns, sensitive JSON fields, and the exact selected account credential and private driver-header values (including account-routing IDs) before logging or returning errors. Successful response bytes remain untouched.

Local key-cache invalidation fences pending repository and scope loads as well as completed cache entries. Identical pending verifications share one load; expired or invalidated results cannot be installed in the cache. Other replicas follow within the bounds under [How fast a revoke takes effect](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect).

Password verification reserves per-IP admission and a global `ADMIN_LOGIN_MAX_CONCURRENT` slot before expensive hashing. `ADMIN_LOGIN_MAX_TRACKED_IPS` bounds source tracking and refuses new sources when saturated. OIDC starts consume per-IP admission before discovery or state persistence. Discovery, token exchange, and JWKS reads use `ADMIN_OIDC_REQUEST_TIMEOUT_MS`; ID tokens validate issue time and the authorized party for multiple audiences.

The repository's debugger configuration contains no login credential. Operators must supply authentication at runtime; removing the old literal does not rotate historical copies. Issue #87 tracks operational rotation and session invalidation.

### Private authorization and observation state

Account lifecycle/recovery versions, durable authorization-attempt id, provider account identity and ciphertext remain internal. Explicit DTO mapping exposes none of them. Browser authorization begin captures current lifecycle in the same transaction that retires earlier pending states and installs the new attempt id. Completion must match both lifecycle and attempt, including after a state has already been consumed; cancellation invalidates an exchanged-but-uncommitted attempt. Legacy account pending states without lifecycle capture are rejected; admin OIDC states remain compatible.

Claude metadata reads capture private durable row facts before reading the file, batch-loading list subjects on the admin plane. Their cache is scoped to lifecycle/ciphertext/status, and a blank result can park only the exact observed active row. No metadata read extracts or forwards SDK token contents. A reconnect during disk I/O invalidates the old result's status write. Committed status/credential changes cross the local routing barrier before audit failures can obscure coherence.
