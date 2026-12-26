# Domain model

Status: **the Drizzle schema in `packages/db` exists and is the authority.** The field lists below
are the design contract behind it — types are intent (`string`, `enum`, `json`), not column
definitions, and a column name may differ where the schema found a better one. Where the two
disagree, the schema wins and this page is the bug. Account, Pool, ApiKey, UsageRecord, AuditEvent,
Session, QuotaWindow, ScheduledTaskRun, OauthState and AccountReplicaLease are all live and
written by the code that owns them. See [01-architecture.md](01-architecture.md) for where each
entity lives in the layering.

## Entity relations

```
   Provider  (static, code-defined registry — not a table)
      │ 1
      │        MANY Accounts per Provider is the normal case:
      │ many   5× claude-max, 3× zai, 2× openai-oauth, side by side
      ▼
   Account ──────────┐ many
      ▲ many         │
      │              │  (membership: weight, priority within the pool)
      │ many         ▼
      └──────────  Pool
                     ▲ many
                     │
                     │ many
                  ApiKey  (scope: `all` skips Pools; `accounts` binds Accounts directly)
                     │
                     │ 1
                     ▼ many
   Session ────────▶ Account    binding: authoritative + persisted on the SDK path,
                                recomputed by hashing on the plain HTTP path

   UsageRecord ──▶ ApiKey       (which key spent it)
        ├───────▶ Account       (which upstream served it)
        └───────▶ Session       (which conversation it belonged to)

   AuditEvent  (append-only, admin plane only, no relations required)

   ScheduledTaskRun  (append-only, one row per periodic-task run, no relations required)

   AccountReplicaLease  (one row per Account, keyed by account_id, no account FK:
                         provisioning precedes insertion and deletion must not reset fencing)
```

Cardinality summary: `Provider 1→many Account`, `Account many↔many Pool`,
`ApiKey many↔many Pool`, `UsageRecord many→1 ApiKey / Account` (a UsageRecord carries a
`session_key` text label, not a relation to Session),
`Session many→1 Account` (at most one at a time — a Session is never bound to two Accounts; on the
SDK path it moves between them only by carrying its transcript, see below),
`AccountReplicaLease 1→1 Account` (one lease row per account, carrying the owning replica's
incarnation and generation).

## Provider

A *kind* of upstream. Static registry, code-defined — there is no provider table and no admin CRUD
for it. Adding one is a code change; see [03-providers.md](03-providers.md).

| Field | Type | Notes |
|---|---|---|
| `id` | enum | `anthropic-oauth`, `anthropic-api`, `openai-oauth`, `openai-api`, `openrouter`, `zai`, `kimi`, `minimax`, `gemini`, `groq`, `deepseek`, `xai`, `mistral`, `together`, `cerebras`, `kilo`, `nvidia`, `ollama`, `openai-compatible`, `anthropic-compatible`, `generic-key` (key vending; no driver, never an inference candidate) |
| `dialect` | enum | Native wire protocol the driver speaks; drives passthrough vs. translation |
| `authKind` | enum | `oauth` (refreshable), `api-key` (valid until revoked upstream), or `none` (an upstream that takes requests with none: a local endpoint, or Kilo's free models — the credential is optional, and its **absence** is what this value permits) |
| `constants` | code | Endpoints, client id, scopes, required headers — pinned in one file per provider |

## Account

One credential to one Provider. **Many Accounts per Provider is the normal case, not an edge case** —
five Claude Max subscriptions, three z.ai keys, and two ChatGPT subs sitting side by side in one pool
is the entire point of the product: pooling several accounts *of the same kind* is what makes load
balancing and failover worth having. Nothing in the model, the UI, or the routing may assume one
account per provider. The `label` is what distinguishes them to a human.

| Field | Type | Notes |
|---|---|---|
| `id` | id | Stable across reconnects — a `needs_reauth` account keeps its id, pool membership, and usage history |
| `label` | string | Required, human-chosen. The disambiguator between same-provider accounts: `claude-max-seb`, `claude-max-team-2` |
| `provider` | enum | Provider id |
| `authMaterial` | encrypted blob | API key, or OAuth access + refresh token. AES-256-GCM. Never returned by any endpoint, so the console's **Edit** dialog carries a write-only box: an empty one leaves the stored value alone and typing into it rotates. That box is absent entirely for a provider with a connect flow — pasting a token by hand is not how a subscription or an OAuth account is authorized. **Empty for Claude subscription accounts** — those hold a `CLAUDE_CONFIG_DIR` path instead, and the SDK owns the credentials inside it ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md)). Also legitimately empty for an `authKind: none` provider (`ollama`), whose upstream authenticates nobody; the request then carries no auth header, and every other provider's empty account is refused at write time |
| `configDir` | path, optional | Claude subscription accounts only. One isolated `CLAUDE_CONFIG_DIR` per Account so N subscriptions coexist without cross-contamination. Its contents are live credential material. **Assigned by the router, never by the operator**: `<CLAUDE_CONFIG_ROOT>/<id>`, created `0700` with the row; account deletion revokes ownership admission before deferred, exclusive cleanup. Keyed on `id` because a `label` is renameable and a rename would strand a logged-in directory; a unique index on the column makes "two Accounts, one directory" a write that cannot land |
| `tokenExpiresAt` | timestamp, optional | OAuth accounts only. Drives the per-account refresh schedule; refresh fires at a fraction of the remaining lifetime and is re-scheduled each time a new token lands. A `401` never refreshes inside the request that took it; it reaches the refresher afterwards, off-path, once its `needs_reauth` is committed |
| `authRefreshSpentOn` | fingerprint, optional | Refreshable OAuth accounts only. The credential whose one parked refresh is used: a failed attempt spends the credential it ran on, and a credential a parked refresh produced is born spent, so a provider refusing every token cannot loop. A parked account earns a refresh only while this does not name its current `authMaterial`, so any other credential write ends the spend. Re-check now clears it for one more attempt. A fingerprint of ciphertext, never credential material, and never returned by any endpoint |
| `refreshState` | in-memory | This account's armed timer and its single-flight guard: every trigger for one account awaits one shared promise, never N racing writes. Plus the backoff counter for failed refreshes. A *request* is never a trigger — it neither starts nor waits on a refresh |
| `status` | enum | `active` \| `disabled` \| `cooling_down` \| `exhausted` \| `needs_reauth`. Two kinds of writer share the column, which is why every observed write is guarded — see below |
| `billing` | enum | `metered` \| `subscription` \| `free`. **How this Account is billed, which decides how its usage is priced and, under the `cost-tier` pool policy alone, the order it is spent in** — see below and [05](05-routing-and-failover.md#cost-tier). A `free` account books a measured `$0`. Defaults to the provider's own answer; fixed where that answer is `subscription` |
| *(quota windows)* | separate `quota_windows` table | Per-window quota state — see below. A Claude subscription has several concurrent windows that reset independently, so they are rows keyed `(account_id, window)`, not a JSON blob on the account: each window is upserted and expires on its own clock, and one refresh must not rewrite the others. Two writers, both idempotent on that key: the replica that *observed* a reading upserts it off its request path (`QUOTA_WRITE_INTERVAL_MS`), and the quota floor clears rows whose own reset has passed |
| `modelAliases` | json, optional | Maps the client's model name to the account's (`sonnet` → `glm-4.7`, `sonnet` → `k3`). Absent means pass the name through unchanged. Keys are **requested-side** — what a client sends |
| `providerPreferences` | json, optional | OpenRouter's request `provider` object as this account's standing preferences: `sort` (`price` \| `throughput` \| `latency`), `quantizations`, `allow_fallbacks`, `order`, `only`, `ignore`, `require_parameters`, spelled as on OpenRouter's wire. Merged into every body the account is sent; a client's own `provider` fields win field by field. Validated (strict) at the admin write, and refused for a provider whose surface reads no such field. Absent: the body goes as sent ([03-providers.md](03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles)) |
| `supportedModels` | json, optional | The model ids this account's upstream accepts, **upstream-side** — the side `modelAliases` points *at*, and the side a provider's own `/v1/models` returns. Absent (and `[]`) mean *unknown*, which routing reads as passthrough: the account serves whatever the client names. A non-empty list filters selection and is what `GET /v1/models` enumerates. Filled by the operator or merged in by `POST /api/admin/accounts/:id/models/discover`, always through the one locked writer, and an id leaves only when its caller named it (`05-routing-and-failover.md#every-write-to-supportedmodels-goes-through-one-function`). The hourly sweep writes the separate `ModelCatalog` table — a *description*, read by no part of selection — and, when `autoAddModels` is on, **adds** newly listed ids to a **non-empty** list (never a removal, never an id in `supportedModelsRemoved`, never onto an empty list, which would narrow a passthrough) |
| `supportedModelsRemoved` | json, optional | The ids recently removed from `supportedModels`, as `[{ model, removedAt, by }]`, kept for `MODEL_REMOVAL_MEMORY_DAYS`. Read by routing only to explain a `model-unsupported` refusal ("removed at T by X"), and by the sweep's auto-add to keep a removed id out; never admits or excludes an account. Written by the same locked writer, nothing else |
| `autoAddModels` | bool, default `true` | Whether the hourly `model_catalog_refresh` sweep extends a non-empty `supportedModels` with ids the provider newly lists (migration 0060); on OpenRouter, only newer versions of the models on it. Console: "Add new models the provider lists". Off freezes the list against the sweep; Discover and the operator's edits still write it |
| `weight` | number | Bias for the `weighted` policy. The account's own default; a Pool membership carries its own and wins where it is set |
| `priority` | number | Strict order for the `priority-failover` policy. Same relationship to a membership's own value |
| `health` | in-memory | Cooldown expiry, recent failures, in-flight count, quota headroom. Snapshotted and injected into selection |
| `lastUsedAt` | timestamp, optional | When the account last served a usage-flushed attempt. Read by the weekly idle probe and shown on the console — both coarse — so the usage flush stamps it at most once per `lastUsedMinIntervalMs` (60 s by default) per account, and the column is deliberately unindexed: an indexed stamp made every flush a non-HOT rewrite of the whole account row (0044) |
| `vendProfile` | json, optional | Required for `generic-key` (`400 vend_profile_required`), refused elsewhere (`400 vend_profile_not_accepted`): `{ service, authHeader, authScheme: raw \| bearer, balance?: { path, field } }` — how an app presents the leased key and where `vend_refill` reads the balance. See [14-key-vending.md](14-key-vending.md) |
| *(exhausted re-test ladder)* | separate `account_exhausted_watches` table | Rule 7's bounded re-test of an `exhausted` account: re-tests spent, next due instant, last re-test. Persisted (0044) so replicas taking turns on `cooldown_recheck` share one doubling clock and a restart resumes it instead of starting over at the first step. One row per watched account, cascaded with it |

The account-delete response includes `cleanup: removed | deferred | not_applicable` separately from
`deleted: true`. Deletion is already durable when cleanup is deferred. The console closes the
confirmation dialog and shows a dismissible notice that the account cannot route while its
credential directory awaits confirmed owner exit; unknown exits may require operator follow-up.
No directory path, boot identity or owner marker is rendered in that notice.

Only a subscription account owns a directory, so any other account's `cleanup` is `not_applicable`.
A directory that could not be revoked or removed is `deferred`, and `config_dir_reap` finishes it;
the `account.deleted` audit row is written either way. A revoked key in scope blocks neither an
account nor a pool delete.


**Who writes `status`, and what may overwrite what.** The column holds two different kinds of fact.
`active` and `disabled` are the **operator's** — a setting, written from the console. `cooling_down`,
`exhausted`, and `needs_reauth` are the **router's** — verdicts formed by the breaker from what an
upstream answered.

Only two of the router's three are stored, and the split is the `cooling_down` ≠ `exhausted` rule
made durable. A cooldown is clock-recoverable, so it stays in memory: re-deriving it after a restart
costs one failed request, and a stored countdown is stale the moment the process holding it dies.
`exhausted` ends only when a human buys something, and `needs_reauth` only by a login or by the one
refresh a refreshable credential earns, and no clock does either, so they are written through to the row by the replica that observed them (`ACCOUNT_STATUS_WRITE_INTERVAL_MS`, off the
request path, coalesced per account) — otherwise the verdict lives in one replica's memory, vanishes
on the next deploy, and the dashboard's red "needs top-up" banner has no source.

Every observed write is a **guarded** statement (`updateStatusWhen`), never an unconditional one:

- **`disabled` is never overwritten.** It is the operator's word, and no provider response revises it.
- **A standing block is never overwritten by another standing block.** The first one recorded is the
  one the operator is acting on; the account is out of rotation either way.
- **`disabled` is never *written* by an observation either**, even though the breaker forms it from
  an `api-key` account's `401` — storing it would make a bad key indistinguishable from an account a
  human switched off.

Clearing is the mirror image and belongs to whoever owns the remedy: `exhausted` is lifted by the
operator's **Re-check now** (guarded to `exhausted` alone, then the warm catalog is refreshed), and
`needs_reauth` only by a completed login, by `claude auth status` reporting the account logged in, or
by a successful refresh of a parked OAuth credential, one per credential generation
(`authRefreshSpentOn`, [01-architecture.md](01-architecture.md#credential-refresh-is-not-a-cron-job)).

**Which accounts have a refresh lifecycle at all.** `tokenExpiresAt` and `refreshState` exist only
for accounts the router refreshes: non-Anthropic OAuth subscriptions (ChatGPT/Codex today).
API-key accounts have neither — they are valid until revoked upstream. **Claude subscription
accounts have neither either**: their tokens live in `configDir` and are refreshed by the Agent SDK,
so the router has no token lifecycle to model, schedule, or persist for them. It only observes an
SDK-reported auth failure and sets `needs_reauth`. Refresh is expiry-driven and single-flighted,
never a poll — see [01-architecture.md](01-architecture.md#credential-refresh-is-not-a-cron-job).

**`billing` is a property of the Account, not of the Provider.** The same provider sells both:
z.ai, Kimi and MiniMax each sell a flat-fee coding plan behind the same endpoint and the same key
shape as their pay-per-token API, and no request the router can make tells the two apart. Only the
operator knows which they bought, so they record it here. Two Accounts of one Provider may
legitimately disagree — one z.ai key on a coding plan and another on the metered API sit in the same
pool — which follows from many Accounts per Provider being the normal case, above.

| Value | Means | Usage prices as |
|---|---|---|
| `metered` | A per-token bill | Real spend, `costBasis: "metered"` |
| `subscription` | A flat fee for the period, with no per-request charge at all | An *attribution* — what those tokens would have cost on that vendor's public API — reported as `costBasis: "notional"` and never summed with metered spend |

The **default** comes from the provider's driver, and where that default is `subscription` it is
also the only answer: `anthropic-oauth` and `openai-oauth` are sold only that way, have no per-token
price to meter, and their Accounts are **fixed** there. A write asking for `metered` on one of them
is refused (`billing_fixed`), and the console omits the control rather than offering a choice that
cannot be made. Every other provider defaults to `metered` and the operator may mark an Account as a
plan. Deriving this from the provider id instead — the way a hardcoded set of "subscription
providers" inside the cost estimator once did — answered two different questions the same way, and
priced a coding-plan account exactly as it priced a pay-per-token one. Pricing rules:
[08-observability.md](08-observability.md#cost-estimation).

Model aliases resolve only own string entries in the configured dictionary. An inherited property
such as `constructor` is not an alias; an explicit own entry with that name is valid. Missing or
non-string entries leave the requested model unchanged. Shipped price, context-window and
subscription-label dictionaries likewise ignore inherited properties, keeping unknown names unknown.

### Quota window state

One entry per window, because windows reset independently and the account is blocked by whichever
one is spent. The operator's questions are "when does it come back?" and "is it back yet?", so the
model carries the answer *and* how trustworthy it is.

| Field | Type | Notes |
|---|---|---|
| `window` | enum | `five_hour` \| `seven_day` \| `seven_day_opus` \| `seven_day_sonnet` \| `overage` \| `spend_limit` (a metered key's own spend cap, OpenRouter's `GET /api/v1/key`) |
| `utilization` | number, **optional** | Fraction of the window consumed. Optional on purpose: a threshold-triggered source reports nothing until consumption nears the limit, so `null` is a normal reading for most of a window, not a fault |
| `utilizationSource` | enum | `continuous` (a usage endpoint that returns a real percentage at any time — Anthropic's OAuth usage endpoint for Claude subs) \| `threshold-triggered` (an alarm that fires only near the limit — the SDK's `rate_limit_event`) \| `none`. **Always carried, and displayed with the gauge** — see below |
| `resetsAt` | timestamp, optional | When this window refills. Rendered as an absolute time *and* a live countdown |
| `resetSource` | enum | `provider-reported` (SDK `rate_limit_event`, `Retry-After`, provider field) \| `estimated` (computed from the window type) \| `unknown` (backoff only). **Always displayed** — a guessed reset shown as fact is worse than no reset |
| `lastCheckedAt` | timestamp | When this state was last refreshed, by the half-open probe or the operator's "Re-check now" |
| `limitUsd` | number, optional | A `spend_limit` window's cap in US dollars, when the provider states it (OpenRouter's per-key `limit`); absent on every other window. With `utilization` it is what is left of the cap. Display only, never read by routing. A later reading that states no cap keeps the stored one |
| `advisory` | boolean, optional | **Display only.** A provider carries this on a window whose reading the router must not block on — e.g. the Codex `x-codex-primary-*` / `-secondary-*` headers, where the `openai-luna` pool has a single member and a 100% reading would switch it off for up to seven days on the router's own say-so. `isWindowSpent` returns `false` for an advisory window regardless of utilization, and the admin view's `spent` field therefore reads `false` for an advisory window even at utilization 1. Absent is `false`. Distinct from `blocksRouting === false` (durable retirement evidence set by recovery) and from `retiredAt !== null` (the same) |

**Continuous vs. threshold-triggered is a first-class distinction, not a provider detail.** The two
kinds are not interchangeable and the model must never flatten them into one number:

| Kind | Reads | Good for | Not good for |
|---|---|---|---|
| **Continuous** | a real percentage for every active window, at any point in it | ranking accounts by remaining headroom — the `quota-aware` policy; a UI gauge that means something all window long | — |
| **Threshold-triggered** | `null` until consumption crosses a threshold near the limit | tripping the circuit breaker, and it is free — it rides responses already being made | **ranking.** It is an alarm, not a gauge |

Two consequences carried by `utilizationSource`:

- **`quota-aware` needs a continuous source to mean anything.** With only threshold-triggered
  signals every candidate reads `null` for most of a window, they all tie, and the policy degrades
  to round-robin — see [05-routing-and-failover.md](05-routing-and-failover.md).
- **An empty gauge from a threshold-triggered source is correct and reads as broken.** Label it, or
  an operator debugs a working system — and, worse, cannot tell it apart from a *missing continuous
  signal*, which is the case that actually needs action.

An `exhausted` Account has **no** reset by definition — that is what separates it from
`cooling_down`. It carries a "needs top-up" state, never a countdown and never an invented ETA.

## Pool

Pool mutations commit configuration, membership and redacted audit events in one transaction.
Existing pool edits lock the row before reading membership and validating overflow, so concurrent
edits validate the latest committed state. A one-member add or remove is a single statement that
never reads the set, so it is atomic against any concurrent edit. A whole-set `PATCH` is guarded
against a stale read only when it sends the pool's `revision` (the console always does); one that
omits it can still drop or restore another operator's members — see
[04-api-keys-and-access.md](04-api-keys-and-access.md#pool-membership-writes). The response uses the committed snapshot, and
its catalog refresh finishes before success is returned.

A referenced account or pool deleted between validation and the write causes an atomic rollback
and a `409 reference_deleted` response. PostgreSQL deadlocks retry the complete transaction up to
three attempts, including account deletion and its foreign-key cascades; post-commit cache hooks
run only after the successful commit.

| Field | Type | Notes |
|---|---|---|
| `id` | id | |
| `name` | string | Human-chosen |
| `policy` | enum | `sticky` (default) \| `round-robin` \| `weighted` \| `least-used` \| `priority-failover` \| `quota-aware` \| `cost-tier` — see [05-routing-and-failover.md](05-routing-and-failover.md). Every policy honors an existing Session → Account binding; the policy only decides where an *unbound* Session lands. On a Pool of Claude subscriptions serving many parallel agents, `round-robin` spreads new sessions evenly while `priority-failover` piles them onto the top Account |
| `members` | Account[] | Ordered/weighted set. An Account may sit in several Pools |
| `members[].weight` | number | Bias for `weighted`, **within this Pool only**. Defaults to the Account's own when the membership is created |
| `members[].priority` | number | Order for `priority-failover`, within this Pool only; lower is tried first. Same default |
| `freeTail` | boolean, default false | `cost-tier` only: `free`-billed members serve a **named** model, as the last tier. Off, they serve only the `free` model name. See [05-routing-and-failover.md](05-routing-and-failover.md#cost-tier) |
| `overflowAccountId` | id, optional | The Pool's **member of last resort** — typically a paid API key — engaged only once every *other* member has filtered out, and invisible to the policy until then. **Must be one of `members`.** Absent means the Pool simply fails when its members are unavailable, which is the default: spending real money is opted into, never inferred. See [05-routing-and-failover.md](05-routing-and-failover.md#overflow-optional-opt-in) |

**`weight` and `priority` belong to the membership, not to the Account.** The same Account can be
the first choice in one Pool and the last in another, which is the whole point of "many accounts of
the same provider". Membership is written as a whole set, so every write restates every member —
and a member whose `weight`/`priority` the write **omits keeps what it already carries**, falling
back to the Account's own only when the membership is new. Without that rule, renaming a Pool would
re-flatten a `weighted` one and re-order a `priority-failover` one: routing changing because someone
fixed a typo. Sending a number is the only way to change one.

**The overflow is a designation on a membership, not an escape from it.** Candidates are
`pool_members ∩ key_scope` and nothing widens that ([04](04-api-keys-and-access.md)), so an
overflow outside the membership would let a key scoped to this Pool spend an Account the Pool does
not hold — and see its models in `/v1/models` — the moment every member cooled down. Both writes
check it against the Pool *as it will be after the write*, so an edit that drops the overflow's
membership is refused (`overflow_not_member`, `400`) rather than leaving a reference routing never
honors; routing refuses one that predates the rule for the same reason.

**Deleting the overflow Account clears the reference; it never deletes the Pool.**
`overflow_account_id` is `ON DELETE SET NULL` for exactly that reason — losing a fallback must
degrade the Pool to "no overflow", not destroy the Pool and every key bound to it. Membership is
the opposite case and cascades: a `pool_members` row has no meaning without both ends. Deleting
the Account therefore clears both, which keeps the two consistent.

**A Pool with no member for `RETENTION_EMPTY_POOL_DAYS` (7) is deleted.** `empty_since` records when
it last became memberless — `NULL` while it holds a member, the creation instant for a Pool made
empty — and is kept by a trigger on `pool_members` (migration 0047), because an Account deletion
empties a Pool through the cascade above with no Pool write a service could observe. The
`pool_reap` task ([01-architecture.md](01-architecture.md#the-periodic-tasks)) re-checks each
candidate under the Pool's row lock, then settles every key naming it in the same transaction: a
key scoped to Pools whose every Pool is now gone is **revoked** (`key.revoked`, `reason:
"pool_reaped"`), and any other key just loses the binding through the `api_key_pools` cascade.
The admin delete refuses a Pool any key still names; the reap is the one deletion that cannot ask
a human first, so it settles the keys itself. Each deletion and revocation is an alert line
([08-observability.md](08-observability.md#scheduled-task-visibility)).

## ApiKey

Router-issued credential, `mar_live_…`. **Deliberately not a one-time-shown, hash-only key.** The
value is stored encrypted at rest (AES-256-GCM, the same `ENCRYPTION_KEY` as upstream credentials)
and the admin can view and copy it again at any time. Rationale: an operator running a fleet of
agents must be able to look a key up later without rotating it.

Verification path: indexed lookup by display prefix → decrypt → constant-time compare.

| Field | Type | Notes |
|---|---|---|
| `id` | id | |
| `name` | string | **Required**, human-chosen: `sebastian-laptop`, `ci-agent-3`. Unique — the admin service refuses a clash under an advisory lock, and since `0045` a unique index (`api_keys_name_key`) holds it for every writer; the repository surfaces a clash as `ApiKeyNameTakenError` |
| `value` | encrypted | The full `mar_live_…` string. Retrievable by the admin at any time |
| `prefix` | string | Short display prefix, indexed — makes verification a lookup, not a table scan |
| `scope` | enum | `all` \| `pools` \| `accounts` — full vs. limited, see below |
| `scopeTargets` | Pool[] \| Account[] | The Pools or the explicit Accounts the scope names. Empty when the scope is `all` |
| `owner` | slug, optional | Attribution label: who the key was issued to. Not a router user; no login, no role |
| `ownerKind` | enum, optional | `person` \| `service`. Groups usage views only |
| `tool` | slug, optional | Attribution label: the tool the key is used from |
| `purpose` | string, optional | Free text, trimmed, at most 500 characters |
| `rateLimit` | config | Per-key request/token ceiling |
| `expiresAt` | timestamp, optional | |
| `viaConnect` | bool | Handed to a client by the console login, not minted on the Keys page. Such a key is under the OpenRouter price ceiling wherever one is configured (0071). Set at mint, never edited |
| `revoked` | bool | Excluded from verification at once on the replica that handled the revoke, and on the others within `KEY_CACHE_TTL_SECONDS` (up to `KEY_CACHE_STALE_ON_ERROR_SECONDS` longer while Postgres does not answer) |

### Key scope — full vs. limited

| Scope | Reaches | Use |
|---|---|---|
| `all` | Every active Account | The "trusted teammate" key |
| *pools* | The members of one or more Pools, inheriting each pool's routing policy | The normal case |
| *accounts* | An explicit list of Accounts, ignoring pool membership | "This CI agent may only ever burn the cheap OpenRouter key"; "this contractor's key touches exactly one sub" |

Scope is enforced at selection time: the candidate set is **always the intersection** of the pool's
members and the key's scope. A key can never reach an Account outside its scope, whatever the
routing policy would prefer, and a scope that resolves to an empty candidate set fails with an error
naming the reason — never a silent widening.

## Session

Conversation identity, used for routing and usage attribution. Retained on a TTL.

**On the Claude subscription (Agent-SDK) path the Session's Account binding is authoritative,
persisted state — not a sticky-routing hint.** An SDK session id is resumable **only** on the
Account that created it: another Account has never heard of it. So the binding is not a preference
that a policy may overrule and not a value that can be recomputed from a hash — it records a fact
about where the conversation physically lives upstream. See
[11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §4 and
[05-routing-and-failover.md](05-routing-and-failover.md).

| Field | Type | Notes |
|---|---|---|
| `key` | string | The session key — see derivation below |
| `apiKeyId` | id | Owning key |
| `accountId` | id, optional | **The binding.** On the SDK path: persisted, authoritative, and scoped to this Account — selection reads it as an input and returns it, rather than re-deriving a placement. Absent on the plain HTTP path, where placement is recomputed by rendezvous hashing and hopping is safe |
| `sdkSessionId` | string, optional | SDK path only. The upstream conversation id, meaningful **only** in the context of `accountId`. Never carried to another Account |
| `lineageState` | json, optional | SDK path only. Prefix hashes plus per-message SDK assistant UUIDs, used to classify the next request as continuation / compaction / undo / diverged before resuming ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §4) |
| `lastUsedAt` | timestamp | Drives the idle expiry |
| `fingerprintSource` | derived | Only when the key was fingerprinted, not header-supplied |

### What happens to the binding when the Account goes away

There is **no migration path**. A bound Session is never carried to another Account, because the
receiving Account cannot resume the id. The only available operation is to **invalidate the
binding and start a fresh upstream session**, and the router says so rather than pretending the
conversation continued.

| Account becomes | Binding | Next request on that Session |
|---|---|---|
| `cooling_down` | **Kept.** The clock will fix it, and the conversation is still resumable when it does | Waits for the clock (the honest `429`) unless the deployment runs `rebind`; then served by another Account, which **carries** the transcript over and resumes it |
| `exhausted` | **Refused** — no clock returns this Account | Served by another Account, which carries the transcript over and resumes it |
| `needs_reauth` | **Refused** | Same as above. Mid-request too: when the bound Account's credential is rejected or its window is spent on an attempt, the chain continues to the next candidate before any byte has reached the client, and that attempt carries the session |
| `disabled` / removed from the pool | **Refused** | Same as above |
| Out of the key's scope | **Refused for that key** | Scope always wins: the key's turn never runs on an Account it may not use. Its own conversation's transcript is still carried to one it may |

Two rules hold in every row. The row is **never re-pointed by hand**: a refused binding is kept,
and only the turn that actually answered on the new Account moves it (`remember`). And a turn that
could not carry the session — no transcript left, a carry refused, the session already gone —
starts fresh and **reports** it (`x-router-session-restart`), never hiding the loss behind a
silently truncated context. Carrying is the SDK-path equivalent of a local `claude` user's
`/login` mid-session: the conversation file stays, the credential changes
([11-anthropic-agent-sdk.md §4](11-anthropic-agent-sdk.md#carrying-a-session-to-another-account)).

On the plain HTTP path none of this applies — every request carries its full history, so an
unavailable Account costs a cold prompt cache and nothing else.

## UsageRecord

**One row per upstream *attempt*, not per client request.** Failover means a single client request
can emit several rows — three accounts tried, three rows — joined by a correlation id. Totals count
the client request once and the attempts separately, and the UI must say which is which or the
numbers look wrong. Rows are enqueued in memory and batch-written off the request path.

| Field | Type | Notes |
|---|---|---|
| `id` | id | One per upstream attempt |
| `correlationId` | id | Shared by every attempt belonging to one client request |
| `attempt` | number | 1-based position in the failover chain |
| `apiKeyId` | id | |
| `accountId` | id | Which account actually served it |
| `sessionKey` | string | |
| `model` | string | The model the client asked for |
| `tokensIn` / `tokensOut` | number? | As reported by the upstream; null when nothing was measured, never zero |
| `reasoningTokens` | number? | The reasoning part of `tokensOut`, where the upstream states it |
| `costEstimate` | number | From the static, user-overridable price table |
| `latencyMs` | number | |
| `outcome` | enum | Success, or the `RouterError` subclass that ended it |
| `createdAt` | timestamp | Kept for `RETENTION_USAGE_DAYS` (90). The totals per day are counted when the row is written and kept longer: [Usage is counted once](08-observability.md#usage-is-counted-once) |

Retained usage lives in raw rows and the v2 daily counters. Migration `0074`, the successor to released
2.104.0, physically retires the obsolete accounting tables, compatibility triggers and functions, and
unused columns without changing this logical UsageRecord shape or retained totals. The supported
rollback floor is 2.104.0; 2.103.0 must not start against that schema. Before this upgrade, fully
upgrade every replica to 2.104.0, or stop every 2.103.0 replica, including those still draining:
their usage writes require the removed `usage_contributions` table. See
[Usage upgrades and rollback](08-observability.md#usage-upgrades-and-rollback).

## KeyLease

Key vending ([14-key-vending.md](14-key-vending.md)): one hand-out of a vend account's key to a
router key. **Never stores the credential.** Shared, not exclusive — many active leases per account.

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | The `leaseId` an app renews, releases and reports with |
| `poolId` · `accountId` · `routerKeyId` | refs | Which pool it was leased from, which key, to whom |
| `issuedAt` · `expiresAt` | timestamp | TTL from `VEND_LEASE_DEFAULT_TTL_SECONDS`, clamped to `VEND_LEASE_MAX_TTL_SECONDS` |
| `releasedAt` | timestamp, optional | Release, report, a new key on the account, or `lease_sweep` (`= expiresAt`) on expiry. Null and unexpired = active, and only an active lease can be renewed or reported |
| `reportedState` · `reportedAt` · `detail` | optional | `exhausted` \| `rate_limited` \| `invalid`, as the app reported it |

Indexed on active leases per account and on `(pool_id, issued_at desc)`; deleted after
`VEND_LEASE_RETENTION_DAYS`.

## AccountReplicaLease

One row per Account (`account_id` is the primary key, not a foreign key), held by one replica at a
time. `owner` is the owning process incarnation, `generation` is a `bigint` that strictly increases
on every successful takeover, and `expires_at` plus `state` (`attaching` / `ready` / `draining` /
`released`) fence a stale owner. `storage_identity` names the `CLAUDE_CONFIG_DIR` the owner holds.
See [09-deployment.md](09-deployment.md) for the two-pod handoff protocol.

| Field | Type | Notes |
|---|---|---|
| `account_id` · `owner` · `generation` · `expires_at` · `storage_identity` · `state` | key + ownership | Identity and fencing state of the current ownership generation; `generation` is never a JS number |
| `handoff_owner` | uuid, optional | Current pending successor's owner incarnation; a successor writes it to ask the live incumbent to drain and release voluntarily |
| `handoff_requested_at` | timestamptz, optional | One timestamp for the current pending request, set from database time when `handoff_owner` is written |
| `handoff_seen` | `uuid[]`, not null, default `'{}'::uuid[]` | Successor owner incarnations that have requested handoff **during this generation**, one entry per successor (migration `0067`, after `0066` added the two marker columns) |

The requester history is scoped to one generation, not to the Account's lifetime. A successful
`requestHandoff` appends the successor to `handoff_seen`, sets it as `handoff_owner` and resets
`handoff_requested_at`. A seen successor cannot replace a newer pending request, and an unseen
successor is also refused if the lease has expired or been released. A successful `acquire` clears `handoff_owner`,
`handoff_requested_at` and `handoff_seen` as it increments `generation`, so the history resets on
takeover. `release` clears the two marker columns but leaves `handoff_seen` with the row for that
generation. The markers are advisory: ownership and fencing come only from `owner`, `generation`,
`expires_at` and `state`, never from a handoff request. There is no per-requester timestamp, no
archive across generations, and no ordering promise beyond the pending request being the newest one.

## AuditEvent

Append-only record of admin-plane mutations. **Never contains credential material.**

| Field | Type | Notes |
|---|---|---|
| `id` | id | |
| `kind` | enum | Account added, connected, reauthorized, re-checked; key created/revoked; policy changed; key value viewed; key handed to the client that asked for it; a client's request denied; `lease.issued`, `lease.reported` (data plane, key vending: `actor` = the router key's name, `actorKind: "router_key"`, no credential) |
| `subject` | ref | Entity id the event concerns |
| `detail` | json | Redacted by the tested redactor before write |
| `createdAt` | timestamp | 365 day retention |

## ModelCatalog

What each Account's upstream says it serves, and how big those models are. One row per
(Account, model).

**This table describes; it does not gate.** `Account.supportedModels` decides which Accounts a
request may land on; the sweep only ever adds to it, under the rules recorded on that field. Nothing in
selection reads this table, which is exactly what lets it refresh itself hourly: an upstream
retiring a model changes what `GET /v1/catalog` and the console *say*, and changes nothing about
where a request goes.

Keyed by **Account**, not by Provider — two Accounts of one Provider genuinely answer the listing
endpoint differently (a coding plan versus the metered API, or two `openai-compatible` Accounts
pointed at different base URLs), and collapsing them would make five Claude subscriptions share one
answer.

| Field | Type | Notes |
|---|---|---|
| `accountId` | ref | Cascades on delete: a description of a row that no longer exists is meaningless, not stale |
| `modelId` | text | **Upstream-side** id, exactly as the provider named it — the side `modelAliases` points *at* |
| `contextTokens` | int, optional | Total window. NULL is **unknown**, never zero and never unlimited: a client reading a missing window as "no limit" builds a request the upstream rejects |
| `maxOutputTokens` | int, optional | Largest completion the model will produce. NULL where nothing published one |
| `contextSource` | text, optional | `upstream` (the provider's own listing) or `shipped` (this image's table). Rendered wherever the number is: both are real published figures, but only one can know about a model released after the image was built. NULL exactly when both numbers are |
| `listingSource` | text | Which voice listed the **row**: `upstream` (an HTTP model listing), `live` (a Claude subscription's Agent SDK handshake), `answered` (no listing names it, but this Account answered a request for it, [03-providers.md](03-providers.md#a-model-newer-than-this-image)), or `shipped` (the fallback table for a subscription that could not be asked). Distinct from `contextSource`, which labels only the numbers — a live SDK row states no size, so it reads `live` here and `shipped` there. Defaults to `upstream`: every row written before the column existed came from an HTTP listing |
| `resolvedModel` | text, optional | For an alias row (`sonnet`, `opus`, `fable`, `haiku`), the canonical id it resolves to today — the SDK's own word, or the shipped alias map's. NULL for a concrete id. Rendered as `resolved_model` on `GET /v1/models`; never a rename on the request path |
| `refreshedAt` | timestamp | Rendered beside the catalog — a listing with no timestamp cannot be told apart from one that has quietly stopped refreshing |

A row is sourced **whole**, never field by field: if the listing stated a window, the row is the
listing's, output ceiling included; otherwise it is the shipped table's entirely. Mixing would make
`contextSource` a question with no answer.

Rows are replaced per Account as a set rather than upserted, so a model the upstream stopped
listing actually leaves. An `answered` row is the exception: the listing's silence is why it exists,
so it stays until the provider refuses the model by name. Many upstreams state no size at all — verified against the live endpoints:
z.ai, MiniMax and OpenAI answer `/v1/models` with an id, an object type and an owner and nothing
else — so those rows carry `shipped`. Anthropic's listing states `max_input_tokens` / `max_tokens`
and is read as `upstream`; the per-provider table is in
[03-providers.md](03-providers.md#model-sizes--what-each-listing-states).

## ModelTry

One row per (Account, model) the router asked for, or is about to ask for, because something named a
new model the Account's provider has no listing to confirm (`model_tries`, migration 0072). It holds
the wait and nothing else: whether the model is *listed* is an `answered` row of `ModelCatalog`.

| Field | Type | Notes |
|---|---|---|
| `accountId` | ref | Cascades on delete |
| `modelId` | text | In the spelling the Account's provider answers to |
| `tries` | int | Requests spent asking. Each doubles the wait |
| `triedAt` | timestamp, optional | When the last one was sent. `MODEL_DISCOVERY_TRIES_PER_DAY` counts these |
| `nextTryAt` | timestamp, optional | When it may be asked for. NULL once it answered |

A replica claims a row, wait included, before it sends the request: of two replicas one sends, and a
crash costs a wait instead of a second request.

## ScheduledTaskRun

One row per run of a periodic task. Background work is in-process and coordinated by a Postgres
advisory lock per task, so **this row is how anyone knows a sweep happened** — the admin UI reads it
to show "janitor last ran 4 min ago, deleted 812 rows", and a task that has stopped running shows as
a stale `startedAt` instead of failing silently. Contract and rationale:
[01-architecture.md](01-architecture.md#background-work-and-scheduling).

| Field | Type | Notes |
|---|---|---|
| `id` | id | |
| `task` | enum | Which periodic task — one value of the `scheduled_task` enum (janitor sweep, OAuth-state purge, quota floor refresh, config-dir reap, admin-session purge, idle-account probe, model-catalog refresh, SDK transcript sweep, credential keepalive, login-lifetime watch, weekly usage report, cooldown recheck, plan quota read, pool reap, pool roster check, egress proxy check, balance read, lease sweep, vend refill, OpenRouter price refresh; `usage_rollup` is a removed task whose past runs still carry the name) |
| `startedAt` | timestamp | Set when the advisory lock is acquired. A replica that fails the lock writes nothing |
| `finishedAt` | timestamp, optional | Null while running — and still null long after, on a run that was killed halfway |
| `outcome` | enum | `success` \| `failed` \| `partial` (batch limit reached, more work remains for the next run) |
| `itemsProcessed` | number | Rows deleted or aggregated, per the task's own unit. What the one-line summary log reports |
| `error` | string, optional | Message only, redacted. Never credential material |

Append-only, and swept by the janitor on `RETENTION_TASK_RUNS_DAYS` (30 days) — about twenty tasks on
cadences from a few minutes to a week write a few thousand rows a day between them. "Is a run of
this task still open?" (asked before every tick) rides a partial index on the open rows
(`scheduled_task_runs_open_idx`, 0044), and the tasks screen reads every task's last run and last
success in two statements (`latestPerTask`). When runs of one task share a `startedAt`, "last run"
and "last success" resolve by the immutable sequence allocated at begin, never by the random `id`
or heap position. Existing rows receive an arbitrary sequence during migration, since their original
insertion order is unavailable. This keeps the tasks screen and
resume cursors stay stable. **A run
with no `finishedAt` is never swept, however old it is**: that row is the only evidence a task
wedged or a process died holding the lock, and it is also the one row with no measurable end.

## Account state machine

| Transition | Trigger | Effect on routing |
|---|---|---|
| `active` → `cooling_down` | Upstream `429` for a spent rate-limit window, or circuit breaker trips on repeated failures | Filtered out of candidates until the cooldown expires. The window refills on a clock |
| `cooling_down` → `active` | Reported reset time passes, else exponential backoff elapses; a half-open probe (or the operator's "Re-check now") confirms. Or the hourly `cooldown_recheck` finds the account open before its stated reset | Eligible again; no operator action needed |
| `active` → `exhausted` | Driver classifies the upstream signal as a drained prepaid balance, an expired plan, or failed billing — **not** a refilling window | Removed from every candidate set immediately and surfaced loudly in the UI, because it silently shrinks the pool. No reset timestamp exists and no request is routed to it |
| `cooling_down` → `exhausted` | A retry after the cooldown, or the hourly `cooldown_recheck` during it, returns an out-of-credits signal instead of success | Same as above. From here the account is on the bounded re-test below, not the cooldown one |
| `exhausted` → `active` | A human tops up, fixes billing or replaces the credential, then "Re-check now" confirms against the provider's live signal. Or `cooldown_recheck` presses it: first after `EXHAUSTED_RECHECK_FIRST_MINUTES` (1 h), then doubling, never more than `EXHAUSTED_RECHECK_MAX_MINUTES` (24 h) apart | Eligible again. A still-drained account goes straight back — see [05](05-routing-and-failover.md#the-bounded-exhausted-re-test) |
| `active` / `cooling_down` → `needs_reauth` | Background OAuth refresh fails, or the upstream refuses the credential on a request, a recovery probe or the hourly `cooldown_recheck` | Excluded from routing rather than failing requests; surfaced in the admin UI. A refused refreshable credential gets its one refresh, off-path |
| `needs_reauth` → `active` | Operator completes Reconnect (same OAuth flow, existing row), or a refreshable credential's one refresh succeeds, including the extra attempt Re-check now buys | Eligible again, keeping id, pool membership, and usage history |
| `active` → `disabled` | Operator disables it | Filtered out indefinitely; no automatic return |
| `disabled` → `active` | Operator re-enables it | Eligible again. An account that never completed its sign-in returns to `needs_reauth` instead: it has nothing to serve with |

API-key accounts never enter `needs_reauth` (one exception: a vend account an app reports `invalid` — [14-key-vending.md](14-key-vending.md#state-machine-and-exits), which also gives vend accounts a balance-probe exit from `exhausted`, and leaves both states on a new `credential`) — they have no refresh and are valid until revoked
upstream. Claude subscription accounts do not refresh through us either: the SDK's config directory
handles it, and `needs_reauth` there means the SDK reported a login that can no longer be renewed.
Reconnect re-runs the CLI login into the same directory, keeping the row.

`cooling_down` and `exhausted` are never conflated. A clock fixes the first; only a human fixes the
second.

**Every transition out of `active` also decides the fate of the Sessions bound to that Account** —
`cooling_down` keeps their bindings, every other exit invalidates them, and an invalidated binding
means a restarted conversation, not a relocated one. See the table under
[Session](#session).

## ApiKey lifecycle

| Stage | What is true |
|---|---|
| **created** | The operator names the key and binds it to Pools. The value is generated and stored encrypted |
| **active** | Verifies on the data plane. The value is viewable and copyable from the admin UI at any time, as often as needed — viewing is audited and does not rotate the key |
| **revoked** | Fails verification at once on the replica that handled the revoke, and on the others within `KEY_CACHE_TTL_SECONDS` (up to `KEY_CACHE_STALE_ON_ERROR_SECONDS` longer while Postgres does not answer). Historical `UsageRecord` rows stay joinable |
| **purged** | 30 days after revocation the row is deleted by the janitor. The same statement writes an `api_key_tombstones` row (id, name, display prefix, owner, owner kind, tool, purge time; never the value), and an operator delete writes the same row in its transaction. Usage rows keep the key id, so reports still name the key |
| **tombstone swept** | `RETENTION_USAGE_DAILY_DAYS` (730) plus one day after the purge, as long as the day totals it labels. Only the usage label loader reads a tombstone: verification, reveal and the admin key list never do. Keys purged before tombstones existed stay "deleted" |

## Session lifecycle

| Stage | What is true |
|---|---|
| **derived** | On the first request that has no live session |
| **bound** | SDK path only: an Account and an `sdkSessionId` exist and are persisted. The conversation can be resumed — on that Account and nowhere else |
| **live** | Holds the conversation on one account: per-account prompt caching keeps paying off, and on the SDK path the conversation stays resumable at all |
| **carried** | The bound Account cannot serve (table above). The next SDK turn copies the transcript into the serving Account's config directory and resumes it there; its `remember` re-points the row. A carry that fails starts fresh, and the loss of prior turns is surfaced |
| **idle** | 24 h since last use → swept by the janitor, together with its fingerprint entry. **DEFERRED** for the SDK-path binding specifically: upstream SDK sessions live for weeks, so a 24 h sweep may destroy a resumable conversation for no reason — the right bound for that table is an open question ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §11) |

Session key derivation, in order:

1. **Client-supplied session header** — trimmed and bounded to 200 characters when present.
2. **HTTP fingerprint** — scoped by router key, using up to 1,024 raw bytes of the first nonempty
   user item or Responses string input. Appended turns and leading non-user items do not contribute.
   JSON formatting affects this key; identical openings can collide.
3. **No usable user opening** — a fresh per-request key, with no binding lookup or SDK session
   mapping. An explicit header still takes precedence.

Durable bindings are keyed by router key and session key; SDK cache entries and fingerprint aliases
also enforce Account ownership. The SDK alias uses parsed opening text and optional client cwd; it
is distinct from the HTTP byte fingerprint. No remote working directory is inferred.

What the key is *used for* differs by path, and the difference is the whole point:

| Path | Session → Account is | Consequence |
|---|---|---|
| Plain HTTP | **Recomputed** — the key is an input to rendezvous (highest-random-weight) hashing, stored nowhere | Survives restarts with no stored map; adding or removing an account only reshuffles that account's share of sessions |
| Agent SDK (`anthropic-oauth`) | **Stored and authoritative** — hashing places a *new* Session, and after that the persisted binding is read, not re-derived | A recomputed guess cannot resume an id another Account owns. This is the one mapping that must survive a restart as data, not as arithmetic |

## Persisted vs. in-memory

| Persisted (Postgres) | In-memory only (bounded LRU) |
|---|---|
| Account (incl. encrypted auth material) | Account health: cooldown expiry, in-flight count, recent failures |
| Pool and membership | The session/fingerprint **caches** — a fingerprint entry dies with its session. A cache in front of the row below, not the truth |
| **Session → Account binding + `sdkSessionId` + lineage state** (SDK path) — authoritative, because it cannot be recomputed and a lost binding costs a live conversation | Rendezvous placement for unbound sessions and for the plain HTTP path — pure arithmetic, nothing to store |
| ApiKey (incl. encrypted value) | Rate-limit and circuit-breaker counters — expire with their reset window |
| UsageRecord and the totals per day | Selection snapshots (constructed per request, injected into the pure selector) |
| AuditEvent | The pending write queue of `UsageRecord` rows, drained in batches by the background writer |
| Pending OAuth state + PKCE verifier (one-shot, 10 min TTL) | Per-account refresh timers and their single-flight guards — rebuilt at boot from `tokenExpiresAt` |
| ScheduledTaskRun — deliberately persisted, because an in-memory last-run record dies with the process that wedged | The advisory lock itself: a Postgres session-scoped lock, released on disconnect, never a row |
| Last known quota window state per Account | The hot copy of it that selection actually reads |
| AccountReplicaLease, including per-generation requester history (`handoff_owner`, `handoff_requested_at`, `handoff_seen`) | The generation-fenced ownership token a replica holds in memory |

Per-Account `CLAUDE_CONFIG_DIR` contents are the third location: a persistent volume on disk, owned
by the SDK, holding live credential material — neither a database row nor a cache.

Caches are size-bounded with coordinated eviction, and the read path is served from them so nothing
in normal request handling waits on the database. Retention windows are configuration, not constants
in code.

Related: [00-overview.md](00-overview.md) · [01-architecture.md](01-architecture.md) ·
[03-providers.md](03-providers.md) · [05-routing-and-failover.md](05-routing-and-failover.md) ·
[06-protocol-translation.md](06-protocol-translation.md) · [07-security.md](07-security.md) ·
[11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md)
