<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg">
    <img alt="multi-ai-router" src="docs/assets/logo-light.svg" width="440">
  </picture>
</h1>

<p align="center"><strong>One self-hosted endpoint for every AI subscription and API key your team pays for.</strong></p>

<p align="center">
  Pool five Claude Max plans, a ChatGPT/Codex plan and a few API keys behind one OpenAI- and Anthropic-compatible address.<br>
  Hand out named keys, keep the real logins on your server, and see who spent what.
</p>

<p align="center">
  <a href="https://github.com/developerz-ai/multi-ai-router/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/developerz-ai/multi-ai-router/ci.yml?branch=main&label=CI"></a>
  <a href="https://github.com/developerz-ai/multi-ai-router/releases"><img alt="Release" src="https://img.shields.io/github/v/release/developerz-ai/multi-ai-router?sort=semver"></a>
  <a href="https://github.com/developerz-ai/multi-ai-router/pkgs/container/multi-ai-router"><img alt="Container image" src="https://img.shields.io/badge/ghcr.io-multi--ai--router-2496ED?logo=docker&logoColor=white"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-14B8A6"></a>
  <a href="https://developerz.ai"><img alt="Maintained by developerz.ai" src="https://img.shields.io/badge/maintained%20by-developerz.ai-0F172A"></a>
</p>

<p align="center"><strong>your tools → multi-ai-router → providers</strong></p>

<p align="center">
  <img alt="Operator console Overview: fleet runway headline, attention rows for a logged-out and an out-of-credit subscription, and the capacity timeline of six Claude subscriptions" src="docs/assets/screenshots/overview.png" width="900">
</p>

## What is this?

A server you run yourself, sitting between your AI tools and the companies you buy AI from. It speaks the OpenAI and Anthropic APIs, so the tools you already have do not change.

You already pay for the accounts — a few Claude subscriptions, an OpenAI key, maybe a ChatGPT plan and something cheaper for bulk work. Right now each one is pasted into a different tool on a different laptop, and only the person holding it can use it. Here you add them once, in a web console, and hand out keys of your own making instead. Your team's tools point at your server, the real logins never leave it, and each provider sees one caller instead of a dozen.

**Several accounts of the same kind is the normal case here, not a corner case.** Five Claude plans side by side should behave like one plan that rarely runs out. That is what this is for, and everything else in it exists to make that true.

```
Claude Code / OpenCode / Codex / lol / any OpenAI|Anthropic client
        │  (router-issued API key)
        ▼
   multi-ai-router  ── selects account from the key's pool, injects the real
        │              upstream credential, refreshes OAuth, records usage
        ▼
Claude Max sub · ChatGPT sub · Anthropic API · OpenRouter · z.ai · Kimi · …
```

## Why it exists

**You bought five subscriptions and can still only use one at a time.** Every AI plan has a ceiling — so many messages in five hours, so many in a week. Hit it and you stop, even when the four other plans your team pays for are sitting idle. Someone has to notice, log out, log into another account, reconfigure their editor, and lose their place. The router makes that switch itself, on the failing request, before the tool notices anything went wrong — as long as the answer had not already started coming back.

**Every tool wants the real password.** Editors, agents, CI jobs, one-off scripts — each one asks for the provider credential, and each copy is another place you have to trust and eventually rotate. Here every person and every bot gets a key you minted, which reaches only the accounts you allowed and can be switched off on its own. The real credential never leaves your server: provider keys and tokens are encrypted in its database, and a Claude subscription's login stays in a private directory the router guards as the secret it is, because Anthropic's own tooling owns that file.

**Nobody knows who spent what.** Providers bill you in one lump. The router records every upstream attempt it makes — who sent it, which account served it, which model, how many tokens, how long it took, and what it cost. That last one is an estimate: prices come from a table the image ships and you can edit, so the figure tracks published rates rather than your invoice, a subscription's usage is valued the same way and reported separately instead of being mixed into real spend, and where a provider publishes no price the router reports no cost at all rather than a zero. Under a flood the reporting queue sheds its oldest records instead of slowing a request, and counts what it dropped. "Why was last month expensive" becomes a question with an answer.

## How you use it

**As a developer**, you change two settings in the tool you already use: the address it talks to, and the key it presents. It makes no difference whether that tool speaks OpenAI's API or Anthropic's — the router answers both, and translates between them when the account that serves you speaks the other one — refusing outright, rather than approximating, the handful of requests that will not convert cleanly. Two endpoints do need a matching account rather than a translated one, token counting and embeddings, and they say so plainly when none is in reach instead of guessing a number. That aside, this is the whole integration: no library to install, nothing in your code to change. Ask for the model you always ask for and you get that model — the router never swaps in a cheaper one, and the only thing that can rename it is an alias map you wrote yourself on the account. It is served by whichever account was healthy at that moment; if one is rate-limited or out of credit, the next one picks the request up, as long as no part of the answer has arrived yet. You never hold a real provider credential.

**As an admin** — there is one admin identity, with two exceptions named below — you bring up the router and its database from the bundled Docker Compose file, open the console, and add your accounts — pasting in an API key, or signing in to a subscription through that provider's own login page. Group the accounts into pools, choose how each pool shares work, and mint a named key per person or per agent, each one limited to the accounts you pick, with its own request-rate ceiling and expiry date. The dashboard answers the daily questions: who spent what, which accounts are paused and when they come back, and which ones have run out of credit and need a human.

One thing to know before you start: the console signs you in one of two ways. The one we recommend for anything reachable by more than one machine is an identity provider you point it at — Zitadel, Keycloak, Authentik, Auth0, or anything else that follows the OIDC standard — because the sign-in guarding your console is then your IdP's, with its multi-factor and its audit trail behind it. The other is a local admin password you set on the host with `bin/admin set-password`: it is hashed with argon2id and only the hash touches Postgres, it is off by default, and the router refuses to boot with it on a non-loopback `PUBLIC_URL` unless you name the risk (`ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC`). Either one is enough; boot refuses when neither exists.

And the second exception to "one admin", stated properly because it is the one that matters: you can enable a static token for scripts and recovery, and it is a **second full-admin credential**, not a lesser one. It reaches the whole admin plane, including reading a key back out. It has no email pin, no expiry and no rate limit, and the only way to revoke it is to change the value and restart the router. Leave it unset — the default — and the single-admin claim holds exactly; set it, and its secrecy is the only thing standing in front of every account in your deployment.

> **In one sentence:** a server you host that turns all the AI accounts you already pay for into a single address your whole team can use, without ever handing anyone the real logins.

---

## 🏛️ Four pillars

| Pillar | What it means |
|---|---|
| 🏊 **Pooling is the product** | Several accounts of the same kind behind one endpoint, with load balancing, failover, and quota awareness across them. |
| 🎯 **The client picks the model, the router picks the account** | Model names pass through unchanged. No semantic routing, no "cheapest model for this prompt" logic. |
| 🔐 **Upstream credentials never leave the router** | Encrypted at rest with AES-256-GCM. No endpoint returns an upstream credential, a refresh token, or an OAuth code. The one opt-in exception is key vending: a non-LLM platform key (Kubeez first) leased to an app whose key is scoped to that pool — never an LLM credential. |
| 🔑 **One named, revocable key per human or agent** | Every key has a name, a scope (all accounts, some pools, or an explicit account list), its own rate limit and expiry — and its own usage and cost line. |

---

## 🛡️ Claude subscriptions use fast mode by default

**Fast mode is on by default** (`CLAUDE_FAST_MODE=true`). For warm Claude Max/Pro accounts on a verified Linux x64 build, the router sends requests directly to Anthropic over HTTPS. This setting changes how the router connects. It does not enable Anthropic’s paid fast inference tier.

The Claude CLI handles login and refresh in a separate `CLAUDE_CONFIG_DIR` for each account. Unless fast-only mode is enabled, the router falls back to the Agent SDK when the account or build is not ready for direct inference. Anthropic API keys use the regular HTTP driver.

Set `CLAUDE_FAST_ONLY=true` to require direct inference and fail over to another eligible account when necessary. Set both flags to `false` for SDK-only subscription inference. Check **Settings → Retention and boot settings** for the active profile. See [fast mode and fallback](docs/idea/claude-fast-mode.md).

---

## ✨ What's in the box

Marked ⏳ where the design is settled but the code is not — see [Status](#-status).

- 🔀 **Two ingress dialects** — `POST /v1/messages` (Anthropic Messages), `POST /v1/chat/completions` and `POST /v1/responses` (OpenAI), `GET /v1/models` scoped to the presenting key, plus `POST /v1/messages/count_tokens` so Claude Code can size its context before a turn and `POST /v1/embeddings` so a RAG toolchain indexes through the same endpoint it chats through.
- 🔁 **Passthrough first** — same-dialect requests swap headers and forward the body byte-for-byte, streaming included. Cross-dialect translation is implemented for every crossing between the three dialects (Anthropic, OpenAI Chat Completions, OpenAI Responses), including streaming and tool calls; its lossy edges are documented and a request that cannot be translated faithfully is refused with a `400` naming the reason, rather than approximated.
- 🧩 **Subscriptions as first-class upstreams** — Claude subscriptions with fast mode and SDK fallback, ChatGPT/Codex via OAuth + PKCE, connected from the admin UI by redirect capture *or* manual code paste, with background refresh ahead of expiry for both.
- ⚖️ **Seven load-balancing policies per pool** — sticky, round-robin, weighted, least-used, priority-failover, quota-aware, cost-tier — plus an optional overflow member (one of the pool's own accounts, held back until every other one is spent), bounded failover, and a circuit breaker.
- 🔑 **Named, retrievable keys with full or limited scope** — every key has a human-chosen name and a scope: `all` accounts, one or more pools, or an explicit account list. Stored encrypted, not hashed, so you can look a key up again without rotating it. A per-key rate limit is enforced on the request path.
- 📊 **Usage** — one record per upstream **attempt** (key, account, pool, session, model, tokens, cost, latency, TTFB, router overhead, outcome), queued in memory and batch-written off the request path, and read back by the console over any window, broken down by key, account, pool or model — with daily rollups behind it, cost estimation from an operator-editable price table, and a Prometheus `/metrics` exposition in front.
- ⏱️ **Reset visibility** — every unavailable account shows its reset as an absolute time *and* a countdown, per window for Claude subs (5-hour, 7-day, per-model), labeled as reported / estimated / unknown. Plus a manual **Re-check now**, per account or for all: providers sometimes reset early or lift a limit for everyone, and the router shouldn't sit on a stale timestamp.
- ⚡ **Performance as a stated goal** — under 5 ms added p99 on the passthrough path and zero added time-to-first-token. Streams are never buffered, passthrough bodies are never parsed, and nothing touches Postgres on the critical path: accounts and pools are read from a warm catalog, keys from a bounded cache, usage is written off-path. `bin/bench` checks both claims against a stub upstream and exits non-zero when either breaks; CI runs it and reports the delta against a committed baseline on every PR, but the job is `continue-on-error` — a shared runner's noise isn't a regression signal worth blocking a merge over, so it doesn't turn the run red (yet).
- 🖥️ **SolidJS operator console** — overview, accounts, pools, keys, usage and settings all render live data: key reveal with no shown-once flow, destructive actions that name exactly what they break, reset shown as absolute time *and* countdown labelled by how far it can be trusted, a red banner for any account out of credits, a live request feed that names the failing request by id, account and error class, and a settings screen with live price overrides, retention knobs, scheduled-task health, and the audit feed.
- 🐳 **`docker compose up -d`** — the router plus PostgreSQL 19, a healthcheck gating startup, one OIDC client (or one `bin/admin set-password` run) and one encryption key in `.env`.

---

## 🖼️ Screenshots

The console with demo data: ten accounts across five providers (six of them Claude subscriptions side by side), two pools, six keys, 30 days of traffic. Every name, key and figure in these images is fake; `bin/screenshots` regenerates them.

| | |
|---|---|
| **Overview** — the fleet runway answers "when does capacity come back?": Claude capacity left and the next reset, attention rows for what only a person can fix (a login to reconnect, a balance to top up, a login due soon), and a capacity timeline that lays each subscription's available quota windows on one time axis and marks the ones that need attention.<br><br><img alt="Overview: runway headline, three attention rows, capacity timeline of Claude subscription windows" src="docs/assets/screenshots/overview.png"> | **Accounts** — cards grouped by provider and sorted by when capacity comes back. Each card leads with its state: a countdown and absolute time for a cooling account, "Needs top-up" and no countdown for an exhausted one, a reconnect for an expired login.<br><br><img alt="Accounts: Claude subscription cards sorted by capacity return, an exhausted, a logged-out and a cooling account first" src="docs/assets/screenshots/accounts.png"> |
| **Usage** — headline tiles with metered and notional spend kept apart, then daily heatmaps for requests, metered spend and errors over 30 days, so a bad day stands out.<br><br><img alt="Usage: requests, spend, error rate and latency tiles above three 30-day calendar heatmaps" src="docs/assets/screenshots/usage.png"> | **When rate limits hit** — provider quota limits by UTC weekday and hour across the window. A recurring dark band is a schedule colliding with a provider's window.<br><br><img alt="Rate-limit heatmap: quota-exhausted attempts by weekday and UTC hour, clustered on weekday afternoons" src="docs/assets/screenshots/usage-rate-limits.png"> |
| **An account card up close** — cooling down on a spent 5-hour window: back in 47 minutes with the absolute time, each quota window's reset labelled, 7-day traffic and notional cost.<br><br><img alt="Account card: claude-max-3 cooling down, 47m countdown, spent 5h window, 7d window at 66%" src="docs/assets/screenshots/account-card.png"> | **Accounts on a phone** — the same cards in one column at 390px, with the reconnect banner and filters on top.<br><br><img alt="Accounts at 390px: reconnect banner, filters and the first account cards in one column" src="docs/assets/screenshots/accounts-mobile.png" width="260"> |
| **Pools** — each member's state and headroom at a glance; a quota-aware subscription pool overflowing to an API key, and a priority-failover chain.<br><br><img alt="Pools: claude-subs quota-aware pool and api-failover priority pool with member status" src="docs/assets/screenshots/pools.png"> | **Keys** — named, scoped, rate-limited and revealable at any time, each with its own usage and metered and notional cost.<br><br><img alt="Keys: router key cards with owner, tool, scope, 7-day usage and cost" src="docs/assets/screenshots/keys.png"> |
| **Light theme** — Overview<br><br><img alt="Overview in the light theme" src="docs/assets/screenshots/overview-light.png"> | **Light theme** — Accounts<br><br><img alt="Accounts in the light theme" src="docs/assets/screenshots/accounts-light.png"> |
| **Accounts as a list** — the same groups, filters and order with one row per account, so a 13-inch laptop screen holds the whole fleet: headline in words, 5h and 7d bars, traffic and cost, the one press each account needs.<br><br><img alt="Accounts List view at 1280px: one row per account, grouped by provider, with status headline, quota bars, usage and actions" src="docs/assets/screenshots/accounts-list.png"> | **Light theme** — Usage<br><br><img alt="Usage heatmaps in the light theme" src="docs/assets/screenshots/usage-light.png"> |

---

## 🎯 Who this is for

- **Small teams** sharing a handful of paid subscriptions instead of buying one seat per developer.
- **Fleets of AI agents** that need a stable endpoint and a revocable key each, without a credential on every box.
- **Anyone who wants accounting** — per-key and per-account usage, tokens, and cost, in one place.

Not for you if you want a semantic model picker, an agent framework, multi-tenant SaaS, or a response cache. See [`docs/idea/00-overview.md`](docs/idea/00-overview.md) for the full non-goals.

---

## 🚀 Quick start

One encryption key and one way to sign in, then start the stack. The bundled [`docker-compose.yml`](docker-compose.yml) brings up two services — the router and PostgreSQL 19 — with a healthcheck gating the router's start and `DATABASE_URL` wired in for you; it reads its secrets from `.env`, which is gitignored.

You need Docker with **Compose v2.24.0 or newer** (`docker compose version`). The compose file's `env_file` entry uses the long form (`path` + `required`), and older Compose refuses the whole file with `services.router.env_file.0 must be a string`. Compose v1 (`docker-compose`) does not read it either.

**On your own machine, with a password:**

```bash
git clone https://github.com/developerz-ai/multi-ai-router.git && cd multi-ai-router
cp .env.example .env
# Edit .env: set ENCRYPTION_KEY to what `openssl rand -base64 32` prints,
# and delete the sample ADMIN_OIDC_* lines (left in, they turn OIDC on).

docker compose run --rm --entrypoint bun router run dist/api/admin.js set-password
docker compose up -d
```

The password (12 characters or more, typed twice) comes first because the router refuses to boot with no way to sign in. That one-off container starts Postgres, applies the migrations and stores only an argon2id hash; `--entrypoint bun` makes it run the admin verb instead of the server. From a checkout with Bun the same verb is `bin/admin set-password`.

**With an identity provider:** keep the `ADMIN_OIDC_*` lines, fill them in, register the exact callback URI shown in `.env.example` at your IdP, and `docker compose up -d` is the whole start. The login page shows whichever methods exist; `GET /api/admin/auth/methods` says the same.

The admin console uses generic OIDC discovery, PKCE, and signed ID-token verification. Zitadel is production-tested; Keycloak, Authentik, and Auth0 use the same config-only contract. See [`docs/idea/13-admin-oidc.md`](docs/idea/13-admin-oidc.md) for both sign-in paths, client registration, claim requirements, and troubleshooting.

Migrations run at boot, are idempotent, and fail the boot loudly rather than starting on a half-migrated schema. Pointing `DATABASE_URL` at an existing or managed Postgres and dropping the bundled `postgres` service is a one-line change — see [`docs/idea/09-deployment.md`](docs/idea/09-deployment.md#using-an-existing-or-managed-postgres). The compose file itself is the reference, not a copy of it here: it's commented inline, and a snippet reproduced in docs would just be one more place for the two to drift apart.

Then open **<http://localhost:8080>** and sign in — **Sign in with SSO**, or the password form if you set a local password (the page shows whichever exists). The bundled Compose file publishes on `127.0.0.1` only. For a plain-HTTP LAN install, change its `ports` line and set `SESSION_COOKIE_INSECURE=true`; otherwise terminate HTTPS in front so the hardened session cookie is accepted. The router process serves the SolidJS console itself, at the same origin as the API — no second container, no static host, no CORS to configure. `/api/admin/**` is there directly if you'd rather script it.

**From three subscriptions to one pool.** An empty deployment lands on a three-step walk:

1. **Add account**, once per subscription. A Claude or ChatGPT/Codex plan connects right after: open the link it shows in a browser signed in to *that* plan (a private window for a second plan of the same provider) and paste back what the page gives you. A plan sold as an API key, such as z.ai's, takes the key: set **Billing** to *Subscription*, then press **Discover** on its card so `GET /v1/models` lists its models.
2. **New pool** with all of them. The default policy, `sticky`, keeps each conversation on one account, where its prompt cache is; when an account runs out, the next one takes over ([more on pooling](#pooling-several-subscription-accounts)).
3. **Mint key**, scoped to the pool. The mint hands you a **Point your tool at it** block already filled in with this deployment's base URL and that key's real value, one tab per client.

**Give the key a name; you can view and copy its value again at any time** via `POST /api/admin/keys/:id/reveal` — keys are stored encrypted, not hashed, because an operator running a fleet of agents needs to look one up later without rotating it.

| Env var | Required | Notes |
|---|---|---|
| `ADMIN_OIDC_ISSUER_URL` | ✅* | Exact OIDC issuer; discovery document `issuer` must match. |
| `ADMIN_OIDC_CLIENT_ID` | ✅* | OIDC client id and expected ID-token audience. |
| `ADMIN_OIDC_CLIENT_SECRET` | — | Confidential-client secret. The shipped setup uses a confidential client; omit only for an explicitly configured public client. PKCE remains mandatory. |
| `ADMIN_OIDC_REDIRECT_URI` | ✅* | Exact registered callback: `/api/admin/auth/oidc/callback`. |
| `ADMIN_OIDC_ADMIN_EMAIL` | ✅*† | Comma-separated allowlist of admin emails; the IdP must assert one of them as verified in the ID token. Still one admin principal — no users, no roles. |
| `ADMIN_OIDC_REQUIRED_CLAIMS` | ✅*† | Comma-separated `name=value` pairs (e.g. `kind=dev_user`) the verified ID token must all satisfy — admits anyone the IdP marks that way, so only for an IdP client that itself restricts who can sign in. |
| `ADMIN_OIDC_ADMIN_SUBJECT`, `ADMIN_OIDC_SCOPES`, `ADMIN_OIDC_CLOCK_SKEW_SECONDS` | — | Optional stricter `sub` pin, scopes, and clock-skew tolerance. |
| `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC` | — | Opts out of the boot refusal for a local password on a non-loopback `PUBLIC_URL`. Default off; boot warns while on. |
| `ADMIN_API_TOKEN` | — | Break-glass bearer for scripts and recovery; separate from browser sign-in. |
| `ENCRYPTION_KEY` | ✅ | 32 bytes, base64. Boot fails loudly if missing or short. Encrypts upstream credentials and router keys. |
| `DATABASE_URL` | ✅ | PostgreSQL 19 connection string (the only major CI tests). Supplied by the bundled compose file, so you don't set it by hand. |
| `PORT`, `LOG_LEVEL`, `TRUST_PROXY`, `PUBLIC_URL` | — | `PUBLIC_URL` is the router's own public address: the base URL the console fills into every client snippet, and what decides whether a local password would be exposed. Set it when the console's own origin is not what an agent machine should call — a port-forward, a tunnel, a private hostname. Falls back to that origin. |
| `ADMIN_SESSION_*`, `ADMIN_LOGIN_*` | — | Session idle/absolute windows and callback-throttle limits. |
| `CATALOG_REFRESH_SECONDS`, `KEY_CACHE_*`, `USAGE_*` | — | The request path's staleness and memory bounds. Nothing there queries Postgres, so these decide how fast it learns about a change. |
| `RETENTION_*`, `JANITOR_INTERVAL_MINUTES`, `CLAUDE_CONFIG_ROOT`, `ACCOUNT_RECHECK_COOLDOWN_SECONDS` | — | Retention windows and background-work knobs. Every one is config, never a constant. |

\* The required `ADMIN_OIDC_*` fields are all-or-nothing, and required only for the OIDC path. † At least one of the two principal gates; with both set, both must pass. The alternative is `bin/admin set-password` — one sign-in method or the other must exist, and both may be enabled at once.

Env is validated by Zod at boot; a bad config exits non-zero naming the offending variable. Run HTTPS in front — cookies are `Secure` by default. Full matrix in [`docs/idea/09-deployment.md`](docs/idea/09-deployment.md).

---

## 🚧 Status

**Every milestone through M9 has shipped: the admin API, the full data plane (same-dialect
passthrough, cross-dialect translation, and both Claude subscription transports), and the operator console are
all live.** The table is honest rather than aspirational — every declared provider has a driver, and
the one deliberate scope line (Gemini's *native* GenAI dialect, as opposed to its OpenAI-compatible
one) is named explicitly rather than silently approximated.

| Capability | State |
|---|---|
| Boot: Zod-validated env, migrations before the listener opens, `/healthz` + `/readyz` | ✅ |
| Admin auth: generic OIDC + PKCE *or* a local admin password (argon2id in Postgres, off by default), single-principal pin, bounded session + CSRF | ✅ |
| Admin API: accounts, pools (incl. overflow account), keys, provider registry | ✅ |
| Router keys: minted, named, encrypted, **retrievable** (`POST /api/admin/keys/:id/reveal`), revocable | ✅ |
| Data plane, **same-dialect passthrough**: `/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1/models` | ✅ |
| `POST /v1/messages/count_tokens` — routed, scoped and failed over like any request | ✅ passthrough to an Anthropic-dialect account; a scope where none can count (Claude subscriptions, ChatGPT/OpenAI accounts) is answered with a **labelled local estimate** (`estimated: true`), never an unlabelled one |
| `POST /v1/embeddings` — routed, scoped and failed over like any request | ✅ passthrough to an OpenAI-dialect account (either surface), or a `503` naming why none can embed; never another model's vectors |
| Routing: scope intersection, the seven policies, overflow, bounded failover, circuit breaker | ✅ |
| Warm routing catalog + off-path batched `UsageRecord` writer | ✅ |
| HTTP provider drivers: Anthropic API, OpenAI API, ChatGPT/Codex OAuth, OpenRouter, z.ai, Kimi, MiniMax, Gemini, Groq, DeepSeek, xAI, Mistral, Together, Cerebras, Kilo, NVIDIA NIM, OpenCode Go, OpenCode Console login, and the two compatible escape hatches | ✅ |
| **Cross-dialect translation** — every crossing between `anthropic`, `openai-chat`, `openai-responses`, request/response/streaming, tool calls included | ✅ an untranslatable request is refused with a `400` naming the reason |
| **Claude subscriptions** | ✅ `anthropic-oauth` accounts are served — login, per-account `CLAUDE_CONFIG_DIR`, fast mode, SDK fallback, quota, tool passthrough |
| **ChatGPT/Codex OAuth** | ✅ authorization code + PKCE, redirect *and* paste capture, and background token refresh ahead of expiry |
| **Gemini native GenAI dialect** | ⏳ deliberately deferred — the `gemini` driver ships and serves Google's OpenAI-compatibility surface; the native protocol would be a fourth dialect in the translation matrix |
| **Operator console screens** — overview, accounts, pools, keys, usage | ✅ live data end to end, including a live request feed: the last N upstream attempts with outcome, account, model and latency, so "why did my request fail" is answerable without a log tail |
| **Operator console** — settings | ✅ session, provider registry, price overrides, retention knobs, scheduled-task health, and the audit feed are all live |
| Background tasks: janitor/retention sweeps, usage rollups, OAuth-state purge, quota floor — in-process timers, one advisory lock per task | ✅ |
| **`/metrics`** | ✅ Prometheus exposition, token-gated when `METRICS_TOKEN` is set |
| **Admin API without a browser** | ✅ set `ADMIN_API_TOKEN` and every `/api/admin/**` route takes `Authorization: Bearer …` — accounts, pools, keys, usage, settings, all scriptable. Unset leaves the plane browser-only |
| **Cost estimation and per-key rate-limit enforcement** | ✅ operator-editable price table plus a per-key sliding-window limiter on the request path |
| **Key vending** — pooled non-LLM API keys (Kubeez first) leased to apps by `POST /v1/leases`, with app-reported exhaustion, balance-probe refill and pool status + SSE events | ✅ — see [14-key-vending.md](docs/idea/14-key-vending.md). LLM credentials are never vendable |

The contract is [`docs/idea/`](docs/idea/): entity names, endpoints, policies, env vars, and invariants
described there are what gets built, and are the reference for any implementation work. Sections below
describing an unbuilt capability are marked. Track progress in
[`docs/idea/10-roadmap.md`](docs/idea/10-roadmap.md).

### Working on it

Use the exact Bun version in [`.bun-version`](.bun-version), also pinned in CI and the
container. Select it with your runtime manager or put that version's binary on `PATH`.
`bin/setup` and `bin/check` verify it before installing dependencies or checking the database,
and `bin/bench`, `bin/advisory` and `bin/ui-geometry` refuse a mismatched Bun before they do
their own work; all of them report a missing or mismatched version without installing a runtime
for you.

Dependency updates track stable versions supported by their parents, and wait out the same 14-day
cooldown Dependabot is configured with (`.github/dependabot.yml`); install one by hand with
`bun install --minimum-release-age=1209600`. The Solid JSX build compiles on two Babel majors, and
the split is a recorded constraint rather than a choice: the **test-side** compile runs **Babel 8**,
while the **shipped Vite build** still compiles JSX on **Babel 7**, because the stable
`vite-plugin-solid` and `babel-preset-solid` lines both require it. The shipped build moves only
when upstream ships stable releases that take `@babel/core@^8`. The versions are whatever
`bun.lock` says — they are deliberately not restated here, where every update would leave them
wrong. `apps/web/test/unit/solid-jsx-build.test.ts` is the guard on the side that works — it
compiles JSX through the repository's own compile step, so the demonstrated combination cannot
quietly slide back onto a Babel 7 core. The scoped esbuild override replaces Drizzle Kit's
deprecated loader dependency with a patched version; its TypeScript transforms and migration
generation/checks are verified alongside the full gate. Keep that override until the loader's
upstream dependency is patched or replaced. The other `overrides` in the root `package.json` are
security pins on transitive packages: `bun outdated` does not list them, so check them by hand when
updating, and let `bin/advisory` judge the result.

`bin/` is the interface — three commands are the whole contract:

```bash
bin/setup     # fresh clone: prereqs, install, .env with a generated ENCRYPTION_KEY + DATABASE_URL, dev Postgres, migrate
bin/dev       # each session: API + web, watch mode
bin/check     # before committing: lint, typecheck, test, build — the offline half of the CI gate
```

`bin/check` prints one line per stage (name, verdict, seconds) and a failing stage's own output,
nothing else; `bin/check --verbose` streams the suite live and prints typecheck the moment it
finishes. A type error stops the suite and is reported at once. While you work, `bin/check --fast` runs
lint, typecheck and only the tests your changes reach (`bin/test --changed=origin/main`) — it says
itself that it is not the gate. A bare `bin/test` runs the suite on one worker per core (at most four;
`ROUTER_TEST_WORKERS=N`), each on its own database (`router`, `router_shard2`, … created on demand and
stamped as `bin/test`'s own — a database of that name it did not create is refused, because the suites
truncate); `bin/test <pattern>` and `bin/test --changed` run one process. Off a terminal, test output is
failures and the summary only; `ROUTER_TEST_SLOWEST=1` adds the ten slowest files.

`bin/check` needs a database and refuses to start without one, because CI's test job uses real
PostgreSQL — the same pinned build, digest included, as the bundled and development Compose files.
The migration, advisory-lock, retention
and readiness-probe suites gate themselves on
`DATABASE_URL`. Without it they skip, `bun test` folds the skips into the same green summary as a
pass, and the gate goes green having proved less than the PR will. `bin/setup` writes the dev
`DATABASE_URL` into `.env`, which is all it takes. A bare `bin/test` still runs on a machine with no
Docker — it just names, after the summary, the files that did not run.

`bin/setup` also handles contention on the dev database's default loopback port 5433: when `ss` is available and another service holds it, setup observes the listener, chooses the next free port, and records both `DEV_DB_PORT` and a matching managed `DATABASE_URL` in `.env` before starting the container. Without `ss`, setup tries the original port and Docker reports any bind failure. `bin/check` then uses the provisioned database for its DB-backed suites. An explicit `DEV_DB_PORT` still wins, a free 5433 is used unchanged, and the occupying service is never stopped or rebound.

The refusal is decided **inside** the test process, not by the shell that starts it, because the two
do not read the same files: `bun test` always loads `.env.test` and never loads `.env.local`, while
every other `bun` invocation does the opposite. A `DATABASE_URL` blanked in `.env.test` — or present
only in `.env.local` — is not the value the run sees, and a gate that checked the wrong one would
wave through exactly the silent skip it exists to stop. `bin/lib/database-url` prints the value the
run will use if you ever need to see it.

One more when you touch the request path: `bin/bench` drives the real router against an in-process
stub upstream and reports the overhead it measured per request, unrounded — how late the router
made it: its time before calling the upstream, plus the worse of its time after the upstream's last
byte and the latest any stream token reached the client — beside what the router's own
`router_overhead_seconds` recorded, plus added time-to-first-token, counted from the request's
start. Its scenarios include prod-shaped
350 KB and 1 MB transcripts, a 31-account / 11-pool roster, a Responses-API account, and short
requests under 32 long streams. It exits non-zero when either half of the budget breaks —
overhead p99 over `--budget-ms`, or added TTFT p95 over `--ttft-budget-ms`.

`bin/advisory` asks the live advisory database (OSV.dev) about the resolved dependency set in
`bun.lock`. CI runs it as a gate: a finding turns the build red, and an assessment that could not
complete is reported as `unavailable` rather than as a clean pass.

The `ci` workflow runs lint, typecheck, test, advisory, bench, ui-geometry, build and image
(the release Dockerfile, built and never pushed). Before a merge, know what each one is.
Gates — a red one fails the run: lint, typecheck, test, build, ui-geometry, image and advisory.
The bench job is a report: job-level `continue-on-error: true`, so it never fails the run, but a
regression in `router_overhead_seconds` is still a bug, so run `bin/bench`.
Which of those a merge waits for is branch protection's call, not this file's: read the required
checks at merge time (`gh api repos/developerz-ai/multi-ai-router/branches/main/protection`).
Today they are bench, build, image, lint, test, typecheck and ui-geometry, strict, with no review
approval; advisory is not required for a merge, but the release workflow refuses a tag without it.
`bin/check` covers the offline subset only (lint, typecheck, test, build): the advisory gate
needs the network and the ui-geometry layout gate needs a browser.

---

## 🔌 Pointing your client at it

Router keys are accepted in both dialects: `Authorization: Bearer mar_live_…` and `x-api-key: mar_live_…`. Anything that can set a base URL and a key works; the table below is what the console's own client snippets cover today — there's no automated integration test against each of these clients, so treat it as a documented, not verified, list.

**The console says all of this too, filled in.** Mint or reveal a key and the dialog carries a **Point your tool at it** panel — tabs for Claude Code, Cursor, Codex CLI, lol, Aider, the OpenAI SDKs and `curl`, each block already containing this deployment's base URL (`PUBLIC_URL`, else the console's own origin) and that key's real value. [`docs/clients.md`](docs/clients.md) is the same content for someone who never opened the console. Minting, rotating and revoking keys, and the errors a key holder sees, are in [`docs/KEYS.md`](docs/KEYS.md).

| Client | How you point it at the router |
|---|---|
| **Claude Code** | `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` |
| **OpenCode** | Provider entry with the router's base URL + key, in either dialect |
| **Codex CLI** | `model_provider` entry in `~/.codex/config.toml` with `base_url` + env key |
| **[lol](https://github.com/developerz-ai/lol)** | `lol init https://router.example.com`: open the link it prints, sign in and pick what lol may use. Or `url` (no `/v1`) + `key` of a provider in `~/.lol/config.toml` |
| **Cursor** | Settings → Models → **Override OpenAI Base URL** = `https://router.example.com/v1` (the `/v1` suffix is required — Cursor appends `/chat/completions`), then paste the router key into the "OpenAI API Key" field. Agent and plan mode route through the override; **tab-autocomplete and inline-edit stay on Cursor's own backend** and never reach the router. |
| **Cline / Roo Code** | "OpenAI Compatible" provider, base URL + key — or the `settings.json` block below |
| **Aider** | `OPENAI_API_BASE` / `ANTHROPIC_API_BASE` + key |
| **OpenAI SDK (Python / Node)** | Construct the client with `base_url`/`baseURL` pointed at the router instead of `api.openai.com` |
| **LangChain** | `ChatOpenAI`/`ChatAnthropic` constructor, same `base_url` override |
| **LiteLLM** | `api_base` on the model entry in `config.yaml`, or `LITELLM_PROXY_API_BASE` if you're chaining proxies |

```bash
# Claude Code, or anything reading the Anthropic env vars
export ANTHROPIC_BASE_URL="http://localhost:8080"
export ANTHROPIC_AUTH_TOKEN="mar_live_…"

# any OpenAI-compatible client — note the /v1 suffix
export OPENAI_BASE_URL="http://localhost:8080/v1"
export OPENAI_API_KEY="mar_live_…"
```

**Verify it landed on the router, not the real upstream**, before wiring in a real workload — a `200` with a list you recognize (or an empty `data: []` from an account that hasn't declared a catalog) is the router; a DNS error or a TLS handshake to a provider's real hostname means the base URL never took:

```bash
curl -s http://localhost:8080/v1/models -H "Authorization: Bearer mar_live_…" | jq .
```

**Config-file snippets for Codex CLI, lol, Cline/Roo Code, the OpenAI SDKs, LangChain and LiteLLM live in [`docs/clients.md`](docs/clients.md)**, along with the per-client verification commands and the note on declaring an account's model catalog so a model picker isn't empty.

Send whatever model name you normally send. It passes through unchanged unless the selected account defines an alias map. Details in [`docs/idea/06-protocol-translation.md`](docs/idea/06-protocol-translation.md).

**Cross-dialect translation is live** — an Anthropic-dialect client can reach an OpenAI-dialect account and back, including streaming and tool calls. The one exception is a request shape that cannot be translated faithfully (a lossy edge documented in [`docs/idea/06-protocol-translation.md`](docs/idea/06-protocol-translation.md)): that fails with a `400` naming the reason rather than being converted approximately.

---

## 🌐 Supported providers

Each provider is a code-defined driver behind one interface. Adding one touches **one new driver
file plus two registration lines** (the `ProviderId` union in `packages/core`, the entry in
`providers/registry.ts`) — not the single file the phrase suggests. See
[`docs/idea/03-providers.md#adding-a-provider`](docs/idea/03-providers.md#adding-a-provider) for
why the extra two lines are load-bearing rather than boilerplate.

The registry is a **total** record, so every provider id is either a driver or a recorded reason it is not — never silently absent, never stubbed into something that looks like it works.

| Provider | Auth | Driver | Notes |
|---|---|---|---|
| `anthropic-api` | API key, `x-api-key` | ✅ | Anthropic platform key, plain HTTP to `api.anthropic.com` (+ `anthropic-version: 2023-06-01`). No refresh. A spent balance arrives as a **`400`**, so the driver classifies on the message. |
| `openai-api` | API key, `Bearer` | ✅ | OpenAI platform key; Chat Completions and Responses surfaces. A spent balance arrives as a **`429`**, so the driver classifies on `insufficient_quota` rather than the status. |
| `openrouter` | API key, `Bearer` | ✅ | Aggregator; namespaced model ids, so an alias map is usually needed. |
| `zai` | API key, `Bearer` | ✅ | Two surfaces (Anthropic **or** OpenAI); the account picks one. Alias map typically needed. |
| `kimi` | API key, `Bearer` | ✅ | Anthropic-shaped. Alias map typically needed. **Not `x-api-key`.** |
| `minimax` | API key, `Bearer` | ✅ | Anthropic-shaped, and reports some failures in a `base_resp` envelope on an HTTP `200`. |
| `groq` | API key, `Bearer` | ✅ | GroqCloud. Its `error.type` names the *limit* that was hit, not the error kind, so classification keys on `code`; a spend limit is a **`400 blocked_api_access`**, and `498` (flex-tier capacity) fails over instead of failing the request. |
| `deepseek` | API key, `Bearer` | ✅ | The one vendor whose statuses mean what they say — a spent balance is a real **`402`**. Its `type`/`code` are inverted, so the driver reads neither. |
| `xai` | API key, `Bearer` | ✅ | Grok. Two error shapes, one flat with an English sentence in `code`. xAI publishes no status for a depleted balance, so the driver encodes no guess. |
| `mistral` | API key, `Bearer` | ✅ | **Error body has no `error` wrapper.** Keys on the four published `type` categories, never on `code` (a numeric string). "Service tier capacity exceeded" is a cooldown, not a billing stop. |
| `together` | API key, `Bearer` | ✅ | **`403` means the prompt exceeded the context length**, not a rejected key — so an oversized request never flags the credential. `503` is the platform's capacity, `429` your dynamic rate, `402` the monthly spend cap. |
| `cerebras` | API key, `Bearer` | ✅ | Shares Mistral's unwrapped error envelope. A spent free-tier **day** is a `429` that refills on a clock, never `exhausted`. |
| `kilo` | **None** (key optional) | ✅ | Kilo gateway: free models with no key at all, under OpenRouter's `…:free` ids. |
| `nvidia` | API key, `Bearer` | ✅ | NVIDIA NIM: open-weight models on a free developer key. See [docs/free.md](docs/free.md). |
| `opencode-go` | API key, `Bearer` | ✅ | OpenCode Go, one **personal** key per team member (a service-account key is refused). Chat, Anthropic or Responses surface, per account. The router names each conversation with `x-opencode-session`, which the endpoint requires. |
| `opencode-oauth` | Console device login, `Bearer` + workspace | ✅ | Click Connect and enter the short code at OpenCode Console. Lists free and paid Console models; free quota still applies. Existing Go API keys remain independent. |
| `ollama` | **None** (key optional) | ✅ | A local or self-hosted Ollama on its OpenAI-compatible surface. The one provider that authenticates nobody: an account may be created with **no credential at all**, and one supplied is sent as `Bearer` for the same endpoint behind a proxy. Operator-supplied base URL — inside a container `localhost` is the router itself. |
| `openai-compatible` | API key, `Bearer` | ✅ | Any third-party OpenAI-shaped endpoint. Operator-supplied base URL. |
| `anthropic-compatible` | API key | ✅ | Any third-party Anthropic-shaped endpoint. Keeps Anthropic's own header rules. |
| `anthropic-oauth` | Claude CLI | ✅ | Claude Max/Pro subscription. Direct HTTP by default on verified builds, with Agent SDK fallback and isolated login and refresh per account. |
| `openai-oauth` | OAuth + PKCE | ✅ | ChatGPT/Codex subscription via `auth.openai.com`, `offline_access` scope, `chatgpt-account-id` derived from the token claims. An account is created with no credential, connected through `POST /:id/connect` by redirect or paste capture, and refreshed in the background ahead of expiry — a failed refresh parks it at `needs_reauth` rather than failing a request. |
| `gemini` | API key, `Bearer` | ✅ | Google's **OpenAI-compatibility** surface (`generativelanguage.googleapis.com/v1beta/openai`) — chat, embeddings and the model listing. Failures come back as canonical gRPC statuses, and `RESOURCE_EXHAUSTED` is a **cooldown**, not a dead balance, even though its message names billing. The retry delay rides `error.details[].RetryInfo`, since Gemini sends no rate-limit headers. Native GenAI dialect deliberately deferred. |

**z.ai, Kimi, and MiniMax take their key as `Authorization: Bearer`, never `x-api-key`** — they share the Anthropic *dialect*, not its auth scheme, and they must not receive the Anthropic OAuth beta header either.

Per-provider constants, endpoints, and scopes: [`docs/idea/03-providers.md`](docs/idea/03-providers.md).

---

## ⚖️ Load-balancing policies

Selection is filter → policy → failover. The filter keeps accounts in the key's pool that are `active`, not cooling down, not out of credits, and that support the requested model. The candidate set is **always** the intersection of the pool's members and the presenting key's scope — a key never reaches an account outside its scope, whatever the policy would prefer, and an empty candidate set fails with an error naming the reason instead of silently widening.

| Policy | Behavior | Use it when |
|---|---|---|
| `sticky` **(default)** | Rendezvous hashing on the session key. Deterministic, survives restarts, reshuffles only the sessions of an added/removed account. | Always, unless you have a reason not to — prompt caching is per-account, so a hopping session pays a cold cache every hop. |
| `round-robin` | Even spread, ignores session affinity. | Uniform accounts, short requests. |
| `weighted` | Round-robin biased by per-account `weight`. | Accounts with unequal capacity. |
| `least-used` | Fewest in-flight requests, or lowest recent token spend. | Bursty, long-running requests. |
| `priority-failover` | Strict order; descends only when the higher account is unavailable. | Burn the subscription first, fall back to the paid API. |
| `quota-aware` | Prefers the account with the most remaining headroom, using live quota signals where exposed. | Several subscriptions with hard reset windows. |
| `cost-tier` | Subscriptions first, metered accounts only when no subscription can serve, sticky within a tier. Free accounts serve a named model only if the pool allows it, and then last. | Subscriptions, API keys and free endpoints in one pool. |

On `429`, a drained balance, `5xx`, or a connection failure, the router retries the next candidate — bounded, and only while nothing has been streamed to the client yet. See [`docs/idea/05-routing-and-failover.md`](docs/idea/05-routing-and-failover.md).

### Running out: two different failures, never conflated

| Condition | Meaning | Status | Recovery |
|---|---|---|---|
| **Rate limited / quota window hit** | Temporary. A subscription's 5-hour or 7-day window is spent; it refills on a clock. | `cooling_down` | Automatic at the reported reset time (exponential backoff when none is reported); a half-open probe confirms. |
| **Out of credits / balance exhausted** | Hard stop. A prepaid balance hit zero, a plan expired, or billing failed. No clock will fix it. | `exhausted` | **Human action** — top up, fix billing, replace the key. No request is sent to it; the router re-tests it on its own after 1 h, then less often, at most a day apart. |
| **Provider overloaded** | The provider's shared backend is busy (OpenCode Go `[overloaded]`, Anthropic `overloaded_error`). Nothing about any account. | stays `active` | Retried on the next account, then on the last after a short doubling wait; still busy → **`503`** + `Retry-After`. Never a cooldown, never a `429`. |

### Pooling several subscription accounts

Many accounts of one provider is the normal case — five Claude subscriptions, or one OpenCode Go
seat per team member, side by side.

1. **One account per real seat.** Add each member's own key or login as its own Account on the console's
   Accounts page. For OpenCode Go that is each member's **personal** key: a workspace service-account key is
   refused on every Go model, and OpenCode's terms forbid buying extra workspaces to stack limits.
   A pool of member seats is the shape the plan is sold in.
2. **Put them in one Pool**, policy `sticky` for coding agents (a conversation stays on
   the seat holding its prompt cache) or `quota-aware` to spend the seat with the most headroom first.
   Plans whose usage the router can read (Claude, Codex, OpenCode Go, MiniMax, z.ai, Kimi) show their
   5-hour and weekly windows on the Accounts page, with the provider's own reset.
3. **Scope a router key to the Pool** (key scope `pools`). Clients use that one key; the router
   picks the seat per request and fails over to the next before a byte is sent.
4. **Optional overflow:** a metered API key as the Pool's member of last resort, engaged only once
   every subscription seat is unavailable. Spending real money is opted into, never inferred.

A seat whose window is spent cools until the provider's reset and the rest of the Pool serves; the
response is `429` only when every seat in scope is out.

An `exhausted` account leaves every candidate set immediately and gets a red banner on the dashboard, not a status buried on a detail page: it silently shrinks the pool. When every candidate is unavailable the router says which condition it hit — "all 4 accounts in pool `team` are rate limited, earliest reset 14:32Z" — and maps it to a distinct code: rate-limited → **`429`** with `Retry-After`, exhausted or billing → **`402`**, nothing in scope → **`403`**. Never a generic `500`, never a silent fallback outside the key's scope.

---

## 📊 Usage & cost

The recurring operator question is "who burned what", and the console answers it without a query.

- **Totals per key** — lifetime and windowed (today / 7d / 30d / custom): requests, input and output tokens, cache read/write tokens where reported, estimated cost, error rate, p50/p95 latency. The `/keys` list carries a live total per row; the detail page breaks it down.
- **The same totals per account, per pool, and per model**, over the same windows, plus per-account subscription headroom remaining in the current window.
- **Charts** — request and token/cost time series stacked by key or account, per-account quota-utilization gauges, top-N leaderboards (keys by spend, models by volume), inline sparklines in the keys and accounts tables.
- Aggregates read rolled-up daily rows, not raw records, so the dashboard stays fast after rollup. Failover means one client request can emit several records, one per upstream attempt, joined by a correlation id — the UI labels which number is the request and which is the attempt.

Cache-aware by design: total prompt size is the sum of `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens` — reporting `input_tokens` alone badly under-reports cached traffic.

Cost comes from a price table shipped with the image and overridable per provider + model in the console. Thirteen vendor tables cover fifteen providers — Anthropic, OpenAI, Google, z.ai, Kimi, MiniMax, Groq, DeepSeek, xAI, Mistral, Together, Cerebras, OpenCode Go — and the table carries the date its rows were last checked, so a number nobody can date is never mistaken for a current one. Seven providers ship no price on purpose (OpenRouter reports what it billed and that figure is used, Kilo and NVIDIA publish no card for their free models, OpenCode Console prices change with its catalog, Ollama is your own hardware, and the two `*-compatible` escape hatches are your own contract), and an unpriced request reports **no cost rather than a zero** — a zero in a spend column is the claim that a request was free. Each account is marked `metered` or `subscription`; a subscription's usage is valued at the vendor's public API rate and reported as a **separate, notional** total, never summed with real spend. See [`docs/idea/08-observability.md`](docs/idea/08-observability.md).

---

## 📚 Docs

| Doc | What's in it |
|---|---|
| [`docs/idea/00-overview.md`](docs/idea/00-overview.md) | What it is, who it's for, non-goals |
| [`docs/idea/01-architecture.md`](docs/idea/01-architecture.md) | Repo layout, module boundaries, SRP rules |
| [`docs/idea/02-domain-model.md`](docs/idea/02-domain-model.md) | Provider, Account, Pool, ApiKey, Session, UsageRecord, AuditEvent |
| [`docs/idea/03-providers.md`](docs/idea/03-providers.md) | Provider registry, driver interface, per-provider constants |
| [`docs/idea/04-api-keys-and-access.md`](docs/idea/04-api-keys-and-access.md) | Key minting, encryption, full vs. limited scope, pool binding, admin auth |
| [`docs/idea/05-routing-and-failover.md`](docs/idea/05-routing-and-failover.md) | Filter → policy → failover, circuit breaker, stickiness |
| [`docs/idea/06-protocol-translation.md`](docs/idea/06-protocol-translation.md) | Ingress × egress matrix, streaming, tool calls, model aliases |
| [`docs/idea/07-security.md`](docs/idea/07-security.md) | Encryption at rest, redaction, rate limits, threat surface |
| [`docs/idea/08-observability.md`](docs/idea/08-observability.md) | Usage records, cost estimation, metrics, logs, health |
| [`docs/idea/09-deployment.md`](docs/idea/09-deployment.md) | Env reference, compose, image tags, retention knobs |
| [`docs/idea/09-deployment.md#troubleshooting`](docs/idea/09-deployment.md#troubleshooting) | Symptom → cause → fix runbook: boot failures, stuck accounts, OAuth callbacks, `401`s, stale sweeps, and more |
| [`docs/idea/10-roadmap.md`](docs/idea/10-roadmap.md) | Milestones M1–M9 and what's deferred |
| [`docs/idea/11-anthropic-agent-sdk.md`](docs/idea/11-anthropic-agent-sdk.md) | Claude subscriptions via the Agent SDK: `query()`, per-account `CLAUDE_CONFIG_DIR`, quota events, costs |
| [`docs/idea/claude-fast-mode.md`](docs/idea/claude-fast-mode.md) | The default path for Claude subscriptions, and when it falls back |
| [`docs/idea/12-public-hygiene.md`](docs/idea/12-public-hygiene.md) | The decision about a credential left in git history |
| [`docs/idea/13-admin-oidc.md`](docs/idea/13-admin-oidc.md) | Console sign-in: OIDC and the local password |
| [`docs/idea/14-key-vending.md`](docs/idea/14-key-vending.md) | Leasing non-LLM API keys to apps |
| [`docs/KEYS.md`](docs/KEYS.md) | Router keys: mint, hand over, rotate, revoke |
| [`docs/free.md`](docs/free.md) | What costs nothing, and the order `"model": "free"` tries |
| [`docs/RELEASING.md`](docs/RELEASING.md) | Cutting and rolling out a version |
| [`docs/clients.md`](docs/clients.md) | Client cookbook: config-file snippets per tool, and the `curl` that proves the base URL took. It assumes a router is already running; the [quick start](#-quick-start) brings one up |
| [`docs/reusable-code.md`](docs/reusable-code.md) | Shared helpers, services, and components that already exist — and where a new shared thing belongs |
| [`SECURITY.md`](SECURITY.md) | Supported versions, private vulnerability reporting, response SLA, scope |

---

## 🧱 Stack

| Concern | Choice |
|---|---|
| Runtime | Bun, the exact version in [`.bun-version`](.bun-version) |
| Language | TypeScript, strict, no `any` |
| HTTP | Hono |
| Validation | Zod at every external boundary |
| ORM | Drizzle |
| Database | PostgreSQL 19 (the major CI tests and compose ships) via `postgres.js` — concurrent writers, real transactions, JSONB for provider-shaped payloads, and a path to a managed/HA instance |
| Claude subscriptions | Direct HTTPS, `@anthropic-ai/claude-agent-sdk` + the `claude` CLI in the image, one `CLAUDE_CONFIG_DIR` per account |
| Frontend | SolidJS + Vite SPA, `@solidjs/router`, SCSS modules, TanStack Solid Query |
| Lint/format | Biome |
| Tests | `bun test` — unit (pure) + integration (HTTP, mocked upstreams) |
| CI | GitHub Actions on GitHub-hosted runners (amd64 + native arm64) |
| Distribution | Multi-arch image — `ghcr.io/developerz-ai/multi-ai-router`, published only on a `v*` release tag, as `X.Y.Z` without the `v` (release `v2.59.0` is `ghcr.io/developerz-ai/multi-ai-router:2.59.0`), plus a Postgres service in the bundled compose file |

---

## ⚠️ Framing

Claude fast mode and the ChatGPT/Codex subscription flows depend on behavior observed in first-party clients. Provider changes can break these integrations. Check your providers' terms for shared and programmatic access.

---

## 📜 License

MIT. See [`LICENSE`](LICENSE).
