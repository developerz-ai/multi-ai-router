# Architecture

Status: the layering, dependency rules, performance budget, warm catalog, composition root, and
scheduler are **implemented and enforced**. Step 8's cross-dialect half is implemented for every
crossing between `anthropic`, `openai-chat`, and `openai-responses`, and step 8b (Agent SDK) is
implemented and served end to end; an untranslatable request is still refused explicitly rather than
approximated. See [00-overview.md](00-overview.md) for the product boundary and
[02-domain-model.md](02-domain-model.md) for the entities named below.

## Request lifecycle

1. **Ingress.** Hono receives `POST /v1/messages`, `POST /v1/messages/count_tokens`,
   `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/embeddings`, or `GET /v1/models`.
   The path fixes both the dialect and the operation; neither is ever sniffed from a body. The request id is assigned here
   and propagated end to end.
2. **Key verification.** The router key arrives as `Authorization: Bearer mar_live_…` or
   `x-api-key: mar_live_…`. Verification is served from an in-memory cache; on a miss, a short
   display prefix indexes the row, so it costs one indexed lookup plus one decrypt and a
   constant-time comparison — never a table scan. A revoked or expired key raises `KeyRevokedError`.
3. **Request validation.** The presenting key's own rate-limit ceiling is checked first, before a
   byte of the body is read, because a refusal must cost less than the request it refuses — over it
   is `KeyRateLimitedError`. Then only what routing needs is read from the body — the model name and
   the session key — extracted incrementally, and the model name is carried unchanged. The body size
   cap (`MAX_REQUEST_BODY_BYTES`, 32 MiB by default) applies here and nothing is ever parsed to
   enforce it: a declared `Content-Length` over the ceiling is refused unread, and a body that lies
   about its length is refused as it streams, in both cases with `413` `request_too_large` and never
   the `400` that would send a caller hunting a malformed field. The **model name has its own
   ceiling** — 256 bytes, a constant rather than a knob, because how long a model id may be is a
   property of the providers and not of the deployment. It is the one client-supplied string the
   router *stores*, on every attempt row and on a rolled-up row that outlives it, so an unbounded
   one is a write any key holder can make into two tables forever. Over it is a `400` naming the
   ceiling; it is never truncated, because a shortened model name is a substituted model. A full
   Zod parse into the ingress
   dialect's shape happens only when cross-dialect translation turns out to be required; on the
   passthrough path the body stays opaque. See the performance budget below.
4. **Session resolution.** The sticky key is taken from the client-supplied session header, else
   fingerprinted from the conversation's opening bytes. On the plain HTTP path this is **pure
   derivation with nothing stored** — the key is an input to rendezvous hashing, so placement
   survives a restart as arithmetic rather than as state. Only the SDK path needs a persisted
   Session→Account binding, and it needs it because an SDK session id cannot be resumed elsewhere.
5. **Candidate filtering.** The candidate set is **always the intersection of the Pool's members and
   the key's scope** — `all`, a set of Pools, or an explicit account list. A key can never reach an
   Account outside its scope, whatever the policy would prefer, and the intersection never silently
   widens. From that set, keep Accounts that are `active` — not `cooling_down`, not `exhausted`, not
   `disabled`, not `needs_reauth` — and that support the requested model. An empty result raises
   `NoHealthyAccountError`, which names the actual cause (rate limited, out of credits, nothing in
   scope) rather than failing generically. Its `503` carries `error.router.wall`; only a
   `capacity` wall — every attempt failed, a clock clears it — may carry a `Retry-After`. A
   `human` or `scope` wall (account disabled, model not served here) never does, so a client
   cannot mistake an operator-only refusal for one worth retrying.
6. **Policy selection.** The Pool's policy (`sticky` by default) picks one candidate from the
   filtered set. Pure function over the session key and an injected snapshot of account health —
   no clock, no store, no network. Details in [05-routing-and-failover.md](05-routing-and-failover.md).
7. **Driver shape.** *The path diverges here, on the chosen Account's Provider.* An **HTTP driver**
   serves API-key and non-Anthropic OAuth accounts (Anthropic API, OpenAI API and Codex, OpenRouter,
   z.ai, Kimi, MiniMax, Gemini, any compatible endpoint) — steps 8–9 below. An **SDK driver** serves
   Claude Max/Pro subscription accounts — step 8b. Everything before this point is identical for
   both, and so are failover, stream relay, and accounting after it.
8. **Credential injection (HTTP path).** The driver decrypts the Account's auth material, applies the
   provider's required headers (`x-api-key` vs. `Authorization: Bearer` + `anthropic-beta` are
   different modes, not interchangeable), and applies the Account's model alias map if it defines
   one. Credentials exist only inside the driver's outbound request. Translation is decided here:
   ingress dialect vs. the provider's native dialect, same dialect being a byte-for-byte passthrough
   and cross-dialect an explicit conversion — see
   [06-protocol-translation.md](06-protocol-translation.md).
   **8b. Claude subscription path.** By default ([fast mode](claude-fast-mode.md)) the router reads a
   warm account's access token from its config directory and sends the request to Anthropic over
   HTTPS. Otherwise the driver spawns a `@anthropic-ai/claude-agent-sdk` subprocess with that Account's
   **`CLAUDE_CONFIG_DIR`** in its environment, so N subscriptions coexist with no
   cross-contamination, and the config directory — not the router — owns and refreshes the
   credentials. The SDK's output is then re-synthesized into the ingress wire format, which is this
   path's equivalent of translation. Quota signals arrive as SDK `rate_limit_event` stream events
   and feed the same circuit breaker and `quota-aware` policy. Costs (a subprocess per request, the
   `claude` CLI in the image) and the full contract:
   [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md).
9. **Upstream call.** The HTTP driver issues the request in its native dialect; the SDK driver reads
   the subprocess stream. Both yield the same internal response shape.
10. **Failover.** On `429`, `5xx`, or a connection failure, retry the next candidate. Retries are
    bounded, and only for requests that have not yet streamed bytes to the client. The driver
    classifies the failure from the upstream signal: a spent rate-limit window marks the account
    `cooling_down` until its reported reset time (or an exponential backoff when none is reported); a
    drained prepaid balance or dead billing marks it `exhausted`, which no timer clears.
11. **Stream relay.** SSE is relayed to the client. Passthrough forwards byte for byte; cross-dialect
    translates the event stream as it flows. Once bytes are on the wire the request fails honestly —
    no silent retry.
12. **Usage record.** One `UsageRecord` per upstream **attempt** — so a client request that failed
    over twice writes three rows, joined by a correlation id: key, account, session, model, token
    counts, cost estimate, latency, outcome. Enqueued in memory and batch-written by a background
    writer, never on the response path.

```
 client
   │  POST /v1/messages | /v1/chat/completions | /v1/responses | /v1/embeddings
   ▼
┌──────────────┐   ┌──────────────┐   ┌──────────────┐
│  transport   │──▶│     auth     │──▶│   session    │
│ hono, req id │   │key → decrypt │   │ header | fp  │
└──────────────┘   └──────────────┘   └──────┬───────┘
                                             │ sessionKey
                                             ▼
                          ┌──────────────────────────────────┐
                          │            routing               │
                          │  filter ─▶ policy ─▶ candidate[] │  pure
                          └──────────────┬───────────────────┘
                                         │ Account
                                         ▼
                          ┌──────────────────────────────────┐
                          │           driver shape           │
                          └──────┬────────────────────┬──────┘
                     HTTP driver │                    │ SDK driver (Claude subs)
       ┌────────────┐  ┌─────────▼──────┐   ┌─────────▼───────────┐
       │translation │─▶│    provider    │   │  claude-agent-sdk   │
       │ pass|cross │  │ decrypt+inject │   │ CLAUDE_CONFIG_DIR   │
       └────────────┘  └─────────┬──────┘   │ subprocess per acct │
                                 │          └─────────┬───────────┘
                        upstream API                  │ re-synthesized
                                 └─────────┬──────────┘
                                           │ SSE / body (never buffered)
             ┌─────────────────────────────┼──────────────┐
             ▼                             ▼              ▼
        stream relay ─▶ client        UsageRecord      failover:
                                   (queued, batched) 429/5xx → next
```

## Layers

| Layer | Owns | Module path |
|---|---|---|
| transport | HTTP routes, middleware, request id, body caps, SSE relay | `apps/api/src/routes/**`, `apps/api/src/middleware/**` |
| auth | Admin session cookie + CSRF; router key verification and its cache | `apps/api/src/services/admin-auth/**`, `apps/api/src/services/dataplane/auth/**` |
| admin | CRUD services for accounts, pools, keys, plus the shared result/parse/audit/coherence plumbing | `apps/api/src/services/{accounts,pools,keys,admin}/**` |
| device grant | Clients waiting for an operator to approve them a router key: the in-memory state machine and its bounds ([04](04-api-keys-and-access.md#connecting-a-client-by-url)) | `apps/api/src/services/device-grant/**` |
| catalog | The warm accounts/pools snapshot the request path reads, and its refresh triggers | `apps/api/src/services/catalog/**` |
| data plane | Body scanning, session resolution, egress decision, attempt chain, stream relay | `apps/api/src/services/dataplane/**` |
| routing | Candidate filter, the seven policies, failover order, circuit-breaker math | `apps/api/src/services/routing/**` |
| providers (HTTP driver) | One driver per HTTP Provider: dialect, endpoints, headers, failure classification | `apps/api/src/providers/**` |
| providers (SDK driver) | Claude subscriptions only: `claude-agent-sdk` subprocess per request, per-Account `CLAUDE_CONFIG_DIR`, SDK-event → wire-format re-synthesis, `rate_limit_event` quota signals — [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | `apps/api/src/providers/claude-sdk/**` |
| translation | Ingress ⇄ egress dialect conversion, streaming and non-streaming | `apps/api/src/services/translate/**` |
| usage | Usage records, rollups, metrics exposition | `apps/api/src/services/usage/**` |
| cost | The shipped price table (one file per vendor), the operator's warm override book, and the pure pricing arithmetic | `apps/api/src/services/cost/**` |
| scheduler | Every periodic task: jittered in-process interval timers, Postgres advisory-lock leader election, retention sweeps, usage rollup, OAuth-state purge, last-run/outcome recording | `apps/api/src/scheduler/**` |
| db | Drizzle schema over **PostgreSQL 19** (postgres.js), migrations, repositories — the only place with SQL | `packages/db/**` |
| config | Zod-validated env, retention knobs, shared types and errors | `packages/core/**`, `apps/api/src/config/**` |

Everything is wired together in `apps/api/src/composition/` — see
[The composition root](#the-composition-root).

## Repo layout

```
apps/
  api/            Hono server: routes, middleware, services  (the router)
  web/            SolidJS admin SPA
packages/
  db/             Drizzle schema + migrations + repositories
  core/           shared types, errors, zod schemas
docs/idea/        this design spec
bin/              setup, dev, check, test, lint, fmt, build, db  (thin shell wrappers)
.github/workflows/ ci.yml, release.yml
```

`bin/` is the interface: `bin/setup` on a fresh clone, `bin/dev` each session, `bin/check` before
committing. Never write an ad-hoc invocation where a wrapper exists.

## Dependency rules

1. **Dependencies flow downward only.** `transport → services → providers/db → core`. A lower layer
   never imports a higher one.
2. **Routing selection is pure and imports nothing with I/O.** No database, no HTTP client, no
   `Date.now()`, no filesystem. It takes a session key, a candidate list, and an injected snapshot of
   account health, and returns a choice. Clocks and stores are parameters.
3. **Providers never import routing.** A driver knows its own dialect and credential handling. It
   does not know why it was chosen, how many candidates there were, or what happens on failure.
   This holds for both driver shapes: **HTTP driver and SDK driver implement the same interface**
   and are interchangeable to every layer above them. Routing, translation, usage, and transport
   never branch on "is this the SDK path" — the driver owns that difference.
4. **Routing never imports providers.** It selects an Account by id and metadata. Provider identity
   is data to it, not a module dependency.
5. **Transport is the only layer that touches Hono.** No service, driver, or repository imports the
   web framework or sees a `Context`. Services take plain values and return plain values.
6. **Repositories are the only place with SQL.** Services never write queries inline; they call a
   repository method. Postgres is the database (19, the major CI tests; Drizzle over postgres.js); its dialect,
   connection pool, and JSONB columns stay behind the repository interface. Migrations run at boot,
   are idempotent, and **fail the boot loudly rather than serving traffic on a half-migrated
   schema**.
7. **No circular dependencies.** Between packages, between layers, or between modules within a
   layer. If two modules need each other, the shared piece belongs in `packages/core`.
8. **`packages/core` imports nothing from the apps.** It holds types, errors, and Zod schemas, and
   has no runtime dependency on the server.
9. **Upstream credentials cross exactly one boundary.** Decryption happens inside the provider
   driver, on the outbound request. No upstream credential value is returned upward, logged, or
   serialized. Router keys are encrypted with the same key but are deliberately retrievable — only
   the admin plane's key-read endpoint may decrypt one, and it is audited.
10. **Claude subscription credentials belong to the CLI.** They live in that Account's
    `CLAUDE_CONFIG_DIR` on disk, and only the CLI refreshes them. Fast mode reads the current access
    token under the Account's ownership fence, holds it in memory only, and sends it to one fixed
    Anthropic endpoint. On the SDK path the router passes the directory and reads no token. See
    [claude-fast-mode.md](claude-fast-mode.md#authentication-and-fallback).
11. **Every external boundary is Zod-parsed.** Client requests, env, and provider responses. Nothing
    untyped enters the system — with the passthrough exception in the performance budget below: a
    passthrough request body is grammar-validated by the routing scanner and relayed byte for byte,
    never parsed into objects. Response frames are a separate matter: usage and terminal
    observation frames and `JSON.parse`s each same-dialect response frame off the relay, and a
    non-streamed `2xx` is read whole (≤ `UPSTREAM_ERROR_MAX_BYTES`) and parsed for a wall before it
    is committed (`success-wall.ts`).

## Performance budget

The router is in the hot path of every request every developer and every agent makes, so overhead it
adds is overhead everyone pays all day. **Treat it as a hard budget, not a tuning exercise:**
**< 5 ms added p99** on the passthrough path (excluding upstream time) and **zero added
time-to-first-token** beyond the one extra network hop.

| Rule | Consequence for the design |
|---|---|
| Never buffer a stream | Upstream bytes are relayed as they arrive. No accumulate-then-forward, no re-chunking, no waiting for a complete SSE event before flushing |
| Don't parse what you don't need | On same-dialect passthrough the body is opaque — swap headers and stream it through. Extract only the model name and session key, incrementally. A full parse happens only when cross-dialect translation is actually required |
| A per-byte budget for the body scan | The scanner still validates the whole body (a duplicate top-level `model` or malformed tail must not reach an upstream), so it is O(body) and must stay cheap per byte: escapes are consumed inline, and every subtree no routing field or opening byte is read from is validated by a typed-array skim (`body/skim.ts`) instead of per-byte frame objects. Target ≤ 2–3 ns/B on prod-shaped transcripts (measured 2.3–2.7 ns/B at 350 KB–1 MB, 8.6 ns/B on pathological structure-dense input, Bun 1.4.4). While the opening user message is still to come, every item is a candidate for it: a run of its text is copied in one step, and an item is dropped at its `role` when that is not the user (5.4 ns/B with the only user message last, 16–19 before, Bun 1.5.0) |
| Nothing touches Postgres on the critical path | Key verification, account selection, health, and quota state are served from in-memory caches kept warm by the scheduler and by upstream responses. A miss is one indexed query, never a scan |
| Usage accounting is off the request path | `UsageRecord` rows are enqueued in memory and batch-written by a background writer. A slow database degrades reporting, never traffic |
| Reuse connections | Keep-alive pools per upstream host, warmed at boot, so a request never pays TLS setup. Same for the Postgres pool |
| Routing math is pure and allocation-light | Rendezvous hashing over a small candidate array; no I/O and no locks on the read path |
| Measure it | `router_overhead_seconds` (time inside the router, excluding upstream) is a first-class metric, shown next to upstream latency. A regression is a bug |
| Reproduce it on demand | `bin/bench` drives the real router against an in-process stub upstream and reads both claims back off its own metrics — p50/p95/p99 overhead per egress path, and added time-to-first-token measured separately — on a 1 KB baseline **and** prod-shaped 350 KB / 1 MB agent transcripts, a 200-chunk stream and a ~62 KB non-streamed answer. Non-zero exit when either breaks. See [08-observability.md](08-observability.md#verifying-the-budget) |

**The Agent-SDK path is the labeled exception.** A subprocess per request is inherently heavier than
an HTTP hop; the budget does not apply to it uniformly and the docs say so rather than pretending
otherwise. Pooling or reusing SDK processes is `DEFERRED` — measure first.

### The warm routing catalog

"Nothing touches Postgres on the critical path" is a rule; the **catalog** is the mechanism that
makes it true. It holds the accounts, pools, and membership that routing reads on every request, in
memory, and exposes them **synchronously** — `accounts()` and `pools()` return arrays, not
promises, because a method that *could* be awaited is a method someone will eventually await on the
request path.

It refreshes three ways, and the three cover different failure modes:

| Trigger | Why it exists |
|---|---|
| **At boot**, awaited before the listener opens | Serving against an empty catalog is indistinguishable from a deployment with no accounts configured. The first request must see real state |
| **After an admin write**, awaited before the response is written | Makes the console **read-after-write consistent**. An operator who adds an account and immediately fires a request gets the account they just added. Affordable precisely because this is the admin plane, where no latency budget applies |
| **On a jittered timer** (`CATALOG_REFRESH_SECONDS`) | The only mechanism that copes with a **second replica**. There is no broker, so a write made by another process arrives no other way — which makes the interval a bound on staleness, not a cache nicety |

Account, pool, membership and quota rows are read in one read-only, repeatable-read database
transaction. An edit committed by another replica cannot mix an old pool policy with new members
in the same installed snapshot.

Three consequences worth stating, because each is a decision rather than an implementation detail:

- **A failed refresh keeps the previous snapshot.** Serving slightly stale routing beats serving
  none: the alternative is a total outage because one periodic query timed out.
- **Ordinary refreshes share one in-flight read.** A post-mutation refresh instead waits for an
  installed snapshot read after that mutation. Concurrent mutations can share a trailing read;
  a later mutation during that read requires another. Obsolete reads never install, and an old
  read failure does not prevent the required trailing read. Routing, pricing and model catalogs
  share this rule.
- **Disabled accounts stay in the catalog.** Filtering is routing's job, and a catalog that hides
  them makes "why did nothing match" unanswerable.

Coherence adapters live in `services/admin/coherence.ts`. Key and pool services report committed
mutations before mapping their responses; the composition root invalidates authorization or awaits
the catalog barrier. Services do not know which caches those callbacks reach. Their row, related
scope/membership rows and redacted audit events commit in one repository-owned transaction, and
response construction uses the captured committed data without another database read.

### The composition root

Every long-lived object in the process is built in **one place** — `apps/api/src/composition/` —
and injected downward. It is not ceremony; it exists so the two things that must be true of this
system can be *seen* in one place rather than inferred from twenty:

1. **Nothing on the request path touches Postgres.** A repository handed to a data-plane object is
   always a background caller — the catalog loader, the usage flusher, the key-cache miss path.
   That is auditable at a glance here and nowhere else.
2. **The two credential planes never meet.** Admin services and the data plane are built from the
   same repositories but wired into disjoint routers behind disjoint guards.

`createApp` stays a pure factory a test calls with stubs; composition is the production wiring and
the only place a `Database` becomes a service. It also owns start and stop: the catalog is loaded
and the background writers are running *before* the listener opens, and on shutdown the queue is
flushed before the connection it needs is closed. The flush is reached by a **bounded drain**:
`/readyz` starts refusing, the listener closes, the config-dir accounts go to the next process,
in-flight responses get `SHUTDOWN_DRAIN_MS` to finish, and then the flush runs whether or not they did — an unbounded wait would hand the exit to
the orchestrator's `SIGKILL` and lose the queue along with the streams. The pool close that follows
is bounded too, by `DB_POOL_CLOSE_TIMEOUT_SECONDS`, so a wedged query cannot hold the exit open past
work the flush has already written
([09-deployment.md](09-deployment.md#shutdown--draining)).

The [scheduler](#background-work-and-scheduling) uses a dedicated bounded auxiliary pool for
session advisory locks. Task repositories and writers retain the main pool, so a valid main pool
of one connection remains usable while a task owns its lock. Timers arm synchronously at boot. Local session capacity reports `skipped_capacity` and retries
after `SCHEDULER_LOCAL_CAPACITY_RETRY_MS`; held task exclusion reports `skipped_locked` and keeps
its normal jittered interval.
Shutdown stops background producers within their configured bounds, closes the auxiliary lock
resources, and then runs the usage, quota and status final drains in parallel while the main pool
remains alive. `BACKGROUND_SHUTDOWN_DRAIN_MS` bounds the hand-over, scheduler and writer drains; credential
refresh and recovery coordination retain their own stop budgets. These are separate phase bounds,
not one whole-runtime deadline. An unresolved acknowledgement is
reported as uncertain rather than durable. Admission closes before joining the current batch,
and one final pass handles facts queued during that batch. A failed status write retains its
original lifecycle, credential and recovery-generation observation; a local forget fence prevents
it from resurrecting a verdict after reset.

Claude account deletion commits the row removal before filesystem cleanup. It publishes a
permanent account tombstone and closes local login admission, then crosses the catalog/session
barrier before bounded cancellation and cleanup. Optional audit failure cannot prevent those
steps. The deletion response distinguishes removed credentials from deferred cleanup without
exposing directory paths or owner identity. A login admitted before deletion is cancelled even
while its URL is pending; its later URL cannot be registered for the deleted account. Known
owner exit is awaited in the concurrent producer shutdown phase, while the first phase only
closes admission and requests cancellation.

Session invalidation revokes only the deleted account’s active turn and queued-write leases.
Unrelated accounts continue to remember their bindings, and null-account clears remain valid.
Reads whose account is unknown until the DB response use sequence tickets and bounded deletion
history, pruned as those reads settle. Under history pressure, older unknown reads fail closed;
that fallback does not cancel unrelated admitted turns or queued writes. No permanent in-memory
account tombstone map grows with every deletion.

CLI construction first registers an idle guardian. After SDK concurrency and credential waits,
its preparation handshake reacquires the stable account lock and refuses a published tombstone.
While that lock remains held, the background path rereads authoritative account identity and
eligibility; abort/readiness checks and the ordinary warm guard run immediately before activation. Preparation failure cannot consume a designated
recovery start. The stable lock covers activation and is released before remote work. Existing
foreign work may remain active after deletion; its durable marker keeps cleanup deferred until
confirmed exit. This does not promise immediate cross-replica cancellation of admitted work.

Ordinary credential metadata read failures retain the existing freshness fail-open behavior.
Failure to acquire durable filesystem ownership fails closed during initial freshness reads,
cold checks and queued refresh polling: no SDK construction or final upstream admission occurs.
It is a router preparation failure (503 with null account attribution), not quota evidence.

Physical cleanup requires shared-volume exclusion and zero durable owner markers. Process owners
register before launch and native supervision tracks descendant quiescence; router metadata work
retains a native hold owner until its file operations settle and explicitly release it; no helper
child exit can retire that owner early. A guardian crash leaves an unknown
marker and cleanup defers. An elapsed timer or an empty local registry cannot prove a foreign
process has exited. A later normal release may permit cleanup, while unknown owners require
explicit evidence before reclamation. This is a safety boundary, not a promise to remove every
crash artifact automatically.

Historical unfinished runs are examined outside the current task lock. Maintenance rotates
through bounded batches of historical task names, including tasks removed from the current
registry, and tries each task's own advisory lock. It captures bounded run IDs under exclusion,
checks the lock-loss signal after the read, and marks only those captured unfinished rows failed.
A late update cannot close a successor created after the snapshot. Live owners remain visible;
interrupted rows become eligible for ordinary finished-run retention.

## Background work and scheduling

All background work runs **in-process, on jittered interval timers, coordinated through Postgres**.
There is no broker, no worker container, and no system cron.

### Architectural decision: no BullMQ, no Redis/Dragonfly

The house default for background jobs is BullMQ on Dragonfly/Redis. This project deliberately
does not use it. The reasoning is recorded here so it is not quietly reinstated later:

| Reason | Detail |
|---|---|
| The deploy story is the product's promise | BullMQ needs Redis/Dragonfly: a third container, a third failure mode, and a third thing to back up, in a product whose install is three env vars and `docker compose up`. See [09-deployment.md](09-deployment.md) |
| The work is not queue-shaped | Everything below is small, periodic, and idempotent. No fan-out, no user-submitted work, no retry-with-backoff across workers, no dead-letter handling. A queue would sit almost empty |
| Postgres is already the coordination point | It is already present, already transactional, already backed up. A broker would buy durability that a table and a lock give for free |

`DEFERRED`: BullMQ + Dragonfly. Revisit only if a genuinely queue-shaped workload appears —
per-request async work, user-triggered long jobs, or fan-out across many workers. Recorded as a
decision in [10-roadmap.md](10-roadmap.md).

### The design

| Rule | Meaning |
|---|---|
| **In-process interval timers, jittered** | Each periodic task is a plain timer inside the router process. Jitter keeps replicas from aligning and keeps sweeps off request spikes and off each other after a restart |
| **One Postgres advisory lock per task** | Before doing work, a task takes `pg_try_advisory_lock` named for that task. No two replicas run the same sweep at once; the others fail the try and skip instantly and cheaply. That is leader election without a leader-election system. The lock ends with the run, so each replica's own timer still runs the task: right for a sweep that also feeds that replica's memory, and harmless for an idempotent one. A task whose run is felt outside (`login_lifetime_watch`, an alert line) sets `oncePerInterval`: under the lock, a timer tick waits out the rest of the interval when a successful run already covers it |
| **Idempotent, resumable, bounded batches** | Every task must be safe to run twice and safe to kill halfway, and must process or delete in fixed-size batches rather than one giant transaction. The data plane must not feel a sweep |
| **Every run has a deadline** | A run past `SCHEDULER_TASK_MAX_RUN_MINUTES` (60) has its signal aborted, is recorded `failed` with `run exceeded <n> ms`, and its advisory lock is released whether or not the task stops. With the default one-connection lock pool, one hung await would otherwise answer every other task `skipped_capacity` until a restart. A throwing tick observer is logged and the timer re-armed, never left disarmed |
| **Restarts spread overdue tasks** | A task resumes from its persisted last run. One already overdue fires at a random point inside its jitter band (`jitterFraction × interval`) rather than at once, so every replica's overdue sweeps do not land in the same millisecond. Orphaned-run maintenance before a tick is single-flighted and spaced by the janitor interval, so one-second capacity retries do not repeat it |
| **Last run and outcome are recorded** | Each run writes a `ScheduledTaskRun` row — task, start, finish, outcome, items processed, error — so the admin UI can say "janitor last ran 4 min ago, deleted 812 rows". **A wedged task is visible rather than silent**, which is the whole point of persisting the record. See [02-domain-model.md](02-domain-model.md) |

### The periodic tasks

Persisted task names and constructed periodic tasks are separate contracts. Migration **0051**
appends `pool_roster_check` to the scheduled-task enum with `IF NOT EXISTS`, preserving every
existing value and run. The derived task-name and run-row types and the generic run repository
can record it, and the task is constructed **only when a deployment roster is configured**
(`POOL_ROSTER_PATH`): a roster check with no roster has nothing to compare. Its cadence is
`POOL_ROSTER_CHECK_INTERVAL_MINUTES` (15) through `poolRosterCheckIntervalMs`, which answers
`null` when no roster is configured and then builds no task at all — a `null` cadence must never
become a `0` ms timer. That cadence deliberately stays out of `scheduledTaskIntervals`, whose
return type still excludes the name: the other tasks always have one, and widening that
record to `Partial` would force every reader of a cadence to handle `undefined`. Like every other
task it runs on a jittered in-process timer under its own `pg_try_advisory_lock`, has a run
deadline, and records its last run and outcome in `ScheduledTaskRun`. It **reads only**: pools,
their memberships and account labels are read and folded against the roster by the pure
`diffRoster`, and every drifted item is one `warn` alert line plus one `router_pool_roster_drift`
series. See
[05-routing-and-failover.md](05-routing-and-failover.md#the-deployment-roster-and-the-check-that-reports-drift)
for the roster and its drift kinds, [08-observability.md](08-observability.md#pool-roster-drift)
for the gauge and the alert condition.

Settings task-health entries require a supplied cadence: names without one are omitted, while
all existing runtime tasks retain their cadences. Supplying a cadence makes the persisted name
eligible for task-health rendering; it does not itself construct or schedule a task.

| Task | Cadence | Notes |
|---|---|---|
| Janitor / retention sweeps | every `JANITOR_INTERVAL_MINUTES`, jittered | Bounded batches; windows in [09-deployment.md](09-deployment.md) |
| Usage rollup (raw → daily aggregates) | hourly | Idempotent per (day, key, account, model) |
| Circuit-breaker half-open probes | when a cooling-down account's reset passes | Not a fixed interval — scheduled per account |
| Cooldown recheck (`cooldown_recheck`) | every `COOLDOWN_RECHECK_INTERVAL_MINUTES` (hourly) | The look an account on a long cooldown gets before its stated reset, because providers do reset windows early. Selects from the live snapshot: a cooldown or spent window that outlasts the next tick, and never `exhausted`, `needs_reauth`, `disabled` or a `credential-rejected` key, checked again at a start guard of its own. A Claude subscription gets the turn-free usage read and no request; an HTTP account gets one minimal real request through "Test now". Success ends the cooldown. A `429` keeps its window readings and drops its verdict, so the stated reset, its source and the failure streak stand. Any other failure settles through the recovery probe's verdict path, so out of credits becomes `exhausted` and a refused token parks. The same task presses "Re-check now" on an `exhausted` account on the bounded re-test clock (`EXHAUSTED_RECHECK_FIRST_MINUTES` doubling, stopping one worst-case `cooldown_recheck` timer-and-two-runs span below `EXHAUSTED_RECHECK_MAX_MINUTES` so actual re-tests stay within the cap), each re-test a `warn` alert line. At most `IDLE_ACCOUNT_PROBE_BATCH_SIZE` accounts per tick, oldest look first. See [05-routing-and-failover.md](05-routing-and-failover.md#the-hourly-cooldown-recheck) |
| Pool roster check (`pool_roster_check`) | every `POOL_ROSTER_CHECK_INTERVAL_MINUTES` (15), jittered; constructed only while `POOL_ROSTER_PATH` is set | The declared roster folded against live state by the pure `diffRoster`: `pool_missing`, `missing_member`, `unexpected_member`, `no_overflow`, `overflow_mismatch`. One `warn` line and one `router_pool_roster_drift` series per drifted item, labels and ids only, never a credential. **Reports; never reconciles** — no Pool, membership or Account is created, edited or deleted, because a drift is the operator's decision. See [05-routing-and-failover.md](05-routing-and-failover.md#the-deployment-roster-and-the-check-that-reports-drift) |
| Empty pool reap (`pool_reap`) | every `POOL_REAP_INTERVAL_MINUTES` (hourly) | Deletes a Pool memberless since `RETENTION_EMPTY_POOL_DAYS` (7) ago by `pools.empty_since`, at most `SWEEP_BATCH_SIZE` a tick, longest-empty first. Revokes a key scoped only to Pools that are all gone; a key with another target just loses the Pool. Each Pool re-checked under its row lock, so a member added since wins. Every deletion and revocation a `warn` alert line. See [02-domain-model.md](02-domain-model.md#pool) |
| Egress proxy check (`egress_proxy_check`) | every `EGRESS_PROXY_CHECK_INTERVAL_MINUTES` (5); built only when the proxy sweep is wired | Asks each assigned egress proxy for a tunnel, at most `EGRESS_PROXY_CHECK_BATCH_SIZE` (50) per tick, longest-unchecked first (accounts a request found unanswered through their proxy ahead of them; such a request also runs the task early, coalesced over `EGRESS_PROXY_NUDGE_DELAY_MS` and never re-checking one account within `EGRESS_PROXY_NUDGE_MIN_GAP_SECONDS`), and repairs a dead one for an account marked `on-failure` ([03-providers.md](03-providers.md#egress-proxy)). Asks a vendor only when one of its proxies is assigned. `itemsProcessed` is accounts checked; `partial` when the batch overflowed, a vendor was unavailable for an `on-failure` account, or shutdown interrupted it |
| Plan quota read (`plan_quota_read`) | every `PLAN_QUOTA_READ_INTERVAL_MINUTES` (15) | Reads a provider's own usage endpoint for accounts whose driver declares one, bounded by `PLAN_QUOTA_READ_BATCH_SIZE`. Advisory: it ranks accounts and, once a real limit refusal names no reset, says how long that cooldown lasts (`routing/plan-reset.ts`); a reading alone never blocks one. Drivers: `opencode-go`, `minimax`, `zai`, `kimi` |
| Balance read (`balance_read`) | every `BALANCE_READ_INTERVAL_MINUTES` (30) | Reads a provider's own prepaid-balance endpoint for accounts whose driver declares one, bounded by `BALANCE_READ_BATCH_SIZE`, into `account_balances` (one row per currency, `fetched_at`). Display only: routing never reads it, a failed read writes nothing. Drivers: `deepseek`. See [03-providers.md](03-providers.md#prepaid-balance-read-off-the-request-path) |
| Quota refresh for subscription accounts | opportunistic, plus a slow floor | Prefer signals already in hand: `rate_limit_event` events arrive on responses we are already making, so an actively used account needs no polling. The floor covers idle accounts; **Re-check now** records manual recovery intent and preserves existing quota evidence — see [05-routing-and-failover.md](05-routing-and-failover.md) |
| Expired OAuth state / PKCE verifier purge | every few minutes | One-shot values, 10-minute TTL |
| Credential sweep + idle-account keepalive | every `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` (6 h); the billed half only with `IDLE_ACCOUNT_PROBE_PAID_TURN=true` | Two halves. The **free** one runs every tick over *every* account holding a CLI-managed credential: `claude auth status`, no provider contact, so an expired Claude subscription reads `needs_reauth` within a day instead of on a client's failed request. The **billed** one is the only task here that spends money: the Agent SDK refreshes a subscription's *access* token only when it runs, so an account traffic has forgotten gets one real request. What neither can do: a subscription's refresh token hard-expires ~30 days after login however much it is used — only a re-login moves that, and the operator reconnects monthly |
| Model catalog refresh (`model_catalog_refresh`) | hourly | Asks each account's upstream what it serves and stores it with each model's context window — the data behind `GET /v1/catalog`. **Free**: a listing costs no tokens and spends no quota window. Then, **add-only** (owner decision 2026-11-30), it extends an HTTP Account's **non-empty** `supportedModels` with the ids the provider newly lists, through the one list writer (source `catalog-sweep`, audited): never a removal, never an id in `supported_models_removed`, never a write onto an empty (passthrough) list, never a Claude subscription, on a `declared`-sweep provider only newer versions of the models the Account names, and not for an Account whose `auto_add_models` is off. Last, it finds models newer than the image on subscriptions, which have no listing to read: the one step that can spend, at most `MODEL_DISCOVERY_TRIES_PER_DAY` smallest requests a day, claimed one by one in `model_tries` so no two replicas send the same one ([03-providers.md](03-providers.md#a-model-newer-than-this-image)). See [05-routing-and-failover.md](05-routing-and-failover.md#every-write-to-supportedmodels-goes-through-one-function). Ordered by the **later of the account's last catalog write and its last attempt**, so a fleet larger than one batch rotates instead of starving its tail — and an endpoint whose listing always fails or is always skipped rotates with the rest instead of holding the front of every batch. The attempt history is **durable in Postgres** (`model_catalog_attempts.last_attempted_at`, migration 0039, additive-only), so the rotation is **shared across replicas and survives restarts**: whichever replica wins the tick continues the queue the previous winner left |
| Agent-SDK transcript sweep | every `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES`, jittered | Removes the `<session>.jsonl` and `<session>/` artifacts the `claude` CLI leaves under each Account's `CLAUDE_CONFIG_DIR` once older than `RETENTION_SDK_TRANSCRIPT_HOURS`. Bounded batch, oldest first, pure plan; only those two shapes are ever candidates in a directory that also holds live credentials. A resume onto a swept transcript is a `stale-session` replay, never a failed request |
| Weekly usage report (`usage_weekly_report`) | every `USAGE_REPORT_INTERVAL_MINUTES` (hourly) checks; generates **once per UTC Monday-to-Monday week** | Runs when the **anchor** has passed (the latest Monday 00:00 UTC + `USAGE_REPORT_WEEKDAY` + `USAGE_REPORT_HOUR_UTC` + `USAGE_REPORT_SETTLE_MINUTES`) and the last complete week has no `usage_reports` row, then builds and stores that one week. Three missed weeks make one late report, for the latest week. Idempotent three ways: an `exists` check, `INSERT ... ON CONFLICT (period_start) DO NOTHING`, and the advisory lock. The settle margin exists because usage rows are dated by attempt start and written off-path, so an attempt still streaming at Monday 00:00 lands minutes later; the stored report is never regenerated. Boot refuses a schedule whose remaining firing window is not longer than one slowest jittered tick (it could skip the week). The same task delivers it to Discord and retries on every tick until it is sent or `failed`. See [08-observability.md](08-observability.md#weekly-usage-report) |

### Credential refresh is not a cron job

This is the part that is easy to get wrong, so it is stated as a rule rather than left implied.

| Rule | Meaning |
|---|---|
| **Per-account and expiry-driven** | Each OAuth account schedules its **own** refresh at a fraction of its remaining token lifetime — well before expiry, and never inside a request that took a `401` — and re-schedules each time a new token lands. A fixed poll across all accounts is both wasteful and too late for a short-lived token |
| **Single-flight per account** | Concurrent triggers for one account — its timer, a re-arm after a login or an operator's edit, an operator's re-check — await the same in-flight promise. A dedicated off-path PostgreSQL advisory lock excludes concurrent refresh exchanges across replicas; its owner rereads current ciphertext before exchange and commits once by ciphertext CAS. This does not guarantee remote exactly-once rotation after a lost issuer response. **The request path is not one of those triggers**: a request never waits on a refresh, because the chain has already walked to the next account and no blocking I/O belongs on that path |
| **A failed refresh does not fail requests** | The account moves to `needs_reauth`, drops out of routing, and surfaces in the admin UI. Retries back off and then stop, rather than hammering the provider |
| **An auth failure earns one refresh before `needs_reauth` sticks** | A provider can refuse a token its stored expiry says is good (prod, 2026-11-06: `401` "Your authentication token has expired", expiry a week out), so the expiry timer never fires. The status writer's committed `needs_reauth` starts `refreshNow`, off the request path, on the replica whose write won. Success replaces the grant and ends `needs_reauth` in one transaction; failure stays parked, audited. **One per credential generation**: `accounts.auth_refresh_spent_on` holds the fingerprint of the credential whose attempt is used. A failed attempt spends the credential it ran on, and a credential a parked refresh produced is born spent, so a provider refusing every token costs one refresh, not one per `401`. Any other credential write (a sign-in, an expiry refresh) changes the fingerprint and ends the spend. An account parked with no spend recorded gets its attempt at boot, and **Re-check now** on a parked account buys one more. Claude subscriptions stay out: their refresh tokens are the SDK's. Known limits: the revival's audit row is written outside the revive transaction, so a crash between the commit and the audit leaves a revived account with no row; a token endpoint down past the retry budget spends the attempt until an operator's Re-check; and a transient edge `401`/`403` parks an OAuth account like a real refusal, which on a cooling account drops its stated reset — except a Codex `401` naming its token validator's own `429`/`5xx`, which is `overloaded` ([05](05-routing-and-failover.md)). A park whose refresh does not run logs why (`cause: refresh-spent` or `not-router-owned`), so a spent refresh is never silent |
| **Claude subscription accounts have no router-managed token lifecycle at all** | Their credentials live inside that Account's `CLAUDE_CONFIG_DIR` and are refreshed by the Agent SDK / `claude` CLI. **The router never schedules, mints, or writes those tokens.** Our only job is to notice an SDK-reported auth failure and mark the account `needs_reauth`. Any doc or code describing a refresh timer for a Claude subscription is wrong — see [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) |

## SOLID / SRP rules

| Principle | Concrete rule here |
|---|---|
| Single responsibility | Files ≤ 300 LOC, split by responsibility, not by size. One module, one reason to change: `services/<domain>/<verb>.ts` — `services/keys/scope.ts`, `services/accounts/remove.ts`. |
| Open / closed | Provider drivers sit behind one interface. Adding a provider is adding one file in `providers/`, touching nothing else. |
| Liskov substitution | Every driver honors the same contract — same error types, same streaming shape — so routing can substitute any candidate Account for any other without special-casing. |
| Interface segregation | Thin routes, fat services: a route does parse → validate → call one service → render, and depends only on that service's signature. Zero business logic in a handler. |
| Dependency inversion | Pure core: routing selection, protocol translation, and quota math are pure functions; clocks and stores are injected. Repositories are an interface, not a database. |
| Error discipline | Custom error classes, never generic. `RouterError` base → `NoHealthyAccountError`, `QuotaExhaustedError`, `UpstreamTimeoutError`, `KeyRevokedError`, `CredentialDecryptError`. Each maps to one stable HTTP code. |
| Restraint | No premature abstraction. The second real implementation earns the interface. |

## Extension points

**Adding a provider** — see [03-providers.md](03-providers.md) for the driver contract.

0. **Pick the shape.** An **HTTP driver** covers everything that speaks a wire protocol over HTTP
   (API keys, OpenRouter, z.ai, Kimi, MiniMax, Codex, any compatible endpoint) — that is the default
   and the rest of this recipe. The **SDK driver** shape exists for exactly one case today, Claude
   subscriptions, and is described in [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md); a new
   provider takes it only if its vendor ships a first-party programmatic client that must own
   authentication. Both shapes satisfy the same interface, so nothing above the driver changes.
1. Add one file under `apps/api/src/providers/drivers/` implementing the driver interface.
2. Register its id in the static provider registry.
3. Pin its constants (endpoints, client id, scopes, required headers) in that same file, each with a
   comment recording where the value came from and what breaks if the provider changes it.
4. Classify its failure signals: which status + error body means `cooling_down` (a window that
   refills) and which means `exhausted` (a balance that does not), and where its reset timestamp
   comes from — see [05-routing-and-failover.md](05-routing-and-failover.md).
5. Add the provider to the admin UI's account-add form options.
6. Add a driver test against a mocked upstream. Nothing else changes.

**Adding a load-balancing policy** — see [05-routing-and-failover.md](05-routing-and-failover.md).

1. Add one pure selection function under `apps/api/src/services/routing/policies/`.
2. Register it in the policy registry and extend the policy enum in `packages/core`.
3. Expose it in the Pool settings screen.
4. Add unit tests — no mocks required, the function is pure.

**Adding an ingress dialect** — see [06-protocol-translation.md](06-protocol-translation.md).

1. Add the route under `apps/api/src/routes/v1/` with its Zod request schema.
2. Add the dialect's row and column to the translation matrix in `services/translate/`.
3. Declare which same-dialect provider drivers get passthrough.
4. Document the lossy edges for each new cross-dialect pair.

## Testing tiers

| Tier | Scope | Rule | Runner |
|---|---|---|---|
| Unit | Routing selection, translation, quota math, redaction, fingerprinting | Pure, no I/O, no mocks, no clock | `bun test` |
| Integration | HTTP in, mocked upstream out | Real Hono + a real disposable Postgres, upstreams stubbed | `bun test` |
| Contract | Provider drivers against recorded upstream responses | One per driver, both shapes: HTTP drivers against recorded responses, the SDK driver against a recorded SDK event stream | `bun test` |
| Boot | Zod env validation, encryption key presence, migrations applied | Bad config or a failed migration must exit non-zero naming the cause | `bun test` |

### OAuth account lifecycle coherence

Each account carries private cumulative lifecycle, full-health recovery, and authentication recovery versions. Authorized status/credential intents increment lifecycle once; explicit enable/recheck increments full-health recovery, while successful authorization or manual credential replacement increments authentication recovery. Separate recovery counters preserve intermediate intent when a replica skips catalog versions. Routine token refresh preserves all versions and current configured status. Reads never infer these facts from updatedAt.

A routing attempt captures the durable lifecycle, ciphertext and configured status before calling upstream. Delayed results and queued persistence use that observation, so old authentication failures cannot undo reconnect or operator disable. Account mutations await local catalog installation before audit and response work. Other replicas reconcile on their next existing catalog refresh; this does not promise instantaneous fleet propagation. Global recovery probe admission and persisted quota recovery remain a separate change.

An exhausted account may still refresh its credential successfully without clearing its billing or quota verdict. If its refresh is permanently refused, or transient failures consume `OAUTH_REFRESH_MAX_ATTEMPTS`, automatic refresh of that unchanged grant pauses without changing the exhausted status or inventing an audit transition. An explicit lifecycle recovery or a replacement credential resumes scheduling; an unchanged catalog synchronization does not retry the failed grant. Superseded failure observations and missed status CAS updates reschedule at the configured minimum delay rather than immediately exchanging again.

A temporary database read or lock-admission failure before the issuer exchange keeps the timer at the configured minimum delay. An exception after the exchange may mean the issuer already rotated the grant, so the unchanged ciphertext is quarantined for the lifetime of the process, including rechecks, disable/enable, and refresher stop/start. Only an authoritative replacement credential or account deletion clears that quarantine; operators must reauthorize the account if writeback remains uncertain. This quarantine is not durable across a process restart during a database outage. Final reconciliation may schedule a newly committed credential if writeback succeeded despite an acknowledgment error; a newer authorization's timer is preserved. Persistence and remote execution are uncertain across that failure boundary, and no exactly-once guarantee is claimed.

Credential refresh shutdown uses the existing `SHUTDOWN_DRAIN_MS` budget as well as HTTP draining. Within that bound, a known parsed rotated grant may finish its credential CAS while the main database pool remains alive. If the deadline expires, shutdown logs that persistence is uncertain and never retries the exchange, then closes the auxiliary refresh-lock pool and main pool. Scheduler and usage/quota/status draining have separate background shutdown bounds; none of these bounds promises persistence after a deadline expires.
