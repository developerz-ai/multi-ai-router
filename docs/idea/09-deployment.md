# Deployment and Ops

The operator's reference: starting the stack, every environment variable, retention, a proxy in front,
backups, shutdown, upgrades, sizing and [troubleshooting](#troubleshooting). For a first try, the
[README](../../README.md#quick-start) is enough.

## Start the stack

The shipped [`docker-compose.yml`](../../docker-compose.yml) runs two services: the router, on
`127.0.0.1:8080`, and PostgreSQL 19 in a named volume. It passes `DATABASE_URL` to the router itself and
starts it once Postgres answers a query. The file is commented and is the reference, so it is not copied
here. It needs Docker Compose 2.24 or newer: older versions refuse its `env_file` entry with
`services.router.env_file.0 must be a string`, and `docker-compose` v1 cannot read it at all.

You bring one secret, `ENCRYPTION_KEY`, and one way to sign in to the console. Both go in place **before** the
first `up`: with no sign-in method the router refuses to boot, and under `restart: unless-stopped` it
restarts in a loop.

**With a password**, for a machine only you use. The [README](../../README.md#quick-start) has the whole
sequence; the step that matters is:

```bash
docker compose run --rm --entrypoint bun router run dist/api/admin.js set-password
docker compose up -d
```

The one-off container starts Postgres, applies the migrations and stores an argon2id hash, never the
password. `--entrypoint bun` makes it run the admin command instead of the server. From a checkout with Bun
the same command is `bin/admin set-password`.

**With an identity provider**, for anything more than one machine can reach:

```bash
git clone https://github.com/developerz-ai/multi-ai-router.git && cd multi-ai-router
cp .env.example .env      # set ENCRYPTION_KEY and the ADMIN_OIDC_* lines
# Register ADMIN_OIDC_REDIRECT_URI at the identity provider, then:
docker compose up -d
```

The sample `ADMIN_OIDC_*` lines in [`.env.example`](../../.env.example) turn OIDC on as they stand. For a
password only, delete them. Both methods can be on at once; [13-admin-oidc.md](13-admin-oidc.md) covers both.

If the stack is already up and restarting in a loop, set the password with the command above, then run
`docker compose restart router`: the list of sign-in methods is read at boot. A password changed while the
router runs needs no restart; it holds within `ADMIN_CREDENTIAL_METADATA_TTL_SECONDS`.

The console is served by the router itself, at the same address as the API. The compose file publishes it on
this machine only. For a team, put [HTTPS in front](#reverse-proxy). For plain HTTP on a private network,
change the `ports` line and set `SESSION_COOKIE_INSECURE=true`, or the browser drops the session cookie.

The bundled Postgres publishes no host port: it is reachable from the compose network and nowhere
else, which is why the in-file credentials are acceptable. Publish it and you must change them.

The bundled and development Compose files pin PostgreSQL 19.0 by version and index digest on a
fresh major-specific `postgres-data-19` volume, so a pull preserves the existing 19 data directory.
CI's test job runs the same tag and digest (`image-pins.test.ts` holds them together); PostgreSQL 19 is the supported
major, because it is the only one CI tests. A database major upgrade requires an explicit migration of its data, and is
separate from updating the router or these image pins.

### From several subscriptions to one pool

An empty deployment walks you through the first three of these steps.

1. **One account per real seat.** Add each plan or key on the Accounts page.
   - A Claude plan: open the link in a browser signed in to *that* plan (a private window for a second one),
     then paste back the code the page gives you.
   - A ChatGPT/Codex plan: press **Get a code** and enter it on OpenAI's page.
   - A plan sold as an API key, such as z.ai's: paste the key, set **Billing** to *Subscription*, and press
     **Discover** on its card, so `GET /v1/models` lists its models.
   - OpenCode Go: one **personal** key per member. A workspace service-account key is refused on every Go
     model, and OpenCode's terms forbid buying extra workspaces to stack limits.
2. **One pool with all of them.** `sticky`, the default, keeps a conversation on the account that holds its
   prompt cache. `quota-aware` spends the account with the most headroom first.
   [All seven policies](05-routing-and-failover.md#comparison).
3. **A key scoped to the pool.** Clients use that one key. The router picks an account for each request, and
   the next one when it fails before a byte was sent.
4. **Optional: an overflow account**, such as a paid API key. It serves only when every other account in the
   pool is unavailable, so real money is spent because you chose it, never by accident.

An account whose limit is spent rests until the provider's reset while the others serve. The client gets a
`429` only when every account in reach is out. An account with no credit left is different: it needs you, and
the Overview says so. See [Running out](05-routing-and-failover.md#running-out--two-different-failures-never-conflated).

### Using an existing or managed Postgres

A one-line change. Replace the `DATABASE_URL` line in the `router` service with your own
connection string:

```yaml
DATABASE_URL: postgres://user:pass@db.internal:5432/router?sslmode=require
```

…then delete the bundled `postgres` service, the `depends_on` block, and the `postgres-data-19` volume.
Nothing else in the deployment changes: the router needs a reachable PostgreSQL 19 and a role that
may create and alter tables in its schema (migrations run at boot). The `claude-config` volume stays
either way — it is unrelated to the database.

### Migrations

Migrations run **at boot, before the listener opens**, and are **idempotent** — a restart, a crash
mid-upgrade, or two containers racing the same database converge on the same schema. The files are in
[`packages/db/migrations/`](../../packages/db/migrations).

A failed migration **fails the boot, loudly**: the process exits non-zero naming the migration that
failed, and never serves traffic on a half-migrated schema. `docker compose up -d` leaves you with a
restarting container and the reason in `docker compose logs router`, which is the correct outcome —
a router answering requests against a schema it does not understand is worse than one that is down.

### Operational smoke check

Run `bin/smoke --url URL --model ID --key-env NAME` against a deployed router, with the router key in the named environment variable. What each leg checks and what the exit codes mean: [clients.md](../clients.md#run-the-live-check). The `responses.function_call` leg sends `store: false` in its own request; the router never adds that field to a client's body.

## Account ownership and storage handoff

Account ownership is not general cross-node multi-replica support. On one node sharing one RWO
volume, a rolling update keeps one ready endpoint throughout
(`maxSurge: 1`, `maxUnavailable: 0`). By default per-key windows are local: two stable replicas can
accept twice the ceiling, and a restart or eviction can raise that further. For planned overlap with
one budget, configure [shared key admission](#shared-key-admission). Pending Claude logins are
row-locked in Postgres (`0056_pending_claude_logins.sql`), and session claims and credential
refreshes each hold a Postgres advisory lock (`packages/db/src/session-advisory-lock.ts`,
`packages/db/src/credential-refresh-lock.ts`). Neither mode uses a Postgres request-path counter.
Account exclusion is exercised by
`apps/api/test/integration/replica-ownership.test.ts`, which drives two processes over one DB and
asserts that never both own, or run login/refresh for, the same `CLAUDE_CONFIG_DIR`.

### Shared key admission

Run one independent authority outside the serving node's maintenance failure domain. From the
image, override its entrypoint to run `bun --no-env-file dist/api/key-rate-authority.js`. It binds
only `127.0.0.1`; put a private TLS proxy in the same network namespace, restrict clients to the
router deployments, and do not expose it at public ingress. Inject `KEY_RATE_AUTHORITY_TOKEN`
from the deployment secret store (32 to 128 URL-safe characters); do not log or trace it. The
authority also requires `KEY_RATE_LISTEN_PORT`, `KEY_RATE_MAX_KEYS`, `KEY_RATE_MAX_PENDING` and
`KEY_RATE_REQUEST_TIMEOUT_MS`. Those knobs are only for the authority process. Both routers set
the same `KEY_RATE_AUTHORITY_URL` and `KEY_RATE_AUTHORITY_TOKEN`; the timeout is optional.
**Upgrade requirement for existing `exclusive-reattach` deployments:** start the authority first,
then set both connection settings on the forward and rollback routers before upgrading. Boot now
refuses this ownership mode if either setting is absent. Shared admission remains optional only
under `local` ownership. Apply the legacy-window cutover below before opening limited traffic.

Version 2 is `POST /v2/rights`, called only by a lifecycle-owned background pump. Requests consume
preallocated rights synchronously in local memory, with no admission network call. Envelopes carry
only the verified key UUID, policy revision (`updatedAt` milliseconds), count, window, random grant
identifier and cumulative used count when surrendering a grant. No raw key, inference payload or
provider credential is transmitted. Version 1 routers are refused, never mixed with rights clients.

The authority bounds aggregate admissions by counting outstanding reservations plus settled use.
The router fences a grant locally before surrendering it, and never retries a lost exchange. Duplicate
settlements and grants are refused. Local deadlines begin before sending, use a monotonic clock and
never extend for a delayed reply. Unreported rights stay charged until their last possible use plus
the key window. Settled use is charged at receipt or lease expiry, whichever is earlier, then
compacted into bounded time buckets charged at the latest instant in each bucket. Consequently
unused rights can temporarily strand allowance: cold keys, exhausted local batches, refills, capacity
and partitions return `503 key_verification_unavailable`, not a request-time wait or local fallback.
Only a fresh authority snapshot with settled exhaustion returns `429 key_rate_limited`; Retry-After
is conservative, not an exact oldest-request countdown. A warm grant remains usable until its fence
even during an authority outage. Handoff and shutdown surrender unused rights off-path; crashes
retain the conservative charge. No request is retried or charged by two local grants.

Routers configure `KEY_RATE_RIGHTS_LEASE_MS` (default 2000, maximum 60000) and
`KEY_RATE_RIGHTS_REFRESH_MS` (default 100, maximum 60000). The authority also accepts
`KEY_RATE_RIGHTS_LEASE_MS` (2000), `KEY_RATE_RIGHTS_BATCH_SIZE` (32) and
`KEY_RATE_RIGHTS_MAX_GRANTS` (4096 per key). The router uses the smaller of its lease and the
authority lease. Unused rights survive idle sweeps until near expiry. Refills keep live rights usable
while the replacement is in flight. Each sweep skips empty idle entries, runs at most 16 exchanges
concurrently and stops launching work after half a lease, with deferred keys visited first next time.
The exchange timeout bounds remaining in-flight work. Lease length must exceed normal network delay
and sweep duration. Increasing the batch reduces refill frequency but can strand more rights.
Unreported grants remain charged through their last possible use plus the current window. Settled
grants become at most `KEY_RATE_RIGHTS_MAX_GRANTS` usage buckets per key, independent of traffic count;
bucket width derives from the policy window and that bound. Empty settlements remove
the grant, so replayed settlements fail. Grant capacity bounds outstanding, not historical, grants.

Newer policy revisions preserve charges, but wait for unsurrendered old grants to expire before
activation. Stale or conflicting equal revisions fail closed. A pending old-policy response cannot
restore local rights after a policy change. Do not remove limits during handoff: replicas' verified-key
caches can temporarily disagree on whether a limit exists. Startup warms existing limited policies
off-path up to `KEY_CACHE_MAX`, never failing boot because more keys exist. An unwarmed or newly
created key may receive `503` until tracking capacity and a demand-driven background refill are available.

Before overlap, stop legacy limited admissions for at least the longest affected window, or block
each affected key for its remaining full window, including any admitted work during cutover. Only
then open shared admission. Both the forward and rollback images must support this protocol and
point to the same live authority. Roll back the router image, not the authority. Its state is in
memory; there is no durable or HA failover. If its history is lost, block limited traffic until
every window plus grant lease that could have been live at loss has expired (use the maximum configured window if
the last admitted times are unknown). Never promote an empty authority earlier or fall back to a
legacy binary during maintenance.

Migration `0054` adds a Postgres TTL ownership row per account, with a process-unique owner
incarnation, monotonic bigint fencing generation, persistent storage identity and lifecycle state.
Acquisition, renewal and release use database time and compare the owner and generation.
A stale renewal or release cannot modify a successor. Generations must not be converted to
JavaScript numbers or reset when ownership is released.

Lease TTL, renewal cadence and safety margin are configuration, not request-time SQL.
Renew early enough to leave time for guardian termination before expiry. Local admission uses a
conservative monotonic deadline established **before** the acquire or renewal request starts:
a delayed response cannot grant extra local lifetime, and wall-clock jumps cannot extend it.
Database outages stop renewal; reaching the local deadline fails closed, including cached
fast-mode credentials. Warm request admission consults local readiness only.
A renewal error keeps the current deadline; only an explicit refusal or the deadline ends authority,
and the deadline ends it at the instant it passes, whatever the heartbeat is doing.
A fenced owner still gives its process tree the TERM grace before KILL. A CLI that is renewing its
login gets neither until the login is saved, however it was told to end; only the end of the lease
does not wait ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md#never-ended-while-it-renews)). An exit for capacity, or a
cancel before registration, is certain: it releases the account. Exit 70, an unexpected signal, or
anything after readiness stays uncertain.

Ownership environment settings:

| Variable | Default | Accepted values |
|---|---|---|
| `CLAUDE_OWNERSHIP_LEASE_TTL_MS` | `30000` | Integer milliseconds, 100 through 300000 |
| `CLAUDE_OWNERSHIP_HEARTBEAT_MS` | `5000` | Integer milliseconds, 1 through 100000 |
| `CLAUDE_OWNERSHIP_SAFETY_MARGIN_MS` | `2000` | Integer milliseconds, 1 through 60000 |
| `CLAUDE_OWNERSHIP_RECONCILE_BATCH_SIZE` | `64` | Integer, 1 through 1024 |
| `CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT` | `local` | `local` or `exclusive-reattach` |
| `CLAUDE_OWNERSHIP_STORAGE_IDENTITY` | Unset | At most 256 characters |
| `CLAUDE_OWNERSHIP_ATTACHMENT_HELPER_PATH` | Unset | Absolute path |

Without the shared `CLAUDE_OWNERSHIP_` prefix: `LEASE_TTL_MS` must exceed three `HEARTBEAT_MS` intervals plus `SAFETY_MARGIN_MS`.
`exclusive-reattach` requires both `STORAGE_IDENTITY` and `ATTACHMENT_HELPER_PATH`, plus
`KEY_RATE_AUTHORITY_URL` and `KEY_RATE_AUTHORITY_TOKEN`. Existing deployments must start the
private authority first and add both settings before upgrading either router image; omission now
fails boot. Preserve the same running authority through forward handoff and rollback.
`local` refuses either storage setting: its identity is generated and persisted on the original volume,
not supplied through configuration. Preserve `.replica-storage-identity` across restarts.
Configuration alone does not prove attachment: runtime must verify exclusive attachment before
serving. Neither shared RWX storage nor a path string fences a paused host; `local` does not
provide cross-node takeover. The local lock file itself is validated by the helper before it is
trusted: a regular file owned by the router uid, mode `0600`, `nlink` 1. A symlinked, hardlinked
or group/world-readable lock is refused, because any of those lets a second writer share it.

Routing omits subscription candidates not ready on this process, within the existing pool and
key-scope intersection. It neither forwards internally nor substitutes a model. Unbound requests
may retry another eligible account before upstream bytes are sent; ownership unavailability is a
retryable service-unavailable condition, not billing exhaustion. Bound foreign-owner sessions
fail explicitly rather than silently starting a fresh session. Never retry after streaming begins.

**A TTL alone cannot fence a paused host or detach a volume.** Acquisition is not serving
readiness: storage identity must match, exclusive attachment must be confirmed, and local native
guardian fencing must be active. Cross-node takeover requires externally enforced exclusive
storage attachment that fences the former host. Arbitrary independent local disks and RWX NFS
do not satisfy this contract. A matching path string is not attachment evidence.

Graceful handoff stops admission, drains account operations and streams, terminates and reaps
children, then releases ownership only after drain is confirmed. Invalidate old-generation
credential and session caches. Detach and re-attach the **same persistent account storage**;
preserve credentials and transcripts, never copy live credentials or create an empty replacement.
After a crash, TTL expiry permits acquisition, not immediate serving: exclusive re-attachment and
guardian readiness still gate admission. Missing or mismatched storage, unknown child exits or
uncertain drain stay unavailable for operator recovery, never guessed safe from age or PID.

Where this lives in the code:

| What | Where |
|---|---|
| One replica runs a given sweep | `advisoryTaskLock`, `apps/api/src/scheduler/lock.ts` |
| One refresh at a time per account | `createCredentialRefreshLockPool`, `packages/db/src/credential-refresh-lock.ts` |
| Ownership of a Claude account's directory | `createAccountCliOwnership`, `apps/api/src/providers/claude-sdk/account-ownership.ts`, over the lease of migration `0054` |
| Breaker state another replica can read | `createBreakerWriter`, `apps/api/src/services/dataplane/breaker-writer.ts`; read back by `createRoutingCatalog`, `apps/api/src/services/catalog/store.ts`; covered by `apps/api/test/integration/replica-breaker.test.ts` |

Shared RWX or NFS storage does not fence an attachment. Moving an account to another node needs storage that
is attached to one node at a time, enforced from outside the router.

### A release under `local` (same node, shared RWO volume)

`strategy: RollingUpdate` with `maxSurge: 1`, `maxUnavailable: 0`. The new process serves while the
old one still has the volume, and no request is lost
(`apps/api/test/integration/release-hand-over.test.ts` releases under constant traffic).

| Moment | The new process | The old process |
|---|---|---|
| Start | Migrates, then finds the volume held by a live process (the guardian exits `76`; any other refusal is `75`). It becomes ready without the config-dir accounts: `/readyz` is `200` with `claude accounts still held by the process before this`. It asks for the volume again on every `CLAUDE_OWNERSHIP_HEARTBEAT_MS` | Serves everything |
| `SIGTERM` to the old one | Serves everything else. A request that would get a config-dir account [waits for it](#how-long-a-request-waits-for-a-config-dir-account) instead of being refused, or moved to an account that bills by the token | `/readyz` answers `503`. For `SHUTDOWN_READY_GRACE_MS` it serves on, and every answer says `Connection: close`, so a client that pooled a connection opens its next one to the new process |
| The listener closes | Takes the volume and the leases, and serves the config-dir accounts | Once every accepted request has its response headers (at most one more grace) and the background work has ended (`BACKGROUND_SHUTDOWN_DRAIN_MS`), it gives the config-dir accounts up, each on its own. Open streams go on: a direct-HTTP turn needs the directory only until its upstream has answered, an Agent-SDK turn keeps it to its last byte |
| `SHUTDOWN_DRAIN_MS` | — | Exits when its last stream ends. A stream longer than the drain is cut: the client reads an error frame that names `router_shutdown`, and the usage row says `router_error` / `router_shutdown` |

- **An Agent-SDK turn holds its own account until its last byte**, at most `SHUTDOWN_DRAIN_MS`, and
  no other one. Meanwhile the new process answers what only that account can serve with an error
  after the wait below, a session bound to it included. With `CLAUDE_FAST_ONLY` no client's turn
  does this.
- **An account whose work did not end cleanly stays with the old process** until that exits, plus one
  lease TTL: a guardian that was killed may have left a CLI writing in the directory. The old process
  logs `claude account kept: its work here did not end cleanly` with the account's id at `error`.
- **The volume moves before the last account does.** From then on an account still working in the old
  process is fenced by its Postgres lease and its guardian's own clock alone. In a container that was
  frozen past the lease, the guardian ends the CLI only once both run again.
- **The new process stays ready when it does not get its accounts.** Nothing else listens by then, and
  it serves every other account. `router_claude_accounts_unowned` counts them and
  `claude accounts not owned by this process; requests for them fail` is logged at `error` once that
  outlasts a hand-over. Alert on the number: above 0 for two minutes.
- **Two versions run on one schema** for as long as the drain lasts. A migration only adds; one that
  takes something away waits for a release whose predecessor does not use it, and says so
  (`packages/db/test/unit/migration-guards.test.ts`).
- **What is per process is doubled or lost for that time**: without shared admission, a router
  key's limit counts in each replica. A sign-in or `/v1/connect` approval in progress on the old
  process may have to be started again even with shared admission.
- **A version from before this one never becomes ready beside a live process.** Release this one with
  the strategy you have and change the strategy afterwards. Rolling back past it is [its own
  procedure](#rolling-back-to-a-version-that-cannot-overlap).

#### How long a request waits for a config-dir account

As long as a hand-over takes at most when no CLI holds the account up: 5 s for the orchestrator to send `SIGTERM`, twice
`SHUTDOWN_READY_GRACE_MS` (the grace, and as much again for requests already accepted),
`BACKGROUND_SHUTDOWN_DRAIN_MS`, and one `CLAUDE_OWNERSHIP_HEARTBEAT_MS` until the new process looks
again. With the defaults and a grace of 5 s that is 35 s; most hand-overs take the grace and a few
seconds. It is never shorter than `CLAUDE_OWNERSHIP_LEASE_TTL_MS`, which is how long a process that
died keeps its accounts.

An account can come later than that: one with an open Agent-SDK stream at the end of the stream, one
whose login is being renewed when the login is saved, about 50 s after `SIGTERM` with a provider that
takes its full 30 s to answer.

**After the wait** a request that is not bound to an account goes to any account of the same pool that
can serve it, one that bills by the token included; with none it fails. A conversation bound to an
Agent-SDK session never moves: its transcript is on that account, so it gets the error.

**The timeout of a proxy in front must be at least this wait plus the model's slowest first token**,
or the proxy answers for a request the router was about to serve. Many proxies give up after 60 s,
so **boot refuses a grace with which the wait is over 40 s**. With the defaults the grace may be
7.5 s at most.

#### Rolling back to a version that cannot overlap

Set `strategy: Recreate` and the older image in one change. `Recreate` starts the older version only
once the running pod is gone, and that one closes its listener after its grace and then streams for up
to `SHUTDOWN_DRAIN_MS`: until its last stream ends, nothing answers. Cut that short:

```sh
kubectl delete pod <the running pod> --grace-period=60 --wait=false
```

Streams longer than that are cut. Sixty seconds are enough for the config-dir accounts to be given
back and a login in renewal to be saved. Never `--force` or `--grace-period=0`: a CLI killed while it
renews a login loses it, and the older version would start beside a process that still writes to the
volume. Between two versions that both overlap, a rollback is a release like any other.

### Two-pod handoff with `exclusive-reattach`

A TTL lease alone deadlocks `maxUnavailable: 0`: the incumbent heartbeats forever until SIGTERM,
Kubernetes sends SIGTERM only after the replacement is Ready, and the replacement cannot acquire
while the incumbent holds the row. Migration `0066` adds `handoff_owner` and `handoff_requested_at`
to break this without waiting for termination or expiry:

1. The replacement fails `acquire()` against the live row and writes a handoff marker naming its
   owner incarnation (`AccountReplicaLeaseRepository.requestHandoff`). The marker never grants
   authority by itself; the generation and fencing predicates are unchanged.
2. On its next heartbeat the incumbent reads the marker (`handoffOf`), closes admission for the
   account, drains in-flight work, clears the marker and calls `release()`. This is voluntary and
   happens while the incumbent still serves. Generation is a monotonic bigint and strictly
   increases on the successor's takeover; a fenced old generation stays refused.
3. The replacement's next `acquire()` succeeds, clears the marker, confirms exclusive attachment
   and only then becomes ready. Its `/readyz` answers `503` with reason
   `account ownership handoff pending` until then; a fresh install with zero config-dir accounts
   has nothing to hand off and stays `200`.
4. Readiness latches: once a replica has owned every account it knows about, it stays ready while
   it drains (`StartupOwnership = "acquired"`). Kubernetes sees the incumbent as ready until the
   replacement is ready, so it never removes the last endpoint; only shutdown gates the incumbent.
   The readiness service reports the ownership dimension and fails closed (pending) if its probe
   throws.

A handoff can end with no owner: the successor may exit between the release and its own attachment.
The incumbent stands down for one TTL, then claims the row back once it is free. It never sends a
handoff request for an account it yielded, so two live replicas cannot trade one lease. It gives an
account up while it still serves, so a config-dir stream open at that moment is cut. Under `local`
none of this runs: a second process on a volume in use touches no lease row and asks for no handoff.

The maintenance preflight must verify the successor is on an eligible different node and returns
`/readyz` 200 with ownership `acquired` for a deployment with persisted config-dir accounts.
`waiting` is a same-volume rollout signal, not cross-node readiness. Refuse eviction if this
proof is absent; keep the incumbent's endpoint registered. Use the same persistent Postgres data,
encryption configuration, assigned account storage identity and config path on both images. The
attachment authority must fence the old writer independently of the lease before confirming the
successor. After acquired readiness and endpoint registration, drain the old router normally.
Apply exactly the same preflight for rollback to a fresh incarnation. A ready incumbent can have
already yielded a specific account; readiness does not promise uninterrupted account streams or
that a pending initial login survives the transition.

`apps/api/test/integration/cross-node-handoff.test.ts` models receipt gating on loopback with
isolated account data, real router processes and mocked upstreams. The Service readiness smoke in
`apps/api/test/integration/handoff-readyz-rehearsal.test.ts` also uses loopback. Neither proves
physical off-node placement, storage exclusion, legacy cutover, public probes or alert delivery.

### Attachment authority and directory allocation

The image includes `/usr/local/libexec/router-cli-owner`, selected by
`CLAUDE_OWNERSHIP_HELPER_PATH`, for native directory supervision. It does **not** include a
deployment storage authority. `CLAUDE_OWNERSHIP_ATTACHMENT_HELPER_PATH` selects a separate,
deployment-owned executable in `exclusive-reattach` mode; production must construct its adapter
from that configuration. A configured executable, a matching identity marker, the image's `VOLUME`
and local `flock` are not evidence that a remote writer has been fenced.

The attachment authority must bind confirmation to the account UUID, process incarnation,
decimal bigint fencing generation and assigned storage identity. Confirmation succeeds only
after the storage system has excluded the former writer, not merely requested a detach. It must
refuse a stale generation. Failed execution, malformed confirmation or unconfirmed attachment
leaves the account unavailable. Do not emit credentials in helper input, output or diagnostics.
Local guardian retirement and metadata drain remain runtime responsibilities, not claims a
storage executable can satisfy by returning success.

The runtime adapter boundary is `ExclusiveStorageAttachment`:

- `confirm(token, identity): Promise<boolean>` confirms exclusive attachment for that exact token.
- `provisionNew(token, identity): Promise<void>` allocates only with persistent proof that this
  account has never been assigned storage. It is mandatory for first provisioning.
- `retireLocalOwners(accountId): Promise<void>` completes guardian and child retirement.
- `drainMetadata(accountId): Promise<void>` completes filesystem callbacks, including expired
  generations. Rejection must remain a failed barrier, not be ignored on the next attempt.

The executable runs without arguments or inherited environment. It receives one newline-terminated
JSON object on stdin, with `version: 1`, `operation` (`confirm` or `allocate`), `root`, `accountId`,
`owner`, `generation` (a decimal string) and `identity`. Within
`CLAUDE_OWNERSHIP_OPERATION_TIMEOUT_MS` (default 15000), it must exit zero and emit a single JSON
receipt of at most 2048 bytes on stdout. The receipt echoes every input field except `root` and
adds `exclusive: true`. Diagnostics on stdout invalidate the receipt; stderr is discarded.
Timeout, failed execution and mismatched receipts refuse attachment. No credentials belong in
either stream. See [the receipt example](07-security.md#subscription-storage-ownership).

Storage validates confirmation before attachment work and again afterwards. First allocation
runs `allocate` before confirmation and attachment validation. A successful receipt is trusted
only because the deployment authority actually enforces writer exclusion, not because it can
echo the input. No successful exit alone substitutes for token-bound attachment confirmation.

Directory allocation is separate from attachment. For an account with no persistent allocation
history, acquire a lease first, then allocate its account directory and non-secret
`.storage-identity` marker under the configured root, then validate attachment and activate local
ownership. Do not require a ready directory before this first provision. Allocation must be
idempotent and fenced; absence on the current disk is not proof that an account is new.
Once assigned, retain the same persistent directory and credentials across release and expiry.
The identity marker must match the configured identity exactly; symlink substitution or a
missing assigned directory is an error, not an invitation to create an empty replacement.

`local` is the default single-node mode, with persistent local allocation and native guardian
drain. It must remain usable without an external attachment service, but never authorizes a
different host to take over that storage. Preserve its allocation authority across restarts.

### Cold reattachment procedure

1. Stop admission on the old owner. Drain requests, maintenance and metadata callbacks, terminate
   and reap guardians and descendants, then release the matching generation only on confirmed drain.
2. After a killed owner, wait for database TTL expiry before successor acquisition. Expired or
   failed local lease entries may reconcile again; a retained failed entry must not park an account
   permanently. Uncertain local drain remains fenced rather than being cleared by a retry.
3. Have the deployment storage system exclude the former host and attach the **assigned**
   persistent storage to the successor. Do not copy live credentials or initialize replacement data.
4. Validate identity and directory anchoring, confirm attachment for the successor generation,
   drain any previous local callbacks and guardians, then activate native fencing and readiness.
   Invalidate old-generation credentials and session caches before serving.

If any step is uncertain, leave admission closed and recover through the storage operator.
This procedure specifies the ownership seam, not proof of a live two-replica deployment or a
solution for the remaining distributed routing, login and session state.

## Optional deployment pool roster

`POOL_ROSTER_PATH` is optional: unset or blank disables loading without filesystem access.
When configured, it must be an absolute path to deployment-owned JSON mounted read-only into
the router. The file belongs to the deployment, not this repository's membership authority;
no authoritative roster is shipped in the image. Restart the router to load changes.

Synthetic version-1 example:

```json
{"version":1,"pools":[{"name":"example-pool","members":["example-primary","example-overflow"],"overflow":"example-overflow"}]}
```

The root accepts only `version` (the number `1`) and `pools` (an array, possibly empty).
Each pool accepts only `name`, `members`, and `overflow`. Names and account labels must be
nonblank strings; identity is exact and case-sensitive, with no trimming or normalization.
Pool names are unique. Members form a nonempty array with no duplicate labels within a pool;
the same account label may appear in different pools. Overflow must be a member and cannot
be the sole member. Unknown fields, unsupported versions and wrong types are refused.

Production `readEnv` synchronously loads and validates the snapshot before runtime creation,
database migrations or listener startup. Missing/unreadable files, invalid JSON or invalid
schemas exit 1 on stderr naming `POOL_ROSTER_PATH`, its configured path and only the first
sanitized issue, never file contents, unknown key names or parser excerpts.

`POOL_ROSTER_CHECK_INTERVAL_MINUTES` defaults to `15` and accepts positive whole minutes only.
Its timer bound is `floor(2147483647 / (60000 * (1 + SCHEDULER_JITTER_FRACTION)))` minutes,
including positive jitter. It is the cadence of the `pool_roster_check` task: that task exists only
while `POOL_ROSTER_PATH` is set, runs under the same advisory lock and `ScheduledTaskRun` recording
as every other periodic task, and **reports only** — it compares the roster against live pools and
memberships and writes no pool, membership or Account. See
[05-routing-and-failover.md](05-routing-and-failover.md#the-deployment-roster-and-the-check-that-reports-drift).

## Environment reference

Env is validated by **Zod at boot**. A missing or malformed value exits **non-zero** with a message
naming the offending variable — the process never starts half-configured.

**Zero is not a way to turn something off.** On a numeric knob it is usually a sweep that deletes
the table it was pointed at, an interval that re-arms every millisecond, a cache that answers
nothing, or a breaker that never holds — none of which log anything, none of which stop traffic,
and all of which show up only as an absence somebody eventually notices. So every numeric variable
here **refuses `0` at boot** unless the row below says otherwise; the handful where zero is a real
setting say what it means. That split is enforced, not documented: a drift guard walks the schema
and fails the build for any numeric knob that is neither refused nor explained
(`apps/api/src/config/fields.ts`).

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `ADMIN_OIDC_ISSUER_URL` | for OIDC | — | Exact OIDC issuer. Discovery is fetched from `/.well-known/openid-configuration`; its `issuer` must match. |
| `ADMIN_OIDC_CLIENT_ID` | for OIDC | — | OIDC client identifier and expected ID-token audience. |
| `ADMIN_OIDC_CLIENT_SECRET` | no | — | Confidential-client secret. Omit only for a public client; PKCE S256 is always required. |
| `ADMIN_OIDC_REDIRECT_URI` | for OIDC | — | Exact callback URI registered at the IdP: `https://router.example.com/api/admin/auth/oidc/callback`. |
| `ADMIN_OIDC_ADMIN_EMAIL` | for OIDC: this, `ADMIN_OIDC_REQUIRED_CLAIMS`, or both | — | Comma-separated emails allowed to sign in. The ID token must carry one of them with `email_verified: true`. Several entries admit several humans to the one admin principal; they do not create users or roles. |
| `ADMIN_OIDC_REQUIRED_CLAIMS` | for OIDC: this, `ADMIN_OIDC_ADMIN_EMAIL`, or both | — | Comma-separated `name=value` pairs, e.g. `kind=dev_user`; the verified ID token must satisfy every one (a string claim equal to the value, or an array claim containing it; exact, case-sensitive). With both set, both must pass. Safe alone only when the IdP client itself restricts who can authenticate — see [13-admin-oidc.md](13-admin-oidc.md#trusting-the-idps-user-gating). |
| `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC` | no | `false` | Opts out of the fail-closed rule that refuses boot while a local admin password exists and `PUBLIC_URL` is not loopback — see [13-admin-oidc.md](13-admin-oidc.md). Boot warns on every start while it is on. |
| `ADMIN_OIDC_ADMIN_SUBJECT` | no | — | Optional stricter exact match against the ID token's `sub`. Recommended once known. |
| `ADMIN_OIDC_SCOPES` | no | `openid profile email` | Space-separated scopes sent to the IdP. Must include `openid`. The IdP must embed `email` and `email_verified` in the ID token. |
| `ADMIN_OIDC_CLOCK_SKEW_SECONDS` | no | `60` | Clock-skew tolerance for token timestamps. **`0` refused at boot**: no real hosts have perfectly synchronized clocks. |
| `ENCRYPTION_KEY` | yes | — | 32 bytes, base64. AES-256-GCM key for upstream credentials and router keys. Boot fails loudly if missing or short. |
| `DATABASE_URL` | yes | — | PostgreSQL 19 connection string. **Supplied by the bundled compose file.** Set it yourself only when pointing at an existing/managed instance. |
| `DB_POOL_MAX` | no | `10` | Main-pool connections this replica may hold open. **The main pool serves repository work** — the admin console, every scheduler sweep, the off-path usage/quota/status writers and `/readyz` — so it is the ceiling on all of them at once, and a long sweep holding a connection is one fewer for the console. A connection carries one statement at a time; the rest wait for the first one free. Raise it for a busy console or long sweeps; lower it when several replicas share a managed instance with its own connection cap (`max_connections`), remembering each replica opens its own pool. **`0` refused at boot**: it opens nothing and queues every query forever. |
| `SCHEDULER_LOCK_POOL_MAX_CONNECTIONS` | no | `1` | Dedicated scheduler advisory sessions, separate from the main pool. Positive and at most 100; local capacity is bounded. A locally full pool reports `skipped_capacity` and retries soon; a held task lock reports `skipped_locked` and keeps its normal interval. A main pool of one remains supported. |
| `SCHEDULER_LOCAL_CAPACITY_RETRY_MS` | no | `1000` | Positive delay, at most 60000 ms, before retrying a due task denied by local scheduler session capacity. Ordinary remote lock contention retains the task interval. |
| `OAUTH_REFRESH_LOCK_POOL_MAX_CONNECTIONS` | no | `1` | Dedicated credential-refresh advisory sessions, separate from both scheduler and main pools. **Shared by two callers with very different holding times**: the OAuth refresher holds a session for the length of one token exchange, while the Claude SDK refresh-window gate holds its lease for the **whole turn** — from admission until the spawning turn ends ([11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md)). Size the ceiling for the number of refresh windows that can be open at once, not for one: at the default of `1`, a single open window takes the only session, and the OAuth refresher's `tryRun` then finds the pool at local capacity, which the lock reports as `busy` — so **every** account's OAuth refresh is deferred to its next timer tick (`OAUTH_REFRESH_MIN_DELAY_SECONDS`, default 30) rather than lost. Raise it when subscription traffic can hold several windows at once; a window that cannot get a session degrades fail-open with a `warn` and the gate falls back to its local entry. Count all three pool ceilings per replica against the server connection budget. |
| `BACKGROUND_SHUTDOWN_DRAIN_MS` | no | `15000` | Positive timer-safe budget for each background step of a shutdown: the hand-over, the producers (scheduler, credential refresher, pending logins), the CLIs left, the writers (usage/quota/status). They run one after the other, so it counts four times in the [whole budget](#shutdown--draining). A writer closes admission, joins its current batch and attempts one final pending pass. Deadline expiry reports uncertain acknowledgement and prevents starting additional rows/batches; it does not claim persistence. |
| `DB_POOL_IDLE_TIMEOUT_SECONDS` | no | `30` | How long an idle pooled connection is kept before it is closed. `0` is legal and means *never* close one — postgres.js reads a falsy interval as a timer that never fires, not as "immediately". |
| `DB_POOL_CONNECT_TIMEOUT_SECONDS` | no | `10` | How long a dial waits to be accepted before it fails. Raise it for a managed instance that is slow to accept; the boot migration uses the same value, so a raise covers the connection that runs before the pool exists. **`0` refused at boot**: by the rule above it would mean *wait forever*, turning an unreachable database from a failure into a hang. |
| `DB_POOL_MAX_LIFETIME_SECONDS` | no | `1800` | Age at which a pooled connection is recycled, so a failover behind a connection proxy drains onto the new primary instead of pinning to the old one. `0` is legal and never recycles. |
| `DB_POOL_CLOSE_TIMEOUT_SECONDS` | no | `5` | How long the shutdown's pool close waits for in-flight queries before destroying them — see [Shutdown & draining](#shutdown--draining). It runs after the flush, so an unbounded wait here buys nothing and risks the `SIGKILL`. `0` is legal and destroys the pool at once. |
| `DB_STATEMENT_TIMEOUT_MS` | no | `60000` | Postgres `statement_timeout` on every pooled session: a statement past it is cancelled (`57014`) and its connection returns to the pool. Postgres starts that clock when it receives the statement, so a second one runs in the router: 5 s past this value, counted from the moment the statement is issued, **waiting for a free connection included**, it fails with `QUERY_TIMEOUT` and a connection that never answered is closed. That is what frees the pool of connections to a database host that vanished without closing them. It bounds each statement, not a whole request: every statement of a usage summary is held to it, however far `SERVER_IDLE_TIMEOUT_SECONDS` is raised, while the summary itself may take longer than one of them. The `/readyz` probe has its own, shorter deadline (`HEALTH_DB_PROBE_TIMEOUT_MS`). `0` is legal and is *no limit* on both clocks: only TCP then notices a dead connection. |
| `DB_LOCK_TIMEOUT_MS` | no | `30000` | Postgres `lock_timeout` on the pool: a statement waiting this long for a lock fails (`55P03`) instead of queueing everything behind it. Boot migrations take `DB_MIGRATION_LOCK_TIMEOUT_MS` instead. `0` is legal (*wait forever*). |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | no | `60000` | Postgres `idle_in_transaction_session_timeout`: a session left idle inside a transaction is ended so its snapshot and locks are released. `0` is legal (*never*). |
| `DB_MIGRATION_LOCK_TIMEOUT_MS` | no | `10000` | Postgres `lock_timeout` for the boot migration: a DDL waiting this long for a lock fails the boot (`55P03`) instead of queueing every later query on the table. A wait on another replica's migration lock is logged. |
| `ACCOUNT_LAST_USED_STAMP_INTERVAL_SECONDS` | no | `60` | `accounts.last_used_at` is written at most once per interval per account. `0` is legal: stamp on every request. |
| `PORT` | no | `8080` | Listen port inside the container. `0` is legal and lets the kernel pick an ephemeral port; the boot log names the one it bound. |
| `SERVER_IDLE_TIMEOUT_SECONDS` | no | `60` | How long a connection may carry no bytes in either direction before the **server** closes it (`Bun.serve`'s `idleTimeout`). Unset, Bun applies 10 s on a 4 s sweep — shorter than the 15 s heartbeat a quiet SDK stream sends to stay open, so a turn whose tool arguments took longer than that to generate (held whole by the rewriter, so the client received nothing until the block closed) was cut mid-turn and read as `Failed to read … stream` on the client; measured on the fleet 2026-09-07, every such failure sat on the 4 s grid. Keep it comfortably above the heartbeat — a test holds the default to at least two of them. `255` is the ceiling (one byte); `0` is legal and disables the server's clock, leaving the client heartbeat and the upstream idle guard as the only clocks on a stream. **A data-plane inference request (`POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`) is taken off this clock once its router key verifies** (`server.timeout(request, 0)`, `middleware/idleClock.ts`): a non-streamed answer writes nothing until the upstream finishes, and a reasoning model on a large prompt takes longer than 60 s — Bun runs the clock from the moment headers go out with the body still pending, which is the Codex `stream:false` shape, and prod recorded every such gpt-6.1-sol call as `client_cancelled` at ~60 s (2026-10-23). `UPSTREAM_TIMEOUT_MS` bounds that wait instead. The clock is restored to this value once an event stream's **first byte** is written (a stream that goes silent past it afterwards is still cut; the upstream idle clock, `UPSTREAM_IDLE_TIMEOUT_MS` 55 s, sits inside it) and after the last byte of any other body (so an idle keep-alive socket is still reaped). Not at the headers: Bun writes no status line before the first body byte, and an upstream may stay silent up to `UPSTREAM_FIRST_BYTE_TIMEOUT_MS` first — restoring at the headers cut every passthrough stream whose upstream thought past 60 s with nothing written (prod 2026-11: zai, 512 in 14 d, Envoy `502 UPE`, filed `client_cancelled`). |
| `CLAUDE_SDK_STREAM_IDLE_SECONDS` | no | `90` | An Agent-SDK stream with no SDK event for this long fails `504` instead of hanging. |
| `CLAUDE_SDK_STREAM_HEARTBEAT_SECONDS` | no | `15` | Cadence of the `: ping` a quiet SDK stream sends. Boot refuses a value at or above `SERVER_IDLE_TIMEOUT_SECONDS` (unless that is `0`): the listener would close the stream before its keep-alive fires. |
| `CLAUDE_SDK_DENY_HOLD_SECONDS` | no | `60` | How long a denied host-tool call is held before the SDK turn is ended. |
| `CLAUDE_LOGIN_URL_TIMEOUT_SECONDS` | no | `30` | Deadline for `claude` to print the authorize URL when a subscription login starts. |
| `CLAUDE_LOGIN_EXCHANGE_TIMEOUT_SECONDS` | no | `60` | Deadline for the pasted code's token exchange. |
| `CLAUDE_AUTH_STATUS_TIMEOUT_SECONDS` | no | `15` | Deadline for `claude auth status`. |
| `CLAUDE_SDK_TEARDOWN_TIMEOUT_MS` | no | `30000` | How long an ended Agent-SDK turn's subprocess teardown may take before it is abandoned. |
| `CLAUDE_FAST_NATIVE_SCHEMA_TIMEOUT_SECONDS` | no | `20` | How long a fast-mode native structured-output request waits for response headers before it is re-sent on the adapted tool (Anthropic compiles the schema before answering). |
| `CLAUDE_FAST_NATIVE_SCHEMA_MEMO_SIZE` | no | `512` | Schemas remembered as refused natively, so a repeat skips the wait (oldest out). |
| `SHUTDOWN_READY_GRACE_MS` | no | `0` | How long the router keeps serving after `/readyz` starts answering `503 shutting_down` and before the listener closes — the window a load balancer has to notice. `0` skips it, which is right under the bundled compose file (nothing there polls readiness). On Kubernetes set what the balancer needs to notice, usually `5000`, and shorten the readiness probe's `periodSeconds` rather than raise this: a request for a config-dir account may [wait for twice this](#how-long-a-request-waits-for-a-config-dir-account) during a release, and boot refuses a value that makes the wait longer than 40 s. `0` is legal and means close the listener at once. |
| `SHUTDOWN_DRAIN_MS` | no | `15000` | How long a shutdown lets in-flight responses finish before it stops waiting. The complete sequential shutdown budget described below must stay **under** whatever grace the orchestrator gives the container (`stop_grace_period`, `terminationGracePeriodSeconds`) — see [Shutdown & draining](#shutdown--draining). `0` waits for nothing. |
| `CLAUDE_CONFIG_ROOT` | no | `/data/claude` | Parent directory holding one `CLAUDE_CONFIG_DIR` per Claude subscription Account, plus one shared `workspace/` subdirectory — the neutral cwd every SDK inference subprocess runs in, never an Account directory (#296, [07-security.md](07-security.md)); created at provisioning and self-healed at spawn, so a volume that predates it needs no migration. Must sit on the persistent `claude-config` volume. Secret material — see [Persistence & backup](#persistence--backup). |
| `CLAUDE_FAST_MODE` | no | `true` | Direct HTTP subscription inference with the verified CLI/Bun profile. SDK retains login and refresh; unknown profiles or cold credentials use SDK unless fast-only mode is enabled. Set both fast flags to `false` for SDK-only inference. Requires complete client histories. See [fast mode](claude-fast-mode.md). |
| `CLAUDE_FAST_ONLY` | no | `false` | Require direct HTTP even when `CLAUDE_FAST_MODE=false`. If unavailable, try another eligible account. The CLI still handles login and refresh. |
| `CLAUDE_CLI_PATH` | no | — | Pins the `claude` binary the Agent SDK spawns, bypassing resolution. Unset is right: the image stages one on `PATH` and `/readyz` reports which rung of the ladder won. A set-but-unusable path **fails** rather than falling back, so the router never spawns a binary you did not name — see [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md#9-operational-notes). |
| `CLAUDE_OWNERSHIP_HELPER_PATH` | no | `native/config-owner` locally | Linux supervisor built by `bin/setup` on Linux (requires a C compiler and static libc headers). On other hosts setup continues without the helper and directs Claude subscription work to the Linux container; the image sets `/usr/local/libexec/router-cli-owner`. Standalone `dist/` deployments set the path to `dist/libexec/router-cli-owner`. Missing or unusable helpers refuse CLI admission. **Refused at boot** (stderr names the resolved path, exit non-zero) when the path is not an executable file and any non-disabled Claude subscription account exists; a deployment with none boots without it. |
| `CLAUDE_OWNERSHIP_MAX_OWNERS_PER_ACCOUNT` | no | `64` | Durable concurrent CLI/metadata owners per account; positive, at most 4096. A router killed outright (`SIGKILL`, out of memory) leaves one marker per owner in flight under `<CLAUDE_CONFIG_ROOT>/.ownership/<account id>/owners/`, and nothing retires them, because the router cannot prove that every descendant is gone. At the ceiling the account is refused for everything, re-login included. **Exit:** stop every router that mounts the volume, confirm no `claude` or helper process is left, delete the files in that `owners/` directory, start again. |
| `CLAUDE_OWNERSHIP_TERM_GRACE_MS` | no | `1000` | Grace before the guardian kills and reaps remaining descendants; positive, at most 60000 ms. It starts once a CLI that is renewing its login has saved it. |
| `CLAUDE_OWNERSHIP_POLL_MS` | no | `25` | Descendant signaling/reaping poll interval; positive, at most 1000 ms. |
| `CLAUDE_OWNERSHIP_MAX_CHILDREN` | no | `256` | Maximum descendant signaling batch per poll, not a kernel process-creation quota; positive, at most 65536. |
| `CLAUDE_OWNERSHIP_ADMISSION_TIMEOUT_MS` | no | `10000` | Bound for an idle guardian awaiting activation; positive, at most 60000 ms. |
| `CLAUDE_OWNERSHIP_CLEANUP_MAX_ENTRIES` | no | `100000` | Maximum entries visited per credential cleanup; positive, at most 10000000. |
| `CLAUDE_OWNERSHIP_CLEANUP_MAX_DEPTH` | no | `64` | Maximum credential cleanup recursion depth; positive, at most 256. |
| `CLAUDE_OWNERSHIP_OPERATION_TIMEOUT_MS` | no | `15000` | Bound for native provisioning/revocation/cleanup operations; positive, at most 60000 ms. Unknown guardian exits retain durable markers and defer cleanup; never retire them using age or PID guesses. |
| `CLAUDE_SDK_MAX_CONCURRENCY` | no | `10` | Claude subscription turns in flight on this replica: the shared Claude concurrency limit. An Agent-SDK turn spawns a `claude` subprocess (~245 MB native binary, measured; see [Sizing](#sizing)), and a warm fast-mode HTTP turn takes a slot of the same gate without one, so the gate can be full with no CLI child running. It is a **memory** bound, not a throughput one: size against RAM, not CPUs. Requests over the ceiling queue for up to `CLAUDE_SDK_QUEUE_WAIT_MS`; when the replica's ceiling stayed full, the wire answer is usually `503 no_healthy_account` with signal `router-at-capacity`, though a capacity verdict already held from an earlier attempt can be returned instead (for example `429 account_at_capacity`). Bounds every spawner, including the console's **Test now** button. Watch `router_sdk_subprocesses` and `router_sdk_subprocess_queue_depth` to size it against real traffic, and check fast-mode traffic as well as subprocesses when the gate reads full. |
| `CLAUDE_SDK_QUEUE_WAIT_MS` | no | `60000` | The most one Claude subscription **request** waits at the shared Claude concurrency gate (fast-mode HTTP turns and Agent-SDK subprocesses alike), in total across every account it tries (one budget per request, not per attempt, with elapsed time charged on exit from either gate queue). Wire answers: an account gate stayed full (`account-full`): `429 account_at_capacity` with signal `account-at-capacity`; the replica's ceiling stayed full (`router-full`): `503 no_healthy_account` with signal `router-at-capacity`. A held capacity verdict from an earlier attempt can be the answer instead. Behaviour is pinned by `claude-account-full.test.ts`. 60 s clears an ordinary burst and stays under the 300 s idle cut clients apply to a silent call. Does **not** bind the console's Test now, the idle probe, the credential keepalive or the model-list and usage-gauge reads: nobody is waiting on those, and refusing the keepalive would skip a token refresh. Positive integer, milliseconds, bounded by one rule: with D the shorter of `UPSTREAM_TIMEOUT_MS` and `UPSTREAM_STREAM_TIMEOUT_MS` (a streamed fast-mode attempt's total clock starts before the gate wait, and a credential-refresh wait or request parsing spends none of the budget), a value you set is **at most `min(240000, floor(D / 2))`** (when D is 2 ms or less that ceiling is `0`, so no value you set is accepted): 240000 because clients cut a silent call at 300 s (60 s of headroom keeps the answer inside that cut), half of D leaves the other half as headroom for work that spends none of the budget; that is sufficient only when D is at least twice that work (the default credential-refresh wait alone can take 20000 ms, so D of 40000 or more), and below it the attempt can time out before it returns a capacity verdict. A value above it is refused at boot, naming the value and, unless the ceiling is the 240000 cap (D of 480000 ms or more), D and the knob that set D (a tie names both `UPSTREAM_TIMEOUT_MS` and `UPSTREAM_STREAM_TIMEOUT_MS`). Left unset, the wait is `min(60000, floor(D / 2))`: half the shorter deadline rounded down, with a 60 s cap, so it starts to shrink below a 120000 ms D (90000 gives 45000) and lowering a deadline alone never refuses boot. When D is 2 ms or less the ceiling is `0`: the derived wait is `0` (a full gate refuses at once, without queueing, rather than racing a 1 ms wait). |
| `CLAUDE_SDK_MAX_CONCURRENCY_PER_ACCOUNT` | no | `4` | The same ceiling for any one subscription Account — what stops one Account's burst starving the pool. Values above `CLAUDE_SDK_MAX_CONCURRENCY` are legal and simply never bind running turns. A turn takes its account's permit first and holds it while it waits for the global one, so requests queued at the global gate count against this limit. |
| `CLAUDE_SDK_CREDENTIAL_KEEPALIVE` | no | `true` | Gives a logged-in subscription account whose **access** token is cold one small real turn **before** the sweep's turn-free gauge read touches its directory. A real turn runs to completion and so persists the rotated refresh token; a turn-free probe is ended before that write and spends the token for nothing ([11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md)). Costs one small turn per cold account per sweep, bounded by `IDLE_ACCOUNT_PROBE_BATCH_SIZE`. `false` warms nothing: a cold account keeps its old gauge and catalog until a client's turn refreshes it, and no probe ever spends its refresh token. |
| `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS` | no | `180` | How often the `credential_keepalive` task looks for a subscription whose access token the `claude` CLI would refresh right now (inside its 300 s lead, or expired) and gives it one small real turn so the CLI refreshes before the token lapses. Reads timestamps only. **Refused at boot** when `interval × (1 + SCHEDULER_JITTER_FRACTION)` reaches 300 s — ticks that far apart can step over the whole window; the *default* shrinks under a wide jitter instead. Off with `CLAUDE_SDK_CREDENTIAL_KEEPALIVE=false`. |
| `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_RETRY_MINUTES` | no | `60` | After a keepalive turn that did not move the access token's expiry, how long that account is left alone before another turn — so a broken account is not billed a turn every tick. |
| `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS` | no | `28` | When the CLI did not persist `refreshTokenExpiresAt`, a subscription's login is estimated to die this long after its last interactive login (shown `estimated`). Measured lifetimes run ~27.5–29.5 days; the low end warns early. |
| `CLAUDE_LOGIN_RENEWAL_WARN_DAYS` | no | `5` | Inside this many days of a login's renewal the Overview attention row, the account card, the provider group's **Reconnect expiring** button (on a phone, the Accounts list's), and the daily `warn` line call it out. The card leads with Reconnect unless its state leads with another press: an exhausted card keeps **Top up** (and its Overview row stays "out of credit"), a disabled one **Enable**, a cooling or spent one **Re-check**; Reconnect is then in the card's menu; **Reconnect expiring** also reaches the exhausted, cooling and spent ones but leaves a disabled account out, so for that one the card's menu is the path. The console uses the server's verdict; its own 7-day fallback applies only to an API that sends none. Must be less than `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS`. |
| `LOGIN_LIFETIME_WATCH_INTERVAL_MINUTES` | no | `1440` | Cadence of the `login_lifetime_watch` warn line — one per subscription per interval while inside the warn window. |
| `USAGE_REPORT_INTERVAL_MINUTES` | no | `60` | How often the `usage_weekly_report` task checks whether a weekly [usage report](08-observability.md#weekly-usage-report) is due. Only bounds how late a due report can start. **`0` refused at boot; above `1440` (a day) refused.** The schedule is also judged against it: see `USAGE_REPORT_SETTLE_MINUTES`. |
| `USAGE_REPORT_WEEKDAY` | no | `1` | ISO weekday the report becomes due on: `1` = Monday ... `7` = Sunday. The report always covers the last complete UTC Monday-to-Monday week. **`0` and above `7` refused at boot.** |
| `USAGE_REPORT_HOUR_UTC` | no | `0` | Hour of that weekday, UTC, `0`-`23`. **`0` is legal** (midnight); `24` and above refused at boot. |
| `USAGE_REPORT_SETTLE_MINUTES` | no | `75` | Margin after that instant for attempts still being written: usage rows are dated by attempt start and written off-path, and a stored report is never regenerated. Keep the whole offset above the longest upstream attempt — the larger of `UPSTREAM_TIMEOUT_MS` and `UPSTREAM_STREAM_TIMEOUT_MS` (1 h by default); the report's coverage caveat states the real gap and says so when it does not. 75 is that 1 h default plus 15 minutes for the attempt's off-path row and a late tick (the old 30 put every default report under a "missed for good" caveat); raise it with `UPSTREAM_STREAM_TIMEOUT_MS`. **`0` refused at boot.** **The three settings are also refused at boot when the time left in the week after the anchor (`10080 - ((weekday - 1) days + hour + settle)` minutes) does not exceed one slowest tick: `USAGE_REPORT_INTERVAL_MINUTES x (1 + SCHEDULER_JITTER_FRACTION) + 5` minutes (5 for the tick's own work; the message rounds it for display but never onto the window itself — one decimal, or up when the decimal still lands on the window, because a tick displayed equal to the window reads as a refusal of an equal window; the comparison does not round).** The refusal names the setting that would have to move: these three when even the default cadence (60 minutes at the default jitter) cannot fit the window, `USAGE_REPORT_INTERVAL_MINUTES` when a configured interval or jitter closed a window the defaults fit. A tick that could step over the whole window would skip the week for good while the task reported success. An offset of a full week or more is the limit case. The defaults leave about a week. |
| `USAGE_REPORT_MAX_ROWS` | no | `50000` | Ceiling on the key x account x pool x model rows one report may read. Over it the task fails (and the preview answers `400 report_too_large`), naming this variable, instead of storing a truncated report; at the ceiling already (`100000`) the failure says building the week needs a code change rather than suggesting a raise boot would refuse. Held in memory while the report is built, like `USAGE_EXPORT_MAX_ROWS`. **`0` refused at boot; above `100000` refused.** |
| `WEBSHARE_API_KEY` | no | — | Webshare API key. Set, the account editor lists your proxies to choose from; unset, a proxy URL is typed by hand |
| `WEBSHARE_TIMEOUT_MS` | no | `10000` | Deadline of that listing |
| `EGRESS_PROXY_VENDOR_MAX_PAGES` | no | `10` | How many pages one vendor listing reads before it stops. At most `100`. |
| `EGRESS_PROXY_VENDOR_MAX_BYTES` | no | `1048576` (1 MiB) | Largest single vendor page accepted; every page gets the full allowance. At most `16777216`. |
| `IPROYAL_API_TOKEN` | no | — | IPRoyal sub-user API token, a credential. Unset turns that listing off. |
| `IPROYAL_TIMEOUT_MS` | no | `10000` | Deadline for one whole IPRoyal listing, every country together. |
| `DECODO_API_KEY` | no | — | Decodo API key, a credential. The listing is on only with this and both gateway values below, because the API never returns a password. |
| `DECODO_GW_USERNAME` | no | — | The Decodo sub-user the gateway URL is built with. |
| `DECODO_GW_PASSWORD` | no | — | That sub-user's password, a credential. |
| `DECODO_TIMEOUT_MS` | no | `10000` | Deadline for one whole Decodo listing, every country together. |
| `EGRESS_PROXY_CHECK_INTERVAL_MINUTES` | no | `5` | How often `egress_proxy_check` dials the proxies accounts are assigned. Dead-proxy repair only: a proxy that answers is never rotated. See [03-providers.md](03-providers.md#egress-proxy). |
| `EGRESS_PROXY_CHECK_TIMEOUT_MS` | no | `5000` | Deadline for one dial. |
| `EGRESS_PROXY_CHECK_BATCH_SIZE` | no | `50` | Proxies checked per run, longest-unchecked first. |
| `EGRESS_PROXY_FAILURE_THRESHOLD` | no | `3` | Failed checks in a row before an `on-failure` account may be moved to an unused healthy spare of the same vendor. A `manual` account stays where it is. |
| `EGRESS_PROXY_SWAP_COOLDOWN_MINUTES` | no | `360` | Least time between two moves of one account. |
| `EGRESS_PROXY_NUDGE_DELAY_MS` | no | `5000` | How long an attempt that got no answer through a proxy waits before it brings that account's check forward, so a burst makes one early run. |
| `EGRESS_PROXY_NUDGE_MIN_GAP_SECONDS` | no | `60` | Least time between two checks of one account that an early run may make. |
| `USAGE_REPORT_DISCORD_WEBHOOK_URL` | no | — | The Discord incoming-webhook URL the weekly report is delivered to (issue #229). Unset means delivery is off: the latest row records `not_configured` and no network call is ever made. Setting the variable afterwards does not move a stored `not_configured` row — the task never resurrects one; only an operator's re-send does. The value is a **credential** — anyone holding it can post to the channel: it is redacted by shape in every log line, error body, `usage_reports.last_error`, scheduler error and Sentry event; env validation never echoes it; the console shows configured yes/no only. Must be an absolute `https://` URL on `discord.com`, `discordapp.com`, `ptb.discord.com` or `canary.discord.com` whose path starts with `/api/webhooks/` — exactly the shape the redactor recognizes, so an `http` URL, a proxied/foreign host or a wrong path is refused at boot rather than accepted and leaked unredacted; the refusal message is static and never quotes the value. |
| `USAGE_REPORT_MAX_DELIVERY_ATTEMPTS` | no | `6` | Automatic delivery attempts per report before the task gives up (`failed` + one Sentry capture, tied to the persisted `pending → failed` transition). A 5xx or 429 retries on a later tick and counts toward the cap; any other 4xx stops at once. The cap bounds only the task's automatic retries — an operator's re-send always claims and posts. **`0` refused at boot; above `50` refused.** |
| `USAGE_REPORT_DELIVERY_TIMEOUT_MS` | no | `15000` | Per-attempt timeout for the webhook POST: a hung Discord must not hang the task tick. **`0` refused at boot.** |
| `CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS` | no | `600` | How close to its access-token expiry a subscription credential counts as **cold**: no turn-free `claude` subprocess is spawned against it, and the keepalive spends a real turn on it instead. The `claude` CLI refreshes within **five minutes** of expiry on its own and persists the rotated refresh token only after the token endpoint answers, so a turn-free subprocess spawned inside that lead is ended before the write — the mechanism that deauthenticated six of six accounts on 2026-09-06/07. **At least `300`, the CLI's own lead: boot refuses anything narrower.** The default doubles it so a probe that queued behind live traffic still cannot arrive inside the CLI's window. |
| `CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS` | no | `300` | How near an access token's expiry counts as the refresh window, inside which only one **real turn** per Account may run at a time — the refresh token rotates when spent, and two live subprocesses asking the token endpoint together would double-spend it ([11-anthropic-agent-sdk.md §3](11-anthropic-agent-sdk.md)). The first caller is never delayed; outside the window this costs one read. Turn-free probes never enter the window: they are refused at `CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS`. `0` is legal and means *no lead time*. |
| `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS` | no | `20000` | How long a turn waits for another turn's refresh of the same Account to land. A waiter proceeds as soon as the credential file shows the fresh token. At the cap it is refused with a `warn` and the request moves to another account, or answers `503` when none is left: the gate fails closed, because a second refresher would double-spend the rotating token. **`0` refused at boot.** |
| `CLAUDE_SDK_CREDENTIAL_REFRESH_POLL_MS` | no | `250` | How often a waiter re-reads the credential file. **`0` refused at boot.** |
| `CLAUDE_SDK_USAGE_GAUGE` | no | `true` | Reads a Claude subscription's plan-usage percentages (`five_hour`, `seven_day`, per-model) through the Agent SDK's own query object once a turn has started answering, and once per account on the credential sweep through a turn-free query. Never on the response path, never a turn of its own, never a token touched — see [11-anthropic-agent-sdk.md §5](11-anthropic-agent-sdk.md#5-quota-and-rate-limit-signals). `false` leaves the console showing only the threshold alarms. |
| `CLAUDE_SDK_USAGE_GAUGE_TIMEOUT_MS` | no | `5000` | The most one gauge reading may take before it is dropped. A dropped reading costs nothing but freshness. **`0` refused at boot.** |
| `CLAUDE_SDK_USAGE_GAUGE_MIN_INTERVAL_SECONDS` | no | `60` | At most one gauge reading per account per interval, counted from when a reading started, so a burst of parallel coding agents on one subscription asks the usage endpoint once. `0` asks on every turn. |
| `CLAUDE_SDK_SESSION_CARRY` | no | `true` | When a bound Claude subscription conversation is served by a different subscription (quota spent, cooling down, login expired, failover), copy its SDK transcript into the new Account's config directory and resume it there — what a local `/login` does — instead of replaying the history as text on a fresh session. Transcript only, never a credential ([11-anthropic-agent-sdk.md §4](11-anthropic-agent-sdk.md#4-session-management)). `false` restores restart-on-failover. |
| `CLAUDE_SDK_SESSION_CARRY_MAX_BYTES` | no | `33554432` | The largest transcript one carry copies; a larger one starts fresh. Bounds what one carry holds in memory. **`0` refused at boot.** |
| `ACCOUNT_RECHECK_COOLDOWN_SECONDS` | no | `60` | Minimum interval between manual **Re-check now** probes of the same account. The button re-queries the provider's live quota signal; this is what stops it being used to hammer an upstream. `0` is legal and means no cooldown. |
| `ACCOUNT_RECHECK_ALL_CONCURRENCY` | no | `4` | Accounts "Re-check all" probes at once. A re-check of an account the router already sees as healthy settles at once and issues no recovery permit, so live traffic is never held behind it. |
| `ACCOUNT_TEST_NOW_COOLDOWN_SECONDS` | no | `120` | Minimum interval between manual **Test now** presses of the same account. Distinct from the re-check cooldown above and deliberately longer: this button sends one real, billed completion, and on a Claude subscription it spawns a `claude` subprocess and spends a turn. `0` is legal and means no cooldown. |
| `ADMIN_CREDENTIAL_METADATA_TTL_SECONDS` | no | `60` | How long the admin accounts read trusts one reading of a Claude subscription's credential *metadata* — login expiry, plan, tier; never the token — before re-reading `.credentials.json`. What keeps a console poll from stat-ing six files a second. `0` re-reads on every accounts read. |
| `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` | no | `360` | How often the credential sweep runs. **6 h, not 24, since 2.12.0**: a subscription's access token lives ~8 h, so a daily sweep wakes long after a credential has gone cold and cannot keep one warm however well it works. The sweep's first tick after a restart is measured from its **last recorded run**, not from process start — a 24 h task on a pod that restarts more often than daily never ran at all. **`IDLE_ACCOUNT_AFTER_DAYS` decides *which* accounts get the billed idle turn, not how often**: a test writes no `UsageRecord` and so does not stamp `lastUsedAt`, which means an account that stays idle is touched again on every pass (`IDLE_ACCOUNT_PROBE_BATCH_SIZE`) until real traffic reaches it. **`0` refused at boot**: it re-arms every millisecond. |
| `IDLE_ACCOUNT_AFTER_DAYS` | no | `7` | How long an account must go unused before one real, **billed** request is spent on it, and only with `IDLE_ACCOUNT_PROBE_PAID_TURN=true`. What that buys, precisely: the Agent SDK refreshes a Claude subscription's *access* token only when it runs, so an account nobody routes to fails its first request after a long silence with a stale access token — one real request keeps that warm. What it does **not** buy: a subscription's *refresh* token hard-expires ~30 days after login however much it is used (verified in production), and no request, probe, or timer can move that date — only reconnecting from `/accounts` can. The same tick always runs the free `claude auth status` check over **every** subscription account, idle or not, so an expired one reads `needs_reauth` within `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES`. **`0` refused at boot**: every account would be idle, so with the paid turn on every account would be billed every tick. |
| `IDLE_ACCOUNT_PROBE_BATCH_SIZE` | no | `5` | Accounts probed per tick. Deliberately separate from `SWEEP_BATCH_SIZE` and much smaller: each item may spawn a ~245 MB `claude` subprocess and bill a turn, which is nothing like deleting a row. Successive ticks take the next accounts, oldest first, until every idle one has had its probe; then the pass starts over (as it does after a restart). Only providers with a probe model take a place. For the credential keepalive it bounds the turns that ran, so an account whose turn is declined takes no place. **`0` refused at boot**. |
| `IDLE_ACCOUNT_PROBE_PAID_TURN` | no | `false` | Whether the sweep may spend a real, **billed** turn on an idle account at all. **Off by default — checking whether a subscription is alive must never spend usage.** A turn refreshes only the *access* token; the 30-day refresh-token cliff is unaffected, so the operator was paying for a check that could not achieve its aim. With it off, the free `claude auth status` check still runs over every subscription and the turn-free usage gauge is read for each logged-in one. Set `true` only if you want idle HTTP OAuth accounts kept warm at a cost that **recurs for as long as they stay idle**: one request each per pass, so every `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` (four a day at the default) while they all fit in one `IDLE_ACCOUNT_PROBE_BATCH_SIZE`. |
| `MODEL_CATALOG_REFRESH_INTERVAL_MINUTES` | no | `60` | How often each account's upstream is asked what models it serves, and how big they are — the data behind `GET /v1/catalog`. **Free**, unlike the keepalive above: a model listing costs no tokens and spends no quota window, which is what lets it run hourly. It replaces rows of the catalog table. On `supported_models`, the column that decides which accounts a request may land on, it only ever **adds**: newly listed ids, on an account with `auto_add_models` on and a non-empty list (on `openrouter`, only newer versions of the models on that list). So an upstream retiring a model changes what the listing *says* and never where a request goes. For `openrouter` (an aggregator of models it does not itself serve) only the models the account names are kept; an account naming none serves them all, so its whole listing is kept. Skipped for accounts you disabled, for a Claude subscription that needs re-auth (a healthy one is asked through the Agent SDK's handshake), and for an endpoint that answers the listing with `404`/`405` — an OpenAI-compatible upstream serving only `/chat/completions` has no listing to read, which is its shape rather than an incident, so it logs at info as `http:no-model-listing` instead of warning hourly. Any other failure is `discovery_failed` with a `detail` naming the signal (`http-status:401`, a transport failure) and leaves the previous catalog in place. **`0` refused at boot**. |
| `MODEL_CATALOG_REFRESH_BATCH_SIZE` | no | `25` | Accounts refreshed per tick, **longest-unasked first**. The ordering is what makes this a rate limit rather than a horizon: a fixed "first N" would refresh the same accounts every hour and never reach the rest. An account's place in the queue is the later of its last catalog write and its last attempt, so an endpoint whose listing always fails or is always skipped rotates with the rest instead of holding the front of every batch; per-account attempt times are stored in `model_catalog_attempts.last_attempted_at` (migration 0039, additive-only — rollback is pinning the previous image tag: the old binary ignores the extra table and `model_catalog` rows are never touched), so rotation is shared across replicas and survives restarts — whichever replica wins the tick continues the queue the previous winner left. A fleet larger than one batch rotates across consecutive ticks. **`0` refused at boot**. |
| `PUBLIC_URL` | no | — | Externally reachable base URL, read by the local-password fail-closed rule, shown in the admin settings, and the address a client that logs in by URL is sent to (unset, the one it reached the router by). **No subscription login uses it**: the OAuth callback route (`/admin/accounts/oauth/callback`) stays mounted, but ChatGPT/Codex connects by device code only (enter a code on OpenAI's page), which needs no reachable address at all — see [03-providers.md](03-providers.md). |
| `ROUTER_NAME` | no | — | What the console calls this router instead of `multi-ai-router`: in the navigation, on the sign-in and connect pages and in the browser tab, so that whoever runs more than one can tell them apart. One line, at most 60 characters. Anyone who can open the sign-in page can read it. |
| `WEB_ROOT` | no | `dist/web` beside the bundled entrypoint | Directory holding the built admin console, which the router serves at `/` on its own origin. The default is correct in the image; set it only when the assets live elsewhere. Set-but-missing an `index.html` **fails boot** rather than quietly serving an API-only router that looks like a broken web app. Absent assets at the default path are not fatal — that is what running from source looks like, and Vite serves the console itself in dev. |
| `LOG_LEVEL` | no | `info` | `debug` \| `info` \| `warn` \| `error`. Structured JSON either way. |
| `LOG_REASON_MAX_CHARS` | no | `200` | Ceiling on how much of a described error — the full cause chain, innermost first — one log line quotes as its `reason`, including the upstream's own text on the `upstream attempt failed` line. A driver names the statement it refused, and a batched statement is thousands of bind parameters long; unbounded, the one line an operator needs becomes the reason they cannot read any of them. |
| `LOG_QUIET_PATHS` | no | `/healthz,/readyz` | Comma-separated **exact** paths whose successful (`2xx`/`3xx`) `request completed` lines log at `debug` instead of `info` — the probes an orchestrator polls every few seconds, which otherwise bury real traffic. A failing probe logs at its normal level. `/` is not in the default: it is the console's entry point, and only the deployment knows whether a hit on it is a load balancer; add it if yours probes it. Each entry must start with `/`, or boot fails. |
| `METRICS_TOKEN` | no | — | Bearer token `GET /metrics` demands (`Authorization: Bearer …`). Unset leaves the endpoint open, which is right only where its port is not routable from outside the host. The exposition carries account, key and pool ids — never a credential. |
| `MODEL_LISTING_MAX_BYTES` | no | `8388608` | Largest provider model-listing or plan-quota response body the catalog sweep reads; past it the read is refused, never buffered. |
| `CLIENT_RELEASE_REFRESH_MINUTES` | no | `60` | How long a looked-up client release version is used before it is asked again. The ChatGPT/Codex model listing names only the models the asking Codex CLI release knows (`minimal_client_version`), so the router reads the latest `@openai/codex` from `https://registry.npmjs.org/@openai/codex/latest` (one public GET, no credential) rather than pinning a version. A failed lookup fails that listing as `client_release_unresolved` (catalogs and `supported_models` stay as they were), logs a warn naming the URL and the fix, and counts `router_client_release_lookups_total{outcome="failed"}`; the next listing asks again. Needs egress to `registry.npmjs.org`. **`0` refused at boot**. |
| `CLIENT_RELEASE_TIMEOUT_SECONDS` | no | `10` | How long one client release lookup (above) may take before it fails the gated listing. Its own bound rather than `UPSTREAM_TIMEOUT_MS`, which is sized for inference: a silent registry must not hold "Discover models" for minutes. **`0` refused at boot**. |
| `METRICS_MAX_SERIES_PER_METRIC` | no | `4096` | Maximum series created by runtime observations per metric. Refused observations count on `router_metric_series_dropped_total`. Explicit zero baselines for known counter labels are separately bounded and still appear with a low cap. See [Label discipline](08-observability.md#label-discipline). |
| `METRIC_POOL_MODEL_INVENTORY` | no | *(empty)* | JSON object of pool id to model names whose outcome and availability metrics are exported. Bounds: [Resource-bound settings](#resource-bound-settings). |
| `HEALTH_DB_PROBE_TIMEOUT_MS` | no | `2000` | Deadline for the `/readyz` database probe. |
| `HEALTH_CLI_PROBE_CACHE_MS` | no | `5000` | How long `/readyz` reuses its resolution of the `claude` binary instead of a `stat` per unauthenticated poll. `0` is legal: resolve on every poll. |
| `SENTRY_EXIT_FLUSH_MS` | no | `2000` | How long a failed boot (migration) or an uncaught exception waits for GlitchTip to receive the event before the process exits. |
| `SENTRY_DSN` | no | — | GlitchTip or Sentry DSN that `5xx` errors are sent to, scrubbed by the log redactor first. Unset turns error tracking off. |
| `SENTRY_ENVIRONMENT` | no | `production` | The environment name on every event. |
| `ADMIN_API_TOKEN` | no | — | Bearer token that authenticates `/api/admin/**` **without a browser login** — the credential a deploy script, a CI job, or an agent uses to drive the same REST API the console drives ([04-api-keys-and-access.md](04-api-keys-and-access.md#driving-the-admin-api-without-a-browser)). Unset leaves the admin plane browser-only, which is the default. **Boot refuses a token under 32 characters** — unlike OIDC start/callback, this static bearer is not throttled, so length is what bounds a guessing attack — and refuses one beginning `mar_live_`, since the admin guard rejects that prefix outright and such a token would authenticate nothing while reading as correct. Rotate by changing the value and restarting; there is no revoke call, because there is no session to end. |
| `ROUTER_REVISION` | no | `unknown` | Which commit this build is, reported by `router_build_info{revision}` and the `router listening` boot log line. The published image bakes in the tagged commit's sha (`--build-arg ROUTER_REVISION=…`); a version alone cannot separate a rebuilt `latest` from the tag it was cut for. Set it by hand only when you build your own image. |
| `TRUST_PROXY` | no | `false` | Honor `X-Forwarded-For` / `-Proto`. Set `true` **only** behind a proxy you control — otherwise clients can forge their own IP past the rate limiter. |
| `TRUST_PROXY_HOPS` | no | `1` | With `TRUST_PROXY=true`, which `X-Forwarded-For` entry is the client, counted **from the right**: `1` is the address the nearest proxy appended. The leftmost entry is client-supplied behind an appending proxy and is never trusted. Fewer entries than hops → the socket address. |
| `RETENTION_SESSIONS_HOURS` | no | `24` | Idle sticky-session and fingerprint TTL. Retention is *keep for*, never *keep nothing*: at `0` the cutoff is the sweep's own clock, so the janitor empties the table on its next tick and every tick after. **Refused at boot.** |
| `RETENTION_USAGE_DAYS` | no | `90` | How long raw usage rows (one per attempt, one per request) are kept, in whole UTC days. After that a day has only its totals: no hours, latency or failure split. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `RETENTION_USAGE_DAILY_DAYS` | no | `730` | How long the usage totals per day are kept. **Must be ≥ `RETENTION_USAGE_DAYS`, refused at boot otherwise**: a shorter window would delete the totals of days whose raw rows are still there. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `RETENTION_USAGE_REPORTS_DAYS` | no | `730` | Stored weekly usage reports, swept on `period_start` strictly older than this. **Below `14` refused at boot, naming the variable:** the report task regenerates a missing last-complete week, and just before Monday 00:00 UTC the target week's row is almost exactly 14 days old, so a shorter window would sweep a row whose week is still the target and generate it (and, once delivery lands, send it) again. **`0` refused at boot.** |
| `RETENTION_AUDIT_DAYS` | no | `365` | `AuditEvent` retention. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `RETENTION_TASK_RUNS_DAYS` | no | `30` | How long a **finished** `ScheduledTaskRun` row is kept. About twenty tasks, the quickest every few minutes, write a few thousand rows a day between them. A run with no `finishedAt` is never swept however old it is — that row is the only evidence a task wedged or a process died holding the lock. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `RETENTION_REVOKED_KEYS_DAYS` | no | `30` | How long a revoked/expired `ApiKey` row survives before purge. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `RETENTION_OAUTH_STATE_MINUTES` | no | `10` | TTL for one-shot OAuth `state` + PKCE verifiers. **`0` refused at boot**: it would expire a one-shot `state` at the instant it is minted, so no OAuth connect could ever complete. |
| `RETENTION_ORPHAN_CONFIG_DIR_HOURS` | no | `24` | Grace before a `CLAUDE_CONFIG_DIR` under `CLAUDE_CONFIG_ROOT` that no account claims is removed. A directory is provisioned just *before* its account row is inserted, so this must comfortably exceed that gap — too short and the reaper deletes a login still being made. **`0` refused at boot**: a grace of nothing deletes the login being made right now. |
| `RETENTION_EMPTY_POOL_DAYS` | no | `7` | How long a Pool may have no member before the `pool_reap` task deletes it, from `pools.empty_since`. A key scoped only to Pools that are all deleted is revoked with them; a key with another target just loses the Pool. **`0` refused at boot**: a Pool emptied for a minute while its accounts are re-created would be gone. |
| `RETENTION_SDK_TRANSCRIPT_HOURS` | no | `24` | How long an Agent-SDK session transcript — the `<session>.jsonl` (and `<session>/` directory) the `claude` CLI writes under an Account's `CLAUDE_CONFIG_DIR` for `--resume` — is kept after its last turn, measured by the file's own mtime. Defaults to the same day as `RETENTION_SESSIONS_HOURS`, so the row that could resume a transcript and the file it would resume expire together. Shorter trades disk for a cold replay on the next turn of a paused conversation; it never costs a request — a resume onto a swept transcript is a `stale-session`, replayed in place. **`0` refused at boot** — see `RETENTION_SESSIONS_HOURS`. |
| `JANITOR_INTERVAL_MINUTES` | no | `60` | Base sweep interval; the janitor jitters around it. **`0` refused at boot** — every interval below re-arms at 1 ms and becomes a busy loop against Postgres. |
| `OAUTH_STATE_PURGE_INTERVAL_MINUTES` | no | `5` | OAuth state (and PKCE verifier) purge interval, in minutes. One-shot values older than `RETENTION_OAUTH_STATE_MINUTES` are deleted. **`0` refused at boot.** |
| `QUOTA_FLOOR_INTERVAL_MINUTES` | no | `30` | Account quota floor probe interval, in minutes. Periodic refresh of cached quota state. **`0` refused at boot.** |
| `COOLDOWN_RECHECK_INTERVAL_MINUTES` | no | `60` | How often the `cooldown_recheck` task looks at accounts on a long cooldown. Each HTTP account it selects costs one small real request per interval; a Claude subscription costs a turn-free read. **`0` refused at boot.** |
| `EXHAUSTED_RECHECK_FIRST_MINUTES` | no | `60` | The wait before an `exhausted` account's first re-test, and the base the wait doubles from. A re-test is the operator's "Re-check now", run by the `cooldown_recheck` task: the stored `exhausted` is cleared and one recovery probe decides, so a still-drained balance is back at `exhausted` within the probe. **`0` refused at boot.** |
| `EXHAUSTED_RECHECK_MAX_MINUTES` | no | `1440` | The longest an `exhausted` account goes without a re-test: the doubling stops here. The scheduled wait itself stops one `COOLDOWN_RECHECK_INTERVAL_MINUTES` timer-and-two-runs span (jitter included, plus two `SCHEDULER_TASK_MAX_RUN_MINUTES` allowances) short of this — an account can be re-tested early in one task and late in its successor, so the wait leaves room for the timer and both executions and actual re-tests never exceed this bound. A drained balance costs one failed probe per this interval. **A cap below `EXHAUSTED_RECHECK_FIRST_MINUTES` plus that worst-case span is refused at boot.** |
| `PLAN_QUOTA_READ_INTERVAL_MINUTES` | no | `15` | How often a plan that reports usage on its own endpoint is read: OpenCode Go, MiniMax, z.ai and Kimi, and the spending limit of an OpenRouter key. Free: it spends no tokens. A reading alone never takes an account out of rotation; `quota-aware` ranks on it. |
| `PLAN_QUOTA_READ_BATCH_SIZE` | no | `25` | Accounts read per tick, longest-unread first. |
| `BALANCE_READ_INTERVAL_MINUTES` | no | `30` | How often a prepaid balance is read from a provider that has an endpoint for it (DeepSeek). Free and display-only; the console marks a reading older than two intervals stale. |
| `BALANCE_READ_BATCH_SIZE` | no | `25` | Accounts read per tick, longest-unread first. |
| `VEND_LEASE_DEFAULT_TTL_SECONDS` | no | `900` | Lease lifetime when the app names none, itself clamped to the ceiling below. Key vending: [14-key-vending.md](14-key-vending.md). |
| `VEND_LEASE_MAX_TTL_SECONDS` | no | `86400` | Ceiling every requested lease lifetime is clamped to. |
| `VEND_RATE_LIMIT_COOLDOWN_SECONDS` | no | `60` | How long a key an app reported `rate_limited` without a `retryAfterSeconds` stays cooling. |
| `VEND_REFILL_INTERVAL_MINUTES` | no | `15` | How often `vend_refill` reads an exhausted key's balance endpoint, a GET that never spends. |
| `VEND_REFILL_BATCH_SIZE` | no | `25` | Parked keys probed per run, longest-unprobed first. |
| `VEND_REFILL_MIN_BALANCE` | no | `0` | The balance a key must **exceed** to be leased again. `0` is a setting: any credit at all. |
| `LEASE_SWEEP_INTERVAL_MINUTES` | no | `5` | How often `lease_sweep` returns expired leases and deletes old rows. |
| `VEND_LEASE_RETENTION_DAYS` | no | `30` | How long a lease row is kept, counted from when the lease was issued; one that has not ended is never deleted. It is also how far back a router key may pin a lease to a spent key it held before. |
| `VEND_EVENTS_KEEPALIVE_SECONDS` | no | `20` | Interval of the `: ping` comment on `GET /v1/pools/:pool/events`. |
| `POOL_ROSTER_PATH` | no | — | Absolute path to a deployment-owned roster file. Unset turns loading and the drift check off. See [Optional deployment pool roster](#optional-deployment-pool-roster). |
| `POOL_ROSTER_CHECK_INTERVAL_MINUTES` | no | `15` | How often `pool_roster_check` compares that roster with the live pools. It reports drift and writes nothing. |
| `POOL_REAP_INTERVAL_MINUTES` | no | `60` | How often the empty-pool reap runs. *How long* a Pool may stay memberless is `RETENTION_EMPTY_POOL_DAYS`, not this. **`0` refused at boot.** |
| `CONFIG_DIR_REAP_INTERVAL_MINUTES` | no | `360` | How often the orphaned-`CLAUDE_CONFIG_DIR` reap runs. Hours rather than minutes: an orphan is a crash artifact. *How long* one may linger is `RETENTION_ORPHAN_CONFIG_DIR_HOURS`, not this. **`0` refused at boot.** |
| `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES` | no | `60` | How often the Agent-SDK transcript sweep walks `CLAUDE_CONFIG_ROOT`. Hourly like the janitor: a transcript becomes removable at most once an hour, and a tick is a directory listing, not a subprocess. *How long* a transcript is kept is `RETENTION_SDK_TRANSCRIPT_HOURS`, not this. **`0` refused at boot.** |
| `ADMIN_SESSION_PURGE_INTERVAL_MINUTES` | no | `30` | How often expired rows are swept out of `admin_sessions` — a bounded-batch table sweep under the advisory lock like every other retention task, since sessions live in Postgres (`services/admin-auth/postgresSessionStore.ts`). An expired session is refused by `authenticate()` regardless; this frees the rows. **`0` refused at boot.** |
| `SWEEP_BATCH_SIZE` | no | `1000` | Max rows per bounded-delete sweep (usage, session, revoked keys, audit, OAuth state), directories per orphaned-config-dir reap, and sessions per Agent-SDK transcript sweep. Larger trades memory and latency for fewer sweeps; smaller means more passes. **`0` refused at boot**, and not because it would delete nothing: a drain learns a category is caught up from a batch shorter than the limit, and nothing is shorter than zero, so the tick spins forever holding its advisory lock. |
| `SCHEDULER_JITTER_FRACTION` | no | `0.2` | Jitter applied to task intervals as a fraction of the interval. E.g., `0.2` means ±20% around the base value, spreading load after a restart. `0` is legal: every task runs exactly on its interval. |
| `SCHEDULER_TASK_MAX_RUN_MINUTES` | no | `60` | Deadline on one background task run. Past it the run is aborted, recorded `failed`, and its advisory lock released, so one wedged task cannot stop every other sweep on the replica. |
| `MODEL_CATALOG_REFRESH_STARTUP_DELAY_SECONDS` | no | `30` | Delay before the first model-catalog refresh after boot (capped at the interval). `0` is legal: list every account's models at boot. |
| `MODEL_DISCOVERY_TRIES_PER_DAY` | no | `100` | Requests a rolling day may spend, over all accounts, asking a subscription for a model newer than the image that something else names ([03-providers.md](03-providers.md#a-model-newer-than-this-image)). Each is one smallest turn, and only a new model causes any: a release costs one per subscription. One sweep sends at most `IDLE_ACCOUNT_PROBE_BATCH_SIZE`. `0` is legal: send none, and list only the new models clients already used. |
| `MODEL_DISCOVERY_RETRY_FIRST_DAYS` | no | `1` | Days before an account that did not answer for a model is asked for it again. Doubles with each request. |
| `MODEL_DISCOVERY_RETRY_MAX_DAYS` | no | `30` | The longest of those waits; never shorter than the first. |
| `OAUTH_REFRESH_LEAD_FRACTION` | no | `0.75` | Share of a router-held OAuth token's remaining lifetime allowed to elapse before it is refreshed — `0.75` refreshes with a quarter of the lifetime in hand. Not an interval: refresh is per account and expiry-driven, never a poll. Claude subscriptions are unaffected; the Agent SDK owns those tokens. |
| `OAUTH_REFRESH_MIN_DELAY_SECONDS` | no | `30` | Floor on any refresh delay, and the first step of the retry backoff. What stops an already-expired token from re-arming at zero and hammering the provider. |
| `OAUTH_REFRESH_MAX_ATTEMPTS` | no | `5` | Attempts against an unreachable token endpoint before the account is parked at `needs_reauth`. A *refused* refresh is never retried — only a clock fixes an outage. |
| `ADMIN_SESSION_IDLE_MINUTES` | no | `43200` | Sliding idle window, and the session cookie's `Max-Age`. Thirty days: a single-operator console behind SSO whose sessions survive a redeploy (they live in `admin_sessions`), so the operator is not asked to sign in weekly — the trade is written down in [13-admin-oidc.md](13-admin-oidc.md#session-and-callback-behavior). Raising it leaves an abandoned browser a live credential for longer. **`0` refused at boot**: it expires a session at the instant it is issued, so login answers `200` and everything after it answers `401`. |
| `ADMIN_SESSION_ABSOLUTE_HOURS` | no | `720` | Hard ceiling on a session's total life regardless of activity — thirty days, matching the idle window. A purely sliding session is one a thief renews forever; logout is a real row deletion, and a login mints a fresh id. **`0` refused at boot** — same failure as the idle window. |
| `ADMIN_LOGIN_MAX_ATTEMPTS` | no | `5` | Attempts per hashed IP (IPv6 /64), separately for local passwords, OIDC starts and callbacks. One Postgres budget per namespace across replicas, surviving restarts; admission is charged before work. **`0` refused at boot**. |
| `ADMIN_LOGIN_ATTEMPT_WINDOW_MINUTES` | no | `15` | Failures older than this stop counting toward the lock. **`0` refused at boot**: a failure counted in a window of nothing means the throttle can never trip, and brute-force protection is off with no sign of it. |
| `ADMIN_LOGIN_LOCKOUT_MINUTES` | no | `15` | How long a tripped throttle key stays locked. **`0` refused at boot** — a lockout that has already elapsed is the same silent hole. |
| `CONNECT_REQUEST_TTL_SECONDS` | no | `600` | How long a client that asked for a key by URL ([04](04-api-keys-and-access.md#connecting-a-client-by-url)) waits for an operator to approve it. An approved key can be fetched for as long again. **`0` refused at boot.** |
| `CONNECT_POLL_INTERVAL_SECONDS` | no | `5` | The least time between two polls of one request; a client that polls sooner is told `slow_down`. Cut to `CONNECT_REQUEST_TTL_SECONDS` when longer. **`0` refused at boot.** |
| `CONNECT_KEY_TTL_DAYS` | no | `90` | How long the key such a client gets lives when the approver picks no other length. The page offers 30 days, 90 days, 1 year and never beside it. Keys that exist keep their own end. **`0` and more than `3650` refused at boot.** |
| `CONNECT_MAX_PENDING` | no | `1000` | Requests waiting at once in the whole router. Held in process memory, so this is the bound on what anonymous callers can make it hold: at most twice this many, expired ones included. Over it: `429` with `Retry-After`. **`0` refused at boot.** |
| `CONNECT_MAX_PENDING_PER_ADDRESS` | no | `10` | The same per client address (an IPv6 /48 counts as one), so one address cannot take every place. Behind a proxy it needs `TRUST_PROXY`: without it every client shares the proxy's address. **`0` refused at boot.** |
| `ADMIN_SESSION_TOUCH_INTERVAL_SECONDS` | no | `60` | How long a session's idle-window slide may go unpersisted. Due slides await a conditional update of an existing, unexpired row; this coalesces the `admin_sessions` write to one per interval per session instead of one per authenticated request. Must be **less than `ADMIN_SESSION_IDLE_MINUTES * 60`**, including resolved defaults, so the persisted row cannot expire before its next slide. `0` persists every slide. |
| `ADMIN_SESSION_CACHE_MAX` | no | `1000` | Sessions the durable store keeps warm in memory per replica, so `authenticate()` reads Postgres once per session it has not seen, not once per request. The table is the truth; a restart only costs one read per live session. **`0` refused at boot.** |
| `SESSION_COOKIE_INSECURE` | no | `false` | Drops `Secure` and the `__Host-` prefix from the admin session cookie. The escape hatch for a **plain-HTTP install** (`http://192.168.1.50:8080` on a LAN), which is otherwise unusable: a browser silently discards a `Secure` cookie sent over `http://`, so login answers `200` and every request after it is `401`. `HttpOnly`, `SameSite=Strict` and the CSRF token are unaffected. What you give up is confidentiality on the wire and the `__Host-` guarantee that no sibling host under this domain can plant a session cookie — so unset it once HTTPS is in front. Leaving it unset on a plain-HTTP install is diagnosed for you: the login logs a `warn` naming this variable. Turning it on logs a `warn` on every boot while it is on. See [04-api-keys-and-access.md](04-api-keys-and-access.md#session-cookie). |
| `CATALOG_REFRESH_SECONDS` | no | `30` | How long the warm routing catalog — and the operator's price overrides, which are the same kind of admin-edited configuration — may lag a write made by **another replica**. A write by this replica refreshes both immediately, so this bounds only the multi-replica case. **`0` refused at boot**: it puts the catalog query on a 1 ms loop, and the request path's budget forbids Postgres anywhere near it. |
| `KEY_CACHE_MAX` | no | `4096` | Verified router keys held in memory. The ceiling is memory, not correctness — an evicted key costs one indexed lookup. **`0` refused at boot**: a cache of no entries answers nothing and every request pays the lookup it exists to avoid. |
| `KEY_RATE_AUTHORITY_URL` | for `exclusive-reattach` | unset | Private HTTPS origin for shared admission. Plain HTTP is allowed only on isolated IPv4 loopback. Required when `CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT=exclusive-reattach`, optional only under `local`; set both the URL and token together. To upgrade an existing `exclusive-reattach` deployment, start the private authority first, then set both on the forward and rollback routers before upgrading. Boot refuses if either is missing in `exclusive-reattach` mode or if only one is set in `local` mode. Keep the same authority running through handoff and rollback. |
| `KEY_RATE_AUTHORITY_TOKEN` | for `exclusive-reattach` | unset | Dedicated secret for the private authority, never a router API key or admin token. Required when `CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT=exclusive-reattach`, optional only under `local`; set both the URL and token together. To upgrade an existing `exclusive-reattach` deployment, start the private authority first, then set both on the forward and rollback routers before upgrading. Boot refuses if either is missing in `exclusive-reattach` mode or if only one is set in `local` mode. Keep the same authority running through handoff and rollback. |
| `KEY_RATE_AUTHORITY_TIMEOUT_MS` | no | 50 ms when configured | Background rights-exchange deadline, 1 through 1000 ms, never awaited by a request. **`0` is refused**; omit along with both connection settings to stay local. |
| `KEY_RATE_RIGHTS_LEASE_MS` | no | `2000` | Local monotonic grant lifetime cap, 1 through 60000 ms. Uses the smaller of this cap and the authority's lease. **`0` is refused** because no grant could be consumed. |
| `KEY_RATE_RIGHTS_REFRESH_MS` | no | `100` | Background rights sweep cadence, 1 through 60000 ms. **`0` is refused** to prevent a busy exchange loop. Failed exchanges back off exponentially per key, doubling from the sweep cadence up to the larger of the cadence and lease. New grants are not requested once a key has been idle for a lease. |
| `KEY_CACHE_TTL_SECONDS` | no | `60` | How long a successful verification is reused. Revocation and edits (scope, limits) invalidate immediately on the replica that served the admin request, so a single-replica deployment is never stale; on several replicas this bounds both, for every other replica Postgres answers ([how fast a revoke takes effect](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect)). **`0` refused at boot** — entries expiring at the instant they are written is the same cache, differently disabled. |
| `KEY_CACHE_NEGATIVE_TTL_SECONDS` | no | `5` | How long a failed lookup is remembered. Short on purpose: it stops a flood of bad keys becoming a flood of queries, and a just-minted key must start working quickly. `0` is legal and means *do not cache a miss at all*. |
| `KEY_CACHE_NEGATIVE_MAX` | no | `1024` | Failed lookups remembered, in a cache of their own: unknown keys can never evict a verified one. |
| `KEY_VERIFY_MAX_PENDING` | no | `32` | Concurrent lookups of keys with no verified copy. Past it such a key answers `503` + `Retry-After` while warm keys keep verifying from memory — a spray of unknown keys cannot occupy the database pool. Re-checks of keys already verified have a second ceiling of the same size, so that spray cannot delay a revocation either. |
| `KEY_CACHE_STALE_ON_ERROR_SECONDS` | no | `900` | When a cached key cannot be re-checked — its reload fails on a store error (Postgres down), or every `KEY_VERIFY_MAX_PENDING` slot for re-checks is taken — the last verified copy keeps being served for up to this long past its TTL, a key revoked on another replica included ([how fast a revoke takes effect](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect)). A key with nothing to serve gets `503` + `Retry-After`, never `500`. `0` is legal: no stale serving. |
| `SESSION_CACHE_MAX` | no | `4096` | Session → Account bindings held in memory, plus their fingerprint aliases. Only Claude subscription accounts ever create one. **`0` refused at boot** — see `KEY_CACHE_MAX`. |
| `SESSION_CACHE_TTL_SECONDS` | no | `300` | How long a binding is reused before its row is re-read. Bounds only how long this replica may lag another one's rebind; the row itself never expires, because an SDK session outlives any cache. **`0` refused at boot** — see `KEY_CACHE_TTL_SECONDS`. |
| `SESSION_CACHE_NEGATIVE_TTL_SECONDS` | no | `30` | How long "this session has no binding" is remembered. Short, and for the opposite reason: it keeps plain HTTP traffic on a subscription-serving router from re-asking Postgres every request. `0` is legal and means *do not cache an absent binding at all*. |
| `USAGE_QUEUE_MAX` | no | `10000` | `UsageRecord` rows queued before the writer sheds the oldest. Overflow degrades reporting, never traffic. **`0` refused at boot**: a queue that holds nothing sheds every record on the way in. |
| `USAGE_RETRY_BUFFER_MAX` | no | `10000` | Usage records kept for retry through a transient database outage. At the cap the oldest are dropped with an error log and a counter. |
| `USAGE_CHART_MAX_POINTS` | no | `400` | Maximum chart points, 2..2000. Bucket width expands to cover the entire requested range. |
| `USAGE_BREAKDOWN_MAX_ROWS` | no | `100` | Maximum rows per usage breakdown, 1..1000. Responses report truncation explicitly. |
| `USAGE_EXPORT_MAX_ROWS` | no | `50000` | Maximum rows in one `GET /api/admin/usage/export.csv`, 1..100000. Over it answers `400` naming the cap before any byte is written, never a truncated file. The rows are fetched into memory before the body streams (rendered 1000 rows per chunk), so the cap bounds the heap: a row is about 15 fields, three uuid strings, a model name and two cost strings, estimated at roughly 1 KB of JS heap with driver buffers (an estimate, not a profile), so the default holds about 50 MB and the 100000 ceiling about 100 MB, per concurrent export. |
| `USAGE_SUMMARY_CACHE_SECONDS` | no | `10` | How long one usage summary is reused for the same query, so a console poll and a second open tab share one snapshot instead of each running ~23 statements. The `usage` a key reads in `GET /v1/providers` is reused as long, per key. `0` is legal: every read goes to Postgres. |
| `PROVIDERS_USAGE_TIMEOUT_MS` | no | `1000` | How long `GET /v1/providers` waits for the presenting key's own usage of today. Past it, or with the store down, the listing answers without it (`usage: null`). It is also that read's `statement_timeout`. **`0` refused at boot**: it would be no bound at all. |
| `USAGE_BATCH_SIZE` | no | `200` | Rows per insert. Larger means fewer round trips and a bigger loss if the process dies mid-queue. **Bounded `1..2340`, refused at boot outside it**: a usage row spends 28 of the 65 535 bind parameters Postgres allows per statement (65 535 / 28 = 2340), and a batch past that is rejected on every flush — forever, with traffic unaffected and the usage table empty. |
| `SUBSCRIPTION_ONLY_MODELS` | no | *(none)* | `.env.example` shows the value that keeps GPT and Claude on subscriptions. Comma-separated model ids no account that bills by the token serves (`billing: metered`, and every OpenRouter account): exact, or with one trailing `*`; a leading `!` takes models back out. Matched without case against the upstream id, with and without its vendor prefix and `:variant`. An account with the model on a subscription still serves it. Refused at boot, because it would match nothing: quotes, spaces, `:` or `@` in a pattern, a `*` that is not last, or only exceptions. See [03-providers.md](03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles). |
| `OPENROUTER_MAX_PRICE_KEYS` | no | *(none)* | `*` for every router key, or comma-separated router key ids (`api_keys.id`, UUIDs). No OpenRouter account serves such a key a model listed above the ceiling below, and its every OpenRouter egress carries `provider.max_price`. Every key handed out by the console login ([04](04-api-keys-and-access.md#connecting-a-client-by-url)) is under it too, unlisted. Requires at least one of the two prices; refused at boot without one. |
| `OPENROUTER_MAX_PRICE_PROMPT` | no | *(none)* | Ceiling on prompt tokens, USD per million (`1` = $1/M), for the keys above. A client may only lower it. Refused at boot without `OPENROUTER_MAX_PRICE_KEYS`. `0` is legal: free endpoints only. |
| `OPENROUTER_MAX_PRICE_COMPLETION` | no | *(none)* | The same for completion tokens (`5` = $5/M). `0` is legal: only endpoints whose completion tokens are free. |
| `OPENROUTER_PRICE_REFRESH_HOURS` | no | `12` | How often `openrouter_price_refresh` reads OpenRouter's public model prices for the two rules above. The task exists only with a ceiling or `SUBSCRIPTION_ONLY_MODELS` configured; a price older than two intervals is treated as unknown. **`0` refused at boot**, and so is more than a timer can hold: 497 at the default jitter. |
| `ROUTING_MAX_ATTEMPTS` | no | *every eligible account* | Ceiling on the distinct accounts tried for one client request before the honest failure. Unset — the default — means the pool is the ceiling: the chain keeps walking while an untried candidate exists, which is what a deep pool is for. Set it only to fail *faster* than that; it can lower the bound, never raise it past the candidates that exist, and it never overrides the rule that an attempt is not retried once bytes are on the wire. **`0` refused at boot**, because it is silently clamped to `1` downstream — an operator who writes `0` meaning *do not retry* gets one attempt and no sign the number was ignored. |
| `ROUTING_OVERLOAD_RETRIES` | no | `2` | After the eligible walk ends, if an account answered `overloaded` (the provider's shared backend is busy), how many more times that account may be asked, each after a doubling wait. A full router gate can prevent the retry, and a previously held capacity verdict can be returned instead of `503 upstream_overloaded`. **`0` is legal**: answer at once. Never retried after bytes are on the wire. See [05-routing-and-failover.md](05-routing-and-failover.md) |
| `ROUTING_OVERLOAD_RETRY_BASE_MS` | no | `1000` | The first of those waits; doubles per retry. `0` refused at boot |
| `ROUTING_CONNECTION_RETRIES` | no | `1` | After the eligible walk ends on a dropped connection (reset or refused, before any byte reached the client), how many more times the last account is asked. With one account in scope a single dropped socket used to be the client's `503`. Every attempt failing with nothing to relay is `503 upstream_unavailable` (a lone deadline stays `504 upstream_timeout`) (an upstream fault, outcome `upstream_error`), never `no_healthy_account`. **`0` is legal**: answer at once. A timeout is not retried here: its deadline already waited. See [05-routing-and-failover.md](05-routing-and-failover.md) |
| `ROUTING_CONNECTION_RETRY_MS` | no | `250` | The wait before each of those asks. `0` refused at boot |
| `ROUTING_GATEWAY_RETRY_WITHIN_MS` | no | `3000` | A provider's own HTTP `502`, `503` or `504` that came back sooner than this counts as a dropped connection and is retried under the two settings above: the gateway lost its socket to the model server. A slower one waited out a deadline and is answered as it came. Never an answer the driver reads as overload, quota, auth or a request problem, or one that names its own wait. Keep it below the connect timeout of the gateways in use (5 s is common). **`0` is legal**: only connections dropped on the router itself are retried |
| `ROUTING_MODEL_THROTTLE_WAIT_MS` | no | `30000` | How long one request may wait, inside the request, for a `429` that held one model off its account (a model-scoped throttle) to lapse: the chain asks that account again once the hold it just took lapses, and a fresh selection refused on such a hold re-selects until it lapses. One budget per chain and one per request's re-selections. A hold past the budget is not waited for. Never retried after bytes are on the wire. **`0` is legal**: answer the `429` at once. See [05-routing-and-failover.md](05-routing-and-failover.md) |
| `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP` | no | `3` | Successes in a row on a throttled (account, model) that step its hold down one doubling. A `429` steps it up one, and the strikes are forgotten once `ROUTING_MAX_BACKOFF_MS` has passed since the last hold lapsed. **`0` refused at boot**: a hold stepped down on every success never paces anything. |
| `ROUTING_HUNG_MODEL_AFTER_MS` | no | `60000` | A client that hung up, or a gateway's own `504`, after this long with no response byte counts as the model not answering. Sooner says nothing and is never counted. The router's own deadlines always count. Keep it under the shortest timeout your clients use, or their hang-ups go unseen: 70, 120, 180 and 300 s were the ones in production. **`0` refused at boot**: every cancelled request would count. See [05](05-routing-and-failover.md#a-model-that-takes-requests-and-never-answers) |
| `ROUTING_HUNG_MODEL_HOLD_MS` | no | `120000` | How long a model that hung `ROUTING_FAILURE_THRESHOLD` times in a row is held off that account, before one request may probe it. Doubles per hung probe. **`0` refused at boot**: it would hold nothing. |
| `ROUTING_HUNG_MODEL_MAX_HOLD_MS` | no | `900000` | Ceiling on that doubling, and on nothing else: between two holds the probe itself may take as long as the upstream deadlines allow, and the others wait for it. A model that never comes back costs one request per hold. **`0` refused at boot**. |
| `ROUTING_FAILURE_THRESHOLD` | no | `3` | Consecutive 5xx or connection failures before an account's breaker trips, and hung attempts in a row before one model is held off its account. **`0` refused at boot**: a breaker that trips on the zeroth failure parks every account. |
| `ROUTING_BASE_BACKOFF_MS` | no | `1000` | First cooldown step; doubles per consecutive failure. **`0` refused at boot**: a cooldown of nothing lets a dead upstream be retried as fast as it can refuse. |
| `ROUTING_MAX_BACKOFF_MS` | no | `300000` | Ceiling on that doubling, so a long outage does not park an account for hours. **`0` refused at boot** — it clamps every step of the doubling to zero, which is the same hole. |
| `ROUTING_HALF_OPEN_HOLD_MS` | no | `30000` | How long the one request admitted onto a recovering account holds it. Everyone else gets `429` with this instant until the probe reports, so the backlog built up during a cooldown cannot stampede the account the moment it returns. Released on the probe's verdict, so this only governs a probe that never reports. |
| `RECOVERY_REQUEST_WAIT_MS` | no | `5000` | How long a request waits **inside the request** when the only thing between it and an account is the router's *own* recovery hold — a recovery awaiting its permit from the coordinator, or another request's half-open probe (`probe-in-flight`, reset `estimated`), including a session bound to such an account, and a chain whose only refusals were a missing permit (beside, at most, another account's `429`). The request re-selects every `RECOVERY_COORDINATOR_INTERVAL_MS` and lands on the account once its permit arrives — slower, but served, instead of a `429` the client would have retried a second later. A provider-reported spent window, `exhausted`, `needs_reauth`, or a hold that releases only after the budget is never waited for: those `429`/`402`/`403` answers are honest at once. On give-up the request fails exactly as it would have without the wait, with one `UsageRecord`. Never entered on a request whose first selection succeeded, so it adds nothing to a served request. `0` is legal and disables the wait. |
| `RECOVERY_PROBE_WAIT_MS` | no | `30000` | Total wait, from a request's first pause, past `RECOVERY_REQUEST_WAIT_MS` while the hold is a recovery probe **already on the wire** (the permit was issued and another request holds it): the request rides that probe's outcome instead of answering `429` behind it. A zai probe took 21 s on a customer deployment while every 5 s waiter gave up (plan 101, 12.5). `0`, or any value not above `RECOVERY_REQUEST_WAIT_MS`, rides nothing. The larger of the two is also the deadline of the router's own recovery probe (not a Claude subscription's). Asleep time in either wait is left out of `router_overhead_seconds`. |
| `RECOVERY_EXPIRY_SWEEP_INTERVAL_MS` | no | a tenth of `RECOVERY_MAXIMUM_OUTCOME_MS` | How often the expired-permit sweep reads Postgres; never faster than `RECOVERY_COORDINATOR_INTERVAL_MS`. |
| `RECOVERY_ENTRY_MAX_ATTEMPTS` | no | `5` | Coordinator ticks a queued recovery write may fail before it is dropped (with an error line). |
| `RECOVERY_COORDINATOR_INTERVAL_MS` | no | `250` | How often the off-path recovery coordinator runs, and how often a held request re-routes. See [05-routing-and-failover.md](05-routing-and-failover.md#half-open-bookkeeping-and-durable-recovery-admission). |
| `RECOVERY_COORDINATOR_BATCH_SIZE` | no | `100` | Recoveries one coordinator run handles. |
| `RECOVERY_DEMAND_CAPACITY` | no | `1000` | Accounts whose demand for a recovery permit is held in memory at once. |
| `RECOVERY_DEMAND_TTL_MS` | no | `60000` | How long that demand counts after the request that raised it. A recovery nobody asked for lately gets no permit. |
| `RECOVERY_OUTCOME_CAPACITY` | no | `1000` | Probe outcomes queued for the coordinator to write. |
| `RECOVERY_PREPARATION_LEASE_MS` | no | `10000` | How long a permit may be prepared before another run may take it. |
| `RECOVERY_MAXIMUM_OUTCOME_MS` | no | `600000` | How long an issued permit waits for its outcome. After it the result is recorded as uncertain and that generation is never issued again. |
| `RECOVERY_COOLDOWN_MS` | no | `30000` | How long an account cools after a probe that failed or never reported. |
| `RECOVERY_SHUTDOWN_DRAIN_MS` | no | `15000` | How long shutdown waits for queued recovery writes. |
| `RECOVERY_RETRY_AFTER_MS` | no | `1000` | The retry instant given to a request held behind a recovery that has no permit yet. |
| `RECOVERY_OPERATOR_CHECK_LEASE_MS` | no | `30000` | How long an operator's **Re-check now** holds its claim on an account. At least `17000`, which covers the CLI status check. |
| `ROUTING_QUOTA_STALE_AFTER_MS` | no | `600000` | How old a reading of a spent window **with no reset** must be before the account may be tried again. |
| `UPSTREAM_BUFFERED_BODY_MAX_BYTES` | no | `33554432` | Ceiling on an upstream body the router must read whole: a translated non-streamed answer, a forced Responses stream folded for a non-streaming client, a forced-tool answer held for coercion. Past it a translated relay fails with `translation_protocol_error` and a forced-tool stream is relayed as it came; unbounded, a misbehaving endpoint held memory until the attempt's total deadline (plan 101, 02.9). |
| `ROUTING_AUTH_FAILURE_COOLDOWN_MS` | no | `900000` | How long an API-key (or no-auth) account whose credential the provider refused sits out before one request re-tests it. Still reported as needing a human (`credential rejected upstream`), never as `disabled`; this only decides how often the router checks, so a misread plan limit or a key fixed at the provider comes back on its own. OAuth accounts are unaffected — they go to `needs_reauth`. Doubles per refused re-test, up to the next row — a refusal counts once, however many in-flight requests it comes back on. **`0` refused at boot.** |
| `ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS` | no | `14400000` | Ceiling on that doubling. A key refused again and again is re-tested less and less often, but never less often than this, so a key fixed at the provider without touching the router is still found within hours. "Re-check now" is the immediate path. A value below `ROUTING_AUTH_FAILURE_COOLDOWN_MS` is treated as it. **`0` refused at boot.** |
| `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` | no | `30` | The `Retry-After` answered when a wait would clear the condition but nothing names the instant. A pause, not a countdown. |
| `ROUTING_BOUND_ACCOUNT_COOLING_DOWN` | no | `fail` | What a request does when its session is bound to an account that is merely cooling down. `fail` answers `429` with a `Retry-After` and keeps the binding — the conversation stays resumable on the account that owns it, which is the correct default because an SDK session id means nothing anywhere else. `rebind` drops the binding instead and starts a fresh upstream session on another eligible account: the request is served now rather than after the reset, at the cost of the prior turns the bound account still holds. Only worth setting for clients that resend their full history every turn and would rather lose upstream-side resumability than wait; with a single-account pool it changes nothing — there is nowhere to rebind to. Any value other than `fail` or `rebind` is refused at boot. See [05-routing-and-failover.md](05-routing-and-failover.md). |
| `ROUTING_MAX_REPORTED_RESET_SECONDS` | no | `691200` (8 days) | Ceiling on a reset instant an upstream reports. Past it the reset is clamped and labelled `estimated`: the longest documented provider window is weekly. |
| `LEAST_USED_TOKEN_WINDOW_SECONDS` | no | `3600` | Width of the decaying window `least-used` ranks recent output tokens over. |
| `MODEL_REFUSAL_TTL_SECONDS` | no | `3600` | How long an account that refused a model stays out of that model's candidates. |
| `MODEL_REMOVAL_MEMORY_DAYS` | no | `30` | How long an id removed from an account's `supportedModels` is remembered, so a `model-unsupported` refusal for it names when it was removed and by whom. Explanation only; it never admits or excludes an account. |
| `UPSTREAM_TIMEOUT_MS` | no | `600000` | The whole deadline of a **non-streamed** HTTP attempt (its headers arrive only with the finished completion) and of an Agent-SDK attempt; also bounds an OAuth exchange. A streamed HTTP attempt runs on the three clocks below instead. **`0` refused at boot**: `AbortSignal.timeout(0)` fires before the socket does, aborting every upstream request. |
| `UPSTREAM_FIRST_BYTE_TIMEOUT_MS` | no | `300000` | A **streamed** HTTP attempt's wait for response headers. Nothing has reached the client, so expiry is a `timeout` the chain fails over on, counted against that model on that account. 5 min: wide enough for a cold prefill of the largest contexts sold today and a provider queueing a stream before its headers, and half the 10 min a hung upstream used to hold a request. An estimate — tighten it against the per-provider time-to-first-byte the usage rows record. **`0` refused at boot**; must be at most `UPSTREAM_STREAM_TIMEOUT_MS`. See [05](05-routing-and-failover.md#upstream-deadlines). |
| `UPSTREAM_IDLE_TIMEOUT_MS` | no | `55000` | The longest silence between a streamed attempt's body chunks, counted only while the router is waiting on the upstream (a client that stops reading is backpressure, not a stall). Expiry aborts the upstream and ends the client's stream with an error, recorded `upstream_timeout`, breaker struck — never a retry, bytes may be out. 55 s: under `SERVER_IDLE_TIMEOUT_SECONDS`' 60 s default, so a silent upstream is failed as an upstream timeout before the listener closes the socket and the attempt is misread as `client_cancelled`. Raise it with that one. **`0` refused at boot**; must be at most `UPSTREAM_STREAM_TIMEOUT_MS`. |
| `UPSTREAM_STREAM_TIMEOUT_MS` | no | `3600000` | The whole of a streamed HTTP attempt, headers to last byte. 1 h: the first-byte and idle clocks catch every hang, so this only bounds a stream that keeps trickling — and a 128k-token generation at a slow model's 40 tokens/s runs ~55 min. Was the shared 600 s, which cut healthy long generations mid-stream. The weekly usage report's settle caveat compares its real gap with this when it is the longer deadline (`USAGE_REPORT_SETTLE_MINUTES`). **`0` refused at boot.** |
| `UPSTREAM_STREAM_CAP_MIN_SECONDS` | no | `840` | A stream the upstream drops without completing, after at least this long, is read as the provider's own stream cap (Codex closes at ~900 s; 840 leaves a minute for clock skew) rather than as a fault of the account, and is reported as such. |
| `UPSTREAM_STREAM_WALL_HOLD_MS` | no | `5000` | How long a **streaming** client's status line may wait, **from the upstream's first body byte**, for the first event that decides wall or content. It does not bound silence before that byte: see the end of this row. A wall inside it (`event: error`, `response.failed`, a MiniMax `base_resp`) fails over to a sibling in the same call; the first content event ends the hold at once, so time to first token is unchanged. Expiry commits the stream with what the upstream sent so far. 5 s: walls arrive within milliseconds of the first byte, and a client's header timeout is the failure a longer hold buys. See [05](05-routing-and-failover.md#a-wall-inside-a-2xx). **`0` refused at boot.** Before the first byte: with zero bytes the status line waits past it so a silent account can fail over, on one budget per request (`UPSTREAM_IDLE_TIMEOUT_MS` minus this hold): the first silent account spends it, the next is committed at this hold and no further account is tried. That commit is not a head on the wire: `Bun.serve` sends the header block only with the first body byte, so the client of a second silent account waits for that account too, up to two idle clocks (about 110 s at the defaults). Waiting for response headers is `UPSTREAM_FIRST_BYTE_TIMEOUT_MS`, per attempt, and not part of it. The Agent-SDK and fast paths are not held |
| `UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES` | no | `2097152` | The preamble frames (`message_start`, `ping`, `response.created`, `response.in_progress`, `response.metadata`) the success peek may read past before the event that decides wall or content. They do not count toward `UPSTREAM_ERROR_MAX_BYTES`, which bounds that deciding event alone: Codex echoes the request's instructions and tools in two of them, and counted they committed every Codex overload as a `200` through 2.83.1. Past this bound the stream commits (`success peek committed`, `trigger: preamble-cap`). Held only until the first deciding event. `1..33554432`; `0` refused at boot. See [05-routing-and-failover.md](05-routing-and-failover.md#a-wall-inside-a-2xx) |
| `TRANSLATE_DEFAULT_MAX_TOKENS` | no | `4096` | The `max_tokens` an Anthropic account is given when the client spoke a dialect that makes it optional and sent none. Anthropic requires the field; the default is generous on purpose, because a low value truncates answers nobody asked to truncate. **`0` refused at boot**: Anthropic requires `max_tokens >= 1`, so zero turns every translated request that omitted it into a `400` that looks like a client bug. |
| `MAX_TRANSLATION_PENDING_BYTES` | no | `1048576` | Whole 1024..33554432. Bounds each cross-dialect deferred fragment queue and final-snapshot identity tracker. Ordinary live deltas remain incremental. Overflow emits an honest translation error and does not strike the account or retry after bytes; separate from protocol observation and request-body limits. |
| `MAX_TRANSLATION_SSE_FRAME_BYTES` | no | `16777216` | Largest single upstream SSE frame a translated stream buffers; a larger one fails the relay with a typed translation error instead of growing memory. |
| `TRANSLATION_DROP_LOG_WINDOW_SECONDS` | no | `3600` | `translation dropped fields` is warned once per key and field per window, not on every request. |
| `TRANSLATION_REUSE_MAX_BYTES` | no | `67108864` | What the last translated turns may hold in memory, all conversations together, so the next turn translates its new messages only ([06-protocol-translation.md](06-protocol-translation.md#the-next-turn-of-a-conversation)). The oldest leave first. `0` keeps none. |
| `TRANSLATION_REUSE_IDLE_SECONDS` | no | `600` | A conversation silent this long is dropped from it. |
| `OPENAI_CHAT_THINKING_DEFAULT_MODELS` | no | *(empty)* | Comma-separated upstream (post-alias) model ids or trailing-`*` prefix globs that reason by default on openai-chat egress. A forced `tool_choice` translated to a matched model is sent the vendor dial `enable_thinking: false` (only on openai-chat egress, only beside a forced tool; a vendor dial, never a model change). Empty/unset matches nothing, so this is dormant until set — zero behavior change for a deployment that leaves it unset. Suggested: `qwen3.8-max,qwen3.8-flash`. See `docs/idea/06-protocol-translation.md` and `docs/research/thinking-and-tool-choice.md`. |
| `OPENROUTER_PRICE_SORT_ACCOUNTS` | no | *(empty)* | Comma-separated OpenRouter account ids given a price-sort `provider` preference when they have none stored. The client's own `provider` field still wins field by field. |
| `USAGE_FLUSH_INTERVAL_MS` | no | `1000` | Drain cadence. Raising it widens the window in which a crash loses unwritten usage rows; it never affects request latency. **`0` refused at boot**: `setInterval(…, 0)` is a busy loop flushing an empty queue. |
| `USAGE_LOG_REPORT_INTERVAL_MS` | no | `60000` | How often a sustained usage-write failure or queue overflow may log one line. The line carries the count since the last. |
| `QUOTA_WRITE_INTERVAL_MS` | no | `5000` | How often quota readings observed on responses are persisted to `quota_windows`. Not a poll — a reading only exists once a response reported one. Raising it widens the window in which a crash loses the freshest reading, and how stale the gauges are on a replica that did not serve the request. Never affects request latency: the write is coalesced per account and never awaited by one. |
| `MAX_REQUEST_BODY_BYTES` | no | `33554432` (32 MiB) | The largest data-plane request body the router will read. Over it: `413` `request_too_large`, refused before any account is dialed. A declared `Content-Length` over the ceiling is turned away without reading a byte, so a hostile body never gets the ceiling's worth of buffering; a body that lies about its length is still caught as it streams. Raise it for agents that paste whole repositories into a prompt, lower it to bound what one in-flight request can cost in memory. |
| `MAX_REQUEST_JSON_DEPTH` | no | `256` | Data-plane JSON nesting depth, including the root. Integer 2–4096. Excess depth, malformed JSON, or duplicate decoded top-level `model` fields return `400` before upstream dispatch. The scanner validates structure through EOF, decodes bounded routing tokens, and preserves opaque payload bytes. |
| `ADMIN_JSON_MAX_BYTES` | no | `1048576` (1 MiB) | Positive safe-integer byte ceiling for guarded admin JSON requests. Authentication runs before buffering. Actual streamed bytes enforce the limit; oversized bodies return `413` before mutation. |
| `ADMIN_LOGIN_JSON_MAX_BYTES` | no | `8192` (8 KiB) | Positive safe-integer byte ceiling for an anonymous body: local-login JSON and `POST /v1/connect/*`. Oversized bodies return `413` before credential verification; malformed JSON remains `400`. |
| `ACCOUNT_STATUS_WRITE_INTERVAL_MS` | no | `1000` | Off-path coalesced persistence cadence for account breaker cooldown clocks and standing blocks (`exhausted`, `needs_reauth`). The observing process restricts immediately; other processes hydrate committed evidence through the routing catalog. Together with `CATALOG_REFRESH_SECONDS`, jitter and measured I/O, this sets the conditional propagation budget below. Failed writes retain pending restrictions and retry with visible logs. A crash before flush can lose new evidence. |

Each route enforces its own body ceiling as it reads: a declared length over it is refused unread, a
chunked body as it passes. Raising the data-plane limit does not raise an admin limit. The listener
has no ceiling of its own (`config/listen.ts`): Bun's would answer first, with an empty `413` that has
no request id and no usage row. A body that no route reads is not buffered.

The request path never queries Postgres to check a warm key or choose an account. The one read left is a
conversation's saved account, when the Agent SDK serves Claude plans and the binding is not in memory. So the `CATALOG_*`, `KEY_CACHE_*`, `SESSION_CACHE_*`
and `USAGE_*` settings decide how quickly it learns about a change and how much memory it spends not
having to. Defaults mirror the layer constants they override, so an unset variable and a variable
set to its default behave identically.

Generate an encryption key with `openssl rand -base64 32`. Losing it loses every stored credential —
there is no recovery path. See [07-security.md](07-security.md).

## Cleanups & retention

Most windows are enforced by one janitor sweep (`janitor_sweep`), the rest by a task of their own on
its own interval. Every window is env-tunable.

| What | Default retention | Env var | Why |
|---|---|---|---|
| Idle sessions (sticky map + fingerprints) | 24 h since last use | `RETENTION_SESSIONS_HOURS` | Unbounded growth otherwise; Claude-Code-style long-lived sessions must expire. |
| In-memory LRU caches (session, fingerprint, health) | bounded size, coordinated eviction | — | A fingerprint entry must die with its session. |
| Usage records | 90 days; the day totals stay | `RETENTION_USAGE_DAYS` | Keeps the dashboard fast and the DB small. A row lives until its whole UTC day is past the window. |
| Daily usage totals | 730 days | `RETENTION_USAGE_DAILY_DAYS` | History outlives raw rows. Must never be shorter than the raw window; boot refuses it. |
| Weekly usage reports (`usage_reports`: one row per UTC week, payload without account labels) | 730 days by `period_start`, never below 14 | `RETENTION_USAGE_REPORTS_DAYS` | The janitor compares the `period_start` instant strictly against `now - window`, never a date rounded either way. The floor of 14 days has no slack: the target week's row is almost exactly that old just before Monday 00:00 UTC, so the report task would regenerate a swept one. |
| Audit events | 365 days | `RETENTION_AUDIT_DAYS` | Compliance-ish; never contains secrets. |
| Scheduled task runs | 30 days, finished runs only | `RETENTION_TASK_RUNS_DAYS` | A few thousand rows a day across all tasks. An **unfinished** run is never swept: it is the only evidence a task wedged or a process died mid-sweep. |
| Expired/consumed OAuth state & PKCE verifiers | 10 min | `RETENTION_OAUTH_STATE_MINUTES` | One-shot values. |
| Revoked / expired API keys | 30 days after revocation, then purged | `RETENTION_REVOKED_KEYS_DAYS` | Keeps historical usage joinable for a while. The purge writes a tombstone in the same statement (below). |
| API key tombstones (`api_key_tombstones`: id, name, prefix, owner, owner kind, tool, purge time; **no value or ciphertext**) | 730 days + 1 day after the key was purged or deleted | `RETENTION_USAGE_DAILY_DAYS` | A purged key's usage rows keep its id for as long as the day totals do, so the tombstone keeps its name and attribution for the same time (plus one day, since totals age by whole UTC day). Written by the janitor purge and by the operator delete; read only by the usage label loader, never by verification, reveal or the key list. |
| Account breaker evidence | routing restriction expires with its stored deadline | No janitor retention sweep | Durable cooldown deadline, reason/reset provenance, the half-open **probe hold** (`probe_held_until`, cleared when its probe releases or the hold lapses) and backoff evidence hydrate at boot and catalog refresh. Local model holds and accounting remain process-local; deadline expiry alone does not clear a parked account. |
| Vend leases (`lease_sweep`) | 30 days after a lease was issued, once it has ended | `VEND_LEASE_RETENTION_DAYS` | Also how far back a router key may pin a lease to a spent key it held. A lease past its TTL is returned by the same task. |
| Pools with no member | 7 days memberless, then deleted | `RETENTION_EMPTY_POOL_DAYS` | A memberless Pool serves nothing and answers every key scoped to it with the empty-candidate refusal. A key whose only Pools are all deleted is revoked in the same transaction. |
| Orphaned `CLAUDE_CONFIG_DIR`s on the volume | 24 h unclaimed | `RETENTION_ORPHAN_CONFIG_DIR_HOURS` | **Not a disk-space sweep.** Each holds a subscription's OAuth credentials in cleartext; one whose account no longer exists is a credential nothing will ever rotate or revoke. Only names that are account ids are candidates, and only past the grace — the directory is created *before* its row, so a young one may be a login still being made. |
| Agent-SDK session transcripts on the volume | 24 h since the transcript's last turn | `RETENTION_SDK_TRANSCRIPT_HOURS` | The `claude` CLI writes `projects/<cwd>/<session>.jsonl` (+ `<session>/`) per SDK session under each Account's `CLAUDE_CONFIG_DIR` and never removes them — production measured 250 MB per account, all of it older than any row that could resume it. Only those two artifact shapes are ever candidates; credentials, settings, and the CLI's own state in the same directory are never looked at, symlinks are never followed, and a resume onto a swept transcript is replayed in place rather than failed. Cadence: `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES`. |

`USAGE_ROLLUP_INTERVAL_MINUTES` and `USAGE_BACKFILL_FULL_SCAN_HOURS` no longer exist: usage is counted
when it is written ([Usage is counted once](08-observability.md#usage-is-counted-once)). One that is
still set is ignored, whatever its value, and never stops a boot.

Janitor rules:

| Rule | Meaning |
|---|---|
| **Idempotent** | A sweep that runs twice deletes nothing extra. Safe to re-run, safe to crash mid-sweep. |
| **Jittered interval** | Sweeps never land on a round number, so they do not pile onto request spikes or onto each other after a restart. |
| **Bounded batch deletes** | Fixed-size batches in a loop, never one giant transaction — a 90-day purge in one statement bloats the WAL, holds row locks, and gives autovacuum nothing to reclaim until it commits. The data plane must not feel a sweep. |
| **One-line summary log per sweep** | What was deleted, per category, with counts and duration. One line, structured. |
| **Windows are configuration** | Every retention number above is an env var, not a constant in code. |

### The scheduler is in-process

**No Redis, no separate worker container, no system cron entry.** The janitor and every other
periodic task are jittered interval timers inside the router process itself, coordinated through the
Postgres you already have. There is nothing extra to deploy, monitor, or back up — deliberately, and
the reasoning (including why not BullMQ/Dragonfly) is in
[01-architecture.md](01-architecture.md#background-work-and-scheduling).

Two operational consequences:

| | |
|---|---|
| **One replica, not a horizontal fleet** | Task-level Postgres advisory locks exclude duplicate sweeps; account work has a separate fenced TTL lease, and refreshes use their own advisory locks. Durable breaker clocks, half-open probe holds and recovery generations cover their own admission. [Shared key admission](#shared-key-admission) is opt-in for planned overlap: warm caches, key/session bindings, password concurrency and some pending login/device-flow state are still local. Continue with one steady-state router. Cross-node account storage additionally requires the exclusive attachment contract above. |
| **Every run is recorded** | Task, start, finish, outcome, and items processed land in a `ScheduledTaskRun` row, surfaced in the admin UI. That record is how you tell a task that is idle from one that is wedged — see Troubleshooting. |

### Breaker propagation is conditional, not immediate

The observing replica holds a restriction immediately in memory. Its account breaker observation,
**and a half-open probe hold taken by one of its requests**, coalesce off-path on
`ACCOUNT_STATUS_WRITE_INTERVAL_MS`; other replicas install persisted evidence at boot or
routing-catalog refresh. Local in-flight/token accounting, model holds and quota bookkeeping are
not fleet state. The existing Postgres recovery generation and single-use permit, consumed at final
upstream start, remain admission authority. Automatic begin/issue cannot bypass a persisted
unexpired cooldown. Stored `disabled`, `exhausted` and `needs_reauth` outrank clock recovery;
restart, refresh and stale success do not clear them. Existing authorized recovery transitions and
captured lifecycle/credential/verdict fences protect newer restrictions.

With healthy persistence and catalog refresh, the observation-to-installation budget is the bound a probe hold and a cooldown both travel:

```text
1.2 × ACCOUNT_STATUS_WRITE_INTERVAL_MS
+ 1.2 × CATALOG_REFRESH_SECONDS × 1000
+ measured persistence duration
+ measured catalog read/install duration
+ overlapping refresh delay
```

The 1.2 factors allow maximum positive 20% jitter on both snapshot timers. Include time spent
waiting for an already-running refresh before the next read. This is bounded eventual propagation
under those health and timing assumptions, not an unconditional wall-clock SLA or immediate
consistency. Before installation another warm replica can select from older evidence. Persistence
failure retains pending restrictions and retries with visible logs; refresh failure keeps the last
installed restrictive state. Outages, stalled timers and unbounded I/O remove the healthy-service
bound. Shutdown attempts a bounded background drain; a crash before flush or an unacknowledged
drain can still lose the newest observation. These restrictions are why a second replica is not
licensed by this change. No live two-replica deployment validation is claimed here.

Repository tests and deployment validation are separate gates. Manual flush/refresh checks establish
persisted transfer and merge behavior, not timer-driven propagation; scheduled-path tests must cover
the healthy-service budget. Durable admission checks must count actual stub-upstream starts across
independent runtimes, not just permit issuance results. A passing repository gate would still leave
the live two-replica proof outstanding. The prior failed gate is not evidence of a pass or of an
infrastructure root cause. CLI ownership, sessions, login and refresh constraints remain separate
work; durable breaker clocks and permits do not remove the single-replica deployment requirement.

## Reverse proxy

Run HTTPS in front. The session cookie is `Secure` unless `SESSION_COOKIE_INSECURE=true`, so the admin UI will not work over plain HTTP
from anything but `localhost`. Every example below disables response buffering explicitly — the
router streams SSE bytes as they arrive (non-negotiable: never buffer a stream), and a proxy that
buffers by default turns a live completion into a multi-second stall before the first token
appears, or a hard cutoff on a long-running one.

```caddyfile
# Caddyfile — TLS is automatic. Caddy does not buffer reverse-proxied responses by
# default, so no extra streaming directive is needed, but keep the timeouts open —
# a streamed completion can legitimately run for the full UPSTREAM_STREAM_TIMEOUT_MS (1 h).
router.example.com {
    reverse_proxy localhost:8080 {
        flush_interval -1   # stream bytes immediately, never batch
    }
}
```

```nginx
server {
    listen 443 ssl http2;
    server_name router.example.com;

    ssl_certificate     /etc/letsencrypt/live/router.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/router.example.com/privkey.pem;

    location / {
        proxy_pass         http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header   Host $host;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;

        # Streaming responses (SSE) must not be buffered or timed out mid-stream.
        proxy_buffering    off;
        proxy_read_timeout 3600s;
    }
}
```

```yaml
# Traefik — dynamic (file provider) config. Static/router.yml wires the entrypoint
# and cert resolver; this is the piece specific to this router.
http:
  routers:
    multi-ai-router:
      rule: "Host(`router.example.com`)"
      service: multi-ai-router
      tls:
        certResolver: letsencrypt
  services:
    multi-ai-router:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:8080"
        # Traefik does not buffer proxied responses and has no buffering flag to
        # disable — SSE streams through unmodified by default. The only knob that
        # matters is the transport's response timeout, which defaults to no limit.
```

If you run Traefik via Docker labels instead of the file provider, the equivalent is
`traefik.http.routers.multi-ai-router.rule=Host(\`router.example.com\`)` plus a
`tls.certresolver` label — no buffering label exists to set because there is nothing to disable.

Set `TRUST_PROXY=true` once a proxy is in front. `PUBLIC_URL=https://router.example.com` is
optional; no shipped subscription login uses it — ChatGPT/Codex connects by device code either way.

**`SESSION_COOKIE_INSECURE` and a reverse proxy don't mix.** The escape hatch exists for a
plain-HTTP install with no proxy in front at all (`http://192.168.1.50:8080` on a LAN) — once any
of the proxies above is terminating TLS, the browser reaches the router over `https://` and the
admin cookie's normal `Secure` + `__Host-` attributes work as designed, so leave
`SESSION_COOKIE_INSECURE` unset (`false`). Setting it **and** running behind a TLS-terminating
proxy gets you the worst of both: no confidentiality benefit (the browser already speaks HTTPS)
and a weaker cookie than you need. It is acceptable only on the bare, proxy-less LAN case above,
and only until HTTPS is put in front — see the env reference above and
[04-api-keys-and-access.md](04-api-keys-and-access.md#session-cookie).

**The admin plane may be internet-facing when OIDC-protected.** `/api/admin/**` and the SPA share the same origin and are designed to sit behind HTTPS with the generic OIDC flow in [13-admin-oidc.md](13-admin-oidc.md). A private network, VPN, or IP allowlist remains useful defense in depth, but it is not required for correctness. Never expose the container port directly; terminate TLS at a controlled reverse proxy, keep the client secret and break-glass token in a secret store, keep the list of allowed emails short (and preferably pin `sub`), and enforce MFA at the IdP. The data plane remains separately authenticated by router keys.

## Persistence & backup

**Two durable things, with different threat models.** The container itself is disposable.

| Volume | Holds | Protected by |
|---|---|---|
| `postgres-data-19` → `/var/lib/postgresql` | Accounts, encrypted credentials, pools, keys, usage, audit | `ENCRYPTION_KEY` — credentials and key values are AES-256-GCM ciphertext inside the rows |
| `claude-config` → `/data/claude` | One `CLAUDE_CONFIG_DIR` per Claude subscription Account, written and refreshed by the `claude` CLI | **Nothing.** These are live credentials in cleartext, owned by the CLI, not by us |

### Database

```bash
# Consistent logical snapshot without stopping anything.
docker compose exec -T postgres pg_dump -U router -d router --format=custom \
  > router-$(date +%F).dump

# Restore into an empty database.
docker compose exec -T postgres pg_restore -U router -d router --clean --if-exists \
  < router-2026-01-01.dump
```

`pg_dump` is the backup; the `postgres-data-19` volume is the live copy, not a backup — snapshotting it
while Postgres is running produces a torn, possibly unrestorable directory. If you snapshot the
volume anyway (host-level backups often do), stop the service first, or use it only as a supplement
to a dump.

> **The dump is useless without `ENCRYPTION_KEY`.** Every upstream credential and every router key
> inside it is AES-256-GCM ciphertext. Back up **both**, and back them up **separately** — a backup
> that contains the dump and the key side by side is a single-file compromise of your entire account
> pool.

**RPO: however old your last dump is.** There is no continuous replication or WAL shipping in the
shipped stack — a `pg_dump` is a point-in-time snapshot, not a stream, so your recovery point
objective equals your backup interval. Run the automated job below on a schedule that matches how
much re-work (re-minted keys, re-added accounts, lost usage history) you can tolerate losing; hourly
for a busy router, daily is often fine for a small one. `claude-config`
has no backup story at all by default (see below) — its RPO is "whatever state the volume is in right
now," which is why reconnect-over-restore is the documented recommendation for it.

**Restore drill — practice this before you need it, on a throwaway stack:**

```bash
# 1. Stand up a scratch compose project so the drill never touches the real volume.
docker compose -p router-restore-drill up -d postgres

# 2. Restore the dump into it.
docker compose -p router-restore-drill exec -T postgres \
  pg_restore -U router -d router --clean --if-exists < router-2026-01-01.dump

# 3. Point a throwaway router container at the restored database and boot it —
#    migrations run automatically; a restore from an older schema version
#    proves the forward-only migrations still apply cleanly.
#
#    `run`, not `up`: `run` publishes none of the service's ports, so the drill
#    cannot collide with the real stack's 127.0.0.1:8080 on a host that is
#    already serving. `up -d router` here fails with a port conflict instead of
#    telling you anything about your backup.
docker compose -p router-restore-drill run --rm --no-deps -d router

# 4. Verify, then tear the whole drill down.
docker compose -p router-restore-drill exec -T postgres \
  psql -U router -d router -c "select count(*) from accounts;"
docker compose -p router-restore-drill down -v
```

A dump that only gets opened during a real incident is an unverified backup. Run this drill on a
schedule (monthly is reasonable) and after every schema-changing upgrade, not just once at setup.

**Automated backup**, cron on the Docker host (outside the compose project, since the janitor
inside the router does not back up its own database — see [Cleanups & retention](#cleanups--retention)
above for what it *does* sweep):

```bash
# /etc/cron.d/router-backup — daily at 02:00, keep 14 days, host-side crontab
0 2 * * * root cd /opt/router && docker compose exec -T postgres \
  pg_dump -U router -d router --format=custom > /backups/router-$(date +\%F).dump \
  && find /backups -name 'router-*.dump' -mtime +14 -delete
```

Ship `/backups` off the host (object storage, another machine) — a backup that lives on the same disk
as the volume it protects survives everything except the one failure mode backups exist for.

### Claude config directories

The `claude-config` volume is **secret material and is not covered by `ENCRYPTION_KEY`**. It holds
usable Claude subscription credentials in the form the CLI writes them. Treat it the way you treat
the encryption key itself:

| Rule | Why |
|---|---|
| Mode `0700`, owned by the container's runtime uid | Anything readable by another user on the host is a subscription takeover. The image creates the root at `0700`; keep it that way. |
| Back it up **encrypted**, and separately from the database dump | An unencrypted copy is a usable credential set with no second factor. |
| Never bake it into an image, a build context, or a repo | `.dockerignore` excludes local config trees for exactly this reason. |
| Every subscription in it expires ~30 days after its login, however much it is used | The refresh token does not slide with use (verified in production on accounts serving traffic daily). When it expires the CLI blanks the tokens in `.credentials.json` — the file remains, the account is dead. The router notices within 6 h (the free `claude auth status` sweep) and on the next request (classified `auth`), marks the account `needs_reauth`, and an operator reconnects it from `/accounts`. Plan on a monthly reconnect per subscription; nothing automates a login. |
| It fills with transcripts | One `.jsonl` (+ a directory) per SDK session, never removed by the CLI. The `sdk_transcript_sweep` task removes them after `RETENTION_SDK_TRANSCRIPT_HOURS`; see "Cleanups & retention". |
| Losing it is recoverable, unlike `ENCRYPTION_KEY` | Reconnect each Claude account from `/accounts` and the CLI writes a fresh directory. Annoying, not fatal — restore-vs-reconnect is a judgment call, and reconnecting is often the safer one. |

## Shutdown & draining

`SIGTERM` (and `SIGINT`) start one ordered shutdown. It is the same order as boot, reversed:

| Step | What it does | Bounded by |
|---|---|---|
| 1. Stop being ready | `GET /readyz` starts answering `503 shutting_down` — with `checks: null`, because nothing was probed. Traffic is still served; only the answer to "should you send me more" changed. | immediate |
| 2. Let the balancer notice | Keep serving while whatever routes to this replica reads that `503` and stops. Skipped entirely at the default of `0`. | `SHUTDOWN_READY_GRACE_MS` |
| 3. Stop accepting | The pool event streams end and the listener closes: new connections are refused, idle ones are closed. Every request already accepted is served, one still uploading its body included. | immediate |
| 4. Drain | In-flight responses — including a completion that is still streaming — get time to finish, while the config-dir accounts go to the next process ([above](#a-release-under-local-same-node-shared-rwo-volume)). Only then does data-plane admission close, so nothing accepted is refused (`services/shutdown/phases.ts`). | `SHUTDOWN_DRAIN_MS` |
| 5. Finish the hand-over | Traffic can end long before a background turn does, and what follows ends every CLI still running. So the config-dir accounts get this long to be given up in peace (`claude accounts still in use after the drain` when it was not enough). | `BACKGROUND_SHUTDOWN_DRAIN_MS` |
| 6. Stop producers and flush | Stop timers/pending logins, drain scheduler/recovery/refresher concurrently (recovery first writes queued verdicts and settles this boot's remaining issued permits `uncertain`, within `RECOVERY_SHUTDOWN_DRAIN_MS`; the refresher sends no new token request, and one already sent is answered and saved), end the CLIs an unfinished step 5 left and release their accounts, close the auxiliary lock pools, then drain usage/quota/status concurrently while the main pool remains available. A failure in one shutdown component is reported and does not skip later phases. | The longer of `BACKGROUND_SHUTDOWN_DRAIN_MS` and `RECOVERY_SHUTDOWN_DRAIN_MS` for producers, `BACKGROUND_SHUTDOWN_DRAIN_MS` for the CLIs, `DB_POOL_CLOSE_TIMEOUT_SECONDS` for the lock pools, then `BACKGROUND_SHUTDOWN_DRAIN_MS` for writers |
| 7. Close | The Postgres pool closes. Exit is `0` when cleanup phases succeed, `1` when any reports failure. Later cleanup still runs after a listener or runtime phase fails. A query still running is destroyed at the deadline rather than holding the exit open until the kill lands. | `DB_POOL_CLOSE_TIMEOUT_SECONDS` |

`/healthz` is unaffected and stays `200` throughout. Liveness is not readiness: the process is up
and finishing what it has, and restarting it now would truncate exactly what the drain is protecting.

A second signal ends the wait: the router exits with `1` and cuts what is open, rather than run the flush
twice against a closing pool. It still lets a Claude login that is being renewed be saved, at most 35 s; a
third signal waits for nothing.

**Step 2 is what makes step 1 worth doing, and it is off by default.** Once the listener closes, bun
refuses new connections *and* closes the idle keep-alive connections it already had — so the honest
`503` has nobody left to ask for it, and a request written in that instant is lost. The window is
when the balancer reads the `503` and when pooled clients read `Connection: close`. The bundled
compose deployment has no readiness gate, so `0` is right there and the step is skipped. On
Kubernetes a pod leaves the endpoints when it starts terminating, not when a probe fails, so the
window only has to outlast that news: `5000`. Raise `terminationGracePeriodSeconds` to cover it *plus*
the drain. A long window has a price during a release: [a request for a config-dir
account](#how-long-a-request-waits-for-a-config-dir-account) waits through it twice.

**Step 4 is the one with the deadline that matters, and that is the whole point.** `Bun.serve().stop()` waits for
the last byte of the last response and never gives up, so a shutdown that simply awaited it would
hang for as long as the longest generation in flight — until the orchestrator's `SIGKILL` landed,
which truncates every stream *and* discards everything step 6 was still holding. The drain caps that
wait instead: inside the deadline every response finishes and the flush records what they earned;
past it the wait ends anyway, the flush still runs, and the responses still open are truncated by the
exit — counted and logged (`drain deadline expired — closing responses still in flight`, with
`pending`, `abandoned` and `waitedMs`) rather than lost silently.

Step 7 is bounded for the same reason and one step later: the pool close runs *after* the flush, so
a connection wedged in a long query would hold the exit open past everything the flush just wrote —
with nothing left to gain. `DB_POOL_CLOSE_TIMEOUT_SECONDS` (default `5`) caps it; past that the pool
is destroyed and whatever was still running is rejected.

So **the container's stop grace must exceed the whole budget**, or the kill arrives mid-shutdown and
you are back to losing the flush. These run one after the other:

| Part of the budget | Setting | Default |
|---|---|---|
| The window in which the balancer notices | `SHUTDOWN_READY_GRACE_MS` | 0 s |
| Open responses | `SHUTDOWN_DRAIN_MS` | 15 s |
| The hand-over of the config-dir accounts | `BACKGROUND_SHUTDOWN_DRAIN_MS` | 15 s |
| Producers, together: scheduler, pending logins, credential refresher, recovery | the longer of `BACKGROUND_SHUTDOWN_DRAIN_MS` and `RECOVERY_SHUTDOWN_DRAIN_MS` | 15 s |
| The CLIs an unfinished hand-over left; nothing when it finished | `BACKGROUND_SHUTDOWN_DRAIN_MS` | 15 s |
| The auxiliary lock pools, together | `DB_POOL_CLOSE_TIMEOUT_SECONDS` | 5 s |
| Writers, together: usage, quota, status, breaker | `BACKGROUND_SHUTDOWN_DRAIN_MS` | 15 s |
| The main pool | `DB_POOL_CLOSE_TIMEOUT_SECONDS` | 5 s |

The defaults add up to **85 seconds**, and the bundled Compose grace is **90 seconds**. A ready grace
of 5 s and a drain of 150 s make it **225 seconds**, so allow 230. A test holds this page and the
Compose file to the sum (`test/integration/image-pins.test.ts`).

**A token refresh is not cut at shutdown.** ChatGPT and other router-held logins take a refresh token
once: a request ended on the wire can have spent it while the answer that replaces it is thrown away,
and the account then needs a person. So from the first moment of step 6 no refresh is started, and one
already sent gets the producers' budget to be answered and saved. Its own HTTP timeout
(`UPSTREAM_TIMEOUT_MS`) is minutes and would hold every release for a dead issuer, so past the budget
it is given up with `credential refresh drain timed out; grant persistence is uncertain`.

| Runtime | Setting | Default | Ours |
|---|---|---|---|
| Docker / Compose | `stop_grace_period` | 10s — **shorter than the drain** | `90s`, set in the bundled `docker-compose.yml` |
| Kubernetes | `terminationGracePeriodSeconds` | 30s | set above the complete configured budget; use at least 95s with the default drains and a 5s readiness window |

**Size the drain against the calls you actually serve, not the default.** `SHUTDOWN_DRAIN_MS` is the
longest a call in flight survives a roll; anything longer is cut. Measure your clients' call length
(p99 and max through the router) and set the drain at or above the p99 — a fleet of agents running
long tool loops sees p99s of 90 s and more, which a 20 s drain cuts on every roll — then raise the
orchestrator grace to the complete budget above. Under a rolling update a long drain costs nothing
but one idle process: the new one serves meanwhile, so size it by the longest stream you want to
keep, not by the p99. Warm caches, default rate limits and model holds are per process;
[shared key admission](#shared-key-admission) keeps one budget during planned overlap, and config-dir
accounts belong to one process at a time.

**A crash is a shutdown too.** An uncaught exception logs one redacted line, reaches GlitchTip, runs
the same ordered shutdown and exits `1`; an unhandled promise rejection logs and is captured, and
the process keeps serving (`services/shutdown/crash-handlers.ts`). A failed migration is captured
and flushed (bounded by `SENTRY_EXIT_FLUSH_MS`) before the boot exits `1`.

### PID 1 and the `claude` subprocess

The image's `ENTRYPOINT` runs the router under [tini](https://github.com/krallin/tini), not directly.
That is not ceremony. Every request on the Agent-SDK path spawns a `claude` subprocess
([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md)), and anything *that* process spawns is
re-parented to PID 1 the moment it outlives its parent. PID 1 is the only process the kernel will
hand an orphan to, and a PID 1 that never calls `wait()` accumulates one zombie entry per orphan —
a slow leak of the process table on the longest-running process in the deployment, under a workload
whose defining trait is a subprocess per request. `bun` is not an init and cannot fix this from
inside; reaping is a property of PID 1. tini reaps, forwards `SIGTERM` unchanged so the drain above
still runs, and exits with the router's own status. It runs with `-s`, so the reaping survives
something putting a second init above it (`docker run --init`, compose's `init: true` — neither is
needed, and neither breaks it).

## Upgrades

For a Kubernetes Deployment, use `strategy: RollingUpdate` with `maxSurge: 1` and
`maxUnavailable: 0` on the same node and the same RWO local-path volume: [a
release](#a-release-under-local-same-node-shared-rwo-volume) then has no gap. `Recreate` or
`maxUnavailable > 0` would remove the only ready endpoint. The change itself takes one release with
the strategy you have: a process from before it cannot give the volume to its successor in time, and
as a successor it would never become ready.

| Step | Command |
|---|---|
| Pull a new tag | `docker compose pull` |
| Restart | `docker compose up -d` |
| Migrations | Run automatically at boot, before the listener opens. Idempotent. A failed migration exits non-zero and does not serve traffic. |
| Roll back | Pin the previous tag and `docker compose up -d`. On Kubernetes, past the first version that overlaps: [its own procedure](#rolling-back-to-a-version-that-cannot-overlap). Take a `pg_dump` first — a rolled-back binary may not understand a migrated schema, and migrations are forward-only. |
| Postgres major version | Pinned to `postgres:19.0` and an immutable multi-architecture digest — the same tag and digest CI's test job runs, held together by `image-pins.test.ts`, on the `postgres-data-19` volume mounted at `/var/lib/postgresql` — the parent directory, because PostgreSQL 19 keeps its data under `19/docker` inside it. Updating the router image does not touch this pin. |
| Postgres major upgrade | **Not a `docker compose pull`.** PostgreSQL cannot start a new major on an older data directory. Deploying the new stack without restoring the data starts a healthy Postgres on an **empty database**, leaving the old data in `postgres-data-18`. Run `docker compose down` (without `-v`) on the legacy stack, then run `bin/pg-upgrade-18-to-19` from the new release. The helper checks the target before stopping any running router and uses a network-isolated `postgres:18` container to dump the legacy data. Keep other writers off the target during the restore. Use the same `ENCRYPTION_KEY` the rows were written under. Delete the legacy volume by hand only after verifying the deployment. From router 2.42.0 or older the data is in `postgres-data` (PostgreSQL 16): run `bin/pg-upgrade-16-to-18` instead, which restores straight into `postgres-data-19`. A fresh deployment has no legacy volume and needs no migration. |

## Image tags

Multi-arch (`linux/amd64`, `linux/arm64`), published to `ghcr.io/developerz-ai/multi-ai-router`.

| Trigger | Tags | Use it for |
|---|---|---|
| `v*` tag | `1.2.3`, `1.2`, and `latest` only for the highest stable version (pre-releases like `v1.3.0-rc.1`, and a patch on an older line, skip `latest`) | Everything. Pin at least the minor — there is no bare-major (`1`) tag; `release.yml`'s `merge` job only emits `{version}`, `{major}.{minor}`, and `latest`. |

**A tagged release is the only thing that publishes an image.** Pushing to `main` runs the quality
gate — lint, typecheck, test, build, `ui-geometry` (headless Chromium against the built SPA),
`image` (the release Dockerfile built for amd64 and never pushed, so its build-time assertions run
on every PR) and `advisory` (live OSV.dev dependency assessment; it colours `main` and gates a
release, not a merge) — and stops there. The `bench` job reports measured per-request overhead against the
committed baseline instead of blocking. A push to `main` deliberately publishes nothing.

The typecheck runs the production TypeScript solution build, then non-composite no-emit projects
for everything that build leaves out: `apps/api/tsconfig.tests.json` (`test/`, `smoke/`, `bench/`,
`advisory/`), `packages/core/tsconfig.tests.json`, `packages/db/tsconfig.tests.json` (tests and
`drizzle.config.ts`), `apps/web/tsconfig.tests.json` (component tests with the DOM lib, and
`vite.config.ts`) and the root `tsconfig.tools.json` (`bin/lib/**/*.ts`, `native/build.ts`).
`bin/check` runs the root `lint` and `typecheck` scripts as stages of its own — typecheck beside the
test suite, which it shares nothing with — and `bin/lint` runs the same two in sequence; CI uses that same
script. Bun runtime execution, including `bun test`, does **not** typecheck sources, so a file
outside every project is never checked; `apps/api/test/integration/typecheck-coverage.test.ts`
fails when any TypeScript file in the workspace falls outside the projects that script runs.

A bare `bin/test` is one `bun test --parallel` run with three workers for every two cores, at most six
(`ROUTER_TEST_WORKERS=N`), because most of the suite's time is spent waiting and not computing: a
worker takes the next file when it is free. The live-Postgres suites own
the database they are pointed at, so each worker after the first gets a sibling on the same server
(`router_shard2`, …). `bin/test` creates them before the run and stamps each with a database comment;
one that already exists is used only if it carries that stamp, because the suites truncate and a name
is not proof of ownership. The database URL reaches that step on stdin, never as an argument. A run
whose databases cannot be prepared fails before its first test, and a raw `bun test --parallel` is
refused by the preload that hands each worker its own (`bin/lib/test-worker-preload.ts`). How long
each file took is kept in `node_modules/.cache/router`, so the next run starts the slowest first; CI
carries that table between runs and puts the ten slowest files in the job summary. CI's Postgres keeps
its data in RAM with `fsync`, `synchronous_commit` and `full_page_writes` off; no other server does. The
two tests that upgrade real PostgreSQL servers are left out of a pull request that changes nothing they
depend on (`bin/ci-upgrade-tests`, which runs them whenever it is not sure); `main` always runs them, and
`release.yml` accepts only a commit whose `main` run is green.
`bin/test <pattern>` and `bin/test --changed[=<ref>]` run one process.
Off a terminal the output is failures and the summary only. `bin/check` prints one line per stage
and a failing stage's own output; `bin/check --fast` (lint, typecheck, the tests a change reaches)
is the inner loop and says itself that it is not the gate.
A type error stops the suite and is reported as soon as the compiler has it; a signal to either
script stops and reaps its own children — by pid, never the caller's process group.

The reason is that a registry accumulating one image per commit makes "which tag is real" ambiguous,
and a moving `main` tag invites deploying an untagged commit. The release tag is the only ref
anything should deploy. CI still *builds* the artifact on every push, so a commit that cannot
produce one fails immediately rather than at release time.

To cut a release: `git tag v0.1.0 && git push origin v0.1.0` on a merged `main` commit. That fires
`release.yml`. Its `gate` job builds nothing until the tag names the tree's version, the commit is
on `main`, every required CI check on that commit (`lint`, `typecheck`, `test`, `build`,
`ui-geometry`, `advisory`, `image`) concluded `success` (`bin/release-gate` waits for runs still in
flight), and the version is not already in the registry — a published version is never rebuilt
under the same tag. Then it builds both arches natively, pushes each by digest, merges them into
one manifest list under the tags above, attaches a Sigstore-signed build-provenance attestation
(`gh attestation verify oci://ghcr.io/developerz-ai/multi-ai-router:X.Y.Z --repo
developerz-ai/multi-ai-router`), and creates the GitHub release. Rolling the deployments' image pin
is a separate, manual last step ([RELEASING.md](../RELEASING.md) §6).

### What the image says about itself

Every image carries OCI annotations, so an operator holding a pulled tag can answer "what is this,
and which commit is it" without running it:

```sh
docker buildx imagetools inspect --format '{{json .Manifest.Annotations}}' \
  ghcr.io/developerz-ai/multi-ai-router:1.0.0
```

| Label | Value |
|---|---|
| `org.opencontainers.image.source` / `.url` / `.documentation` | Where the code and the docs live |
| `org.opencontainers.image.licenses` | `MIT` |
| `org.opencontainers.image.version` | The same string `/healthz` reports — `bin/verify-version` refuses a tag whose label disagrees with `packages/core/src/version.ts` |
| `org.opencontainers.image.revision` | The tagged commit's sha, identical to `router_build_info{revision}` inside the container. `unknown` on a local build nobody stamped |

They are declared in the `Dockerfile`, not only in CI, so a local
`docker build -t multi-ai-router:dev .` produces a labelled image too — that is the build least able
to explain itself later. `release.yml` layers `docker/metadata-action`'s richer set (created
timestamp, real sha) on top.

### What the image carries

**The image carries `dist/` and no `node_modules`.** The server, the admin CLI and the profile check
are bundles with every dependency inlined; `bin/build` fails when one still imports a package by
name, and the runtime stage copies no dependency tree. Releases through 2.76.1 did copy one, and it
was the whole development install — `bun install --production` over an existing tree removes
nothing — so the image shipped a linter, a compiler, a browser driver and two bundlers beside every
upstream credential, at 1.65 GB. It is about 0.9 GB without them.

Bun auto-installs an unresolved bare import from the registry when there is no `node_modules`
beside the entrypoint, which would be a network fetch of unpinned code into the container that
holds the credentials. `/app/bunfig.toml` sets `[install] auto = "disable"`, so a missing module is
an error. The assertion has a positive control, because "an import of a registry package fails" is
also what a build with no route to the registry looks like with auto-install fully on:
`bin/lib/auto-install-probe.ts` serves a package from loopback, shows that bun fetches and imports
it by default, then shows that with the shipped file the same import fails and the registry is never
asked. The image build runs it, and CI's `image` job runs it again in the built image.

One path is not exercised by any of those checks: the Agent SDK resolves its platform package
through `createRequire` when it is given no executable path. The router always gives it one
(`pathToClaudeCodeExecutable`, the staged `/usr/local/bin/claude`), so that branch does not run —
and it is the first place to look if a Claude subscription turn fails after an SDK update while
`/healthz` and the boot log are clean.

The duplicate `claude` binaries the SDK's platform packages install (one per libc) are deleted in
the same layer that installs them, after the right one is staged, so no layer ever holds them.

CI caches one stage of the image, `tools` (the apt packages the build needs), and nothing after it.
The install layer used to be cached too: fetching and unpacking ~1 GB took 55 s where `bun install`
takes a few, and its copies are what took the Actions cache past its quota.

### Dependency updates

Dependabot opens updates weekly and waits 14 days after a release (`.github/dependabot.yml`). By hand, keep the
same wait: `bun install --minimum-release-age=1209600`. The `overrides` in the root `package.json` are security
pins on transitive packages that `bun outdated` does not list; [07-security.md](07-security.md#dependency-advisories)
says why each one is there, and `bin/advisory` judges the result.

### The development database

`bin/setup` starts a Postgres for development on loopback port 5433. If something else already listens there and
`ss` is available, it takes the next free port and records `DEV_DB_PORT` and a matching `DATABASE_URL` in `.env`.
It never stops or moves the other service. Without `ss` it tries 5433 and Docker reports the failure. An explicit
`DEV_DB_PORT` always wins.

### Base image pinning

Both `Dockerfile` stages pin `oven/bun` by **version and index digest**, and `ci.yml`'s
`BUN_VERSION` pins the same version. A floating `oven/bun:1` would let the image ship a bun the test
suite never ran, and a mutable version tag would let a rebuild of an old release tag produce a
different image from the one that shipped. Both are gated:
`apps/api/test/integration/image-pins.test.ts` fails when the Dockerfile and the workflow disagree,
and each build stage re-asks its base `bun --version` so a digest that does not name the version its
tag claims fails the build rather than the release. Moving the pin: see
[RELEASING.md](../RELEASING.md#moving-the-base-image-pin).

## Performance

This is an **I/O-bound reverse proxy**, not a compute workload: it forwards bytes and waits on
upstreams. The router sits in the hot path of every request every developer and every agent makes,
so **added overhead is a hard budget, not an afterthought**.

**Target: < 5 ms added p99** on the passthrough path, excluding upstream time, and **zero added
time-to-first-token** beyond one network hop. Streams are relayed as bytes arrive — never buffered,
re-chunked, or held for a complete SSE event. Nothing touches Postgres on the critical path (key
verification, account selection, health and quota are served from warm in-memory caches), and usage
records are enqueued and written in batches by a background writer, so a slow database degrades
reporting and never traffic. The `router_overhead_seconds` histogram makes a regression visible; see
[08-observability.md](08-observability.md).

`bin/bench` is how the two claims are checked rather than asserted: it drives the real router against
an in-process stub upstream, reads the overhead percentiles back off `GET /metrics`, measures added
time-to-first-token separately, and exits non-zero when either breaks. Run it when you touch the
request path and before cutting a release — it is not part of `bin/check`, because a timing
measurement on a shared runner is a flaky test. Details and caveats:
[08-observability.md](08-observability.md#verifying-the-budget).

| Scales with | Does not scale with |
|---|---|
| Concurrent open streams — one socket plus a small buffer per in-flight request | CPU cores. Routing is rendezvous hashing over a short array; passthrough parses nothing. |
| **Concurrent Claude-subscription requests** — see below | Model size or prompt length. Big prompts are bytes to forward, not work to do. |
| Usage-record write rate, and retained history on the Postgres volume | Number of configured accounts. Selection reads warm health snapshots; account breaker clocks persist off-path. |

**The Agent-SDK path is the labeled exception, and it is the one that costs real memory.** Fast
mode, the default for Claude subscriptions, is plain HTTP and spawns nothing. A request that falls back
to the Claude Agent SDK, or every one with both `CLAUDE_FAST_MODE` and `CLAUDE_FAST_ONLY` set to
`false`, spawns a `claude` subprocess (spec §11). That is inherently heavier than an HTTP hop, the < 5 ms budget does not apply to
it, and — unlike everything else here — **it consumes memory per concurrent request**, not per
configured account. Subprocess pooling is deferred until there is a measurement to tune against; see
[10-roadmap.md](10-roadmap.md).

### Sizing

Sizing guidance follows directly from that split:

| Workload | Baseline |
|---|---|
| API-key / passthrough accounts only (no Claude subscriptions) | 1 vCPU, 512 MB for the router. Watch open connections; you will run out of file descriptors long before CPU. |
| Claude subscriptions in the pool | Size the router's memory around **peak concurrent subscription requests**, not total accounts or total traffic: budget **~245 MB per concurrent `claude` subprocess** (measured, see below), plus the 512 MB baseline. Ten idle Claude accounts cost nothing; ten simultaneous Claude requests cost ~2.45 GB. |
| Postgres | Modest. The working set is small and the critical path does not touch it — the default container settings are fine until retained usage history gets large. |

**The per-subprocess figure is measured, not guessed.** Spawning the real `claude` CLI binary
locally (single process and in 30-/60-way concurrent batches) and polling `/proc/<pid>/status` for
`VmRSS` at ~5 ms resolution puts a single uncontended process at **~245 MB resident** (three runs:
244.8 / 245.7 / 244.3 MB), reached during startup before any conversational turn — so it is fixed
cost, not something that shrinks for a short prompt. What is **not yet measured** is whether
resident memory grows further across a long-running conversation's turns; that needs a live
authenticated session this environment has no subscription credential to run (see
[10-roadmap.md](10-roadmap.md#open-questions) for the full method and the open half of the
question). Budget the measured ~245 MB as a floor per concurrent request, not a ceiling.

**Concurrency ceiling is a formula, not a fixed number**, and memory is confirmed as the binding
constraint: on a representative Linux host, `ulimit -n` (open files) and `ulimit -u` (max
processes) run in the hundreds of thousands to millions — far above what RAM allows once each
process costs ~245 MB. A box breaks on memory long before it runs out of file descriptors or
process-table slots. Concretely:

```
concurrency_ceiling ≈ (available_RAM_MB − 512_MB_baseline) / 245_MB
```

The `CLAUDE_SDK_MAX_CONCURRENCY` default of `10` costs ~2.45 GB at full occupancy — conservative on
anything but the smallest box, and the right default precisely because it is safe everywhere before
an operator tunes it up against their own RAM using the formula above. Cap concurrency deliberately
rather than discovering the ceiling under load: an unbounded subprocess count is the failure mode.
The ceiling covers **every** path that spawns, dispatch and the console's **Test now** probe alike —
a bound one caller can step around bounds nothing. `router_sdk_subprocesses` and
`router_sdk_subprocess_queue_depth` are how you check the formula against your own traffic:
saturation with an empty queue means the ceiling fits; sustained queue depth means raise it if RAM
allows. The router runs as one replica, so adding one is not a capacity remedy — see the
invariant and prerequisites in [the scheduler section](#the-scheduler-is-in-process). A
same-dialect passthrough (the common case) does no body parsing at all; see
[06-protocol-translation.md](06-protocol-translation.md).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Container exits immediately, log names a variable | Zod env validation failed | Read the named variable in the exit message. Most common: `ENCRYPTION_KEY` is not 32 bytes of base64, or a partial `ADMIN_OIDC_*` block (issuer, client id and redirect URI, plus `ADMIN_OIDC_ADMIN_EMAIL` and/or `ADMIN_OIDC_REQUIRED_CLAIMS`, are all required once any is set), or a malformed `ADMIN_OIDC_REQUIRED_CLAIMS` entry. See [13-admin-oidc.md](13-admin-oidc.md). |
| Container exits immediately, log says "no admin sign-in method is configured" | No `ADMIN_OIDC_*` variables and no local admin password — boot requires one of the two | Set the OIDC block, or run `bin/admin set-password` (in the shipped image: `docker compose run --rm --no-deps --entrypoint bun router run dist/api/admin.js set-password`, then `docker compose restart router` — `docker compose exec` cannot work here, because the boot refusal keeps the container crash-looping under `restart: unless-stopped` and `exec` never attaches; the one-off container overrides the image entrypoint, `tini -- bun run dist/api/index.js`, so the admin verb runs instead of the server, and the restart re-reads the sign-in method list, which boot alone evaluates). See [13-admin-oidc.md](13-admin-oidc.md). |
| Container exits immediately, log names `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC` | A local admin password exists and `PUBLIC_URL` is not loopback — the fail-closed rule for a password-only door on a public address | Remove the password (`bin/admin delete-password`), unset `PUBLIC_URL`, or accept the risk by setting `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC=true`. See [13-admin-oidc.md](13-admin-oidc.md). |
| Account stuck in `needs_reauth` | Background refresh failed — refresh token revoked upstream, password changed, or the provider changed its flow. For a **Claude subscription** the ordinary cause is the calendar: its refresh token hard-expires ~30 days after login regardless of use, the CLI reports `Failed to authenticate: OAuth session expired and could not be refreshed`, and the router parks the account | Click **Reconnect** on `/accounts`. It re-runs the same OAuth flow against the existing row, preserving id, pool membership, and usage history. |
| How do I connect a ChatGPT/Codex account? | It connects by device code only | In the connect dialog press **Get a code**, open the page it shows (`https://auth.openai.com/codex/device`) in any browser, sign in, enter the code; the dialog finishes on its own. Leave the dialog open (a background tab is fine) — the router polls only while the console asks. See [03-providers.md](03-providers.md#signing-in-with-a-code-device-code-flow). |
| ChatGPT "Discover models" or "Test now" fails with `http-status:400` | The router's log line `model discovery failed` / `account test failed` carries the upstream's own message (`upstreamMessage` / `detail`, scrubbed and cut to `LOG_REASON_MAX_CHARS`) | Read that line; it names the field Codex refused. |
| Container restarts in a loop, log names a migration | A migration failed. Boot is deliberately fatal here rather than serving a half-migrated schema | `docker compose logs router` names the failing migration. Check the database is reachable and the role may create/alter tables. Restore the last `pg_dump` before retrying a migration that partially applied. |
| Router exits at boot, cannot reach the database | `DATABASE_URL` wrong, or the `postgres` service unhealthy | `docker compose ps` shows the Postgres health state; `docker compose logs postgres` says why. With the bundled service the router waits until Postgres answers a query, so this usually means a hand-edited `DATABASE_URL` or a managed instance rejecting the credentials/TLS mode. |
| Account shows a stale reset time — the window looks expired but the account is still skipped, or the provider clearly reset early | The stored reset came from the provider's reported value or a computed estimate, and providers do reset early, lift limits broadly, or restore a balance out of band. The router will not sit on its own clock forever, but it does not poll continuously either | Press **Re-check now** on `/accounts` (per account, or for all at once). It publishes a durable recovery generation after the bounded authentication check. Pending/issued progress awaits the designated attempt and does not claim health or a provider reset. A successful attempt retires only captured old quota authority; fresh provider readings remain authoritative. The outcome shows inline; admission/cooldown is durable per account. Note whether the displayed reset is labeled *reported* or *estimated* — an estimate was always a guess. See [05-routing-and-failover.md](05-routing-and-failover.md). |
| Claude subscription account fails every request while API-key accounts work | The `claude` CLI is missing or cannot exec in the image (a native binary built for a different libc), or `CLAUDE_CONFIG_ROOT` is not on the persistent volume | Read `checks.claudeCli` on `/readyz`: it names the resolution rung that won, or `missing`. The image stages the CLI from the SDK's own platform package and proves it execs at build time, so a custom build is the usual cause — keep builder and runtime on the same libc. Confirm the `claude-config` volume is mounted and owned by the container's uid — a fresh, empty config directory presents as an account that never authenticates. |
| All accounts `cooling_down`, requests fail | Every candidate hit a `429` or a circuit breaker and none has reset yet | Check reset times on `/accounts`. Add another account to the pool, or move the key to a pool with a paid-API fallback via `priority-failover`. See [05-routing-and-failover.md](05-routing-and-failover.md). |
| Clients get `401` | Key revoked, expired, wrong value, or both auth headers sent and disagreeing | Re-copy the key from `/keys`. Send exactly one of `Authorization: Bearer` or `x-api-key`. See [04-api-keys-and-access.md](04-api-keys-and-access.md). |
| Admin sign-in returns “Sign-in failed. Try again.” | Discovery, JWKS, state, token claims, or the configured principal check failed | Start a fresh login and inspect the bounded `[admin-oidc] complete failed: <kind>` server log. Match the kind against [13-admin-oidc.md](13-admin-oidc.md#troubleshooting). Never paste the callback URL, code, state, ID token, or client secret into an issue. |
| Console login says it succeeded, then every screen bounces back to the login form ("session expired") | The router is reached over plain `http://` (a LAN install, or a proxy that does not forward `X-Forwarded-Proto`), so the browser silently discarded the `Secure` session cookie. The OIDC verification itself was genuinely fine, which is why no provider error names the problem | `docker compose logs router` carries a `warn` from the callback: *"login succeeded but the session cookie is Secure and this request arrived over plain HTTP"*, with the remedy in the same line. Either set `SESSION_COOKIE_INSECURE=true` (plain-HTTP install), or terminate HTTPS in front and forward `X-Forwarded-Proto` — the header is honored for this check whether or not `TRUST_PROXY` is on. See [04-api-keys-and-access.md](04-api-keys-and-access.md#session-cookie). |
| A sweep hasn't run — the DB keeps growing | The scheduler runs in-process, so a wedged or crashed task is invisible unless you look at its last-run record | Check the task's last `ScheduledTaskRun` (admin UI, or the row directly): a stale `startedAt` with a null `finishedAt` means a run was killed halfway or is stuck holding the advisory lock; a stale `startedAt` with `outcome: failed` names the error. `outcome: partial` is normal and means the batch limit was hit and the next run continues. If every replica shows nothing, no replica is acquiring the lock — check Postgres connectivity and `JANITOR_INTERVAL_MINUTES`. |
| `/readyz` red, `/healthz` green | Postgres unreachable, config-directory accounts not acquired yet (`local`: only when the volume itself is refused, never because another process holds it), or a shutdown in progress. Never the accounts: `/readyz` reports a pool with none healthy and stays `200` | Read `reason` in the `/readyz` body, then `docker compose ps postgres`. See [08-observability.md](08-observability.md). |
| `GET /metrics` returns `401` | `METRICS_TOKEN` is set and Prometheus (or your scrape client) is not sending it, or is sending it as the wrong header | `/metrics` has its own credential, separate from both the admin session and router keys — neither is accepted here. Send `Authorization: Bearer <METRICS_TOKEN>`. Leaving `METRICS_TOKEN` unset removes the check entirely; that is the intended posture for a single-host deployment where `/metrics` is not reachable outside its own network — see [08-observability.md](08-observability.md). |
| A revoked or edited router key still authenticates for a while, on some but not all replicas | Verified keys are cached per process; admin revoke/edit invalidates only the replica that served the request | See [How fast a revoke takes effect](04-api-keys-and-access.md#how-fast-a-revoke-takes-effect) for `KEY_CACHE_TTL_SECONDS` and `KEY_CACHE_STALE_ON_ERROR_SECONDS`. A router restart empties that replica's verification cache and local rate-limit windows, but not shared authority windows. Rolling may still cut long streams, so compare `SHUTDOWN_DRAIN_MS` and the cache TTL before using it to accelerate a revoke. |

## Read next

| Doc | Covers |
|---|---|
| [07-security.md](07-security.md) | Encryption at rest, redaction, rate limits, threat framing |
| [13-admin-oidc.md](13-admin-oidc.md) | OIDC client registration, principal pins, callback security, troubleshooting |
| [08-observability.md](08-observability.md) | `/metrics`, `/healthz`, `/readyz`, structured logs |
| [10-roadmap.md](10-roadmap.md) | Milestones, deferrals, maintenance posture |

## Resource-bound settings

All integer settings must be finite safe integers; `PORT` cannot exceed 65535. A duration must fit 2147483647 milliseconds after unit conversion and positive jitter (including catalog refresh's 20% jitter), because a longer timer fires at once and re-arms. The exceptions are durations only ever compared with a clock (`CLOCK_ONLY_DURATIONS`, `apps/api/src/config/numeric-bounds.ts`), capped at 2147483647000 milliseconds so expiry arithmetic stays finite. Invalid settings fail boot by variable name.

| Setting | Default | Purpose |
|---|---|---|
| `UPSTREAM_ERROR_MAX_BYTES` | `65536` | Maximum failed HTTP response body retained; range 1–33554432 bytes. Overflow cancels the body and returns a safe diagnostic. |
| `UPSTREAM_RESPONSE_OBSERVATION_MAX_BYTES` | `65536` | Positive whole bytes, maximum 1048576. Bounds protocol/usage observation state for an upstream response. An over-cap frame or body (e.g. a Codex `response.completed` echoing instructions/tools/output) is not dropped: one streaming pass retains only its shallow `type`/`status`/`incomplete_details`/`usage` members (root, `message.*`, `response.*`), the optional `error`/`code` evidence (root and `response.error`) when it is small, and MiniMax's `base_resp.status_code` (32-byte ceiling; never `status_msg`), together bounded by this value plus at most those 32 bytes held aside while lent to an error capture in progress, so usage and the terminal are recorded; the salvaged frame is read as `JSON.parse` reads it: a repeated `error`, `response` or `message` keeps its **last** copy (under a repeated parent, the members captured under the copy it replaced are released, not merged into it), and an escaped slot key (`"usage"` written `"\u0075sage"`) is matched as the key it decodes to — a key that is not pure ASCII, an invalid escape, or a raw key over 32 bytes matches no slot; a captured value is kept in its canonical form, written as the value is read (whitespace dropped, string and key escapes resolved, a number's redundant digits removed), so a slot's room is what its value costs and not what its spelling spent, and an escaped repeat of a literal slot fits the room that slot freed; captures recognized only by decoding an escaped key yield budget to literal-key evidence (a repeat of an already retained literal slot inherits its priority until the budget fills, but gives way before retained literal error/code evidence is evicted, before a full-budget optional capture drops itself, or the frame fails), while an escaped repeat holding the same value the literal slot held is that slot itself — its room is never lent or released, so the optional evidence yields and the key the previous scanner kept survives —, and every repeated slot releases the earlier value's bytes before capturing its replacement; only the latest root `error` shape controls the placeholder: an oversized object becomes `{}`, while a later non-object clears that flag and is omitted if too large to keep; a frame that cannot be salvaged that way becomes unavailable. Response bytes continue to relay without frame buffering or an invented provider failure. |
| `ACTIVE_REQUEST_MAX_ENTRIES` | `65536` | Integer 1–1048576. Bounds authenticated request lifetimes per runtime; a full or closed registry refuses before body reading or upstream admission. Shutdown closes admission immediately, permits the existing HTTP drain, then settles remaining accounting before aborting work and draining writers; no extra shutdown budget. |
| `ADMIN_LOGIN_MAX_CONCURRENT` | `4` | Maximum password verifications running concurrently per process. |
| `ADMIN_LOGIN_MAX_TRACKED_IPS` | `10000` | Maximum tracked login sources; new sources fail closed at capacity. |
| `ADMIN_SESSION_REVALIDATE_SECONDS` | `60` | Maximum cached admin-session interval before checking durable revocation. |
| `ADMIN_OIDC_REQUEST_TIMEOUT_MS` | `10000` | Deadline for identity-provider requests and response-body reads. |
| `ADMIN_OIDC_DISCOVERY_TTL_SECONDS` | `86400` | How long the IdP discovery document is reused before it is fetched again. |
| `ADMIN_OIDC_JWKS_TTL_SECONDS` | `3600` | How long the IdP signing keys are reused before they are fetched again. |

`METRIC_POOL_MODEL_INVENTORY` optionally configures a JSON pool-ID-to-model-array mapping for bounded terminal outcome and availability metrics. Default `{}`; at most 256 pairs, 128 characters per nonempty pool/model label, and 65,536 JSON characters. Duplicate model entries are rejected at boot. This mapping uses client model names; it does not create routing aliases or grant pool access.
