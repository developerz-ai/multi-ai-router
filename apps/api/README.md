# `@multi-ai-router/api`

The router itself: the Hono server every client and the admin SPA talk to.

## What it owns

| Owns | Does not belong here |
|---|---|
| The HTTP surface — routes, middleware, request id, error rendering, SSE relay | Business logic. A route calls one service; the service holds the rules |
| Both auth planes: admin session cookie + CSRF (`/api/admin/**`), router-key verification (`/v1/**`) | SQL. Repositories in [`packages/db`](../../packages/db) are the only place with queries |
| Zod validation of the environment and of every client request | Domain types and the `RouterError` hierarchy — those come from [`packages/core`](../../packages/core) |
| The boot sequence: validate, migrate, connect, serve | Anything that must run without an HTTP request. Scheduler tasks are services, not routes |

Two CLAUDE.md rules govern everything below. **Routes are thin** — parse → validate → call one
service → render, with zero business logic in a handler. **Transport is the only layer that
touches Hono** — no service, driver, or repository imports the framework or sees a `Context`, so
`src/services/**` takes plain values and returns plain values.

## Layout

| Path under `src/` | What lives there |
|---|---|
| `main.ts`, `boot.ts` | The only modules that boot. Nothing imports `main.ts` |
| `composition/` | `createRuntime()`: every long-lived object, built once and injected down |
| `app.ts` | `createApp()`: a pure factory, no listener, no side effects |
| `config/` | The Zod env schema, `parseEnv()`, and the parsed `Env` type |
| `middleware/`, `errors/`, `logging/` | Request id, auth guards, error rendering, structured logs and the tested redactor |
| `routes/` | `/healthz`, `/readyz`, `/metrics`, `admin/` (`/api/admin/**`), `v1/` (the data plane), the console's static files |
| `providers/` | One driver per upstream behind one interface, plus the Claude SDK and fast transports |
| `services/` | The rules, by domain. The request path is `dataplane/`; selection is `routing/`, conversion is `translate/`, both pure |
| `scheduler/` | The in-process periodic tasks and the advisory lock each one runs under |
| `observability/` | The Prometheus registry and its series |

Tests: `test/unit/` is pure; `test/integration/` drives the real app with stubbed upstreams;
`test/support/` holds the in-memory stores and the per-worker database gate.

## Boot sequence

Ordered, and the order is the point — **this is the part not to break.**

| # | Step | Rule |
|---|---|---|
| 1 | Parse the environment | Invalid → every offending variable on stderr, exit non-zero |
| 2 | Run migrations | **Before the listener opens.** Idempotent and advisory-locked, so two replicas starting together converge |
| 3 | Open the database pool | One handle, owned by `main.ts`, closed last |
| 4 | Check that an admin can sign in | OIDC or a local password must exist, or boot refuses |
| 5 | `createRuntime()`, then `await runtime.start()` | Warm caches are loaded before the first request, not by it |
| 6 | `createApp()`, then `Bun.serve()` | On `SIGTERM`: stop being ready, drain responses, flush the usage queue, close the pool |

A bad environment or a failed migration **exits non-zero naming the cause** and never starts
degraded — a router answering on a half-migrated schema is worse than one that is down.

## Reference

Kept in one place each, so this page cannot disagree with them:

| Question | Page |
|---|---|
| Endpoints, credentials and refusals | [04-api-keys-and-access.md](../../docs/idea/04-api-keys-and-access.md) |
| Health, readiness and metrics | [08-observability.md](../../docs/idea/08-observability.md) |
| Every environment variable, its default and what `0` means | [09-deployment.md](../../docs/idea/09-deployment.md) |
| Which requests pass through, translate or are refused | [06-protocol-translation.md](../../docs/idea/06-protocol-translation.md) |
| Claude subscriptions | [claude-fast-mode.md](../../docs/idea/claude-fast-mode.md), [11-anthropic-agent-sdk.md](../../docs/idea/11-anthropic-agent-sdk.md) |

## Working on it

`bin/` is the interface — never write an ad-hoc invocation where a wrapper exists.

| Task | Command |
|---|---|
| Fresh clone → running stack | `bin/setup` |
| Each session | `bin/dev` |
| Before committing | `bin/check` (the offline CI jobs: lint → typecheck → test → build). The `advisory` and `ui-geometry` gates need the network or a browser, so they run in CI only |
| One suite | `bin/test apps/api` · one pattern: `bin/test <pattern>` |
| Dev database | `bin/db psql` · `bin/db migrate` · `bin/db reset` |

## Testing

| Tier | Scope |
|---|---|
| `test/unit/` | Pure. `parseEnv`, error rendering, redaction, routing selection and policies, driver headers + failure classification, rate-limit parsing, key scope, usage queue and token math, admin services over the memory store. No I/O, no mocks |
| `test/integration/` | The **real** app through `app.request(...)`: health, readiness, 404 shapes, a thrown `RouterError` becoming its documented status, the admin API end to end, and the data plane against a stubbed `fetch` |

Most integration tests use the in-memory stores in `test/support/`. The ones that exercise SQL need
`DATABASE_URL`; each test worker gets a database of its own.

**The test and smoke trees are type-checked too.** The production project keeps `rootDir` at `src`,
so `tsc --build` alone still covers `src/` only. A second, no-emit project —
`apps/api/tsconfig.tests.json` — includes every `.ts` under `test/` and `smoke/`, inherits the same
strictness from `tsconfig.base.json` and emits nothing; a module it pulls in transitively (a bench
helper, a `packages/db` test helper) is checked as well, because that project sets no `rootDir`.
`bun run typecheck` runs the solution build first and that project second, and `bin/check` reaches
it through `bin/lint`, so a type error in a test file fails the gate. `bun test` is what *runs* the
tests — Bun strips types at runtime and never type-checks them.
`test/unit/typecheck-coverage.test.ts` pins the coverage: every discovered test and smoke file must
be in the project, and the gate wiring must stay.

**No test hits a real provider, ever** — the upstream is an injected `fetch`, and the Agent SDK is
stubbed at the `query()` boundary.

## Gotchas

| Gotcha | What it means for you |
|---|---|
| The dialect shapes the body, never the status | `dialectForPath` picks the Anthropic shape for `/v1/messages` and the OpenAI shapes for the rest. The **status and code come from the `RouterError` instance** (`packages/core` owns that table) — never re-derive one from the route |
| The logger redacts by default | A new field carrying a secret must be added to the deny list in `logging/redact.ts`. Anything not deny-listed is logged verbatim apart from secret-shaped values (`mar_live_…`, `sk-…`, `Bearer …`) |
| A supplied request id is only reused if it is safe | `x-request-id` must match `^[A-Za-z0-9_.:-]{1,128}$`; anything else gets a fresh UUID, so a caller cannot inject into a header or a log line |
| An unknown throw is always a bare 500 | Only a `RouterError` message reaches the client. Everything else renders `Internal server error`, with the real detail on the log line |
| `createApp()` has no side effects | No listener, no timer, no `process.env`. If a change needs one, it belongs in `composition/` or `main.ts` — otherwise every test starts booting the world |
| An admin write must reach the request path before the response is written | The CRUD services are plain and know nothing about caches. The decorators in `services/admin/coherence.ts` refresh the catalog or invalidate the key **on success only**, and are awaited. A new mutating method that skips them ships a console that returns `201` for an account the next request cannot route to |
| Admin failures are `AdminResult`, not `RouterError` | Every core error class is a *data-plane* outcome with a fixed status. "That pool id does not exist" is none of them. Return `invalid` / `notFound` / `conflict` and let `routes/admin/render.ts` put it on the wire |
| A new usage column lowers the batch ceiling | `USAGE_BATCH_SIZE` (`200`) is refused above 2340: one row binds 28 of the 65535 parameters Postgres allows per statement |
| Revealing a key is a `POST` | It is the only endpoint that returns a live credential, so it takes the mutating-method path and the CSRF token. Never add a `GET` that returns one |

## See also

- [`../../docs/idea/01-architecture.md`](../../docs/idea/01-architecture.md) — request lifecycle, layering, dependency rules, the performance budget
- [`../../docs/idea/04-api-keys-and-access.md`](../../docs/idea/04-api-keys-and-access.md) — the two auth planes, key format, scope enforcement
- [`../../docs/idea/09-deployment.md`](../../docs/idea/09-deployment.md) — the full env reference, migrations at boot, troubleshooting
