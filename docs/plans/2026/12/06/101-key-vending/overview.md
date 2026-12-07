# 101 — Key vending: a generic pooled API-key store

Owner ruling 2026-12-06 (amends non-negotiable 3): the router also stores **plain API keys for
non-LLM platforms** (Kubeez first: 3 keys, ~10 apps) and **leases the raw key** to apps holding a
router key scoped to that pool. Round-robin, lease TTL with auto-return, app-reported
exhausted / rate-limited / invalid, refill detection, and exhausted/ready notifications to apps
(status + SSE) and the operator (console + alert log lines). LLM accounts are **never** vendable;
the inference data plane never selects a vend account.

## Contract (every slice builds to this)

### Provider
- `ProviderId` gains `generic-key`. Registry variant `{ transport: "vend" }` — no driver, so
  `httpDriver()` is null; inference routing must filter vend accounts out of candidates
  (not only refuse at egress).
- Account fields used: `label`, credential (the raw key, AES-GCM like every credential),
  `base_url` (the platform's API base, e.g. `https://api.kubeez.com`), and a new jsonb
  `vend_profile`:
  `{ service: string, authHeader: string, authScheme: "raw" | "bearer", balance?: { path: string, field: string } }`
- Presets live in the provider's one file (`apps/api/src/providers/drivers/generic-key.ts`):
  `kubeez` → `{ service:"kubeez", authHeader:"X-API-Key", authScheme:"raw", balance:{ path:"/v1/balance", field:"credits" } }`, base URL `https://api.kubeez.com`.
  `GET /api/admin/providers` exposes the presets so the console can prefill.

### Data
- `key_leases(id uuid pk, pool_id, account_id, router_key_id, issued_at, expires_at,
  released_at null, reported_state null ('exhausted'|'rate_limited'|'invalid'), reported_at null,
  detail text null)`; index on `(account_id) where released_at is null`, on `(pool_id, issued_at desc)`.
  Never stores the credential.
- Scheduled tasks: `lease_sweep` (expired → `released_at = expires_at`, deletes rows older than
  retention) and `vend_refill` (balance probe of non-ready vend accounts).
- Audit kinds `lease.issued`, `lease.reported` in `audit_events` (no credential in `detail`).

### Data-plane API (router key auth, `Authorization: Bearer` or `X-API-Key`)
Only keys whose scope is `pools` **and contains the pool** may lease. `all`/`accounts` scope → 403.

| Route | Body / result |
|---|---|
| `POST /v1/leases` | `{ pool: string (name or id), ttlSeconds?: int }` → `201 { leaseId, pool, accountId, accountLabel, service, baseUrl, credential, authHeader, authScheme, issuedAt, expiresAt }` |
| `POST /v1/leases/:id/renew` | `{ ttlSeconds? }` → `200 { leaseId, expiresAt }`; expired/released → `410` |
| `POST /v1/leases/:id/release` | → `204`; idempotent |
| `POST /v1/leases/:id/report` | `{ state: "exhausted"\|"rate_limited"\|"invalid", retryAfterSeconds?: int, detail?: string ≤500 }` → `200 { account state }`; releases the lease |
| `GET /v1/pools/:pool/status` | `{ pool, accounts: [{ accountId, label, state: "ready"\|"cooling_down"\|"exhausted"\|"needs_reauth"\|"disabled", resetAt?, activeLeases, balance? }], ready: n }` |
| `GET /v1/pools/:pool/events` | SSE. `event: account.exhausted` / `account.ready` / `account.cooling_down` / `account.needs_reauth`, `data: { accountId, label, pool, state, resetAt?, at }`; `: ping` keepalive |

Leases are **shared, not exclusive** (3 keys, 10 apps). Selection: ready vend accounts in
the pool (status `ready`, not cooling), ordered by fewest active (unexpired, unreleased) leases,
ties broken by the pool's round-robin rotation counter. Errors (custom `RouterError` subclasses,
one stable code each): none ready but some cooling → `429` + `Retry-After` (earliest reset);
all exhausted → `402`; pool not in key scope / no vend accounts → `403`; unknown pool → `404`;
unknown lease or another key's lease → `404`.

State on report: `exhausted` → account `exhausted` (durable, via the status writer);
`rate_limited` → `cooling_down` until `now + (retryAfterSeconds ?? VEND_RATE_LIMIT_COOLDOWN_SECONDS)`;
`invalid` → `needs_reauth` (durable). Each transition writes an alert line and emits a pool event.

Refill / exits (every gate has an exit):
- `exhausted` with a balance profile → `vend_refill` probes `GET base_url + balance.path` every
  `VEND_REFILL_INTERVAL_MINUTES` (default 15); numeric `field > VEND_REFILL_MIN_BALANCE` (default 0)
  → `ready` + `account.ready` event + alert line. A probe never spends credit (GET balance only).
- `exhausted` without a balance profile → the existing bounded exhausted re-test clock (rule 7)
  puts it back; operator "Re-check now" always works.
- `cooling_down` → clock. `needs_reauth` → operator edits the key.

Config (env, zod, defaults): `VEND_LEASE_DEFAULT_TTL_SECONDS=900`, `VEND_LEASE_MAX_TTL_SECONDS=86400`,
`VEND_RATE_LIMIT_COOLDOWN_SECONDS=60`, `VEND_REFILL_INTERVAL_MINUTES=15`, `VEND_REFILL_MIN_BALANCE=0`,
`VEND_LEASE_RETENTION_DAYS=30`, `VEND_EVENTS_KEEPALIVE_SECONDS=20`, `LEASE_SWEEP_INTERVAL_MINUTES=5`.

### Admin API (console)
- `GET /api/admin/pools/:id/leases?limit=` → recent leases `{ id, accountId, accountLabel, routerKeyName, issuedAt, expiresAt, releasedAt, reportedState, reportedAt, detail, active }`.
- `GET /api/admin/pools/:id/vend-status` → same body as `/v1/pools/:pool/status`.

### Security
- The credential appears only in the `POST /v1/leases` 201 body. Never in logs, errors, audit,
  admin endpoints. Redactor gains the Kubeez `sk_live_`/`sk_test_` value pattern; a test asserts a
  lease issuance logs no credential.
- Rule 3, `07-security.md`, `00-overview.md` non-goals amended; spec `docs/idea/14-key-vending.md`.

## Slices (path-disjoint)
1. **backend** — `packages/core`, `packages/db`, `apps/api/**` (providers, services/leases,
   routes/v1, routes/admin, scheduler, config, logging, composition) + their tests.
2. **web** — `apps/web/**`.
3. **docs** — `docs/idea/**`, `CLAUDE.md`, `docs/changelog/unreleased.md`, `docs/reusable-code.md`, README status.
4. **apps rollout** (after release) — one PR per app repo: lease client, report on 402/401/429.

## Backend deviations

Decided by the backend slice; web and docs build to these.

- **Addition: accountId pin.** `POST /v1/leases` takes optional `accountId` (uuid): the lease pins
  to that account instead of the rotation. Allowed while `cooling_down` or `exhausted`;
  `409 lease_account_unavailable` when `needs_reauth`/`disabled`; `403 scope_violation` when it is
  not a vend account of that pool. 201 body unchanged. **Fence (review of #661):** a pin on an
  account that is not `ready` (`cooling_down` or `exhausted`) is allowed only to a router key that
  held a lease on that account within `VEND_LEASE_RETENTION_DAYS` (it plausibly started the job);
  any other key gets `403 scope_violation`. A `ready` account is pinnable by any in-scope key.
- **Error codes.** New: `pool_not_found` 404, `lease_not_found` 404, `lease_expired` 410,
  `lease_account_unavailable` 409. Reused: cooling → `quota_exhausted` 429 + `Retry-After`; all
  exhausted → `credits_exhausted` 402; out of scope / pool holds no vend account → `scope_violation`
  403. **Every vend account `needs_reauth`/`disabled` (none ready, cooling or exhausted) →
  `503 no_healthy_account`** (human wall, no `Retry-After`) — the contract did not name this case.
- **Scope order.** A key not scoped to `pools` → 403 before any lookup; then unknown pool → 404;
  then pool not in the key's scope → 403. Same rule for `status` and `events`, not only leasing.
- **Report.** Accepted only on an *active* lease (released/expired → 410). Body
  `{ leaseId, accountId, label, state, resetAt? }`. `retryAfterSeconds` ≤ 604800. The account is
  parked (durably and in process) **before** the lease is ended, so no concurrent issue can hand
  out the reported key. `detail` is stored with the account's own key cut out (`[redacted]`) and
  every log-redactor value pattern applied.
- **Issue is atomic per pool.** The pool's vend accounts (status and sealed key), lease counts and
  pin history are read, and the lease inserted, in one transaction under a per-pool
  `pg_advisory_xact_lock`: concurrent issues cannot all pick the same account, and a report,
  disable or re-key committed before the lock is never handed out stale. Report and re-key take no
  pool lock: with every deciding read inside the lock, an issue either reads before their commit
  (and is ordered before them) or after it (and sees them).
- **Renew/release bodies** are optional (`{}` or empty). A non-uuid lease id → 404.
- **Durable writes** for `exhausted`/`needs_reauth` go through the guarded
  `accounts.updateStatusWhen` (never overwrites `disabled`), synchronously, not the batched
  inference status writer (fenced on inference observations). `cooling_down` is in-process; its
  expiry timer emits `account.ready`.
- **Inference isolation.** `generic-key` accounts are left out of the warm routing catalog
  (accounts, pool memberships, overflow role) at load, so selection, `/v1/models`, probes and the
  exhausted re-test never see them; egress also refuses `vend`. `findIdle` excludes them too.
- **Refill batch.** New `VEND_REFILL_BATCH_SIZE` (default 25): balance GETs per `vend_refill`
  tick, longest-unprobed first (stored `fetched_at` or this process's last look, never-probed
  first), the rest wait for the next tick — the same bound `balance_read` keeps.
- **Exhausted without a balance profile.** The rule-7 ladder (`stepExhaustedWatch`) runs inside
  `vend_refill`, in process (not `account_exhausted_watches`, which `cooldown_recheck` prunes for
  accounts outside the catalog). A restart restarts it at the first, shortest wait.
- **Re-check now** on a vend account never takes the inference path: it clears `exhausted` →
  ready (announced) and leaves `needs_reauth` alone. It writes no `account.rechecked` audit row.
- **Re-keying.** `PATCH /api/admin/accounts/:id` with a new `credential` on a vend account in
  `needs_reauth` or `exhausted` sets it `active` (the exit those states name).
- **Admin accounts.** Create/PATCH take `vendProfile` (required for `generic-key`:
  `400 vend_profile_required`; refused elsewhere: `400 vend_profile_not_accepted`; `baseUrl` and
  `credential` required). `AccountView.vendProfile` (null elsewhere). Moving a vend account's
  `baseUrl` to another origin without a new `credential` is refused, like any provider.
- **Admin providers.** Descriptor `transport: "vend"`; presets at `providers[].vendPresets` =
  `[{ id, name, baseUrl, profile }]` (empty for every other provider).
- **Admin leases.** `?limit=` default 100, max 500.
- **Balance.** Stored in `account_balances` with `currency` = the profile's `balance.field`
  (`credits`); status `balance` is that number. The refill probe is a direct GET (ignores any
  egress proxy).
- **Field names.** The operator alert line is `msg: "vend account state changed"` with
  `accountId, label, vendState, cause, pools, resetAt?` (`state` is a redacted field name);
  `lease.reported` audit detail uses `accountState`. Lease audit rows: `actor` = router key name,
  `actorKind: "router_key"` (new value).
- **Env.** The nine `VEND_*`/`LEASE_SWEEP_*` variables are read; `.env.example` (outside the
  backend set) still needs them — `env-example-parity.test.ts` fails until it does.
