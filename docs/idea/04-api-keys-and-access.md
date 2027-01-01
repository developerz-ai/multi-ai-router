# API Keys and Access

Status: **implemented**, except where a row says otherwise — the two planes, admin auth with CSRF
and OIDC callback throttling, key mint/reveal/revoke, both header styles, and scope enforced as an
intersection all work, as does `GET /api/admin/usage`. Per-key rate limits use process-local memory
by default or shared admission (required for `exclusive-reattach`). `/api/admin/settings` reads the deployment's configuration and edits the price-override
table; the retention windows and the log level are environment variables and are shown, not
editable. Connect/reconnect is built for both logins — the
`claude` CLI's own for Claude subscriptions, and the authorization-code flow the router drives for
the reverse-engineered OAuth providers, including its redirect callback.

## Two planes

The router has exactly two credential spaces. They never overlap.

| Plane | Who | Credential | Surface | Protects |
|---|---|---|---|---|
| **Admin plane** | the single operator, through a browser | session cookie, issued at login | `/api/admin/**` + the SPA | configuration: accounts, pools, keys, settings |
| **Admin plane, no browser** | scripts, CI, agents | `ADMIN_API_TOKEN` bearer | `/api/admin/**` | the same configuration, driven programmatically |
| **Data plane** | clients and agents (Claude Code, Codex CLI, Cline, …) | router API key `mar_live_…` | `/v1/**` | inference traffic |

A router API key **cannot** reach the admin plane, ever — not with a scope, not with a flag, not
under any configuration. A session cookie is not accepted on `/v1/**`. Separate credential
spaces, separate middleware, separate failure modes.

The middle row is two credentials into **one** plane, not a third plane: same routes, same
services, same audit trail. Only how the caller proves who it is differs.

### Driving the admin API without a browser

The admin plane has always been an ordinary REST API — what it had no way to accept was a caller
with no cookie jar. `ADMIN_API_TOKEN` is that credential, and it is the same answer `METRICS_TOKEN`
gives Prometheus: one static bearer the operator sets, compared in constant time.

```bash
export MAR=https://router.example.com
export TOK=$ADMIN_API_TOKEN

curl -s $MAR/api/admin/auth/session -H "Authorization: Bearer $TOK"
# {"username":"admin-api-token","csrfToken":"","issuedAt":"…","expiresAt":null}

curl -s -X POST $MAR/api/admin/accounts -H "Authorization: Bearer $TOK" \
  -H 'content-type: application/json' \
  -d '{"label":"glm-prod","provider":"zai","credential":"…"}'
```

Every route in [Admin API route groups](#admin-api-route-groups) accepts it, reads and writes
alike.

| Rule | Why |
|---|---|
| **Unset by default** | No token means the plane is browser-only, exactly as it was. This adds a credential; it does not enable one. |
| **Refused under 32 characters, at boot** | Every browser sign-in is IP-throttled before OIDC state or code exchange. A static bearer is not: it is checked and answered on every request, forever, at whatever rate the network allows. Length is the only thing bounding that budget. |
| **Refused if it begins `mar_live_`, at boot** | The guard rejects that prefix as a data-plane credential *before* any comparison, so such a token would authenticate nothing while looking correct. Refusing it at boot turns a silent dead end into a message naming the variable. |
| **No CSRF token required** | CSRF defends against a browser attaching *ambient* authority to a request the user did not intend. A bearer token is not ambient — no browser sends it cross-site on its own — and demanding one would be unsatisfiable anyway, since minting a CSRF token requires the login this credential exists to avoid. |
| **Never expires; `POST /logout` refuses it** | It is a variable, not a session. Answering `logged_out` would report a revocation that did not happen and leave the caller holding a credential it believes it surrendered. Rotation is: change the value, restart. |
| **Audited as `admin-api-token`** | Not as the OIDC principal. An operator reading the audit feed has to be able to tell a console login from a script, because revoking the two is a different action. |

### Naming the caller: `X-Admin-Actor`

One `ADMIN_API_TOKEN` is shared by every script and agent that drives the plane, so `admin-api-token`
alone cannot say which of them made a change. On 2026-11-18 a batch through the token emptied a pool,
revoked five keys and deleted two pools, and nothing could name its caller. Every caller declares
itself in one header:

```bash
curl -s -X DELETE $MAR/api/admin/pools/$POOL -H "Authorization: Bearer $TOK" \
  -H 'X-Admin-Actor: infra router client for ivann'
```

| Rule | Why |
|---|---|
| **Suggested format: `<agent or script> for <person>`** | `agent ops-seat-slice02 for sebyx07`, `bin/router-sync for ivann`. The first half names the program, so a runaway loop is findable; the second names the human it acts for, who is the one to ask. Free text, not parsed: any string is accepted. |
| **Self-reported, never authentication** | The header is never read to decide anything. It cannot widen, narrow or replace the credential, and a wrong name is not refused. What verifies it is recorded beside it: the credential (`actor`, `actor_kind`), the client address (`client_ip`, resolved under `TRUST_PROXY` / `TRUST_PROXY_HOPS`) and the user agent. A name that disagrees with its address is the finding. |
| **Optional** | A call without it is let in and recorded with no declared name (`actor_says` null). Callers opt in; nothing breaks for one that has not yet. |
| **Trimmed, redacted, capped at 200 characters** | It goes through the log redactor before it is stored, and an auth scheme (`Bearer …`, `Basic …`) is redacted whatever follows it, so a credential pasted into it is written as `[REDACTED]`. |
| **Sent by a browser session too, if it likes** | A console session is already named by its SSO email; the header adds nothing the session does not, and is recorded the same way when present. |

Where it is read back: every audit row (`actor_says`), `GET /api/admin/audit` (`actorSays`, and
`?actor=` for everything one credential did), the console's audit log ("Who"), and the `says` field
of the request's one log line — including a change the route refused (a `409`) that wrote no audit
row; a request the guard itself refused logs only its address
([08 § Structured logging](08-observability.md#structured-logging)).

## Admin authentication

A single admin principal. It is asserted either by an OpenID Connect provider or by the optional local admin password — an argon2id hash in Postgres set by `bin/admin set-password`, off by default, and fail-closed on a non-loopback `PUBLIC_URL`. No router user table either way. The full relying-party contract, the password door, and provider setup live in [13-admin-oidc.md](13-admin-oidc.md).

| Variable | Meaning |
|---|---|
| `ADMIN_OIDC_ISSUER_URL` | Exact issuer used for discovery and the `iss` check. |
| `ADMIN_OIDC_CLIENT_ID` | OIDC client and expected ID-token audience. |
| `ADMIN_OIDC_CLIENT_SECRET` | Confidential-client secret; optional for public clients. PKCE remains mandatory. |
| `ADMIN_OIDC_REDIRECT_URI` | Exact registered callback URI. |
| `ADMIN_OIDC_ADMIN_EMAIL` | This, `ADMIN_OIDC_REQUIRED_CLAIMS`, or both. Comma-separated; a verified `email` claim in the ID token must match one entry, case-insensitively. |
| `ADMIN_OIDC_REQUIRED_CLAIMS` | This, `ADMIN_OIDC_ADMIN_EMAIL`, or both. Comma-separated `name=value` pairs every one of which the verified ID token must satisfy; see [13-admin-oidc.md](13-admin-oidc.md#trusting-the-idps-user-gating). |
| `ADMIN_OIDC_ADMIN_SUBJECT` | Optional stricter exact match against `sub`. |

The only password-shaped credential is the optional local admin password above; the router keeps no TOTP secret. TOTP, passkeys, MFA policy, enrollment, and account recovery belong to the configured IdP — which is exactly why the password door, having no second factor, is loopback-only by default. Adding a second factor *after* the router-issued session would be a separate design decision, not a deferred field.

`GET /api/admin/auth/oidc/start` is IP-throttled before it creates state. The callback consumes one-shot state, verifies PKCE, nonce, signature, standard claims, verified email, and the configured principal pins, then issues the same bounded session described below. Every callback rejection uses one generic response. Detailed diagnostics stay server-side.

`ADMIN_API_TOKEN` remains the independent break-glass path. It is not a browser session and is audited as `admin-api-token`.

### Session cookie

| Property | Value | Why |
|---|---|---|
| `httpOnly` | always | no script can read it |
| `SameSite` | `Strict` | no cross-site submission carries it |
| `Path` | `/` | SPA and API share an origin |
| `Secure` | default | HTTPS is assumed in front (reverse proxy) |
| `__Host-` prefix | default | host-only, `Path=/`, `Secure` — enforced by the *browser*. What stops a sibling subdomain planting a session cookie on this origin |
| Lifetime | sliding idle window (`ADMIN_SESSION_IDLE_MINUTES`, default 43200 — 30 d) under a hard absolute cap (`ADMIN_SESSION_ABSOLUTE_HOURS`, default 720 — 30 d); the session row lives in Postgres and survives a redeploy ([13-admin-oidc.md](13-admin-oidc.md#session-lifetime-and-durability)) | Sliding alone means a stolen cookie is renewable forever by the thief; the cap turns "forever" into a bounded window. A session dies at whichever bound comes first |
| `SESSION_COOKIE_INSECURE` | `false` | The escape hatch. Set `true` to drop `Secure` **and** `__Host-`, and nothing else |

**Why the escape hatch exists.** A self-hosted router reached at `http://192.168.1.50:8080` — a
LAN install with no proxy, which is a normal way this is run — is *unusable* with the hardened
cookie: a browser silently discards a `Secure` cookie delivered over `http://`, so the OIDC callback succeeds and every request after it is `401`. `SESSION_COOKIE_INSECURE=true`
([09-deployment.md](09-deployment.md#environment-reference)) is the one supported answer.

**And the router says so.** This is the only misconfiguration on the admin plane with no HTTP
answer available: the callback is legitimate and the `401` lands on the *next* request, which
did nothing wrong. The server is the only party that sees both halves, so the OIDC callback emits a
`warn` naming `SESSION_COOKIE_INSECURE` whenever it sets a `Secure` cookie on a request that
arrived over plain `http://`. `X-Forwarded-Proto: https` suppresses it, **whether or not
`TRUST_PROXY` is set** — the asymmetry with the login throttle is deliberate: a forged
`X-Forwarded-For` earns a fresh throttle bucket, while a forged `X-Forwarded-Proto` earns only the
silencing of an advisory line, and reading it under `TRUST_PROXY` alone would warn on every
correctly-proxied install whose operator left that default off. The line is a log line and not a
field in the response body, because the wire shape of `/login` is a contract with the console.

The two attributes come off **together**, because they cannot come off separately: the `__Host-`
prefix is honored only on a cookie that also carries `Secure`. Everything that does not depend on
the transport stays on — `httpOnly`, `SameSite=Strict`, `Path=/`, the server-side session record,
and the CSRF token on every mutation. What is given up is confidentiality on the wire and the
sibling-host injection defence, which is why it defaults to off and the router logs a `warn`
naming the risk on every boot while it is on.

Flipping the flag renames the cookie, so live sessions do not survive the change — the operator
logs in again, which is the honest outcome rather than a session silently downgraded.

### CSRF and throttling

- A CSRF token is required on every **mutating** admin request (`POST`/`PATCH`/`DELETE`).
  `SameSite=Strict` is the first line; the token is the second, because one is a browser
  behavior and the other is an application invariant. Signing in again in one tab gives the browser
  a new token, so the console answers a `403 csrf_token_invalid` by re-reading the session and
  sending that write once more. The check runs before the handler, so the refused write did nothing;
  no other failure is resent.
- **OIDC start/callback throttling** on the admin plane is keyed by client IP. `GET /oidc/start`
  is charged before state is created; the callback has its own per-IP bucket, checked before the
  one-shot state is consumed and reset (with the start bucket) by a completed sign-in. IPv6
  addresses count per /64. Tunable, not
  constant — `ADMIN_LOGIN_MAX_ATTEMPTS`, `ADMIN_LOGIN_ATTEMPT_WINDOW_MINUTES`,
  `ADMIN_LOGIN_LOCKOUT_MINUTES` ([09-deployment.md](09-deployment.md#environment-reference)).
  The key is only as good as the IP, which is why `TRUST_PROXY` defaults to off: an unvetted
  `X-Forwarded-For` is a throttle bypass. With it on, the IP is the entry `TRUST_PROXY_HOPS`
  (default 1) from the right of `X-Forwarded-For`, never the client-chosen leftmost.
- OIDC failures are indistinguishable to the caller. The server log carries a bounded diagnostic kind;
  no claim, token, code, or state value is returned.

## Router API keys

The day-to-day runbook (mint, rotate, revoke, the errors a key holder sees) is [../KEYS.md](../KEYS.md); this section is the contract behind it.

### Format

```
mar_live_<random>
```

| Part | Purpose |
|---|---|
| `mar_live_` | Fixed, greppable prefix. Makes a leaked key obvious in a log, a diff, or a secret scanner. |
| `<random>` | Cryptographically secure random, URL-safe. **At least 160 bits** of entropy — brute force is not a threat model, accidental collision is not a possibility. |

Every key has a required, human-chosen **name**: `sebastian-laptop`, `ci-agent-3`,
`cline-desktop`. The name is how the operator finds the key later, and how usage is attributed
in the dashboard.

### Key visibility — encrypted, not hashed

Router keys are **stored encrypted at rest and are retrievable at any time**. The admin UI can
decrypt and re-display a key's full value on demand, as many times as the operator wants.

**Why not hashed:** an operator running a fleet of agents has to be able to look a key up later.
A hash-only store makes "which key did `ci-agent-3` get?" unanswerable, and forces a rotation —
plus a redeploy of whatever holds it — every time someone loses one. That is a bad trade for a
self-hosted, single-admin tool where the operator already holds every upstream credential in the
same database.

| Property | Choice |
|---|---|
| Storage | AES-256-GCM, the **same** `ENCRYPTION_KEY` that protects upstream credentials |
| Retrievable | yes — decrypt-and-copy from the admin UI at any time, no rotation needed |
| Hashed | no |
| Shown once | no |
| Returned by the data plane | never — only the admin plane, only to an authenticated session |
| Logs | redacted always; the redactor is tested |

**The trade-off, stated plainly:** `ENCRYPTION_KEY` now becomes the single secret protecting
*both* your upstream credentials *and* every router key. Losing it loses everything; leaking it
leaks everything. It is 32 bytes of base64, boot fails loudly if it is missing or short, and it
belongs in a secret store rather than a committed `.env`. See [07-security.md](07-security.md).

### Verification path

Presented key → **indexed lookup by display prefix** → decrypt → **constant-time compare** →
check `revoked`, `expires_at` → resolve scope → **charge the rate-limit window**.

The display prefix is a short leading slice of the key, stored in clear and indexed. It turns
verification into one row fetch and one decrypt instead of a table scan, and it is also what the
UI shows in lists (`mar_live_8f3c…`). It is too short to be useful to an attacker on its own.

The rate-limit window is charged last, and by the dispatcher rather than the verifier: a verified
key is **cached**, so a limiter living inside verification would only ever see the cache misses.

A cache miss is **one** statement: the candidate rows and their scope targets come back together
(`findUnrevokedWithTargetsByPrefix`), so a scoped key costs no more than an unscoped one.

Concurrent misses for the same key share one lookup. Pending lookups are bounded by their own
setting (`KEY_VERIFY_MAX_PENDING`, default 32 — not the cache size), and an admin invalidation
fences any older result before it can enter the cache. A fenced lookup reloads up to three times in
total. Full lookup capacity or continued invalidation returns `503` `key_verification_unavailable`
with `Retry-After: 1`; confirmed unknown, revoked, or expired keys return `401`.

Refusals are remembered in a **separate** cache (`KEY_CACHE_NEGATIVE_MAX`, `KEY_CACHE_NEGATIVE_TTL_SECONDS`;
`0` caches none): a spray of well-formed unknown keys can neither evict a verified key nor queue
more than the pending ceiling's worth of queries on the pool the rest of the router shares. Re-checks
of a key already verified are counted apart, to the same ceiling, so that spray cannot hold them up
and keep a key revoked on another replica alive.

**A warm key never waits on Postgres.** Past 80 % of `KEY_CACHE_TTL_SECONDS` a hit is answered from
memory and starts one background reload; only a key whose TTL ran out with no reload landed waits
for the lookup. When that lookup fails on a store error (Postgres restarting), or cannot start
because all `KEY_VERIFY_MAX_PENDING` re-check slots are waiting on a slow store, the last verified
copy keeps being served for up to `KEY_CACHE_STALE_ON_ERROR_SECONDS` (default 900) past its TTL;
a key with no verified copy gets `503 key_verification_unavailable` + `Retry-After`, never a `500`.
A key the store answers as gone, or one revoked on this replica, is never served stale. One revoked
on **another** replica is, until this one can ask the store again: refusing every good key while the
store is slow would be the worse failure, and the same setting bounds it (`0` serves nothing stale).

Key create, edit, revoke and delete operations commit their row, scope targets and redacted audit
record together. Key names are unique in the database (`api_keys(name)`, migration 0045): a create or rename that
clashes — including the loser of two concurrent ones — is a `409` naming the key, decided by the
index rather than by a check-then-write in the service. A successful mutation invalidates authorization before response mapping. Ordinary edits
preserve the consumed rate-limit window; revocation and deletion also discard its retained state.

### Accepted in both dialects

| Header | Style | Sent by |
|---|---|---|
| `Authorization: Bearer mar_live_…` | OpenAI | Codex CLI, Aider, OpenAI SDKs, most agents |
| `x-api-key: mar_live_…` | Anthropic | Claude Code, Anthropic SDKs |

Both are accepted on every data-plane route. **One key works for OpenAI-style and
Anthropic-style clients** — the operator never has to know which dialect a tool speaks, and a
single key can be pasted into any of them. If both headers are present and disagree, the
request is rejected rather than silently preferring one.

### Key scope

Every key carries a **scope** — the set of Accounts it may reach — in one of three forms:
`all`, one or more Pools, or an explicit Account list. It declares *what a key may use*, never
*which account it gets*; the account is the router's choice. Full detail below in
[Key scope — full vs. limited](#key-scope--full-vs-limited).

### Per-key controls

| Control | Type | Notes |
|---|---|---|
| `name` | string, required | human-chosen; unique per deployment; must not contain U+0000 (`400`) |
| Scope | `all` / pools / accounts | see above |
| Owner, owner kind | slug + `person` / `service`, optional | Who the key was issued to. A **label for usage attribution**, never a principal: no login, no role, nothing on the request path reads it. Slug rule `^[a-z0-9][a-z0-9._-]{0,63}$` |
| Tool | slug, optional | What the key is used from (`claude-code`, `ci`). Same slug rule |
| Purpose | free text, optional | Trimmed, at most 500 characters; blank stores as unset; must not contain U+0000 (`400`) |
| Rate limit | requests per window | Standalone uses an **exact sliding window** over admitted requests. [Shared key admission](09-deployment.md#shared-key-admission), required for exclusive-reattach, consumes fenced preallocated rights synchronously in memory. Only the background pump contacts the authority. Outstanding rights and settled use conservatively bound the aggregate ceiling; missing rights return `503`, confirmed exhaustion returns `429 key_rate_limited` with conservative `Retry-After`, never `quota_exhausted`. Crashes can temporarily strand allowance, never reset it. |
| Expiry | timestamp, optional | a key past expiry is rejected like a revoked one, `401` `key_revoked`, and whoever presents its exact value is told the day it expired. A new or **changed** expiry must lie in the future (`expiry_in_past`); an edit that resends the stored one is accepted, so an expired key can still be renamed or re-scoped; the console shows it as `expired`, not `active`, and does not count it among active keys |
| Revoked | flag | one-way |

All four attribution fields are nullable (a key minted before they existed is unlabelled) and `PATCH null` clears each. `GET /api/admin/keys` takes exact-match `?owner=` and `?tool=` filters, which combine; a value that is not a valid slug answers `400`, and so does any other query parameter. The convention is to name keys `<owner>/<tool>`; it is documentation, not validation, and `name` stays free text.

Per-key **spend budgets** are **DEFERRED**.

### Lifecycle

```
created (named)  ──▶  active  ──▶  revoked  ──▶  purged
                      │
                      └─ value viewable and copyable at any time
```

| Transition | Semantics |
|---|---|
| created → active | Immediate. The key works on the next request. |
| active | The value can be decrypted and re-copied from the admin UI whenever the operator needs it. Editing name, limits, or scope never changes the value — **Edit** on any key row is the console's door to `PATCH /api/admin/keys/:id`, so a wrong scope or a missing ceiling is fixed in place rather than by minting a replacement and re-issuing a value to every client holding the old one. A rate limit is not a mint-time decision: both halves are set, changed, and removed (`rateLimit: null`) from that same form. **Mint successor** on a row opens the mint form prefilled for rotation (attribution, scope, ceiling); the value is never copied and the expiry is not inherited. |
| active → revoked | At once on the replica that served the revoke, later on the others: [How fast a revoke takes effect](#how-fast-a-revoke-takes-effect). **In-flight requests finish**: the router does not tear down a stream mid-response, because a half-written response is worse than one extra completed call. Revocation is one-way; a revoked key is never reactivated. |
| active → revoked (reaped) | The one revocation no operator presses: the `pool_reap` task revokes a key scoped to Pools whose every Pool it deleted for having no member past `RETENTION_EMPTY_POOL_DAYS` ([02-domain-model.md](02-domain-model.md#pool)). Same row, same audit kind (`key.revoked`, `reason: "pool_reaped"`), same cache timing; a key with any other target is not revoked and just loses the Pool. |
| revoked → purged | 30 days after revocation (configurable), so historical usage stays joinable for a while. See [09-deployment.md](09-deployment.md). |

#### How fast a revoke takes effect

Verified keys are cached per process, so the answer depends on the replica. An edit that narrows a
key follows the same bounds.

| Replica | The revoked key stops working |
|---|---|
| The one that served the revoke | On the next request, with `401`. A single replica is always this one |
| Every other one | Within `KEY_CACHE_TTL_SECONDS` (default 60), when it checks its copy again: `401` |
| Another one that cannot check, because Postgres is down for it or so slow that every re-check slot is taken | Up to `KEY_CACHE_STALE_ON_ERROR_SECONDS` (default 900) after that TTL, so 16 minutes in all by default. Then `503` until Postgres answers, and `401` from there |

With Postgres down for the replica that is asked, the revoke itself fails and nothing has changed:
repeat it. To end a key sooner on every replica, roll them all: a restart empties the cache
([09-deployment.md](09-deployment.md#troubleshooting) has the cost).

Every mint, edit, and revocation writes an `AuditEvent`. Audit events never contain key
material. A **key reveal** in the admin UI is itself an audited read.

#### Reveal is `POST /api/admin/keys/:id/reveal`, not a `GET`

Revealing a key is semantically a read and is audited as one, but it is **the only admin endpoint
that returns a live credential**, so it goes through the mutating-method path and carries a CSRF
token like every other console action. Outside the admin plane two more return one, neither to a
browser: `POST /v1/connect/token`, once, the key an operator approved for that client
([below](#connecting-a-client-by-url)), and `POST /v1/leases`, a vend Account's key.

| Reason | Detail |
|---|---|
| A `GET` that returns a secret is one `<img src="…/reveal">` away from being interesting | Cross-site requests cannot carry the CSRF token, and `SameSite=Strict` plus a required token is two independent barriers rather than one |
| Secrets do not belong in a URL | Referrers, proxy logs, browser history, and shell history all record a path; none of them records a `POST` body |
| The cost is nothing | The SPA already sends the token on every other mutation, so the stricter verb is a header it was sending anyway |

There is still no shown-once flow and no rotate endpoint — the verb is about *how* the value is
fetched, never about *whether* it can be fetched again. It always can.

#### The value is shown with somewhere to put it

Both the mint and the reveal render the key inside a **Point your tool at it** panel: one tab per
client (Claude Code, Cursor, Codex CLI, Aider, the OpenAI SDKs, `curl`), each block pre-filled with
this deployment's base URL — `PUBLIC_URL` when the operator set one, otherwise the console's own
origin — and the key's real value. A snippet containing `YOUR_KEY_HERE` is a snippet that gets
pasted containing `YOUR_KEY_HERE`.

This holds for **every** surface that mints, not just the Keys screen. A key can also be minted
from the Overview screen's first-run walk (add an account → pool it → mint a key), and that walk
shows the same dialog rather than a reduced version of it. The operator arriving there is the one
who has never seen this router before — the one who most needs to be told which clients want the
`/v1` suffix — so putting the newcomer on a lesser block and the experienced operator on the good
one would be exactly backwards.

The suffix rule is the reason this is generated rather than written out six times: an
OpenAI-dialect client appends `/chat/completions` to what it is given and so needs `/v1` already
there, while an Anthropic-dialect one appends `/v1/messages` itself and must be handed the bare
origin. One helper owns that (`apps/web/src/lib/client-snippets.ts`), so the two cannot disagree.

#### …and the console forgets it when that panel closes

Retrievable is not the same as retained. Closing the dialog drops the plaintext from the console
entirely: the signal feeding the dialog is cleared, and the mutation that produced the value — the
mint or the reveal — is reset so TanStack's *mutation* cache stops holding its result too. That
second half is not automatic. A mutation result lives in that cache for `gcTime` (five minutes by
default) after its last observer detaches, and Solid Query 6 detaches a settled mutation at once.
So the two reveal-carrying mutations keep `gcTime: 0`, and `useCredentialMutation` additionally
keeps the value in one explicitly-owned mutation-cache entry while its dialog is open. Closing the
dialog or unmounting the screen removes that entry **and** resets the observed mutation; `gcTime:
0` or reset alone is not enough across versions. Each request carries an ownership ticket, so a
late or overlapping response cannot store a credential after close or overwrite another dialog's.

This costs nothing, because the value was never the scarce thing: reading it again is one more
audited `POST`, which is the intended price and the reason there is no shown-once flow to begin
with.

### Connecting a client by URL

A client can get its key without anyone pasting one: the person gives it the router's address, signs
in to the console they already use, and approves it there. It is OAuth 2.0's **device grant**
([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)), found by
[RFC 8414](https://www.rfc-editor.org/rfc/rfc8414) discovery, and its access token is an ordinary
router key. The device grant and not a redirect, because the client often runs on a box reached over
ssh, where no browser can call back to `localhost`.

| Step | Request | Answer |
|---|---|---|
| Find | `GET /.well-known/oauth-authorization-server` | the two endpoints below, under `PUBLIC_URL`'s origin, or the origin the request came to when that is unset |
| Ask | `POST /v1/connect/device`: `client_id` (a slug, it becomes the key's `tool`), optional `client_name`, `device_name` and `profile`, the name the client files this router under (80 characters each, no control or invisible ones). A field the router does not know is ignored | `device_code`, `user_code`, `verification_uri` (`<origin>/connect`), `verification_uri_complete`, `expires_in`, `interval` |
| Approve | the person opens `/connect` signed in, compares the code with the one in the terminal, and approves what the page opens with or narrows it | `GET /api/admin/connect/:userCode`, then `POST …/approve` or `…/deny` |
| Fetch | `POST /v1/connect/token`: `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id` | `400` `authorization_pending` until then; once, `200` `{access_token, token_type: "Bearer", expires_in, scope: "all" \| "pools" \| "accounts", key_name}`; `expires_in` is the seconds the key has left, absent when it never expires |

Both `POST`s take a form, as the RFC has it, or JSON. They answer errors in OAuth's own shape,
`{error, error_description}`, and not in a dialect's; only a body over `ADMIN_LOGIN_JSON_MAX_BYTES`
is the router's ordinary `413`.

| `error` | Means | Status |
|---|---|---|
| `authorization_pending` | nobody decided yet: poll again after `interval` | 400 |
| `slow_down` | polled sooner than `interval`: add 5 seconds to it. On `/device`: too many logins are waiting, `Retry-After` says until when | 400; `/device` 429 |
| `access_denied` | denied, or the key was revoked before it was fetched | 400 |
| `expired_token` | not approved within `CONNECT_REQUEST_TTL_SECONDS`, or approved and not fetched within twice that | 400 |
| `invalid_grant` | an unknown code, one already used, another client's, or one from before a restart | 400 |
| `invalid_request`, `unsupported_grant_type` | the request itself is wrong | 400 |
| `temporarily_unavailable` | approved, but the store did not answer: `Retry-After`, and the next poll may have it | 503 |

- **The key is an ordinary key.** Approving mints through the same service as **Mint key**: named,
  listed, scoped, editable, revocable, its value retrievable from the console at any time. `tool` is
  the `client_id`, whatever the body says.
- **One click is enough.** The page opens on **Everything** for the router's default lifetime, and says
  so beside the button; pools, accounts, another lifetime and another name are there to pick. Whoever
  starts a login from their own terminal wants to go back to it. Why that is acceptable:
  [07-security.md](07-security.md#connecting-a-client-by-url). `all` never leases a key out of a vend
  pool ([14-key-vending.md](14-key-vending.md)); that takes a `pools` scope, and the page says it.
- **The key ends.** `lifetimeDays` in the approval: 1 to 3650, `null` for never, and left out it is
  `CONNECT_KEY_TTL_DAYS` (90). A length and not an instant, so the router's clock counts it;
  `expiresAt` is a `400` there. A client that logs in again gets a new key.
- **It is under the OpenRouter price ceiling** wherever one is configured (`OPENROUTER_MAX_PRICE_*`,
  [03-providers.md](03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles)),
  though `OPENROUTER_MAX_PRICE_KEYS` cannot name a key that does not exist yet. `api_keys.via_connect`
  marks such a key. A key minted on the Keys page is capped when it is named, or when the setting is `*`.
- **The approver states the scope.** Leaving `scope` out of `POST /api/admin/keys` means `all`;
  leaving it out of an approval is a `400`, because nobody typed this key's request themselves.
- **A name already taken is a `409` and the request goes on waiting**, so the person picks another.
  The suggested one is `<person>/<client_id>[/<profile>]@<machine>`, suffixed until it is free.
- **The value goes to the client alone, in one answer.** The approval's own answer carries the key's
  view. Between the two only the key's id is held; the poll decrypts the stored value.
- **Requests live in process memory**, bounded in total and per address (`CONNECT_*`,
  [09-deployment.md](09-deployment.md)). A restart drops them and the client starts again. With more
  than one replica the client's polls and the person's approval must reach the same one.
- **A router nobody can sign in to** (no OIDC, no local password) answers `404` on all three paths,
  as a router older than this does. A client reads both as "ask for a key".

What a stranger could try with it: [07-security.md](07-security.md#connecting-a-client-by-url).

### What a key cannot do

| Cannot | Because |
|---|---|
| Reach any admin route | Separate credential space. No scope grants it. |
| See, list, or add Accounts | Configuration is admin-plane only. |
| See an upstream credential | No endpoint returns one, on either plane. |
| Choose its account | The client picks the model; the router picks the account. |
| Reveal another key | Key reveal is an admin-plane action behind the session cookie. |
| See another key's usage | `GET /v1/providers` filters by the presenting key's id. Every other usage read is admin-plane. |
| Exceed its scope | Filtering happens before policy; an out-of-scope account is never a candidate. |

What a listing **can** tell it about the accounts in its scope is a count per provider, never an id or a label:
how many there are, their statuses and billing classes, until when the router holds one out, the
mean use of each quota window over those that are neither disabled nor logged out, and for a spend cap
its size and what is left of it in dollars
([06-protocol-translation.md](06-protocol-translation.md)). Over one account the mean is that account's
own reading, and on a shared account it includes what other keys used. A key holder meets the same fact as a
`429`; where its sentence names those accounts by label, so does `error.router.accounts`
([06-protocol-translation.md](06-protocol-translation.md#the-router-error-object)). The listing says it
earlier and names nobody.

## Key scope — full vs. limited

Scope is the access-control half of the product: pooling is what makes accounts *shareable*,
scope is what makes them *shareable safely*. Three forms, all first-class — none is a degraded
version of another.

| Scope | Meaning | Typical use |
|---|---|---|
| `all` | Every `active` Account is a candidate. **Full scope.** | The operator's own laptop key — the trusted teammate. |
| *pools* | Bound to one or more Pools. Candidates are the union, in the listed order — the order is persisted (`api_key_pools.position`, written from the request's array index) and every read returns it, so the list survives the scope edit that rewrites it. Across pools a natively-serving account still outranks an aliased one, and an honored binding still outranks both ([05-routing-and-failover.md](05-routing-and-failover.md#native-before-alias)); within a pool, that pool's own routing policy applies. | **The normal case.** One agent, one budget; or a primary pool with an overflow pool behind it. |
| *accounts* | Pinned to an explicit list of Accounts, **ignoring pool membership entirely**. | "This CI agent may only ever burn the cheap OpenRouter key." "This contractor's key touches exactly one sub." |

### How scope is enforced

Scope is applied **at selection time**, not at mint time — so editing a pool, adding an account,
or disabling one takes effect on the very next request, with no key change and no re-mint.

| Rule | Statement |
|---|---|
| **Intersection, always** | The candidate set is the intersection of the pool's members and the key's scope. Both must admit an Account for it to be a candidate. |
| **Never silently widened** | A key can never reach an Account outside its scope — not because the routing policy would prefer it, not because everything in scope is cooling down or exhausted, not because a pool gained a member. No setting relaxes this. |
| **Empty set fails loudly** | A request whose scope resolves to zero candidates fails with a clear error naming the actual reason — "key `ci-agent-3` is scoped to 1 account, which is out of credits" — never a fallback to a broader set. Status code follows the cause; see [05-routing-and-failover.md](05-routing-and-failover.md). |
| **Leasing needs `pools` scope** | Key vending ([14-key-vending.md](14-key-vending.md)): `POST /v1/leases` admits a key only when its scope is `pools` and contains the named pool. Order: a non-`pools` key → `403` before any lookup; unknown pool → `404`; pool outside the scope → `403`. Same for `GET /v1/pools/:pool/status` and `/events`. Full scope never implies "may read raw keys". Keep a vend-scoped key to its one vend pool |
| **Scope precedes policy** | Filtering runs before the policy, so a policy never sees an out-of-scope account to prefer in the first place. |

### What the console shows

The operator console lists keys as three groups, **Active**, **Expired** and **Revoked**. Each card
shows its value masked by default: **Reveal** is an audited read behind the admin session, **Copy**
works without revealing it on screen, and a refused clipboard says so instead of silently losing the
copy. A revoked or expired key keeps its usage, attribution and last-use facts on the card. An
expiry inside 30 days turns amber. No card ever shows a shown-once value: keys stay retrievable.

A key card names the scope kind (`all accounts`, `pool-scoped`, `explicit accounts`) beside the
existing pool and account badges, with two **deduplicated** counts: `total` distinct accounts in
scope and `routable` of those that could serve the next request now. Both come from the same pure
set the router filters and intersects, so an account listed in two overlapping pools, or twice in
an explicit list, counts once. A spent quota, `cooling_down`, `exhausted` or missing credential
drops only the routable count; it never narrows the persisted scope. When a scope resolves to
accounts but none is routable, both the card and the mint/edit form say so. A Claude subscription
counts by its login and a keyless local endpoint always counts: neither has a stored secret to miss.
The form's pool tiles
are labeled, keyboard-selectable controls showing member status and account chips; their preview
warns before a save but submits the same `KeyScopeInput` as before and never changes a live key's
value or scope on the operator's behalf. Only minting a key whose selection holds no account at all
is blocked: that key could never serve, while an existing one must stay editable.
Saving requires loaded account data, and pool-scoped saves also require loaded pool data. Other
scopes do not wait for pools. If the required data is unavailable, the form blocks the save.

An out-of-scope Account is not "deprioritized" — as far as that key is concerned it does not
exist, including in `GET /v1/models`, which lists only the models reachable within the presenting
key's scope. What each in-scope Account contributes to that listing is its `supportedModels` seen
through its alias map — see [06-protocol-translation.md](06-protocol-translation.md#model-names).

## Admin API route groups

Paths and purpose only. Handler detail belongs in [01-architecture.md](01-architecture.md).

| Group | Purpose | Built |
|---|---|---|
| `/api/admin/auth/**` | login, logout, session probe, CSRF token | yes |
| `/api/admin/accounts/**` | upstream account CRUD, health, re-check, test, model discovery, connect/reconnect | yes — CRUD + disable + re-check + test + `POST /:id/models/discover` + `PATCH`/`PUT /:id/models`, and connect/reconnect for both flows (the `claude` CLI's login, and the authorization-code flow the router drives) |
| `/api/admin/pools/**` | pool CRUD, membership, policy, weights, priority order, overflow account | yes — CRUD, plus `POST /:id/members` and `DELETE /:id/members/:accountId` for one membership at a time; a `PATCH` is refused when stale only if it carries `revision` (see [Pool membership writes](#pool-membership-writes)) |
| `/api/admin/keys/**` | list, create, reveal, edit limits and bindings, revoke | yes |
| `/api/admin/connect/:userCode` | a client waiting for a key: who asks and from where (`GET`), `POST …/approve` with a create-key body whose `scope` is required and whose end is `lifetimeDays`, `POST …/deny`. Unknown, decided and expired codes are one `404`, `connect_request_not_found` ([Connecting a client by URL](#connecting-a-client-by-url)) | yes |
| `/api/admin/egress-proxies` | every vendor's proxies, the accounts using each, and each assigned proxy's health (`GET /`); try one (`POST /test`, `POST /accounts/:id/test`); assign, clear, and set the replace mode (`PATCH` / `DELETE /accounts/:id`, `PATCH /accounts/:id/replace`). No answer carries a proxy password or a vendor key | yes |
| `/api/admin/providers` | the static provider registry, so the console's account form is never a second copy of it | yes |
| `GET /api/admin/usage` | totals, series and breakdowns by key, account, pool, model, over a window; optional repeated `owner`, `tool`, `model`, `keyId`, `poolId`, `accountId` filters (`400` on invalid filters or unknown query keys; see [08-observability](08-observability.md#filters)) | yes |
| `GET`/`PATCH` `/api/admin/settings` | the running build's `version`, read-only [Claude transport flags and boot profile](claude-fast-mode.md#verify-a-rollout), retention knobs, log level, janitor cadence and the configured `PUBLIC_URL` (or null) read from the environment; the shipped price table with the date it was verified (`prices.shippedAsOf`) so an override is edited against the rows it replaces, and the overrides themselves read and written | yes — the `PATCH` takes the price overrides as one complete set, so the table is never half-applied, and the warm price book is refreshed before the response is written |
| `GET /api/admin/tasks` | the latest run of every scheduled task, and whether it is overdue | yes |
| `GET /api/admin/audit` | the append-only admin-plane audit feed, newest first, each event naming its caller; optional `limit`, `kind`, `subjectId` and `actor` (exact) filters (see [08-observability](08-observability.md#reading-it-back)) | yes |

Every group above accepts either admin credential — the console's session cookie, or the
`ADMIN_API_TOKEN` bearer described in [Driving the admin API without a
browser](#driving-the-admin-api-without-a-browser). The one route that distinguishes them is
`POST /api/admin/auth/logout`, which refuses the token because there is no session to end.

A `503` from the admin plane means something the router asked did not answer (a vendor or device
sign-in, a model listing that timed out or got `429`/`5xx`), and a `429` means the caller asked
again too soon; both carry `Retry-After` and `error.router.retryable: true`. A `400`/`404`/`409` is
wrong in the request and fails alike when resent. That contract is the JSON endpoints'. The OIDC
callback is a browser navigation: its `429` and `503` are HTML pages, and its `503` carries no
`Retry-After`. After a callback outage the operator starts a fresh sign-in; the consumed state
cannot be resent. Two `400`s guard a stored credential: moving an
account's `baseUrl` to another origin without the `credential` in the same request is
`credential_required_for_new_endpoint`, and an egress proxy on an account that reaches a plain
`http` endpoint with a credential is `egress_proxy_plaintext`.

### Pool membership writes

Several operators edit the same pools (multi-ai-router#580). Single-member writes are atomic; a
whole-set `PATCH` is protected only when it sends `revision`:

- `POST /api/admin/pools/:id/members` with `{ accountId, weight?, priority? }` adds one member
  (`201`, the pool). Absent tuning is the account's own. `409 already_member` if it is held,
  `409 pool_member_limit` if the pool already holds 200 (the `PATCH` cap); `404` for an unknown
  pool or account.
- `DELETE /api/admin/pools/:id/members/:accountId` removes one (`200`, the pool); `404` if it is not
  a member. Removing the overflow member clears the overflow in the same write, so the overflow is
  always one of the members.
- Each write is one SQL statement that never reads the current set, so an add racing a remove keeps
  both, and two removes from one snapshot both stick. Each records `pool.updated` with the member diff.
- Every pool view carries `revision`, an opaque token that moves on every pool write. `PATCH
  /api/admin/pools/:id` still replaces `members` as a whole set; sending the `revision` it was built
  from makes a stale write `409 pool_revision_conflict` instead of dropping or restoring another
  operator's change; the check runs under the pool's row lock. The console always sends it and, on
  that `409`, offers a reload. A `PATCH` that omits it is unguarded: it can still drop or restore a
  concurrent change, exactly as before.

The connect flow under `/api/admin/accounts` is four calls, all guarded like the rest of the plane:
`POST /:id/connect` answers with an authorization URL, `POST /:id/connect/complete` takes back the
value the authorization page left behind, `DELETE /:id/connect` abandons what is pending rather than
leaving a subprocess — or a redeemable `state` — to its TTL, and `POST /:id/reconnect` is the same
start against the same row: id, config directory, pool membership, and usage history all survive,
and only the audit kind differs (`account.reauthorized` rather than `account.connected`).

Every account read (`GET /api/admin/accounts`, `GET /api/admin/accounts/:id`) carries a
`credential` field beside `availability`:

```json
"credential": {
  "expiresAt": "2026-10-03T09:30:00.000Z",
  "subscriptionType": "max",
  "rateLimitTier": "default_claude_max_20x",
  "present": true,
  "accessTokenExpiresAt": "2026-09-05T18:00:00.000Z",
  "lastLoginAt": "2026-09-05T09:30:00.000Z",
  "renewsAt": "2026-10-03T09:30:00.000Z",
  "renewsAtSource": "reported",
  "daysUntilRenewal": 27,
  "renewalRequiredSoon": false,
  "renewalWarnDays": 5
}
```

It is **metadata about a Claude subscription's login, never the login itself**
([11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md)): `expiresAt` is when the refresh token
— and so the login — dies, read from the Account's own `CLAUDE_CONFIG_DIR` so the console can warn
before it does; `subscriptionType` and `rateLimitTier` are the plan as the CLI recorded them;
`present` is whether the file still holds tokens at all. `present: false` is a login that is already
dead or never happened, and a read that finds it against an `active` row parks the row
`needs_reauth` through the same conditional status write the auth probe uses, audited as
`account.updated`. The field is `null` for every provider that holds no config directory, and also
`null` when the file could not be read — *unknown* is not *dead*, so nothing is parked then. It is
absent on a write. The reader picks exactly those fields and drops the tokens before anything else
sees the parsed file; there is no field on the response that could hold one. Reads are cached per
account for `ADMIN_CREDENTIAL_METADATA_TTL_SECONDS`. The login-lifetime fields — `renewsAt` and its
`reported` / `estimated` / `unknown` source, `daysUntilRenewal`, `renewalRequiredSoon` against
`CLAUDE_LOGIN_RENEWAL_WARN_DAYS`, the last interactive login from the audit log, and the access
token's own expiry — are timestamps derived in `services/accounts/login-lifetime.ts`; see
[11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md).

**The same four calls serve both logins.** Which one an Account takes is read from the provider
registry, not passed by the caller, so the console has no table of provider-to-endpoint: a Claude
subscription drives the `claude` CLI ([11-anthropic-agent-sdk.md §3.1](11-anthropic-agent-sdk.md)),
every other connectable provider runs the authorization-code flow in
[03-providers.md](03-providers.md). That flow adds one route outside this group and outside the
guard — `GET /admin/accounts/oauth/callback`, the redirect capture, authorized by its one-shot
`state` and reasoned about in [07-security.md](07-security.md). No response, log, or error on any of
them carries an authorization code, a `state`, or a token.

Data-plane routes (`/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`,
`/v1/responses`, `/v1/embeddings`, `/v1/models`, `/v1/models/:id`, `/v1/catalog`, `/v1/providers`,
`/v1/free-models`) are in
[06-protocol-translation.md](06-protocol-translation.md). Operational endpoints (`/healthz`,
`/readyz`, and `/metrics`, which takes `METRICS_TOKEN` when one is set) need no router key and are covered in
[08-observability.md](08-observability.md).

## Read next

| Doc | Covers |
|---|---|
| [02-domain-model.md](02-domain-model.md) | `ApiKey` fields, relations, state machine |
| [05-routing-and-failover.md](05-routing-and-failover.md) | What the key's scope feeds into — filtering, policies, failover |
| [07-security.md](07-security.md) | Encryption at rest, redaction, rate limits, threat framing |
| [08-observability.md](08-observability.md) | Per-key usage, spend, error rate |
