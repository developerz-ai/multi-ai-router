# Key vending

Status: **in progress** (plan `docs/plans/2026/12/06/101-key-vending/`). Owner ruling 2026-12-06
(`sebyx07`), amending non-negotiable 3: the router may hold plain API keys for **non-LLM platforms**
and **lease the raw key** to apps. Kubeez is the first consumer: three keys shared by about ten apps.

Everything else in this repo routes a request *through* the router so the credential never leaves.
Key vending is the opposite shape on purpose: the app calls the platform itself, with a key the
router hands it. What the router adds is the pool — round-robin across keys, lease TTL with
auto-return, shared knowledge of which key is spent, refill detection, and a notification when one
comes back.

## The boundary

| Rule | Statement |
|---|---|
| Opt-in accounts only | Only a `generic-key` Account is vendable. No other provider's credential is ever leased, and no setting makes one so |
| LLM credentials never vend | A Claude sub, a ChatGPT login, an Anthropic/OpenAI/OpenRouter/… key: none is leasable. LLM traffic goes through the data plane, where the credential stays inside the router |
| Inference never sees a vend account | `generic-key` has no driver (registry `transport: "vend"`). Vend accounts are left out of the warm routing catalog at load (accounts, pool memberships, the overflow role), so selection, `/v1/models`, recovery probes, the idle probe and the inference exhausted re-test never see one; egress also refuses `vend` as a second fence |
| Pools-scoped keys only | A router key may lease from a pool only if its scope is `pools` **and** contains that pool. `all` and `accounts` scope → `403`. Full scope never implies "may read raw keys" |
| One place on the wire | The credential appears in the `POST /v1/leases` `201` body and nowhere else: not in logs, errors, audit `detail`, any admin endpoint, or the console |

Rationale and threat notes: [07-security.md](07-security.md#key-vending).

## Concepts

| Concept | One line |
|---|---|
| **Vend account** | An Account of provider `generic-key`: `label`, the raw key as its encrypted `credential`, `baseUrl` (the platform's API base) and a `vendProfile` — all three required |
| **`vendProfile`** | `{ service, authHeader, authScheme: "raw" \| "bearer", balance?: { path, field } }` — how an app presents the key, and how the router reads the balance. Required for `generic-key` (`400 vend_profile_required`), refused on every other provider (`400 vend_profile_not_accepted`). `AccountView.vendProfile` is `null` elsewhere |
| **Preset** | A named profile + base URL shipped in `apps/api/src/providers/drivers/generic-key.ts`, listed by `GET /api/admin/providers` at `providers[].vendPresets` = `[{ id, name, baseUrl, profile }]` (empty for every other provider), so the console prefills it. `kubeez` is the first |
| **Vend pool** | An ordinary Pool whose members are vend accounts. Its round-robin rotation counter breaks selection ties |
| **Lease** | A record that router key K was handed account A's key from pool P, until `expiresAt`. **Shared, not exclusive**: several apps may hold leases on one key at once. Never stores the credential |
| **Pin** | `accountId` on a lease request: lease that one account instead of the rotation (see below) |
| **Report** | An app telling the router what the platform said about a leased key: `exhausted`, `rate_limited` or `invalid` |

## API

Data plane, router-key auth (`Authorization: Bearer mar_live_…` or `X-API-Key`). `:pool` is a pool
name or id.

| Route | Body → result |
|---|---|
| `POST /v1/leases` | `{ pool, ttlSeconds?, accountId? }` → `201 { leaseId, pool, accountId, accountLabel, service, baseUrl, credential, authHeader, authScheme, issuedAt, expiresAt }` |
| `POST /v1/leases/:id/renew` | `{ ttlSeconds? }`, `{}` or no body → `200 { leaseId, expiresAt }`; expired, released or ended by a re-key → `410 lease_expired`; a body that is not JSON → `400` |
| `POST /v1/leases/:id/release` | `{}` or empty → `204`, idempotent |
| `POST /v1/leases/:id/report` | `{ state: "exhausted" \| "rate_limited" \| "invalid", retryAfterSeconds? (1–604800), detail? (≤ 500 chars) }` → `200 { leaseId, accountId, label, state, resetAt? }`; releases the lease. **Only on an active lease**: released, expired or ended by a re-key → `410 lease_expired`, and the account is untouched |
| `GET /v1/pools/:pool/status` | `{ pool, accounts: [{ accountId, label, state, resetAt?, activeLeases, balance? }], ready }` — `state` is `ready` \| `cooling_down` \| `exhausted` \| `needs_reauth` \| `disabled` |
| `GET /v1/pools/:pool/events` | SSE: `account.exhausted`, `account.ready`, `account.cooling_down`, `account.needs_reauth`, each `data: { accountId, label, pool, state, resetAt?, at }`; a `: ping` comment every `VEND_EVENTS_KEEPALIVE_SECONDS`. The router ends the stream when it shuts down, and when the key is revoked, expired, no longer scoped to the pool or cannot be verified (checked before each event and ping); an app reconnects. A reader that falls behind is owed each account's latest event, not every one between. `HEAD` answers the headers only |

`ttlSeconds` (1 to 31536000) defaults to `VEND_LEASE_DEFAULT_TTL_SECONDS` and is **clamped** to
`VEND_LEASE_MAX_TTL_SECONDS`, never refused, so an app need not know the operator's ceiling. A lease
belongs to the router key that took it: renew, release or report from another key is
`404 lease_not_found`, the same as an unknown or non-uuid id.

`ready` means the account is `active`, holds a credential, and has no live cooldown. `balance` is
the last probed value of the profile's `balance.field`.

### Pinning a lease to one account

An app that starts an async job with key A must poll that job with key A — the platform ties the
job to the key. So `POST /v1/leases` takes an optional `accountId`: the lease goes to that account
instead of the rotation. A pin on a `ready` account is always allowed. A pin on a `cooling_down` or `exhausted` account (a
poll usually spends nothing) is allowed only if the same router key held a lease on that account
within `VEND_LEASE_RETENTION_DAYS` — the job it polls must be one it started — else
`403 scope_violation`; `needs_reauth` or `disabled` → `409 lease_account_unavailable`; an
account that is not a vend account of that pool → `403 scope_violation`. The `201` body is the same.

### Selection and errors

Ready vend accounts in the pool, ordered by fewest active (unexpired, unreleased) leases, ties
broken by the pool's round-robin counter. For lease issuance, checks run in this order. `status`
and `events` share only the scope checks (the first three rows, `403` / `404`) and otherwise always
answer with the pool's state, however many keys are spent:

| Condition | Code |
|---|---|
| The router key's scope is not `pools` (checked before any lookup) | `403 scope_violation` |
| Unknown pool | `404 pool_not_found` |
| Pool not in the key's scope, or it holds no vend account | `403 scope_violation` |
| None ready, some cooling | `429 quota_exhausted` + `Retry-After` (the earliest reset) |
| None ready or cooling, some exhausted | `402 credits_exhausted` |
| Every vend account `needs_reauth` or `disabled` | `503 no_healthy_account` — a human wall, no `Retry-After` |
| Pinned account `needs_reauth` / `disabled` | `409 lease_account_unavailable` |
| Pinned account non-ready (`cooling_down` / `exhausted`) with no lease by this key within `VEND_LEASE_RETENTION_DAYS` | `403 scope_violation` |
| Unknown lease, another key's lease, non-uuid id | `404 lease_not_found` |
| Renew or report on a lease that expired, was released, or was ended by a re-key | `410 lease_expired` |

Each is a `RouterError` subclass with one stable code, as everywhere else.

## State machine and exits

A report moves the **account**, not just the lease — the next app to lease sees it at once. Every
transition emits a pool event and writes the operator alert line
`msg: "vend account state changed"` with `accountId, label, vendState, cause, pools, resetAt?`. The
event goes to the pools the account is in when they are looked up, right after the change. If that
lookup fails, the change stands, the alert line names no pool, and an error line says nobody was told.

One account's transitions run one at a time, each from its first read to its event
(`services/leases/transitions.ts`), so apps hear them in the order they took effect. An operator's
edit or disable is one of them, from before its commit until its event, and so is whatever ends a
lease: a report that waited behind a release or a re-key finds its lease ended, answers `410` and
moves nothing. The queue is in process, which is
enough because one replica vends. Issuing a lease never waits on it, and a refill reads the balance
before it takes its turn.

| Report / signal | Account becomes | Exit |
|---|---|---|
| `exhausted` | `exhausted` — durable | With a balance profile: `vend_refill` probes it (below). Without one: the bounded re-test ladder (below). Either way, **Re-check now** or re-keying |
| `rate_limited` | `cooling_down` until `now + (retryAfterSeconds ?? VEND_RATE_LIMIT_COOLDOWN_SECONDS)` — in process | The clock: the expiry timer emits `account.ready`. Sooner: **Re-check now** or re-keying |
| `invalid` | `needs_reauth` — durable | Re-keying |
| Operator disables | `disabled` | The operator re-enables |

The durable writes (`exhausted`, `needs_reauth`) are synchronous and guarded
(`vendAccounts.park`): they never overwrite `disabled`, and they land only while the account still
holds the key the lease handed out. They do not go through the batched inference status writer,
which is fenced on inference observations.

**Exits, every one named:**

- **Refill probe.** With `balance` in the profile, `vend_refill` GETs `baseUrl + balance.path`
  every `VEND_REFILL_INTERVAL_MINUTES`, at most `VEND_REFILL_BATCH_SIZE` accounts a run, the
  longest-unprobed first so none starves — a direct GET that ignores any egress proxy and never
  spends credit. The value lands in `account_balances` (`currency` = the profile's `balance.field`);
  a number above `VEND_REFILL_MIN_BALANCE` → `active`, `account.ready`, alert line.
- **Bounded re-test, without a balance profile.** Rule 7's ladder (`stepExhaustedWatch`) runs
  inside `vend_refill`, in process — not in `account_exhausted_watches`, which `cooldown_recheck`
  prunes for accounts outside the routing catalog. A step has nothing to probe, so it returns the
  account to ready; an app that still hits the wall reports it again and the ladder doubles. A
  restart starts the ladder over at the first, shortest wait.
- **Re-check now** on a vend account never takes the inference path: it clears `exhausted` or a
  running cooldown → ready (announced) and leaves `needs_reauth` alone. It writes no
  `account.rechecked` audit row.
- **Re-keying.** `PATCH /api/admin/accounts/:id` with a new `credential` on a vend account in
  `needs_reauth` or `exhausted` sets it `active` — the exit both states name; one an operator
  disabled stays `disabled`. What was known about the old key goes with it: in the same transaction
  every open lease on the account ends, so an app still holding the old key gets `410` on its next
  report or renew and leases the new one. A cooldown belongs to the key that hit the limit, so the
  new key can be leased as soon as it is stored, and a late report on the old key changes nothing and
  is not announced. `account.ready` is announced whenever the account ends up ready, also when the
  old key was healthy. Moving `baseUrl` to another origin without a new `credential` is refused, as
  for any provider.

- **Re-enabling** a disabled account announces `account.ready`. Disabling one is the operator's own
  act and is not announced.

`invalid` is the one way an API-key account reaches `needs_reauth`: an LLM key's refusal is
classified by its driver; a vend account has none, so the app is the classifier.

A lease past `expiresAt` is returned by `lease_sweep` (`released_at = expires_at`) every
`LEASE_SWEEP_INTERVAL_MINUTES`; rows older than `VEND_LEASE_RETENTION_DAYS` are deleted by the same
task. `lease_sweep` and `vend_refill` are ordinary scheduler tasks: advisory lock, bounded batch, a
`ScheduledTaskRun` row.

## Admin API

Credential-free, like the rest of the admin plane.

| Route | Returns |
|---|---|
| `GET /api/admin/pools/:id/leases?limit=` | Recent leases (`limit` default 100, max 500): `id, accountId, accountLabel, routerKeyName, issuedAt, expiresAt, releasedAt, reportedState, reportedAt, detail, active` |
| `GET /api/admin/pools/:id/vend-status` | The same body as `GET /v1/pools/:pool/status` |
| `POST` / `PATCH /api/admin/accounts` | Take `vendProfile` (see Concepts) |
| `GET /api/admin/providers` | `generic-key` with `transport: "vend"` and `vendPresets` |

## Config

| Env | Default | Meaning |
|---|---|---|
| `VEND_LEASE_DEFAULT_TTL_SECONDS` | `900` | Lease TTL when the app names none; itself clamped to the max |
| `VEND_LEASE_MAX_TTL_SECONDS` | `86400` | Ceiling every requested TTL is clamped to |
| `VEND_RATE_LIMIT_COOLDOWN_SECONDS` | `60` | Cooldown for a `rate_limited` report with no `retryAfterSeconds` |
| `VEND_REFILL_INTERVAL_MINUTES` | `15` | `vend_refill` cadence |
| `VEND_REFILL_BATCH_SIZE` | `25` | Most accounts one `vend_refill` run probes, longest-unprobed first |
| `VEND_REFILL_MIN_BALANCE` | `0` | Balance must be strictly above this to count as refilled (`0` is a valid setting) |
| `VEND_LEASE_RETENTION_DAYS` | `30` | Lease row retention |
| `VEND_EVENTS_KEEPALIVE_SECONDS` | `20` | SSE `: ping` interval |
| `LEASE_SWEEP_INTERVAL_MINUTES` | `5` | `lease_sweep` cadence |

All are whole numbers ≥ 1 except `VEND_REFILL_MIN_BALANCE` (≥ 0).

## Audit and observation

`lease.issued` and `lease.reported` land in `audit_events` with `actor` = the router key's name and
`actorKind: "router_key"`, plus pool, account and lease id — never the credential.
`lease.reported` carries the new state as `accountState` (`state` is a redacted field name). The
app's report `detail` is redacted before it is stored — the account's own credential, then the
redactor's value patterns — since an app may paste a platform error that quotes the key. The
console's pool view shows vend status and recent leases from the admin routes above.

Leases are not `UsageRecord`s: the router never sees the platform call, so it cannot count it.

## App integration recipe

```
lease = POST /v1/leases { pool: "kubeez" }                   # 201 → key, header, baseUrl, expiresAt
call  = <baseUrl>/… with header <authHeader>: <credential>   # "bearer" → "Bearer <credential>"

on platform 402 / credit error → POST /v1/leases/:id/report { state: "exhausted" };  lease again
on platform 401                → POST /v1/leases/:id/report { state: "invalid" };    lease again
on platform 429                → POST /v1/leases/:id/report { state: "rate_limited",
                                   retryAfterSeconds: <Retry-After> };               lease again
polling an async job           → POST /v1/leases { pool, accountId: <the job's key> }
before expiresAt               → POST /v1/leases/:id/renew, or release and lease again
done                           → POST /v1/leases/:id/release

router 410 → the lease ended (or its key was replaced): lease again
router 429 → wait Retry-After · router 402 → every key spent: back off and watch
GET /v1/pools/:pool/events for account.ready · router 503 → an operator must act
```

Rules an app keeps:

- Hold the key in memory only. Never log it, persist it, or send it anywhere but the platform.
- Stop using a key once its lease is expired, released or reported. The TTL is a contract the app
  honors; the router cannot take back a key it handed out.
- Report what the platform said, not what you guess. A wrong `exhausted` parks a good key until the
  next refill probe.

## Worked example: Kubeez

Preset `kubeez`, base URL `https://api.kubeez.com`:

```json
{ "service": "kubeez", "authHeader": "X-API-Key", "authScheme": "raw",
  "balance": { "path": "/v1/balance", "field": "credits" } }
```

The operator adds three `generic-key` Accounts from the preset (one per Kubeez key), puts them in a
pool `kubeez`, and mints one router key per app scoped to that pool alone. An app leases, calls
Kubeez with `X-API-Key: sk_live_…`, and on a credit error reports `exhausted` and leases the next
key; a job it started on one key it polls with a lease pinned to that `accountId`. `vend_refill`
then GETs `https://api.kubeez.com/v1/balance` for the parked key every 15 minutes; once
`credits > 0`, it is `ready` again and every app watching `/v1/pools/kubeez/events` gets
`account.ready`. The redactor knows Kubeez's `sk_live_` / `sk_test_` value shapes.

Related: [02-domain-model.md](02-domain-model.md) · [03-providers.md](03-providers.md) ·
[04-api-keys-and-access.md](04-api-keys-and-access.md) · [07-security.md](07-security.md)
