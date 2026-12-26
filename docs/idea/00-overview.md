# multi-ai-router — Overview

Status: the product boundary and the non-goals are settled. Everything described here is shipped;
[What is built](#what-is-built) lists it. To run the router, start with the
[README](../../README.md#quick-start).

## The problem

| Symptom | Cost today |
|---|---|
| Every developer buys their own Claude Max or ChatGPT seat | N subscriptions for a team that rarely saturates one |
| The subscriptions you already own sit idle in one window and rate-limited in the next | No way to make five Claude Max subs behave like one account that never runs out |
| AI agents need credentials to call models | Real upstream keys get copied into fleets of agents, and cannot be revoked individually |
| Nobody knows who spent what | No shared view of tokens, cost, error rate, or which account is rate-limited right now |
| Subscription OAuth tokens expire | Manual re-login, on every machine that holds a copy |

## The solution

A self-hosted **API router** that lets a team of developers and AI agents share a pool of AI
subscriptions and API keys behind a single endpoint. You log in as the single admin, attach
upstream accounts (Claude Max/Pro, ChatGPT/Codex, Anthropic API, OpenAI API, OpenRouter, z.ai and
the rest of the [registry](03-providers.md#registry), or any OpenAI- or Anthropic-compatible endpoint), then mint
API keys and bind each key to the accounts it may use. Clients — Claude Code, OpenCode, Codex CLI,
Cline, Aider, anything that speaks the OpenAI or Anthropic wire protocol — point at the router with
one of its keys. The router selects an account, presents the real upstream credential, refreshes
OAuth in the background, and records usage.

**Pooling is the product.** Many accounts of the *same* provider is the normal case, not an edge
case — five Claude Max subscriptions, three z.ai keys, and two ChatGPT subs side by side. A Pool is
how "my five Claude subs plus the OpenRouter key as a safety net" becomes one addressable thing a
key can point at. Everything else here — routing policies, failover, quota awareness, per-key
scoping — exists to make a Pool behave like a single, more reliable account than any of its members.
Nothing in the model, the UI, or the routing assumes one account per provider.

```
Claude Code / OpenCode / Codex / lol / any OpenAI|Anthropic client
        │  (router-issued API key)
        ▼
   multi-ai-router  ── selects account from the key's pool, presents the real
        │              upstream credential, refreshes OAuth, records usage
        ▼
Claude Max sub · ChatGPT sub · Anthropic API · OpenRouter · z.ai · Kimi · …
(HTTPS / Agent SDK)  ────────── HTTP drivers ──────────
```

Claude Max/Pro subscriptions are the one exception to "inject a stored credential and forward the
bytes". The Claude CLI owns login and refresh, in one isolated config directory per account. By
default (**fast mode**) the router reads a warm account's access token from there and sends requests
directly to Anthropic over HTTPS; otherwise they run through the first-party **Claude Agent SDK**.
Turning both fast-mode flags off makes every request take the SDK. See
[claude-fast-mode.md](claude-fast-mode.md) and
[11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md).

## Who it's for

- Small teams sharing a handful of paid subscriptions instead of buying one per seat.
- Fleets of AI agents that need a stable endpoint and a revocable key each.
- Anyone who wants per-key, per-account usage and cost accounting.

## The central invariant

> **The client picks the model. The router picks the account.**

That is the whole boundary, and every other rule descends from it.

| Side of the line | Owns | Never does |
|---|---|---|
| Client | the model name, the prompt, the tools, the dialect it speaks | know which account served it |
| Router | which account serves the request, the credential, retries, failover, accounting | rewrite, re-rank, or second-guess the requested model |

What the split buys:

| Property | Because |
|---|---|
| Predictable output | The model you asked for is the model you got. No silent downgrade, no cost-driven substitution. |
| Drop-in adoption | A client changes one base URL and one key. No library to add, no prompt changes. |
| Revocation without redeployment | Keys are router-issued. Revoke one agent's key; no upstream credential rotates. |
| Honest accounting | Every request is attributable to (key, account, session, model) because the router chose the account. |
| A pure selection core | Choosing an account is a decision over health and policy, not over prompt content — so it is a pure function, and testable with no mocks. See [05-routing-and-failover.md](05-routing-and-failover.md). |
| Near-zero overhead | A same-dialect request is scanned for its model and conversation, never rebuilt: the router swaps headers and relays the bytes. The budget is under 5 ms added at p99 and no added time-to-first-token. See [01-architecture.md](01-architecture.md). |

## Non-goals

These define the product as much as the features do.

| Not | Meaning |
|---|---|
| **A model picker / semantic router** | No "cheapest model for this prompt" logic. The client sends a model name; we honor it. |
| **A prompt / agent framework** | No tool execution, no memory, no RAG. Bytes in, bytes out. |
| **Multi-tenant SaaS** | One admin principal, one org, self-hosted. OIDC authenticates that configured principal; it does not create router user accounts, billing, or an org hierarchy. A key's `owner` is a usage-attribution label, not a router user. See [13-admin-oidc.md](13-admin-oidc.md). |
| **A caching layer** | Prompt caching stays the upstream's job — and it is per-account, which is why routing is sticky by default. |
| **A credential exfiltration tool** | Upstream credentials never leave the router. No endpoint returns them. One carve-out (owner, 2026-12-06): the raw key of an opt-in non-LLM `generic-key` account is leased by `POST /v1/leases` to a router key scoped to its pool. LLM credentials never vend. See [07-security.md](07-security.md#key-vending) and [14-key-vending.md](14-key-vending.md). |

## Concepts at a glance

| Concept | One line |
|---|---|
| **Provider** | A *kind* of upstream (`anthropic-oauth`, `openai-api`, `openrouter`, …) — a static, code-defined registry. Many Accounts per Provider is the normal case. |
| **Account** | One credential to one Provider, with a human label, weight, priority, health, an optional model alias map, and a status that separates a rate-limited window (`cooling_down`, refills on a clock) from a drained balance (`exhausted`, needs you). |
| **Pool** | An ordered/weighted set of Accounts plus a load-balancing policy — the unit the product is built around. An Account may sit in several Pools. |
| **ApiKey** | A named, router-issued credential (`mar_live_…`), stored encrypted and viewable and copyable from the UI at any time — never hashed, never shown once. Scoped to `all` accounts, to Pools, or to an explicit account list. Revocable. |
| **Lease** | Key vending: a time-boxed hand-out of a pooled **non-LLM** API key (Kubeez first) to an app, with shared round-robin, app-reported exhaustion and refill notifications. See [14-key-vending.md](14-key-vending.md). |
| **Session** | A conversation identity used for sticky routing and usage attribution; ephemeral, retained on a TTL. |

Full field tables, relations, and lifecycles: [02-domain-model.md](02-domain-model.md).

## What is built

Everything on this page is shipped. Code and tests decide what is true; this table is the summary.

| Area | State |
|---|---|
| Boot | Environment validated by Zod, migrations before the listener opens, `/healthz` and `/readyz` |
| Console sign-in | OIDC with PKCE, or a local admin password (argon2id in Postgres, off by default). One admin principal, bounded sessions, CSRF tokens. [Admin sign-in](13-admin-oidc.md) |
| Admin API | Accounts, pools, keys, providers, usage, settings, tasks, audit. Every `/api/admin/**` route also takes `ADMIN_API_TOKEN` as a bearer when it is set, and that token is a **second full-admin credential**. [Routes](04-api-keys-and-access.md#admin-api-route-groups) |
| Router keys | Named, encrypted, readable again by the admin, revocable, each with a scope, a rate limit and an expiry. A client can also [ask for one by URL](04-api-keys-and-access.md#connecting-a-client-by-url) and an admin approves it |
| Data plane | `/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/models`, `/v1/catalog`, `/v1/providers`, `/v1/free-models` |
| Translation | Every crossing between Anthropic Messages, OpenAI Chat Completions and OpenAI Responses, streaming and tool calls included. A field with no counterpart is dropped or refused with a `400`, as the [lossy edges](06-protocol-translation.md#known-lossy-edges) table says |
| `count_tokens` | Passed on to an account that can count. Where none can, a local estimate marked `estimated: true` |
| Embeddings | Passed on to an OpenAI-dialect account, or a `503` that says why none can embed |
| Providers | A driver for every inference provider in the [registry](03-providers.md#registry) |
| Claude subscriptions | Login through the `claude` CLI, one `CLAUDE_CONFIG_DIR` per account, direct HTTPS by default and the Agent SDK as fallback. [Fast mode](claude-fast-mode.md) |
| ChatGPT/Codex subscriptions | Connected with a device code, refreshed ahead of expiry |
| Routing | Scope intersection, [seven policies](05-routing-and-failover.md#the-seven-load-balancing-policies), one optional overflow account per pool, bounded failover, circuit breaker |
| Usage and cost | One record per upstream attempt, written off the request path; daily totals; costs estimated from a price table you can override. [Observability](08-observability.md) |
| Console | Overview, accounts, pools, keys, usage and settings, all on live data |
| Background work | In-process timers, one Postgres advisory lock per task |
| `/metrics` | Prometheus text, behind `METRICS_TOKEN` when it is set |
| Key vending | Pooled non-LLM API keys leased to apps. [Key vending](14-key-vending.md) |
| Gemini's native API | **Not built**, on purpose. The `gemini` provider uses Google's OpenAI-compatible endpoint; the native protocol would be a fourth dialect |

What is deferred, and why: [10-roadmap.md](10-roadmap.md#deferred).

## The console in pictures

Demo data: ten accounts across five providers, two pools, six keys, 30 days of traffic. Every name, key and
figure is fake; `bin/screenshots` makes the images again.

| | |
|---|---|
| **Overview.** When capacity comes back, and what only a person can fix.<br><br><img alt="Overview: capacity left, three attention rows, timeline of Claude subscription windows" src="../assets/screenshots/overview.png"> | **Accounts.** Grouped by provider, sorted by when each one comes back.<br><br><img alt="Accounts: subscription cards sorted by capacity return" src="../assets/screenshots/accounts.png"> |
| **Accounts as a list.** One row per account.<br><br><img alt="Accounts list: one row per account with quota bars, usage and actions" src="../assets/screenshots/accounts-list.png"> | **One account.** Cooling down on a spent 5-hour window, with a countdown and the absolute time.<br><br><img alt="Account card: cooling down, 47 minute countdown, spent 5h window" src="../assets/screenshots/account-card.png"> |
| **Usage.** Metered and notional spend kept apart, then a heatmap per day.<br><br><img alt="Usage: requests, spend, error rate and latency above 30-day calendar heatmaps" src="../assets/screenshots/usage.png"> | **When limits hit.** Provider quota limits by UTC weekday and hour.<br><br><img alt="Rate-limit heatmap by weekday and UTC hour" src="../assets/screenshots/usage-rate-limits.png"> |
| **Pools.** Each member's state and headroom.<br><br><img alt="Pools: a quota-aware subscription pool and a priority-failover chain" src="../assets/screenshots/pools.png"> | **Keys.** Scope, limits, usage and cost per key.<br><br><img alt="Keys: router key cards with owner, tool, scope, usage and cost" src="../assets/screenshots/keys.png"> |
| **Light theme.** Overview.<br><br><img alt="Overview in the light theme" src="../assets/screenshots/overview-light.png"> | **Light theme.** Accounts.<br><br><img alt="Accounts in the light theme" src="../assets/screenshots/accounts-light.png"> |
| **Light theme.** Usage.<br><br><img alt="Usage heatmaps in the light theme" src="../assets/screenshots/usage-light.png"> | **On a phone.** The same cards in one column.<br><br><img alt="Accounts at 390px: reconnect banner, filters and the first cards" src="../assets/screenshots/accounts-mobile.png" width="260"> |

## Read next

| Doc | Covers |
|---|---|
| [01-architecture.md](01-architecture.md) | Request lifecycle, layers, repo layout, dependency rules, extension points |
| [02-domain-model.md](02-domain-model.md) | Entities, relations, state machines, lifecycles |
| [03-providers.md](03-providers.md) | Provider registry, driver interface, per-provider constants and OAuth flows |
| [claude-fast-mode.md](claude-fast-mode.md) | The default path for Claude subscriptions, and when it falls back |
| [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | Claude subscriptions via the Claude Agent SDK: per-account config dirs, quota events, costs |
| [13-admin-oidc.md](13-admin-oidc.md) | Generic admin OIDC: client registration, principal pinning, callback security, break-glass access |
| [05-routing-and-failover.md](05-routing-and-failover.md) | Filter → policy → failover chain, the seven policies, circuit breaker |
| [06-protocol-translation.md](06-protocol-translation.md) | Ingress × egress matrix, passthrough, documented lossy edges |
| [07-security.md](07-security.md) | Encryption at rest, retrievable router keys, redaction, rate limits, framing |
| [14-key-vending.md](14-key-vending.md) | Pooled non-LLM API keys leased to apps: leases, reports, refill, events |
