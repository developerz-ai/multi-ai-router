# Routing and Failover

Status: **implemented** in `apps/api/src/services/routing/` — scope intersection, the candidate
filter, all seven policies, overflow, bounded failover, and the circuit breaker, all as pure functions
over an injected snapshot. Also built: persisted quota-window state (`packages/db/src/schema/quota-windows.ts`,
kept fresh by the `quota-floor` scheduled task), the half-open recovery probe (manual **Re-check now**,
`services/accounts/recheck.ts`, sharing its one code path with the automatic transition), and the
persisted Session→Account binding the Agent-SDK path needs (`providers/claude-sdk/session/store.ts`).

> **The client picks the model. The router picks the account.**

Everything below is the second half of that sentence. Selection never reads the prompt, never
re-ranks the model, and never substitutes a cheaper one.

## The normal shape of a pool

A pool is usually **many accounts of the same provider**, not one account per provider:
five Claude Max subscriptions, three z.ai keys, two ChatGPT subscriptions, one OpenRouter key —
side by side, distinguished by `label`. Every rule on this page operates over that shape. Five
Claude subs means five independent quota windows, and that is precisely what makes these
policies worth having. Nothing here assumes one account per provider.

## The selection chain

```
  request + router key
          │
          ▼
  1. RESOLVE SCOPE     key scope → all | pool(s) | explicit account list
          │
          ▼
  2. INTERSECT         key scope ∩ pool membership → candidate set
          │            (never a union, never widened)
          ▼
  3. FILTER            drop: disabled · cooling_down · exhausted · needs_reauth
          │                  no quota headroom · model unsupported
          ▼
     candidates == 0? ──yes──▶  specific error by cause:
          │no                    429 + Retry-After · 402 · 403
          ▼
  4. POLICY            sticky | round-robin | weighted
          │            least-used | priority-failover | quota-aware
          ▼
     ordered candidate list  ─────────────┐
          │                               │
          ▼                               │
  5. ATTEMPT           dispatch to head   │
          │                               │
     ┌────┴─────┐                         │
     │          │                         │
  success   retryable failure ────────────┘ next candidate,
     │      (429 / 5xx / connect)           bounded attempts
     │          │
     │          └──▶ 6. CIRCUIT BREAKER  cooling_down until reset,
     ▼                                    or exhausted (no timer)
  response (streamed byte-for-byte on the passthrough path)
```

| Step | Input | Output | Pure? |
|---|---|---|---|
| 1 Resolve scope | key | `all` / pool set / account set | yes |
| 2 Intersect | scope + pool membership | candidate accounts | yes |
| 3 Filter | candidates + health snapshot + requested model | eligible accounts | yes |
| 4 Policy | eligible accounts + session key + **existing Session → Account binding** + policy | ordered list | yes |
| 5 Attempt | ordered list | response, or next attempt | no (I/O) |
| 6 Circuit breaker | failure + parsed rate-limit signal | new health state | yes |

Step 4 takes any existing Session → Account binding as an input because on the Claude subscription
path that binding is authoritative, not a preference — see
[`sticky`](#sticky-default--session-affinity) below. It stays a pure function: the binding arrives
in the snapshot like everything else.

Every step but 5 is a **pure function over an injected health snapshot**. No clock, no store, no
network — the clock and the snapshot are arguments. That is what makes routing unit-testable with
zero mocks: build a snapshot, call the function, assert the choice.

**It is also what keeps it cheap.** The router is in the hot path of every request every
developer and every agent makes, so selection is held to a hard overhead budget: the math is
allocation-light (rendezvous hashing over a small candidate array), does **no I/O**, and takes
**no locks on the read path**. Account health and quota state are served from in-memory caches
kept warm by upstream responses and the scheduler — **never a database query on the critical
path**. See [09-deployment.md](09-deployment.md) for the budget and the
`router_overhead_seconds` metric that guards it.

## Scope intersection — before anything else

The presenting key's scope (`all`, one or more Pools, or an explicit Account list — see
[04-api-keys-and-access.md](04-api-keys-and-access.md)) is applied **first**, and it is an
**intersection**, never a union:

```
candidates = pool_members ∩ key_scope
```

| Rule | Statement |
|---|---|
| Both must admit | An Account is a candidate only if the pool contains it *and* the key's scope allows it. |
| Never widened | No policy, no failover step, no "everything else is down" condition ever reaches outside the scope. There is no setting that relaxes it. |
| Precedes policy | The policy in step 4 only ever sees in-scope accounts, so it cannot prefer one that isn't. |
| Empty means error | An empty intersection is a clear, specific failure naming the reason — never a silent fallback to a broader set. Codes below. |

A key scoped to explicit Accounts ignores pool membership entirely; that list *is* the candidate
set, and the pool's policy still orders it.

## Candidate filtering

Of the in-scope candidates, an account survives only if **all** of these hold:

| Rule | Dropped when |
|---|---|
| **Active** | status is `disabled`, `needs_reauth`, `cooling_down`, or `exhausted` |
| **Not cooling down** | the breaker's reset instant is still in the future |
| **Not out of credits** | the account is `exhausted` — a hard stop with no timer, see below |
| **Quota headroom** | a live quota signal reports the relevant window exhausted (see [03-providers.md](03-providers.md)) |
| **Supports the model** | the requested model — after alias mapping — is outside the account's explicit model set, or, with no explicit set, outside its provider's model family |

A quota window is spent **for the model it meters**. `five_hour`, `seven_day`, `overage` and
`spend_limit` meter every model. `seven_day_opus` meters names matching `opus` and
`seven_day_sonnet` names matching `sonnet`, matched on the upstream name after the alias map
(`routing/quota.ts`). A spent Opus window drops the account for Opus alone, until that window's reset;
Sonnet and Haiku keep being served by it (T3 in the worked example). Every question asked of the account as a whole —
live health, the recovery reopen sweep, the dispatch guard, background admission, the hourly
`cooldown_recheck` — reads only the account-wide windows, so a family window never holds the account
out, never makes it due for a recheck, and never keeps a reread from reopening it. Through 2.76.1
`findSpentWindow` ignored the model and a spent Opus window dropped the account for everything.

An account with **no** declared model set falls back to its **provider's model family**
(`routing/model-family.ts`): anchored name patterns the driver declares as `modelFamily`. Only a
single-vendor upstream declares one — today a Claude subscription (`claude-*`, the CLI's aliases
`opus` `sonnet` `haiku` `fable` `best` `default` `opusplan`, each with an optional `[1m]`-style tag)
and a ChatGPT/Codex subscription (`gpt-*`, `codex-*`, `o<digit>…`, per codex-rs's model slugs). One
aggregator declares a shape instead of a vendor: OpenRouter's ids are all `vendor/model`, so a bare
name never selects it. Without that, `k3` with its Kimi account cooling went to OpenRouter as the
only candidate left, and the client read `400 k3 is not a valid model ID` rather than Kimi's `429`
(prod, 2026-11-02). A provider that declares no family — an OpenAI-compatible base URL, z.ai, every
other API-key driver — keeps the old rule: unknown means passthrough, not exclusion. An explicit
`supportedModels` always replaces the family, in both directions. The family only narrows the
candidate set; it never renames a model or picks one (non-negotiable 4). Why it exists: one key
scoped to Claude subscriptions, a ChatGPT subscription and Chinese-model accounts, all
undeclared, routed `gpt-5.5` to Claude and `k3` to Claude — an upstream rejection, a struck breaker,
and a session binding pinned to an account that could never serve the conversation (prod,
2026-10-04).

The model check runs **before** every clock-recoverable reason (cooldown, probe in flight, spent
window). An account that cannot serve the model is `model-unsupported`, never "cooling down": the
first reading invalidates a session binding and names a client change, the second would keep the
binding and answer `429` for an account no clock will ever make serve that name.

Among the clock-recoverable reasons, **a clock the provider itself reported outranks the router's
own holds.** A cooldown whose instant is `provider-reported` (not `credential-rejected`) and a spent
quota window whose reset is `provider-reported` are checked *before* the recovery gate
(`probe-in-flight` from a pending/issued recovery generation) and the breaker's half-open probe
hold. Neither hold can bring the account back before the provider's instant, so naming the hold
instead misreports the account: a seven-day window spent until 2026-10-08 read as "settling a
recovery probe, earliest reset <1s (estimated)", the `probe-in-flight` rejection hinted
`cooldown-expired`, a fresh recovery generation spent a probe on a known-spent account every gate
cycle, and a bound session waited on the hold instead of moving (prod, 2026-10-06). The order is
therefore: billing rule → status → model → provider-reported cooldown → provider-reported spent window → recovery
gate → remaining cooldown → probe hold → remaining spent window. Estimated and unknown clocks stay
behind the gates on purpose: re-testing them is what a recovery probe is for, and the designated
permit holder may still bypass exactly the quota revisions its generation captured.

Filtering never falls back to "try it anyway" — an empty candidate set is an honest, specific error,
and which error depends on *why* it is empty. When every in-scope account was dropped as
`model-unsupported` the answer is `404 model_not_found` (wall `scope`), says so in those words and
echoes the client's model name: `no account serves model "glm-5.3" — a client change (3 accounts in
scope: …)`. A `404`, the status both vendors give an unknown model: through 2.55.0 it was a `503`,
which invited retries and paged as a server fault for what is a client change (plan 101, 10.21).

An account that serves the model but **may not be billed for it** is `model-unsupported` too, with the
rule's own sentence (`billing-rule.ts`; the rule is in
[03-providers.md](03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles)).
It is read before the account's status, because no state changes it: read as `exhausted`, the account
would ask for a top-up that serves nobody, and as cooling, for a wait that ends in the same refusal. So
the next account serves, a pool's overflow member is engaged, and a session bound to it moves. Like any
other `model-unsupported` it leaves the answer to the accounts that do serve the model: a cooling one is
still a `429` with its `Retry-After`. Only when every account in scope is `model-unsupported`, one of them
by the rule, is the answer a `400`, not the `404`: coding agents answer a `404` with their own "no such
model" and drop the sentence, and here the model exists.

A model the upstream itself refused as unknown (`model-unsupported`) is learned per account
(`AccountSnapshot.refusedModels`, keyed by the upstream name after alias mapping, each with an
expiry the health store sets) and filtered as `model-unsupported` until it lapses, so a delisted
model stops costing one upstream round trip and one client-visible `404` per request (plan 101,
10.16: 40 such `404`s in 37.5 h on one OpenRouter account).

The same per-account map holds a model the upstream **throttled alone** (`reason: "rate-limited"`):
a `429` the driver scopes to the model (`FailureClassification.modelScoped`, or a model id matching
`HttpDriverConfig.modelScopedRateLimits`) holds that (account, model) pair until the refusal's own
reset, or the breaker's backoff stepped per repeat while the hold stands, and the account's breaker
and limiter reading are left alone (`HealthStore.throttleModel`, `dataplane/health-model-holds.ts`).
The pair is filtered as `cooling-down` with that reset — a `429` + `Retry-After` for that model —
and every other model on the account keeps serving. OpenRouter scopes both its relayed
upstream-provider throttle and every `:free` variant this way; a key-level `429` on a paid model
still cools the account (prod 2026-11-14: one `google/gemma-4-31b-it:free` `429` cooled
`openrouter-dz-coding-30d` and its next, paid, request was refused).

**The hold is the model's pace.** A free tier that throttles softly answers `429` to a share of
requests and `200` to the rest, with no `Retry-After`, and the share rises with the requests started
in the last minute (prod 2026-11-28, one NVIDIA free key: 36% of `/v1/messages` answered `429`; the
`429` rate on one model went from 0.16 with nothing started in the minute before to 0.58 with seven).
So a throttle's strikes outlive its hold: each `429` steps the hold one doubling up the breaker's
backoff schedule, a run of `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP` successes (default 3) on that
pair steps it one down, and the strikes are forgotten only once a whole `ROUTING_MAX_BACKOFF_MS`
span has passed since the last hold lapsed. A lapsed hold refuses nothing; it only remembers. Through 2.82.1 the strikes went
with the hold, so with requests seconds apart every `429` restarted at the first one-second step and
nothing was paced. Interleaved successes do not reset it: a strict alternation still climbs. A
`429` that lands while the hold stands (a request already in flight when it formed) is the same
incident and steps nothing unless it names a reset of its own, and an estimated hold stops at
`ROUTING_MODEL_THROTTLE_WAIT_MS` when that is above zero, so a request can always wait one out
(2.83.0's first hour in prod: holds of two to five minutes, 241 of 756 requests refused on them).

**A throttled model is paced to the requests a minute its vendor takes** (`dataplane/model-pace.ts`).
While a pair holds a throttle entry it records its successes in the trailing minute, counted from the
instant the entry was made. Once that count spans a whole minute, a `429` that follows `n` successes
in it teaches a pace of `n` (never above a pace already learned). Until then the count is a part of
what the vendor took and teaches nothing; the backoff hold alone paces the pair (#772: about 85
requests served in a minute, then two `429`s 1.3 s apart, read as a pace of one and refused the model
for 60 s). A `429` on a minute with no success teaches nothing either, since a soft throttle refuses
some requests on an idle minute and a pace of zero would refuse everything. Once the minute holds `pace` successes (counted at the `429`
that learns the pace too), the pair is held, labeled `estimated`, until the oldest leaves it. That
deadline is not cut to `ROUTING_MODEL_THROTTLE_WAIT_MS`: a pair reopened early draws the same vendor
`429`, so a request that cannot wait for room hears the `429` with its `Retry-After` instead. That
`Retry-After` is the hold's own instant (`estimated`) whenever the vendor's `429` named no reset, not
the generic unknown-reset wait, so the client comes back when the model serves again. A throttle
entry is remembered for at least two minutes past its hold even under a shorter
`ROUTING_MAX_BACKOFF_MS`, or the count would be gone before it spans the minute a `429` learns from.
Each step down of the hold (a run of `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP` successes) lifts the
pace one, so a vendor that raised its limit is found again, and the pace lapses with the strikes. A
served reply whose rate-limit headers read that model's own limiter spent (`remaining: 0`) and name
its refill holds the model to that instant with no strike (`depletedHeld`); one that names no reset
holds nothing, because the router invents none.

**A request waits a model hold out instead of answering `429`.** Within `ROUTING_MODEL_THROTTLE_WAIT_MS`
(default 30000, one budget per chain and one per request's re-selections; `0` disables both):

- a chain whose walk ran out right after such a `429` asks that same account again once the hold it
  just took lapses (`routing/failover-progress.ts`, `waitOutThrottle`), always before a byte is on
  the wire; a hold longer than what is left of the budget is not waited, and the client hears the
  `429` with its `Retry-After`;
- a selection refused while some in-scope account holds the requested model off itself on such a
  hold (`RejectedCandidate.modelHold`) re-selects every `RECOVERY_COORDINATOR_INTERVAL_MS` until the
  hold lapses inside the budget (`dataplane/model-hold-wait.ts`). A provider-reported reset past the
  budget, or any other rejection, is answered at once as before.

The client picks the model (non-negotiable 4): no wait moves a request onto another model. A client
that wants a different model when its pinned one is throttled names it on its next request.

### A model that takes requests and never answers

A host can accept every request for one model, send nothing, and answer its other models at once.
Prod, 2026-12-19 to 26: NVIDIA's free `moonshotai/kimi-k3.1-pro`, in seven pools under the alias `free`,
hung 307 attempts for 861 minutes and answered none. In 268 of them the client gave up first, mostly at
120 or 180 s, which counted as nothing, so the next request asked it again.

So an attempt that ends with **no response byte** is a strike on that (account, model) pair, never on
the account (`routing/hung-model.ts`, kept in `AccountSnapshot.hungModels` by
`dataplane/health-hung-models.ts`):

| How it ended | Counts |
|---|---|
| The router's own deadline, before any output: first byte, total, or headers and then silence | always |
| The client hung up, before the headers or on a stream still empty behind them | after `ROUTING_HUNG_MODEL_AFTER_MS` (60 s) of silence; sooner is never counted |
| The gateway's own `504` | after the same wait. A quick one is the account's failure, as before |

`ROUTING_FAILURE_THRESHOLD` (3) strikes in a row hold the pair for `ROUTING_HUNG_MODEL_HOLD_MS`
(2 min). Then **one** request probes it, taken at attempt time as the account's own probe is
(`dataplane/probe.ts`), while the ones beside it go to the next account. Another hang doubles the hold,
to `ROUTING_HUNG_MODEL_MAX_HOLD_MS` (15 min) at most. The first model output forgets the pair.

- **What was sent before a hold belongs to it.** Such an attempt may end minutes later, even while the
  probe is out or after an answer: it neither starts nor doubles a hold, nor takes the probe's turn.
- **Only an answer clears a strike.** A `429` does not: NVIDIA's limiter answers for a model that hangs.
  That is also why these strikes are kept beside the throttle hold and not in it.
- **What it looks like.** One `model_hung` warn line per hold, and with no other account a `429` whose
  `Retry-After` is the hold's end, or `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` while the probe is out.
- **The account's own state comes first.** One that is cooling or spent says so, with that reset. Before
  both comes the billing rule: an account that may not be billed for the model is no reason to wait.
- **Nobody waits a hold out.** `ROUTING_MODEL_THROTTLE_WAIT_MS` is for a throttle, which ends in an answer.
  A pair that is throttled as well reports whichever of the two ends last.
- **Not judged this way, nor held by it:** a token count, an embedding, and a Claude subscription, whose
  silence is its own process or session. Those stay the account's failure. So does a timeout on an account that is itself on
  trial, which still owes its verdict.

Replayed over the 90 days of rows before it shipped, the rule avoids 541 of 1679 hung attempts (1940
minutes), 258 of kimi's 362 among them, and holds back 305 requests that were answered: 267 of them one
NVIDIA model's, out of its 108,416. It held no model on a flat-rate plan. With two strikes instead of
three, 52 more are avoided and models on the plans reached over HTTP (z.ai's `glm-5.3-flash`, Kimi's
`k3`) start being held.

**No shorter first-byte deadline for `free`.** The first byte of a non-streamed answer is the whole answer,
and that is how nearly every `free` answer in the rows arrived. Gemini's took up to 334 s: a deadline of
240 s would have cut 6% of the ones that came, 120 s 20%, 60 s 35%. A client that waits 120 s needs one
near 60 s to have time left for the next account. No value serves both.

### Context tags — a client hint, not part of the name

Claude Code appends a context-window tag to the model it sends — `opus[1m]`, `claude-opus-5-5[1m]`,
and, when pointed at a non-Claude default, `gpt-6.1-sol[1m]` (`routing/context-tag.ts`: one trailing
bracketed alphanumeric token after a non-empty name). Only the `claude` CLI reads it, so a provider
declares `understandsContextTags` ([03-providers.md](03-providers.md#provider-driver-contract)) and
today only `anthropic-oauth` does: there the tagged name is resolved and sent to `query()` exactly
as today. On every other account, a tagged name the operator neither aliased nor listed verbatim is
resolved **as its base name** — the alias map, `supportedModels` and the model family are all
checked on `gpt-6.1-sol`, and `gpt-6.1-sol` is what goes upstream, including to an Anthropic API key
(the Messages API has no tagged ids). A passthrough body gets this rename through the same single
`model`-span rewrite an alias uses — no re-serialization. It is the same model with the hint
dropped, not a substitution (non-negotiable 4): the resolution carries `strippedContextTag`, the
usage row keeps the client's tagged name beside the upstream base name, and a base name no account
serves is still the `model-unsupported` `404`. Why: `claudes gpt` sent `gpt-6.1-sol[1m]`, and a
ChatGPT account whose discovered list held `gpt-6.1-sol` was refused as `model-unsupported` (prod,
2026-10-04). `GET /v1/models` lists no tagged spellings.

A stripped name differs from the requested one, so it ranks like an alias (below): an account that
reads the tag, and so honors the context hint, goes first.

### Routing variants — served by their base id, sent unchanged

A provider may declare `routingVariants`: suffixes its upstream accepts on any model id to change
only how it routes the request ([03-providers.md](03-providers.md#provider-driver-contract)). Today
only `openrouter` does, with `:floor`, `:nitro`, `:exacto` and `:online`
(openrouter.ai/docs/guides/routing/model-variants, read 2026-11-15: "accepted on every model ID and
never an entry in the models API"). A requested name ending in one is served wherever its base id is
declared in `supportedModels`, and, unlike a context tag, **goes upstream unchanged**, because the
suffix is meaningful there. Catalog variants (`:free`, `:batch`, `:thinking`, `:extended`) are
listed ids of their own and are never stripped; `x:free:nitro` is served where `x:free` is listed.
An unknown base stays `model-unsupported`. Why: a hand-added `deepseek/deepseek-v4.1-flash:floor`
dropped out of `openrouter-dz-coding-30d`'s `supportedModels` when the account was re-listed from
`/models` (2026-11-15 ~05:38Z), and ~2,000 requests over 19 h were refused while the base id sat in
the list. Discovery no longer overwrites: it merges and never removes an id
([below](#every-write-to-supportedmodels-goes-through-one-function)).

### A recovery permit ranks first

A half-open breaker probe ranks behind every healthy account. The holder of this replica's
designated **recovery permit** does the opposite and ranks ahead of them. The coordinator reserves
exactly one attempt per recovery generation, spent by a request or, failing one, by the router's
own probe (below). Ranked last, the
permit expired unused while a healthy account took every request; it was marked `uncertain`,
reissued, and expired again, and the account never came back into rotation (prod, 2026-10-07:
38 permits on one subscription, zero attempts). A failed permit attempt fails over before any byte
reaches the client, so the cost is at most one extra upstream attempt per generation. An honored
binding still outranks it. Recorded as a `recovery-promoted` policy note.

**Under `sticky` the permit is spent only by a session homed on the permit's account** — one whose
rendezvous top among the eligible candidates it already is (it is first by the hash, so nothing
moves). A session homed elsewhere is never dragged onto the recovering account: each such hop cost
the dragged conversation its whole prompt cache, and it hopped back on its next turn. The gate
still has an exit: every account is some sessions' home, and new conversations hash onto it at
`1/N` of traffic; the sessions the permit no longer takes are exactly the ones `sticky` would never
place there. The other policies place without affinity and keep promoting the holder for every
request. Through v2.40.3 every policy promoted the holder for every request, and
the half-open demotion kept a session's own home away until someone else probed it — a transient
`429` cost a conversation two cold prefills (`policies/index.ts`).

### The router sends the recovery probe itself

A permit no client spends never settles: it waits out `RECOVERY_MAXIMUM_OUTCOME_MS` and is marked
`uncertain`, and the next generation needs another client request to demand it. With no traffic, or
a client backing off past that bound, every re-check ended `uncertain` and the account stayed out of
rotation (prod, 2026-11-05: zai and MiniMax, each permit expiring at exactly 600 s with no attempt).
So the router spends the permit itself (`dataplane/recovery-probe.ts`):

| Property | Behavior |
|---|---|
| When | A permit installs on its owner replica and is still unspent after `RECOVERY_REQUEST_WAIT_MS`, the budget a waiting client gets first. A client that takes it inside that budget leaves the router nothing to send; a client arriving after the router took it gets it back (*Gives way*, next row). |
| Gives way | A request the account can serve that has to wait, and finds the router's **own** probe on the wire, cuts it short (`yieldTo`): the probe settles with nothing learned (stored `uncertain`, next generation open at once), and the next permit is held for clients at least `RECOVERY_RETRY_AFTER_MS`. An answer, or an account-wide refusal (a rejected key, a drained balance, the account's own limit), that arrived before the cut still settles the account, and nothing is held back for a client then. Once per request, since one permit is all it can use, and only by a request with enough of its wait left to use it. A probe a client is paying for is never cut short; other requests ride it. The `account.tested` row says `gave_way`. |
| Shutdown | Nothing is offered or sent once issuance closes: the shutdown signal cancels every pending grace timer, and a timer that fires anyway finds the coordinator no longer issuing. |
| Reopen | Each coordinator tick, an expired cooldown with no recovery row or a settled one (`succeeded`, `cancelled`), or a `failed`/`uncertain` recovery, past `nextAllowedAt`, with a usable status (`active`/`cooling_down`), no running breaker clock and no spent window (`recoveryAwaitsProbe`), gets the same `cooldown-expired` automatic request a client's `probe-in-flight` rejection files, provided some usable router key reaches it (an `all` key, a `pools` key naming one of its pools, or an `accounts` key listing it; `recovery-reach.ts`). Key scopes are read only when an account is due, and held for `CATALOG_REFRESH_SECONDS`. |
| What it sends | One "Test now" completion (`services/accounts/test-now.ts`): the model that last completed a chat request on the account, else its declared models (`supported_models`) in the operator's order, and the provider's default (`IDLE_PROBE_MODELS`) only when it declares none. A model whose probe failed is not asked again while another is untried, and once all have failed they take turns, one that refused its ping once per round of the ones that hang or break (`dataplane/recovery-probe-model.ts`; the history is per replica, in memory, and any whole answer clears it) (on a Claude subscription a declared model may cost more than that default for the one probe turn); an account with neither is left to client traffic. A shipped default goes stale when a vendor retires a model (prod 2026-11-05: `MiniMax-M2`, answered `404`). Same transport and `account.tested` audit row as the operator's button, with `trigger: router_recovery` (an operator press is `operator`, the idle sweep `idle_probe`). Not the button's per-account press cooldown: the permit already bounds the probe to one per generation, and a 120 s press cooldown against a 30 s recovery cooldown let the permit expire unspent. A transport that refuses before admission (no driver, no Agent-SDK probe, no config directory, an unresolvable endpoint) spends nothing; the router logs the reason once and offers that account nothing more until its lifecycle changes (a re-check, a credential or config edit). A Claude subscription spends one turn, the turn its first client request would otherwise have spent. |
| Deadline | The longest a client waits on a probe: the larger of `RECOVERY_REQUEST_WAIT_MS` and `RECOVERY_PROBE_WAIT_MS` (30 s), never `UPSTREAM_TIMEOUT_MS`. A one-line ping that outlasts every rider holds the one permit from all of them. A Claude subscription's ping keeps the attempt's own bound: it may queue for a subprocess slot and boot a CLI, and it takes no permit until it sends. |
| Admission | Through the designated start guard a client request uses, run once at the final upstream start: it consumes the permit, so the router and a client can never both spend it. |
| Verdict | An answer settles `succeeded` and records health success. A refusal of the probe's own request (`client-error`, `model-unsupported`) settles `uncertain` with no health verdict: unlike a client's request, whose refusal proves the account served (`chain-recovery.ts`), a refused ping proves only that the endpoint answered. Once every model has refused its ping the router warns with the model and its source and offers that account nothing more until there is a model that has not refused (a client's request was served one, or `supported_models` names a new one), its lifecycle changes (a re-check, a credential or status edit) or the process restarts. A client request, which brings its own model, still recovers it. The permit is single-start, so another model is asked under the next generation, never by a second send. **One model's failure is not the account's while another is untried**: a timeout, a `5xx`, a busy backend, a refused ping, or a limit the provider keeps per model gives the permit back at once and strikes nothing (`recovery-probe-verdict.ts`). From the third model in a row to fail, or with none untried, it is the account's: `failed`, one breaker strike as a recovery probe, and so on for every further failure (a refused ping never counts). A rejected key, a drained balance or an account-wide limit is the account's at once, whatever model was asked. Prod, 2026-12-22: 93 probes in a row asked one hanging model for 300 s each and kept a working account out for 16.5 hours. A spent permit with no verdict back settles `uncertain`. The verdict is recorded before the probe's rate-limit reading is folded, the order the client path uses (`chain-recovery.ts`): folded first, a limiting reading advances the verdict version and the success is refused as stale. |
| Bound | One offer per permit, one permit per generation. A failed probe's breaker clock keeps the account out of the reopen sweep until it elapses, and a provider-reported reset (the HTTP half now folds its rate-limit reading into the health store, as the SDK half always did) keeps it out until the reset. A dead account costs at most three pings, each of another model and after the client's grace (one that refuses every ping as a request costs one per declared model, then none), and is then probed on the breaker's backoff (`ROUTING_BASE_BACKOFF_MS` doubling to `ROUTING_MAX_BACKOFF_MS`), never faster than `RECOVERY_COOLDOWN_MS`: the cadence one persistent client would have driven. |
| Fleet authority | Account breaker clocks, the half-open **probe hold** (`account_breakers.probe_held_until`) and parked status all persist off-path and hydrate through the routing catalog. Postgres checks the persisted deadline at automatic recovery begin and permit issue, so an unexpired durable cooldown cannot be bypassed by a replica missing its local clock, and a probe taken by a request on replica A is refused on replica B until that hold expires or A releases it. **A hold is not a verdict**: it never moves the breaker revision, and a limiter reading that leaves the breaker as it was is not published, so a probe's own bookkeeping never fences its success. A newer verdict still does, and so do the account's own fences: a lifecycle change (disable, credential replacement), a recovery or authentication epoch, or a newer recovery generation. Existing durable recovery generations and single-use permits, not local holds, authorize the designated start. **The bound is one off-path flush plus one catalog refresh**: a hold or cooldown observed on replica A is honoured on replica B within `1.2 × ACCOUNT_STATUS_WRITE_INTERVAL_MS + 1.2 × CATALOG_REFRESH_SECONDS × 1000` plus the two measured durations, the budget in [09-deployment.md](09-deployment.md#breaker-propagation-is-conditional-not-immediate). Deployment still requires one replica for unrelated state. |

### Native before alias

An alias map renames a client's name onto a different model (`claude-opus-5 -> glm-5.2`). When the
eligible set holds accounts that serve the requested name **natively** and accounts that reach it
only through such a rename, the natives rank first and the aliased ones become a failover tail —
after every native account, healthy or half-open probe. Each class keeps the policy's own relative
order, and the rule holds across the key's pools as well as within one. A scope holding only aliased
accounts still routes through them: nothing is dropped, only ordered. An honored binding still
outranks it — the binding is truth. An identity alias (`opus -> opus`) renames nothing and counts as
native. The deferral is recorded as an `aliased-deferred` policy note.

The declared set (`supportedModels`) is stated **upstream-side**, which is why the check runs after
the rename. `GET /v1/models` publishes the requested-side inverse of exactly this check, derived
from the same function rather than restated — see
[06-protocol-translation.md](06-protocol-translation.md#model-names). An operator types the set, or
presses **Discover models**; and since 2026-11-30 (owner decision) the hourly `model_catalog_refresh`
sweep **extends** it with ids the provider newly lists, so a new model is routable without a button.
That timer is **add-only**: a catalog that *replaced* the set would move traffic off an account the
moment a provider retired one name, so the sweep never removes an id, never re-adds one an operator
removed (while `supported_models_removed` remembers it), and never writes onto an **empty** set —
empty is passthrough (or the provider's model family), and a first list would narrow it. Claude
subscriptions and any Account whose `auto_add_models` toggle is off ("Add new models the provider
lists", default on) are skipped.

On a `declared`-sweep provider (OpenRouter) the operator picks the models, so the sweep never copies
the listing. It adds only a **newer version of a model the Account names**
(`services/models/model-line.ts`): `tencent/hy4-flash` brings in `tencent/hy4.1-flash`, and
`…-v4.1-flash-1017` brings in `…-v4.1-flash-1214`. The vendor prefix, the size name and the variant
must be the same, so a bare id never brings in `:free`, `:batch` or `:tee`, and a vendor that renames
a line starts a new one. A dated id counts only by the day the listing gives it (`created`); a
preview, a `latest` alias and an id whose version cannot be told never count; and a version older
than one the Account names stays out. The older version stays on the list. The new name moves no
request: a client has to ask for it, and it is billed at its own price, which the sweep does not
judge.

### The model name `free`

The one name the router resolves to several models, and only because the client asked for that: **`free`** is
"whatever costs nothing, best first". Every other name is one model.

- **Order.** The shipped ranking ([03](03-providers.md#free-models)), smartest first. For each ranked id, one
  ordinary selection: scope, health, per-model holds and the pool's policy, over the accounts whose provider
  gives that id away. The results are concatenated, so a pool's order decides between accounts and the ranking
  decides between models.
- **Never billed.** An account is a candidate for an id only if the ranking says its provider never bills it, no
  alias of the account renames it, and the account declares models or has a provider family (an account that
  accepts every name is no evidence that it carries this one). When every free model has failed, the client gets that
  failure; nothing paid is tried. When no account in scope gives any ranked id away, the `404`
  names `free`, the model the client asked for (through 2.94.0 it named the last ranked id, a model the client never sent).
- **Legs.** "Each attempt is a distinct account" is the chain's rule, and one account offers several free models. So
  the plan is cut into consecutive **legs** of distinct accounts (`dataplane/chain-legs.ts`), each an ordinary chain. A
  plan with no repeat, which is every request naming a real model, is one leg and behaves as it always did.
  Before a later leg the selection runs again, so an account an earlier leg cooled is not asked again.
- **A model that hangs** delays the walk by as long as the client or a deadline waits, three times; then it is held
  and the walk passes it ([above](#a-model-that-takes-requests-and-never-answers)).
- **When it stops.** At the first answer; when the client leaves; when the last leg fails, whose failure the client
  hears; or when two legs refused the request for its own content (`400`, `413`, `422`). Two rather than one,
  because another model may take what the first could not. Once bytes are on the wire nothing is retried.
- **On the record.** Every attempt's row has `model: "free"` and the id tried in `upstream_model`.
- **An operator's alias wins.** If an account in the key's scope aliases `free`, the name is theirs and routes as any alias.
  An alias on an account outside the scope serves nothing for that key, so `free` stays the ranked walk for it, on a
  request and on `GET /v1/models/free` alike (through 2.94.0 any account in the snapshot decided it, for every key).

## The seven load-balancing policies

**This is the centerpiece.** A Pool exists so that N accounts of the same kind behave like one
larger, more reliable account, and the policy is the mechanism that makes that true. Seven of them,
each a different answer to "spread the load how?" — and the default answer is *not* "evenly",
because on Claude subscription pools even spreading is not merely wasteful, it is **incorrect**:
an Agent-SDK session is resumable only on the Account that created it.

> **Every policy respects a live Session → Account binding.** The binding is decided *before* any
> policy runs (`routing/binding.ts`), and `runPolicy` pins a honored binding at the head of whatever
> the policy ordered (`routing/policies/index.ts`). `round-robin`, `weighted`, `least-used`, and
> `quota-aware` therefore never move a bound conversation on a Claude subscription pool: they only
> ever place a Session that has no binding yet, or whose binding was invalidated. Choose among them
> by how you want *new* sessions spread. Pinned by `test/unit/routing/subscription-pool.test.ts` and
> `test/integration/claude-sdk-fleet.test.ts`. See [`sticky`](#sticky-default--session-affinity)
> below and [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §4.

### `sticky` (default) — session affinity

Assigns a session to an account by **rendezvous hashing** (highest random weight): score every
candidate as `hash(session_key ‖ account_id)`, take the highest. The session's account is
whichever candidate wins that comparison.

**The session key**, derived per [02-domain-model.md](02-domain-model.md):

| Order | Source |
|---|---|
| 1 | A **client-supplied session header**, when the client sends one. Authoritative — the client knows its own conversation boundaries better than we can infer them. |
| 2 | Otherwise a router-key-scoped **fingerprint** of at most 1,024 raw bytes from the first nonempty user item; Responses string `input` is also an opening. Leading system/developer/assistant items and appended turns do not contribute. |
| 3 | Without a usable user opening, a fresh per-request key. No durable binding lookup or SDK session mapping is retained. |

The HTTP fingerprint uses raw JSON bytes, including field order, spacing and escapes. Identical
openings under one router key can collide, and reformatted openings can differ; it cannot infer
unique conversation boundaries or a remote working directory. Send an explicit session header
when those boundaries matter. An explicit header remains authoritative even without a user opening.

The same key also names the conversation's **prompt cache** on a surface that keys it per
conversation — by header and body (Codex: `prompt_cache_key` + `session-id`) or by the body alone
(`bodyCacheKey`: `openai-api` on both surfaces, `openrouter`; [06](06-protocol-translation.md)): a
translated request with no caller key is sent `sessionCacheKey(router key, session key)`, so the
fingerprint's collisions carry over — concurrent conversations sharing one opening share one cache
key, as they already share one account. developerz.ai sends `x-session-id` per conversation for
exactly this reason; any client that runs many conversations from one opening should too.

Claude Code's `x-claude-code-session-id` is not a session header in the table above — the CLI
reuses it on auxiliary one-shots and subagents, so it cannot name one conversation by itself. When
present it is mixed into the fingerprint (two CLI sessions with the same opening stop sharing a
key) and marks the client as running its own tool loop, which lets its `tool_result` rounds resume
the SDK session ([11 §4](11-anthropic-agent-sdk.md)).

The fingerprint window skips content blocks whose `text` opens with `<system-reminder>`. Claude
Code leads every opening — the parent conversation's and each subagent's — with reminder blocks
that are identical across one CLI session and longer than the window, so before the skip a parent
and its parallel subagents shared one key and overwrote one another's SDK lineage. The skip is done
by the byte scanner while it streams (no parse): the window is the same bytes with those blocks cut
out. An opening with no reminder block keeps its raw window, so every other client's key is
unchanged; an opening made only of reminders falls back to the raw window.

Sessions are ephemeral and expire on a TTL (see [09-deployment.md](09-deployment.md)); an expired
session simply re-derives and re-hashes, landing on the same account as long as the candidate set
is unchanged.

| Property | Consequence |
|---|---|
| Deterministic | The same session and the same candidate set always produce the same account. |
| **Restart-safe with no stored map** | Stickiness is recomputed, not remembered — for *placement*. Nothing to persist, lose, or corrupt across restarts. On the SDK path this covers only where a new Session lands: the binding of an existing Session is persisted, because a recomputed guess cannot resume an id another Account owns. |
| Minimal disruption | Adding an account only moves the sessions that hash to it; removing one only reassigns *that* account's sessions. Everything else stays put. On the SDK path, bound Sessions do not move at all — they stay put until their binding is invalidated. |
| Self-healing | If an account is filtered out (cooling down, exhausted), a new session lands on the next-highest scorer and returns when the account recovers. For a *bound* SDK session this is not free: landing elsewhere means the binding was invalidated and the conversation restarts. |
| **A half-open home keeps its sessions** | The moment a session's home account is eligible again (cooldown expired, half-open), the home keeps rank 0 for that session instead of being demoted behind healthy accounts — the request *is* the probe, and a failed probe fails over before any byte reaches the client. Other half-open accounts still rank behind every healthy one. A `credential-rejected` home is a re-test of a refused key, not a transient limit, and is demoted like any probe. Recorded as an `affinity-kept` policy note. |

**Why it is the default — the primary reason is correctness, not economics.**

On the **Claude subscription path** ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md)),
a request the Claude Agent SDK serves is *stateful*: the upstream conversation
lives in an SDK session id, and **that id is resumable only on the Account that created it.** Move
a Session to a different Account and the conversation cannot be resumed **at all** — the second
Account has never heard of it. This is not a slower path. It is a broken one.

The cache argument is real but **secondary**: prompt caching is per-account, so an account that has
seen a conversation before serves its next turn warm while a different one must be re-sent the
entire context and charged for it. On the plain HTTP path that is the *whole* cost of hopping —
slower first token, more tokens billed, but a correct answer. On the SDK path there is no answer.

Sticky routing spreads *sessions* across all five Claude subs while pinning each individual
conversation to one of them: the pool is balanced, every conversation stays warm, and every
conversation stays resumable.

#### The Session → Account binding is authoritative state, not a hint

On the SDK path the binding is **persisted and load-bearing** (see
[02-domain-model.md](02-domain-model.md#session)), not a routing preference that a policy may
overrule:

| Rule | Statement |
|---|---|
| **Binding wins over policy** | If a live Session already has an Account, that Account is the choice — for any policy. The policy only ever selects for a Session with no binding yet, or one whose binding was invalidated. |
| **Moving carries the transcript** | A Session moves only by invalidating the mapping: the turn runs on the new Account and, with `CLAUDE_SDK_SESSION_CARRY` on (the default), the SDK transcript is copied there and resumed (`providers/claude-sdk/session-carry.ts`). A carry that cannot happen starts a fresh upstream session and the response says so. |
| **Say so, don't fake it** | A restarted session has lost every prior turn. The router surfaces that — it does **not** silently truncate context, replay a flattened transcript as if it were the real history, or let the client believe the conversation continued. The surface is one response header, **`x-router-session-restart`**, stamped on the turn that answered from a fresh upstream session where a bound one used to be: its value is the invalidation reason (`cooling-down`, `out-of-scope`, `exhausted`, …) or `failover` when a mid-chain hop left the bound account. Clients that resend full history lose no content; the header tells the ones that do not. |
| **Rendezvous is the tiebreak, not the truth** | Hashing decides where a *new* Session lands, and re-derives the same answer after a restart. Where a binding exists, the binding is the truth, because only the storing Account can resume the id. |
| **Fast mode reads no binding for selection** | With `CLAUDE_FAST_MODE=true` a direct-HTTP turn carries its full history, so selection gets no binding; only a turn that falls back to the SDK reads it, and carries or starts fresh if it landed elsewhere ([11 §4](11-anthropic-agent-sdk.md#4-session-management)). |

#### `rebind`: trading resumability for availability, and its two guardrails

A bound account that is merely cooling down normally **blocks** the request: the honest `429` +
`Retry-After`, binding kept, conversation resumable when the clock fixes the account.
`ROUTING_BOUND_ACCOUNT_COOLING_DOWN=rebind` opts a deployment out of the wait: the turn is served
on another eligible account, which **carries** the session's transcript over and resumes it
([11-anthropic-agent-sdk.md §4](11-anthropic-agent-sdk.md#carrying-a-session-to-another-account));
only a carry that cannot happen starts fresh. Two guardrails keep `rebind` from ever being *worse*
than `fail`:

| Guardrail | Statement |
|---|---|
| **A probe in flight never rebinds** | `rebind` fires on `cooling-down` and `quota-window-spent` only. `probe-in-flight` is the router's own hold, seconds long and already settling inside another request — dropping a resumable conversation over it would trade seconds for the whole history. It stays `blocked` whatever the operator configured — unless session carry is on (below). |
| **Never drop the binding on refusal** | Selection refusing a binding changes where *this* turn runs, not where the conversation lives. The row is kept; when every pool account is cooling (one provider, windows depleting together — the common case), the request fails with the same `429`-binding-kept that `fail` produces, and the client's post-reset retry resumes the original session warm. |

#### Session carry moves a blocked binding

The wait behind `blocked` exists to keep the transcript resumable, and with
`CLAUDE_SDK_SESSION_CARRY` on (the default) the transcript follows the turn anyway. So selection
(`carryBoundSessions`, wired from that flag in `composition/dispatch-options.ts`) converts a
`blocked` binding into `invalidated` — same reason, **every** clock-recoverable one including
`probe-in-flight`, whatever `ROUTING_BOUND_ACCOUNT_COOLING_DOWN` says — whenever at least one other
candidate survived filtering. The policy places the turn there, the attempt carries the transcript,
and the orchestrator logs `session binding refused` with that reason exactly as for `rebind`. With
no other eligible candidate the binding stays `blocked`: kept, and the `429` carries the bound
account's own reset. With carry off, behaviour is the `fail`/`rebind` table above. Why: three
`429`s in a row named a "<1s" probe on the bound account while a freshly reconnected subscription
in the same scope sat idle (prod, 2026-10-06).

#### Waiting out the router's own recovery hold

`probe-in-flight` with an `estimated` reset is not a provider verdict: it is a recovery awaiting its permit from the coordinator, or another request's half-open probe. Both settle within a coordinator tick or one request. When a selection fails and at least one rejection is such a hold that can release before the budget runs out, the request does not answer `429`. A session bound to a held account counts the same way; for a blocked binding, only the bound account's own hold counts. The request re-reads the warm snapshot and selects again every `RECOVERY_COORDINATOR_INTERVAL_MS`, for at most `RECOVERY_REQUEST_WAIT_MS` (default 5 s, `0` disables), and is served as soon as the permit lands. The same applies to a chain that sent nothing and ended only because a recovering account's permit or probe belonged to someone else, including when another account in that chain answered a clock-recoverable `429`. Rejections that no short wait can change (provider-reported spent windows, `exhausted`, `needs_reauth`, `disabled`, model-unsupported, a hold whose instant falls past the budget) never start a wait on their own. On give-up the request fails with the error the last selection computed, or with the refusal's `429` (`error.router.signal` `awaiting-recovery-permit`, `reset_source` `estimated`), recording exactly one `UsageRecord` when no attempt did. The client's abort ends the wait. The wait never runs on a request whose first selection succeeded, so it adds no overhead to served traffic.

That refusal's `Retry-After` and `reset_at` are the soonest refused account's probe hold ending (`ROUTING_HALF_OPEN_HOLD_MS`): a held half-open probe's own expiry, or a whole hold from the refusal when only a permit was missing, since the router does not know when another request's permit settles. Through v2.69.0 it was `RECOVERY_RETRY_AFTER_MS` (1 s) with `signal: null`: the request had already waited out its budget, so a client parked until that instant walled again at once (developerz.ai, 2026-11-20: 57 of 212 run errors on one key).

**Riding a probe already on the wire (plan 101, 12.5).** A recovery probe on a slow provider can outlast the budget: one customer deployment on 2026-11-09, a zai probe settled after 21 s while every waiter's 5 s ran out behind it and answered `429` with the account about to serve (14.4k such 429s in 14 days). Past `RECOVERY_REQUEST_WAIT_MS`, a request whose only router-owned obstacle is a `probe-in-flight` account whose permit was issued and is no longer available on this replica — a request holds it, so its outcome is coming — keeps re-selecting on the same cadence, up to `RECOVERY_PROBE_WAIT_MS` from its first pause (absent, or not above the budget, rides nothing). Only another request's probe is ridden: the router's own gives way to the waiting request (*The router sends the recovery probe itself*), which then waits the same way for the permit it freed. The same holds for a chain refused for want of that account's permit. Time asleep in either wait is reported as `recoveryWaitMs` and excluded from `router_overhead_seconds` ([08-observability.md](08-observability.md)).

**Waiting for an account that changes owner.** During a release a config-dir account belongs to the
process before this one until that one lets go of it
([09-deployment.md](09-deployment.md#a-release-under-local-same-node-shared-rwo-volume)). A request
waits for such an account when nothing else can serve it, and also when something else could but the
policy would have picked that account first: the few seconds are not worth moving to one that bills by
the token. Another config-dir account that has already arrived is taken at once. The wait is [30 to
40 s by default](09-deployment.md#how-long-a-request-waits-for-a-config-dir-account), which covers a hand-over
that no open stream and no login in renewal holds up. After it the request takes any account of the
pool that can serve, a metered one included, and fails when there is none; a conversation bound to an
Agent-SDK session never moves to another account. Once a
hand-over should be over, an account still away is passed over without waiting (`request-select.ts`).

The store-side mechanics: the row is never re-pointed by hand. The SDK attempt on the new account
carries the transcript, and its own `remember` re-points the row at the account that actually
served; per-session row writes are ordered so a clear can never land after the bind that
superseded it. A turn served by an HTTP account leaves the row where it was, so a later
subscription turn still carries from the last account that held it.

On the plain **HTTP path** (`anthropic-api`, `openai-api`, OpenRouter, z.ai, …) none of this
applies: every request carries its full history, so stickiness there is purely the cache
optimization it has always been, and hopping accounts is safe.

Trade-off: distribution is even in expectation, not exactly. One heavy session can make its
account the busiest. `least-used` trades that away.

### `round-robin`

Even rotation across the eligible candidates, one placement at a time.

**The counter.** Rotation reads a per-pool counter the dispatcher owns
(`services/dataplane/rotation.ts`): in memory, per replica, keyed by pool so another pool's traffic
never strides this one's rotation, and **advanced only when the policy placed something** — a turn
whose binding was honored chose nothing and does not move it. So on the HTTP path, where no binding
is ever honored, this is per-request rotation; on a Claude subscription pool it is per-*new-session*
rotation: twenty agents starting on six subscriptions land 4·4·3·3·3·3, and each one then stays
where it landed. Before this counter existed nothing set the field, and every rotation policy ran at
`0` — a fixed head, indistinguishable from the pool's declared order.

It advances **once per request, and only for the pool whose group placed the head candidate**: not
for every pool in the key's scope, not on a failed selection, and not again when a request
re-selects while waiting out a recovery hold or retries its chain (plan 101, 03.2). Advancing every
scoped pool let a key scoped to `[A, B]` that was always served by `A` stride `B` by one per request,
so a second key scoped to `[B]` landed on the same `B` member forever. The unpooled (`all` /
explicit-accounts) group shares one counter.

| When to use | Trade-off |
|---|---|
| Homogeneous accounts, short stateless requests, or the flattest possible spread of **new sessions** across a fleet of Claude subscriptions serving many coding agents at once. | **Destroys cache affinity on the HTTP path.** A multi-turn conversation there hits a different account every turn and pays a cold cache each time. On a Claude subscription pool the binding holds the conversation in place and rotation only decides where the *next* session starts — there it is the policy for a fleet of parallel agents, where `priority-failover` would pile every agent onto the top account and its per-account concurrency gate. |

### `weighted`

Round-robin biased by each **membership's** `weight` — the Account's own value is only the default a
new membership starts from, so the same Account can be heavy in one Pool and light in another. An
account with weight 300 gets roughly three times the share of one with weight 100. Set per member in
the Pool form.

| When to use | Trade-off |
|---|---|
| Accounts of unequal capacity — a Max 20x sub alongside two Pro subs; a fast local endpoint alongside a slow remote one. | Weights are a static guess. They do not react to live load or quota; that is `least-used` and `quota-aware`. Same cache-affinity loss as round-robin on the HTTP path; on a Claude subscription pool the weight decides where new sessions start and the binding holds them there. Rotates on the same per-pool counter. |

### `least-used`

Picks the candidate with the lowest current load. **Implemented** (`routing/policies/least-used.ts`):
the default measure is **in-flight requests** — the one signal every provider has and that reacts
immediately — with recent token spend as the tiebreak, then the declared order. `SelectionOptions.
leastUsedMeasure: "recent-tokens"` swaps the two; it is not yet an env knob. The recent-tokens
window is the health store's two-bucket counter over `LEAST_USED_TOKEN_WINDOW_SECONDS` (it covers
the last one to two windows and rotates lazily on read and write); unset, it is the since-boot
total, under which an account re-checked or added today wins every tie for days (plan 101, 02.10).

| When to use | Trade-off |
|---|---|
| Bursty traffic with wildly uneven request sizes, where a flat rotation still leaves one account buried. Also a fleet of parallel agents on subscriptions, where "fewest in flight" is the spread that matters. | Reactive, so it can oscillate under rapid churn — a cold-cache cost on the HTTP path. On a Claude subscription pool the binding is pinned ahead of this ordering, so a load blip cannot move a Session mid-conversation; it only changes where the next one starts. |

### `priority-failover`

Strict order by each **membership's** `priority`, lower first — again per Pool, defaulting to the
Account's own. Always take the highest-priority eligible account; descend **only** when everything
above it is filtered out. Set per member in the Pool form.

| When to use | Trade-off |
|---|---|
| "Burn the subscription first, fall back to the paid API." Also: prefer a local endpoint, fall back to a hosted one. | Deliberately **not** load balancing. Account #1 absorbs everything until it is exhausted or cooling down. Concentrates load, and concentrates blast radius. |

Ties in priority fall back to the pool's declared order. This is the policy where "many accounts
of the same provider" pays off most: order five Claude subs 1–5 and the pool drains them in
sequence, one quota window at a time, before ever touching a metered account.

### `quota-aware`

Prefers the eligible account with the **most remaining subscription headroom**. Accounts at exactly
equal headroom tie, and a tie rotates on the pool's counter like round-robin — six fresh
subscriptions all reading 0 % must not send every unbound session to the first declared one until
its gauge moves (plan 101, 03.5). Ranking accounts by
headroom requires a **continuous** signal — a gauge that reads a real percentage at any point in the
window. Not every quota signal is one, and the distinction decides whether this policy works at all:

| Signal kind | Reads | Usable for ranking |
|---|---|---|
| **Continuous** | a real percentage for every window, at any time | **Yes.** This is what `quota-aware` needs. |
| **Threshold-triggered** | nothing until consumption crosses a threshold near the limit, then a value | **No.** It is an *alarm*, not a gauge — perfect for the circuit breaker, useless for ranking. |

For `anthropic-oauth` (Claude subscriptions) that distinction is the whole story:

| Source | Kind | Role |
|---|---|---|
| SDK `rate_limit_event` stream events (`status`, `resetsAt`, `rateLimitType`, `utilization`) | **threshold-triggered** — `utilization` is populated **only near the limit** | Circuit breaker and cooldown timing. Free: it rides responses we are already making. **Not sufficient for `quota-aware`.** |
| `GET https://api.anthropic.com/api/oauth/usage` (`anthropic-beta: oauth-2025-04-20`) | **continuous** — a percentage per active window, always | **Required for `quota-aware` to mean anything** on Claude subscription accounts. |

**State it plainly: without the OAuth usage endpoint, `quota-aware` degrades to round-robin.** For
most of a window every Claude subscription account reports `null` headroom, every candidate ties,
and the tiebreak is an arbitrary rotation — with round-robin's cache and affinity costs and none of
its honesty about what it is doing. The endpoint is not an optimization on this path; it is the
signal. Windows: `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage` — the
last one is recorded state, never a block on its own: a rejected paid top-up says nothing about an
included window that is still serving requests, and only the window that refused does. Merge rule, cache
TTLs, and last-good-snapshot behavior are in
[11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §5; see also
[03-providers.md](03-providers.md).

| When to use | Trade-off |
|---|---|
| A pool of several subscriptions of the same kind, where the goal is to keep all of them usable rather than drain one — **and** a continuous quota signal is available for them. | Only as good as the provider's signal, and *only* a continuous one counts. Accounts whose provider exposes nothing continuous rank as unknown-headroom and fall back to round-robin among themselves (on the same per-pool counter). Signals are cached on a short TTL, so the view can be seconds stale. Headroom ranking never moves a bound Session — the binding is pinned ahead of it — it decides where the next one starts. |

### `cost-tier`

Spends what is already paid for first, by each **Account's** `billing`: every `subscription` member,
then every `metered` one, then `free` ones last (`BILLING_SPEND_ORDER`, `routing/policies/cost-tier.ts`).
A subscription's fee is sunk, so it takes everything until it filters out — a spent window, a
cooldown — and only then does pay-per-token spend begin. Within one tier the order is `sticky`'s, so
a session keeps its account and a fleet of new sessions spreads across the tier instead of queueing
on the first one the way `priority-failover` does. The only policy that reads `billing`; every other
policy and the filter ignore it.

**The free tail is opt-in.** In a `cost-tier` pool a `free` member serves a **named** model only when
the pool's `free_tail` is on, and then last. Off — the default, and the setting for any client that
walks its own paid fallbacks before asking for free (developerz.ai) — free members serve only the
`free` model name, and a named request that only they could serve is a `404` whose message names the
free tail as the cause (`routing/free-tail.ts`). `GET /v1/models` agrees: a model only a withheld
free member serves is not listed for that key. A designated overflow is its own opt-in and is never
withheld. Other policies are unaffected by the flag.

| When to use | Trade-off |
|---|---|
| A pool mixing subscriptions, pay-per-token keys and free endpoints, where cost decides the order: "subscriptions until their window is spent, then the API, never free unless asked". | Concentrates on the cheapest tier. A tier is only as good as the operator's `billing` on each account — an account left at the `metered` default ranks as metered. |

### Comparison

| Policy | Session affinity | Spreads load | Safe on a Claude subscription pool? | Best for |
|---|---|---|---|---|
| `sticky` | **yes** | evenly, per session | **Yes** — it is the reason the binding holds | the default — many subs, multi-turn conversations, warm caches |
| `round-robin` | via the binding | evenly, per new session (per request on HTTP) | **Yes** — the binding is pinned ahead of the rotation | a fleet of parallel agents on homogeneous subscriptions; stateless HTTP calls |
| `weighted` | via the binding | proportionally | **Yes** — same mechanism | accounts of unequal capacity |
| `least-used` | via the binding | reactively, fewest in flight | **Yes** — same mechanism; a load blip only moves where the *next* session starts | bursty, uneven request sizes |
| `priority-failover` | incidental | **no — concentrates** | Yes — it holds a Session on the top account until that account is filtered out. **Not for a fleet**: every new agent lands on the top account and queues at its per-account concurrency gate | burn the subscription first, pay per token last |
| `quota-aware` | via the binding | by remaining headroom | **Yes** — and only useful with a continuous quota signal | keeping several subscriptions alive together |
| `cost-tier` | yes, within a tier (`sticky`) | within a tier, per session | **Yes** — same mechanism | subscriptions first, then metered, free only with a free tail |

"Safe" means exactly one thing here: an existing Session → Account binding is decided before the
policy runs and pinned ahead of whatever it ordered, so no policy ever moves a bound Session. The
policies differ only in where an **unbound** Session — a new conversation, or one whose binding was
invalidated — lands. On the HTTP path no binding is ever honored, so there every request is
"unbound" and the affinity column reads as the cache-warmth story it always was.

Policy is set **per Pool**. A key scoped to two pools gets each pool's own policy applied within
that pool — the policy never runs across the union.

## Failover

| Condition | Action |
|---|---|
| `429` | Retry the next candidate. Mark the account `cooling_down` until its reset. |
| `402`, or an out-of-credits / billing error body | Retry the next candidate. Mark the account **`exhausted`** — no reset, no request routed to it; its only clock is the bounded re-test (*The bounded `exhausted` re-test* below). A body's *wording* is a verdict only on the statuses its driver rule names, and never on a quoted span or past the first 2 KB: a `4xx` echoing a client-chosen model name (`404 "model: credit balance is too low"`) is the client's mistake, not a dead balance ([03-providers.md](03-providers.md), *A wording rule never reads the client's own words*). |
| **A wall inside a `2xx`**, streaming or not (MiniMax `base_resp`, an `event: error` or Codex `response.failed` before any output) | Classified **before** the response is committed, from the front of the body (*A wall inside a 2xx* below), then exactly as the matching row of this table. With no candidate left, the client hears the real `429` / `402` / `503`, never a `200`. |
| `5xx`, `408`, `425` | Retry the next candidate. Count toward the breaker's failure streak. `408 Request Timeout` and `425 Too Early` are the server declining *this attempt*, not the request, so they fail over like a `5xx` (OpenRouter needed a rule of its own for `408` until the default covered it). |
| `529` | Retry with the overload budget, as `overloaded` — whether or not Anthropic's `overloaded_error` body survived a rewriting proxy. Never a breaker strike. |
| Connection failure / timeout | Retry the next candidate. A failed connection counts toward the account's failure streak; a timeout with no response byte counts against that model on that account ([above](#a-model-that-takes-requests-and-never-answers)). A **streamed** HTTP attempt's timeout before response headers is the first-byte clock (see *Upstream deadlines* below). |
| `4xx` other than `429`, `408`, `425` | **Do not retry.** A bad request is bad at every account; returning the upstream's error is the honest answer. |
| a `4xx` about the vendor's wire (`providerScoped`, driver-classified: Gemini refusing a missing thought signature or a field outside Google's schema, Groq refusing a body property it does not name) | **Skip that provider's remaining candidates and retry the next one of another provider.** No breaker strike, no model hold, no recovery probe. The skip lasts the whole chain. When no other provider is left the chain stops as `provider-wall` and the client hears that upstream `4xx` itself; an account that answered `overloaded` earlier is still asked again first. The vendor switch alone loops for a missing thought signature: the other vendor's unsigned tool call lands in the client's history and refuses every later turn at Gemini, so the router signs foreign tool calls before Gemini sees them ([03-providers.md](03-providers.md), *Foreign tool calls are signed*) and this row is the backstop. |
| a `4xx` about this account's own settings, what its model wrote this time, or the provider's deployment of it being down (`accountScoped`: Groq refusing the tool call or the JSON it had just generated, NVIDIA's `DEGRADED function cannot be invoked`, an OpenRouter provider filter or data policy that leaves no endpoint, a request larger than the account's in-flight budget, Groq's `413` for a prompt over the organization tier's per-minute allowance, OpenRouter's max-price filter under a router key's price ceiling, any OpenRouter `403` that names neither a spend wall nor a declined prompt, such as a guardrail's `Request blocked`) | **Retry the next candidate, same provider included.** No strike, no hold. With none left the chain stops as `provider-wall` and the upstream's own `4xx` is the answer unless another account's failure outranks it (a timeout, a `429`), with two exceptions. A price-ceiling refusal is restated as a `400` naming the ceiling (`03-providers.md`). An OpenRouter `403` (a guardrail, a missing permission) is a router `400` `upstream declined the request`, because a `403` from the router means a key without access and this key has it. |
| **This account's dialect cannot state the body** (a `stop` sequence toward `openai-responses`) | **Skip the candidate and try the next one.** Nothing was sent, so there is no strike, no spent attempt and no usage row. The `400` naming the field, with its one `client_error` row, is the answer only when no other candidate was asked; an account that was asked and failed gives its own answer, and one awaiting a recovery permit is waited for. |
| The upstream refuses the **model name** (`model-unsupported`, driver-classified: the `claude` CLI's "There's an issue with the selected model … may not exist or you may not have access to it", Codex's "`<model>` model is not supported when using Codex with a ChatGPT account") | **Retry the next candidate**, before any byte reaches the client. **No breaker strike, no cooldown, no recovery probe** — the account answered correctly about a name it never served, and the next account may serve that vendor. Recorded as `client_error`. When every candidate refused it, the client hears the first refusal itself: Codex's own `400`, or for a subscription a router-authored `404` "the Claude subscription does not serve the requested model". Routing's [model family](#candidate-filtering) keeps most of these from being attempted at all; this row is for what the family admits and the upstream still refuses. Until 2026-10-04 the first read `unknown` (a `502` that struck the breaker) and the second `invalid-request` (no failover). |
| **In-stream refusal on a 200 stream** (Codex `response.failed` or bare `error` event; classified by the `openai-oauth` driver hook, not the HTTP `rules` array) | Codes `invalid_prompt`, `invalid_request_error`, `context_length_exceeded`, `unsupported_parameter`, `unsupported_value`, `invalid_json_schema` → `invalid-request` (failover reads `client-error`; the breaker is **not** struck — a request-shaped refusal is bad at every account, but the account is not unwell). Codes `usage_limit_reached`, `rate_limit_exceeded` → `rate-limited`; the observer forces `rateLimit: null` so the verdict carries no estimated reset, and the breaker trips on the **first** hit (a stream-only rate limit is a fact about the account, not about the request). Code `account_deactivated`, and only from `response.error.code` of a frame whose own JSON `type` is `response.failed` (the one place the Codex CLI reads them; every other shape is retried or skipped there) `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded` → `credits-exhausted`; the account moves to `exhausted` on the first hit (no clock, human action only). Any other code, or no code, → `server-error` (fail-closed; three in a row cool the account). The verdict's `errorClass` is the closed `codex:stream-error:<code>` signal (or `codex:stream-error:other`); the usage row carries the signal, never the upstream message. The code decides when there is one (top level, then the nested error object's `code`): a listed code maps as above, any other code is `server-error`. Exception: a quota code at `response.error.code` of a frame whose own JSON `type` is `response.failed` decides even beside a root `code` or `error`, which the Codex CLI ignores on that frame. Only when there is no code is the nested error object's `type` read, and only for the limit and deactivated codes above, never a quota code, which the Codex CLI's stream parser reads only as a code (the same lists the HTTP rules use, which read `type` even beside a code; in-stream, a code always decides): `invalid_request_error` is OpenAI's catch-all *type*, carried by account-level refusals such as `invalid_api_key` too, so a type never marks a refusal request-shaped. The flat event's own `type` is the event name `error` and is never read as a code. A frame too large for the observation cap is salvaged with its `error` and `code` kept (and MiniMax's `base_resp.status_code`, so an oversized in-body MiniMax failure still reads as one), so a large echoed prompt does not hide the code; an error object too large to keep is dropped and the failure classifies `server-error`, never success. The salvaged frame is read as `JSON.parse` reads it: a repeated `error`, `response` or `message` keeps its **last** copy (under a repeated parent, the members captured under the copy it replaced are released, not merged into it), and an escaped slot key (`"usage"` written `"\u0075sage"`) is matched as the key it decodes to — a key that is not pure ASCII, an invalid escape, or a raw key over 32 bytes matches no slot — so the code read is the code the frame ends with. Only the latest root `error` shape controls the placeholder: an object too large to keep is read as `{}`, while a later non-object replaces that flag and is omitted if it cannot fit. |
| a Codex `401` whose body is the token validator's own failure (`authentication failed (status=429\|5xx)…`, prod 2026-12-07: `status=503` "Too many concurrent requests") | `overloaded` (`openai-oauth:auth-backend-throttled`, driver-classified): retry with the overload budget, never a breaker strike, **never `needs_reauth`**. The validator never judged the token; parking it spent the account's one refresh and the next such answer stuck until a human reconnected. A `401` naming any other inner status stays `auth` |
| `401` / `403` | **Retry the next candidate** — before any byte has reached the client, like every row above. Move the account to `needs_reauth` (OAuth), or — for an API key, or a no-auth endpoint that has grown something in front of it, neither of which has a login to re-run — to a `cooling_down` labeled **`credential-rejected`**, `ROUTING_AUTH_FAILURE_COOLDOWN_MS` long (15 min default, doubling per refused re-test up to `ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS`, 4 h), re-tested by one half-open probe when it ends and reported meanwhile as needing a human (see *A rejected key is a re-tested cooldown* below). Through v2.14.0 this row said `disabled`. A rejected credential is *account*-scoped, not request-scoped: the next candidate authenticates with its own. Until v2.9 this row read "do not retry", which meant the first request to land on a subscription whose 30-day login had expired failed `502` while five healthy subscriptions sat beside it; only the *next* request routed around the parked account. The `502` is still what the client hears when **every** candidate failed that way — every one, because the default attempt bound is the pool itself, not a number (`ROUTING_MAX_ATTEMPTS` unset). |

Escaped-key salvage is additive under the observation budget: captures recognized only by decoding
an escaped key are dropped when full and released before literal-key evidence needs room. A repeat
of an already retained literal slot inherits its priority until the budget fills, but gives way
before retained literal error/code evidence is evicted, before a full-budget optional capture
drops itself, or the frame fails. Optional evidence borrows an inherited capture's bytes rather
than discarding it immediately: if that evidence exceeds its own share and drops, the borrowed
capture is restored; only a kept optional capture consumes the loan. Thus an escaped repeat cannot
lose non-stale literal evidence that the previous scanner kept. An escaped repeat that holds the
*same* value the literal slot held is that slot, not a replacement of it: its room is never lent
and never released, so the optional evidence yields instead and the key the previous scanner kept
survives; an escaped repeat of a different value gives its room up as the rules above say.
Equality compares decoded JSON values, not source bytes: whitespace, string escapes, object key
order and equivalent number spellings do not change a value. Each literal slot retains only a
SHA-256 semantic fingerprint (64 hex characters), never its historical payload array or parsed
object. Parsing and canonical traversal are temporary and bounded by the captured slot size.
A captured value is kept in its canonical form, written while the value is read: whitespace
dropped, string and key escapes resolved, a number's redundant digits removed. The room a slot
holds is therefore what its value costs, not what its spelling spent, so an escaped repeat of a
literal slot fits the room that slot freed and cannot crowd out another member. The rewrite
changes no decoded value and never grows a capture; malformed input stays malformed — an invalid
escape, a number's stray point and the whitespace between two primitives are written as they
stand, so invalid JSON cannot become valid. Serialization is iterative, including for deeply
nested values. Every canonical output byte, including end-of-value output, passes the capture's
budget and priority checks before storage; source bytes that emit nothing spend no room. Deferred
fraction zeros are counted, not buffered, and emission stops immediately if the sink rejects a byte.
Each numeric token resets its fraction/exponent state. A complete all-zero exponent (`e0`,
`E+0`, `e-00`) disappears before budget checks, so an escaped `usage:1e0` repeat fits the
single byte freed by `usage:1`, even beside a 63-byte status at cap 64. Deferred exponent
zeros are counted, not buffered; nonzero and incomplete exponents retain their grammar.
A repeated decimal point flushes the preceding fraction or exponent before ending the token,
so malformed `base_resp.status_code:1008.0.0` stays malformed and is dropped, never classified
as credit exhaustion.
At a 64-byte cap, a 53-byte literal usage object, its equivalent escaped copy with twelve extra
spaces or one padding character spelled `\u0070`, and the 11-byte `"completed"` status still fit —
and so does a `1` repeated as `1.` followed by sixty-four zeros, including when the repeat
arrives after the literal slot and the status have already filled the budget, where the repeat
used to be dropped and the slot lost with it.
A repeated parent transfers only the prior children's priority eligibility, never their bytes:
a child actually present in the new parent can inherit that priority (and becomes non-evictable
only if its value equals the literal fingerprint); absent children remain absent. Thus an identical
escaped `response` repeat cannot lose `response.usage` to later optional `code` evidence.
Every repeated slot releases the earlier value's bytes before capturing its replacement, so
duplicate copies cannot crowd out the last one.

Rules:

- **Attempts are bounded by the pool** — the chain walks to the next candidate, and the next, until
  one serves or the eligible walk ends. A full replica gate skips remaining Claude accounts, while
  another kind can still be tried. The pool bound is the default and there is no number
  behind it: a fixed cap of three meant a pool of six subscriptions stopped after two failures with
  four healthy accounts unasked, which is the opposite of what a deep pool is for (2026-09-05, the
  Extra-Usage outage). The walk still terminates in at most one attempt per candidate, and the
  request deadline governs the whole chain. `ROUTING_MAX_ATTEMPTS` remains for an operator who wants
  to fail faster than their pool allows; it can only lower the bound, never raise it.
- **Each attempt is a distinct account.** Never retry the same account inside one request.
- **Retryable and blameless are different questions.** Walking to the next candidate says the
  request may still be served; striking the breaker says *this account* is unwell. Most kinds answer
  both the same way, and one does not: an SDK `busy-session` is a fact about the conversation's
  session, not about the subscription it happened on, so the chain moves on and the account it left
  keeps its streak and its status. It reached the breaker as `server-error` until 2.10.2, so three
  in a row parked a subscription that was answering fine — and under an agent workload those
  collisions arrive fast and land on account after account, which is how a healthy pool walks itself
  into a cooldown and answers the next caller as though it had no capacity. A `subprocess-crash`
  stays counted, deliberately: a dead subprocess may be this account's config directory or may be
  this one request, and an ambiguous fault is what the threshold is for.
  `model-unsupported` is the second kind that is retryable but blameless.
- **A refusal the request itself provoked is a request wall, not a cooldown.** A failure marked
  `requestAttributable` (the Agent SDK's `claude-sdk:extra-usage-gated`: an unscrubbed harness
  preamble every subscription refuses alike; and `claude-sdk:structured-output-unsupported`: a
  structured-output constraint the Agent-SDK transport cannot carry, which a fast-mode or API-key
  account serves natively; and `claude-sdk:server-tool-unsupported`: a declared Anthropic server
  tool, such as Claude Code's web search or the advisor, likewise; and
  `claude-sdk:tool-name-unsupported`: a tool named like `constructor`, which the SDK's own registry
  cannot hold) fails over once with no cooldown and no breaker strike;
  a second such answer in the same chain (`REQUEST_WALL_AFTER`, 2) stops it with reason
  `request-wall`, rendered with `wall: "request"` (`400`, no `Retry-After`) — never a router `429`. So does a chain whose every
  attempt was refused that way with no untried candidate left, but only for a refusal no clock
  clears on that pool (`permanentForRequest`: `claude-sdk:structured-output-unsupported`,
  `claude-sdk:server-tool-unsupported`, `claude-sdk:tool-name-unsupported`, and since
  2.77.0 `claude-sdk:extra-usage-gated` in its "third-party apps now draw from your extra usage"
  wording only), where a `503` or `429` would send the client back to the
  same refusal (developerz.ai plan 101 slice 09, R1). With siblings in the pool the first refusal
  still fails over, and a second ends the walk by the count. The same signal in an
  out-of-extra-usage wording (the settings link, or "ask your workspace admin") is the account's and clears on a clock or a top-up: it is not
  permanent, and a one-account chain keeps its `429`. Through 2.76.1 every `extra-usage-gated` was
  read as clearing with time and kept a held `429` on a one-account pool; prod 2026-11-23: one
  session's body was refused 873 times in seven hours there, each retry a fresh upstream turn
  recorded as `quota_exhausted`, because the `429` told the client to try again. Such a refusal counts even when its transport
  refused before the upstream started: it is a classified verdict, not a preparation fault, so it
  takes the failure tail (usage row, sentence, wall count). Both Claude-subscription transports
  carry the flag: the fast transport dropped it until 2.70.1, so there the breaker read the same
  refusal as a bare `429` and cooled the account. Before, the chain cooled
  each account it tried, so one client's prompt walked the pool and other tenants saw `429` until
  the cooldowns lapsed (plan 101, 05.14).
- **Once bytes have been streamed to the client, the request fails honestly.** No silent restart.
  Replaying a partially delivered stream would produce a response the client cannot reconcile —
  duplicated tokens, a second `message_start`, a tool call emitted twice. The router surfaces the
  truncation as an error and lets the client decide. This is a hard rule, not a tunable.
  A driver may name an upstream's own stream cap (`ResponseObservationDescriptor.streamCap`): the
  Codex backend drops a Responses stream at about fifteen minutes with no `response.completed`
  (a customer deployment: 119 attempts at 895–905 s, http 200, tokens_out 0). A stream that drops without
  completing after at least `UPSTREAM_STREAM_CAP_MIN_SECONDS` (default 840) is recorded as
  `codex:stream-cap` — still `upstream_error`, still a `502` to a client already streaming, never
  retried — and its failure line carries `eventTypes`, the count of each Responses event type that
  arrived (names only), so an operator can tell a long reasoning turn from a stream that sent
  nothing. The router adds no cut of its own (plan 101, 12.8).
- The failure that surfaces is the **most actionable** attempt's — never simply the last one — with
  the attempt count in the error metadata and in the `UsageRecord`. Every attempt is still recorded;
  only one of them answers the client. See [Which failure the client hears](#which-failure-the-client-hears).

#### Known limits and their trip conditions

Accepted on purpose; each row names what would make it worth building (developerz.ai plan 101 slice 09).

| Limit | Why it stands | Trip condition |
|---|---|---|
| No idempotency key on a non-streamed retry: an attempt that timed out after the upstream finished is billed by that upstream, then served again by the next account | No upstream in the pool honours a client idempotency key on inference, so a key would bind nothing | An upstream ships an idempotency key for inference, or usage records show attempts past `UPSTREAM_TIMEOUT_MS` with `tokens_out > 0` above 1 % of a week's non-streamed attempts |
| Breaker observations propagate eventually, and a crash before flush can lose new evidence | Off-path coalescing preserves the normal request latency budget; durable recovery permits fence designated starts | Before a second replica is deployed, validate the propagation bound and remaining deployment constraints |
| Sealed Codex reasoning replays only on the account that minted it; a failover is a cold cache from that step ([06](06-protocol-translation.md)) | The seal is the upstream account's encrypted content; no other account can read it | Failover share on sealed-reasoning conversations above 5 % of their turns in a week |
| A router-minted thinking signature is refused by a real Anthropic upstream; same key and model, a chain hop from a translated account to a passthrough one is the residual gap ([06](06-protocol-translation.md)) | Clients strip on provider/wire/model change; the residual needs one pool mixing translated and passthrough accounts for one model | A pool serving one model through both an `anthropic` passthrough account and a translated one |
| Fast mode rewrites `system[0]` (billing block + checksum) per request, and a fast/SDK switch is a different prefix, so the next turn prefills cold ([claude-fast-mode](claude-fast-mode.md)) | Caching survives by upstream tolerance of the rewrite, observed on canaries | Cache-read share on Claude-subscription turns after a fast-mode release falls below the share before it |
| A streaming status line waits up to `UPSTREAM_STREAM_WALL_HOLD_MS` (5 s) for a wall once the upstream has sent a byte; an upstream that sent headers and no byte is held past it and ended by `UPSTREAM_IDLE_TIMEOUT_MS` (55 s) as a failed attempt, once per request: the next silent account is committed at the wall hold and no further account is tried, though its client still has no head until that account's first byte; a silently-thinking upstream past first byte is cut at the same 55 s | Walls arrive within milliseconds of the first byte; the idle clock sits under the server's | Client header timeouts at 5 s +/- 1 s after an upstream's first byte, no head for up to two idle clocks (about 110 s) on a chain of two silent accounts, or `upstream_timeout` rows on a provider whose own docs state a silent thinking phase longer than 55 s |

Both transports answer this table. The Agent-SDK path has no upstream HTTP status of its own, so
three consequences are spelled out:

- A **non-streaming** SDK turn whose upstream erred mid-generation comes back as a fully-built
  error object — no byte of it has reached the client — so it is a *failed attempt* that fails
  over like any other, never a success to relay. (Streaming is the opposite by construction: the
  status is out before the error, so the failure is a terminal SSE frame and nothing is retried.)
- A spent-window classification carries the reset its own stream reported (`rate_limit_event`),
  which is where the SDK path's `429` gets its `Retry-After`: the throw itself names no instant.
- A classified SDK failure with no upstream body (subprocess crash, busy session, unclassifiable
  throw) keeps its classified status and router-authored message all the way to the client rather
  than collapsing into a generic "no healthy account" `503`.

### Upstream deadlines

A **streamed** HTTP attempt — the client sent `stream: true` (read by the same routing scan that
finds `model`, never a second parse), or the surface forces a stream — runs on three clocks
(`dataplane/upstream-deadline.ts`), each config:

| Clock | Default | On expiry |
|---|---|---|
| `UPSTREAM_FIRST_BYTE_TIMEOUT_MS` — response headers | 5 min | Nothing reached the client: a `timeout` failure, the model struck on that account, and the chain fails over. A hung upstream costs this window, not the total. |
| `UPSTREAM_IDLE_TIMEOUT_MS` — silence between body chunks | 55 s | Failover is over (bytes may be out): the upstream is aborted and the client's stream ends with an error, recorded `upstream_timeout`, breaker struck. Measured only while the router is waiting on the upstream — a client that stops reading is backpressure, never an upstream stall. |
| `UPSTREAM_STREAM_TIMEOUT_MS` — the whole attempt | 1 h | As idle. Separate so a long healthy generation is not cut by a clock sized for hangs. |

A **non-streamed** HTTP attempt keeps the one `UPSTREAM_TIMEOUT_MS` deadline (10 min): its headers
arrive with the finished completion, so a first-byte or idle clock would cut a healthy answer. The
Agent-SDK path has its own idle guard ([11 §6](11-anthropic-agent-sdk.md)). Before these clocks a
single 600 s deadline bounded every HTTP stream: a hung upstream held the request ten minutes
before failover, and a healthy generation longer than that was cut mid-stream. The clocks are timers,
not per-chunk work: a chunk costs one clock read, and `bin/bench` shows no added overhead or TTFT.

### Failover mid-conversation — the two paths are not the same operation

Retrying "the next candidate" means something different depending on how the Account is served.
**Do not assume the HTTP behavior on the SDK path.**

| | **HTTP path** (`anthropic-api`, `openai-api`, OpenRouter, z.ai, Kimi, …) | **SDK path** (`anthropic-oauth`, Claude subscriptions) |
|---|---|---|
| What upstream holds | Nothing. Every request carries its full history. | The conversation, behind an SDK session id owned by **one** Account. |
| Retrying elsewhere | Re-send the same request to another account. | The other Account cannot resume the id. There is nothing to re-send *as a continuation*. |
| Cost of the hop | A cold prompt cache. | The prior turns, unless the client resends them. |
| Client-visible | **Transparent.** Same request, same answer, one extra hop of latency. | **Not transparent.** The binding is invalidated and a **fresh upstream session** starts on the new Account. |
| Session state after | Unchanged — stickiness is a preference. | Mapping dropped; a new `sdkSessionId` is created on the new Account and bound to the Session. |

Rules specific to the SDK path:

| Rule | Statement |
|---|---|
| **Invalidate, never migrate** | Failing over drops the Session → Account mapping. The router never carries an `sdkSessionId` to another Account, and never retries a `resume` against one. Mechanically, the drop is realized by the replacement: a successful attempt on the new Account records its own fresh session over the row, and a chain that fails everywhere leaves the original binding standing for the clock to recover. |
| **Be honest about the restart** | The router surfaces that prior turns are gone rather than silently continuing with truncated context or replaying a flattened transcript as if it were the real conversation. The chain knows which account the session was bound to, so a hop off it stamps `x-router-session-restart: failover` on the response it answers with (see the binding section above), and logs the hop with the account and attempt. |
| **A stale session is not a failover** | `No conversation found with session ID` on the *same* Account evicts the mapping and replays once there ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §9). That is recovery in place, not a hop to another Account. |
| **The streaming rule still dominates** | Once bytes are on the wire, nothing is retried on either path. A restart is only ever possible before the first byte. |

Everything above the failover step is unchanged: scope intersection, filtering, and the bounded
attempt cap apply identically to both paths.

## Circuit breaker

| State | Meaning | Exit |
|---|---|---|
| `active` | Eligible for selection. | — |
| `cooling_down` | Excluded from the candidate set. Temporary — a clock will fix it. | Reset instant passes, then a half-open probe. |
| half-open | One request is allowed through as a probe. | Success → `active`. Failure → `cooling_down` with the next backoff step. |
| `exhausted` | Excluded from the candidate set. **Permanent until a human acts** — the breaker never schedules a retry. | An operator tops up / fixes billing, then a manual re-check or a successful probe returns it to `active`. |

| Backoff source | Used when |
|---|---|
| **Provider-reported reset** | The response carries a reset instant (rate-limit header, or a quota window's `resets_at`). Always preferred — it is the truth. |
| **A spent plan window's reset** | A `rate-limited` failure states no reset (or only the driver's `estimated` re-test cadence), and the account's held quota windows include one at utilization 1 with a future `provider-reported` reset — the latest such reset, labeled `provider-reported` (`routing/plan-reset.ts`). The refusal says *now*, the plan's own reading (`plan_quota_read`, [03-providers.md](03-providers.md)) says *until when*. The reading alone never cools an account, and only one younger than two plan-read intervals lends. |
| **Exponential backoff** | Nothing is reported. Grows per consecutive failure, jittered, capped. Resets to the floor on the first success. A failure that lands while the cooldown is still running was already in flight, or is the limiter reading of the same refusal: it can extend the deadline but never adds a step, so ten parallel `429`s cost one step and not ten. A designated recovery probe always counts. |

### `overloaded` — the provider is busy, no account is out of anything

A provider's shared backend answering "busy" — OpenCode Go's `429 … [overloaded] the server is
overloaded; retry shortly` or `429 … [prefill_cap_refused] the cell is at capacity; retry shortly (after 30 s)`, Anthropic's `overloaded_error` (`529`), Kimi's `engine_overloaded_error`
— is its own failure kind, `overloaded`, decided by the provider's rules. It is **retryable and
blameless**: the breaker never strikes for it, the reading on the same response is carried
`limited: false` (a `429` is otherwise a limit to the header parser) so no path that folds it — the
chain, Test now, the idle and recovery probes — cools the account,
a designated recovery probe that draws one settles `uncertain` (its permit is not spent), and the
hourly recheck reads it as still cooling. The chain walks the remaining accounts first, with no wait;
when the walk is done it asks an account that answered `overloaded` again, after
`ROUTING_OVERLOAD_RETRY_BASE_MS` (default 1000), doubling, `ROUTING_OVERLOAD_RETRIES` times (default
2; `0` asks no more; its own budget, apart from the stale-session replay's, so neither spends the
other) — always before a byte is on the wire. A full router gate stops that waiting walk for its
provider, and a failed gate or `ROUTING_MAX_ATTEMPTS` cap can stop the walk before the retry.
Still overloaded: the client usually hears **`503 upstream_overloaded`** with a `Retry-After` (the
upstream's own when it stated one, else `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS`), never a
router-made `429 quota_exhausted` for the overload itself. A capacity verdict an earlier attempt
already held can be the answer instead (for example `429 account_at_capacity`): the chain returns
its held verdict rather than rendering a fresh rejection. Prod,
2026-11-07 00:22..01:56Z: Go's overload read as `rate-limited` cooled both Go seats, spent their
recovery permits and answered 199 requests `429` while neither seat was out of anything.
The prefill tag was observed later the same day at 14:56 / 15:06 / 15:07Z and had the same
wrong cooldown effect. Both OpenCode lanes share the matcher so these explicit backend tags
cannot drift between their drivers; generic words such as "limit" or "capacity" are not matched.

### `account-full` and `router-full`: the router's own gate is full

At the shared Claude concurrency gate (`providers/claude-sdk/concurrency.ts`) a Claude subscription request takes its account's permit and then the replica's global one. It queues for them for at most `CLAUDE_SDK_QUEUE_WAIT_MS`
(default 60 000) **in total, per request**: one budget, charged for elapsed time on exit from either
queue, including on later attempts (the next candidate, the fast transport's fallback to the SDK, a busy-session retry). With
nothing left, an acquire takes a slot that is free at once or fails at once. Only the two request
paths pass a budget; the Test now probe (and through it the idle probe, the credential keepalive and
`cooldown_recheck`) and the idle query (model list, usage gauge) keep the unbounded queue.

The time queued there is a wait, not router work, whatever comes of the attempt: a turn that got its
slot and was then refused admission, or could not be prepared, leaves its wait out of
`router_overhead_seconds` like one that ran. An HTTP attempt that never called its upstream waited on
nothing, so all of its time is overhead.

Which half the caller was still queued on decides the failure kind:

- **`account-full`**: the account's own in-flight limit. Retryable and **blameless**: no cooldown, no
  strike, no recovery probe, no model hold (`breaker.ts` leaves it untouched; no recovery permit
  is consumed). Recorded `no_healthy_account` with `errorClass: account-at-capacity` and no
  `httpStatus` (no upstream was reached).
- **`router-full`**: the replica's global ceiling. Same blameless treatment. Recorded
  `errorClass: router-at-capacity`.

Both fire before the upstream starts, so the chain takes the failure tail for them as a verdict
(`isUnstartedVerdict`): a usage row, an attempt-failed log line, a fold into the held answer.

Wire shape. `account-full` is `429 account_at_capacity` (wall `clock`, scope `pool`,
`signal: account-at-capacity`, `Retry-After` `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS`: a full gate
names no instant and the router invents none). `router-full` is the existing `503 no_healthy_account`
with wall `capacity`, scope `router`, `signal: router-at-capacity`. Behaviour is pinned by
`apps/api/test/integration/claude-account-full.test.ts`.

The `429` is a router-made answer while eligible accounts are in scope, by design: a saturated
account is still eligible (concurrency is not part of the Filter stage). The rule in `CLAUDE.md` is
narrowed to allow exactly this capacity answer (developerz-ai/developerz.ai#10277).

`ROUTING_FAILURE_THRESHOLD`, `ROUTING_BASE_BACKOFF_MS`, and `ROUTING_MAX_BACKOFF_MS` are the
operator's numbers for the two tables above, and the health store supplies them on **every**
transition it makes — including the one a rate-limit header folds in without any failure being
classified. Jitter comes from the same place, because the breaker itself is a pure function over an
injected clock and reads no randomness: without a supplied fraction, every account tripped in the
same second returns in the same millisecond and re-stampedes whatever knocked them over. Jitter only
widens an *estimated* step; a provider-reported reset is the truth and is never nudged off it — up
to `ROUTING_MAX_REPORTED_RESET_SECONDS` (default 691200, eight days: the longest documented window
is weekly). A reported reset past that ceiling cools the account to the ceiling and is labeled
`estimated`, because the instant is then ours: a misread or ten-year `Retry-After` must not park an
account for as long as it says (`routing/backoff.ts`). The client whose request drew the refusal is told
the same instant, so its `Retry-After` is the wait the router takes and not the raw one
(`dataplane/chain-failed-attempt.ts`). A Claude subscription's refusal is not cut: its verdict is
built from the header it came with (`dataplane/sdk-attempt-response.ts`).

### Durable account breaker clocks and precedence

Account cooldown deadlines, their reason/reset provenance and breaker backoff evidence are durable
as well as warm. Observations coalesce per account on `ACCOUNT_STATUS_WRITE_INTERVAL_MS`, off the
normal request-critical SQL path. Boot and routing-catalog refresh hydrate the persisted evidence;
a fresh process need not send a failing request to rediscover a stored cooldown. Local in-flight
counts, recent-token accounting and model refusals, throttles and hangs remain local. The half-open probe hold
is stored too, and a hold this replica released is not taken back from a row read before that release
was stored. A release names every unlapsed hold its replica took, because the flush keeps one entry per
account and an earlier release may never have been written; the row clears only while it stores one of
them, so another replica's later hold stays.

Configured `disabled`, `exhausted` and `needs_reauth` outrank clock recovery. Neither expiry,
catalog refresh, restart nor a stale success enables a parked account. Only the existing authorized
operator/authentication recovery transitions may clear those blocks, including the bounded exhausted
re-test described below. A later cooldown may extend a deadline; older or shorter evidence cannot
erase the longer live restriction. Observation writes compare captured lifecycle and credential
facts, and success/recovery compares captured verdict authority: late outcomes cannot erase newer
cooldown evidence. Operator recovery and credential/lifecycle changes fence old observations. A
replica's own acknowledged write counts as read: an attempt captures that revision, not the older one
the catalog holds until its next refresh, so its verdict lands on the first refusal.

Postgres recovery generations and single-use permits already own fleet admission. A local half-open
hold is bookkeeping, not a second distributed lease. Automatic begin and permit issue check the
persisted unexpired cooldown in addition to existing status, generation and quota fences. Concurrent
replicas compete for one designated permit; it is consumed at the final upstream start. This is not
a claim of remote exactly-once execution or instantaneous catalog visibility.

The persisted deadline is authoritative even when a contender has no local cooldown clock. Permit
issuance alone is not proof of admission safety: the regression must count actual stub-upstream
starts by independent runtimes competing for the same durable generation. Successful recovery
clears only the breaker evidence captured by that generation, not restrictions observed afterward.

For healthy persistence and catalog refresh, define `W = ACCOUNT_STATUS_WRITE_INTERVAL_MS` and
`C = CATALOG_REFRESH_SECONDS × 1000`. The propagation budget from an observed restriction to another
replica installing it is:

```text
1.2 × W + 1.2 × C + persistence duration + catalog read/install duration + overlapping refresh delay
```

Both timer allowances include their maximum positive 20% jitter. Include measured I/O, installation
work and any already-running refresh that must finish before the next read; this is a conditional
healthy-service bound, not an unconditional wall-clock SLA. Until installation, another warm replica
may select from older evidence. Failed persistence retains pending restrictions and retries with
visible logs; failed refresh retains the last installed restrictive state rather than claiming
recovery. An outage or stalled timer invalidates the healthy-service bound. Shutdown drains pending
observations within the configured background drain budget, but a crash before flush, or an
unacknowledged drain, can still lose the freshest observation. No live two-replica deployment proof
is implied by this contract.

The budget assumes both timers keep firing, writes commit, catalog reads see those commits and
read/install work and overlapping refresh delay remain bounded. Manual `flush()` and refresh calls
prove transfer and merge semantics only; timer-driven tests must separately exercise the scheduled
write and catalog refresh path. Neither kind of repository test substitutes for live deployment proof.

**A rejected key is a re-tested cooldown, never `disabled`.** Through v2.14.0 an `api-key` (or
`none`) account's `401`/`403` parked it at an in-memory `disabled` — reported by the breaker,
deliberately not stored, never probed and never timed out. Production showed both halves of that
were wrong (2026-10-02): Kimi answers a spent *plan window* with `403 permission_error` in at least
three wordings, one of them unknown to its driver, so a healthy account sat out of rotation until a
human pressed Re-check; and every pool message meanwhile said `1 more needs a human (kimi
disabled)` while the stored row said `active` — the operator's word, minted by an upstream. Now:

- The breaker lands it on `cooling_down` with `cooldownReason: "credential-rejected"`, for
  `ROUTING_AUTH_FAILURE_COOLDOWN_MS`, source `estimated`. Each refused **re-test** doubles the wait
  — 15, 30, 60, 120 minutes by default — up to `ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS` (4 hours),
  widened by the same jitter as every other step so keys refused together are not re-tested
  together. A refusal is one incident, not one per response: every request already in flight when
  a key is refused comes back too — most of them refused, some answered `5xx` or `429` — and while
  the labeled cooldown is still running the breaker absorbs every one of those verdicts, of any
  kind: none moves the count, the label, or the instant. Five `401`s at once are fifteen minutes,
  not four hours; a `401`, a `500` and a `429` at once are fifteen minutes too, and the refused
  probe after them waits thirty, not sixty. Only the probe after the cooldown moves the state. (A
  `402` is not absorbed: it authenticated, and `exhausted` is the truer, terminal state.) The streak starts at the first refusal: server errors before it do
  not lengthen it, and a success starts it over. A server error on the *probe itself*, below the
  failure threshold, keeps the label and counts toward the streak — bounded by the cap. The one
  thing that can still move the instant inside the cooldown is a limiter *reading* — the parsed
  headers riding any of those responses, a sibling `429`'s included. It never shortens the wait and
  never re-labels it: when the reset the provider named is the longer one the cooldown takes that
  instant (the account cannot serve before it, whatever the key's state) and keeps
  `credential-rejected`, and the reading is not counted as a second refusal. A reading that names
  no reset moves nothing. A probe
  that is merely rate-limited proved the key works and drops the label. It is not a standing block
  : its cooldown evidence is persisted, but it is not stored as a standing status block.
- The filter drops it as `credential-rejected`, a reason of its own. It is **not** recoverable for
  reporting: it sits in the `needs a human` clause (`kimi credential rejected upstream, re-checked
  after <t> (estimated)`), it is never offered as the pool's `earliest reset`, and alone it is the
  `503`, not a `429`. The re-test is the router checking, not a window refilling.
- `disabled` is said only of an account whose stored status is `disabled`. The admin view shows
  `cooling_down` with `availability.cooldownReason: "credential-rejected"`, and the console says
  "credential rejected upstream — check the key".
- OAuth: `needs_reauth`, stored, ended by a completed login or by the one refresh a credential earns ([01-architecture.md](01-architecture.md)).

The cost, stated: a key the provider genuinely revoked is re-tried once per cooldown — about ten
times in its first day at the defaults, then at most six a day — and that one request fails over to the next
candidate like any other `401`/`403`. A Kimi `403` that names a suspension, ban or terms violation
stays `auth` even when it also mentions a usage limit (`kimi:account-suspended`), so a taken-away
account is never read as a spent window. The reverse holds as well: a body that names a *pause* —
"temporarily suspended until your 5-hour usage limit resets" — is a spent window, because it carries
both a reached limit and a clock that reopens it. Either one alone stays `auth`, and terms-of-service
wording counts only in the same sentence as the suspension, where it outranks any clock.

### Half-open bookkeeping and durable recovery admission

Each replica holds one local half-open probe for an account at a time, while the existing Postgres
recovery generation and permit remain the fleet admission authority. A cooldown expiring makes the
account eligible to **every** waiting request at the same instant, so without one, the backlog that
piled up during a five-minute cooldown dispatches onto the recovering account together and rate
limits it again before it has answered any of them.

| Rule | Statement |
|---|---|
| **Taken at attempt time** | Not when the candidate is merely *ordered*. A breaker probe ranks behind every healthy account (a recovery-permit holder ranks ahead, and under `sticky` a session's own half-open home keeps its rank; see *A recovery permit ranks first*) and is usually never reached; holding it for a request that walks past would park a recovering account for nothing. |
| **A refusal costs nothing** | The chain drops that candidate and walks on — no attempt spent, no `UsageRecord`, no upstream contacted. Nothing happened to that account. |
| **The hold is a routing state** | It rides in the health snapshot, so every request selecting *after* it was taken is filtered out as `probe-in-flight` — a `429` carrying the hold's expiry, because a clock fixes this in milliseconds. Never a `500`, and never a queue. |
| **Released on the verdict** | The moment the attempt is classified, not when its stream settles: the probe's question was "is this account back?", and it has been answered. `ROUTING_HALF_OPEN_HOLD_MS` is the backstop for a probe that never reports at all. |
| **Per account** | One account recovering does not gate another. Local holds do not authorize extra fleet starts: designated attempts require the current durable permit, consumed once at final upstream admission. |
| **Manual recovery intent** | **Re-check now** installs explicit full-health recovery intent through the existing durable generation. The coordinator may issue one designated permit; it does not promise that a subsequent request reaches the provider or that a prior remote call ended. |

### Health signals feeding it

| Signal | Source |
|---|---|
| Rate-limit headers and reset instants | `parseRateLimit` on every upstream response. A *reading*, not a verdict — see the precedence rule below |
| Subscription quota windows and utilization | Two kinds, never conflated. **Threshold-triggered**: the SDK's `rate_limit_event` events for Claude subs — fires only near the limit, so it is what trips the breaker but cannot rank headroom. **Continuous**: HTTP limiter headers on every response, and provider usage endpoints (Anthropic's OAuth usage endpoint for Claude subs, equivalents elsewhere) — a real percentage at any time, and the only thing `quota-aware` can rank on. Short-TTL cached, deduped per account |
| Consecutive failure streak | attempt outcomes |
| Auth failures | `401`/`403` → `needs_reauth` (OAuth; one refresh per credential generation runs off-path before it sticks), or a `credential-rejected` cooldown re-tested on `ROUTING_AUTH_FAILURE_COOLDOWN_MS`, doubling to `ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS` (API key / no auth) — never `disabled` |
| Balance / credit signals | `402` and provider-specific out-of-credits bodies → `exhausted` |
| Latency and error rate | `UsageRecord` rollups — see [08-observability.md](08-observability.md) |

All of it is folded into one **health snapshot**, held in memory, which is the only thing the
pure selection functions read.

### Where a quota window comes from

Two vocabularies, and keeping them apart is what stops the router recording a fact no provider
stated.

| Reading | Named by | Written by | Read by |
|---|---|---|---|
| **Quota window** — `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage`, `spend_limit` (a metered key's own cap, OpenRouter) | The provider, in a vocabulary the router shares | `RateLimitSignal.quotaWindows`, folded by the health store. The Claude subscription transport and the Codex OAuth transport speak it ([11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) §5, [03-providers.md](03-providers.md#openai-oauth--chatgptcodex-subscription)) | `quota-window-spent` in the filter, `quota-aware`, `router_quota_utilization`, the console's per-window gauges. Advisory windows (`QuotaWindowState.advisory`) are *not* read by `quota-window-spent` — see [02-domain-model.md](02-domain-model.md#quota-window-state) for the display-only rule |
| **Limiter reading** — `requests`, `input-tokens`, `tokens`, … | The provider, in its own words | `RateLimitSignal.windows`, parsed off every HTTP response | `quota-aware` only. It never filters an account: a limiter that hit zero has already cooled the breaker down |

An HTTP limiter has no `QuotaWindowKind` equivalent, so it never becomes a quota window — but it is
the fleet's *continuous* reading, published on every response, and `quota-aware` ranks on both.
Reading only the named windows means ranking nothing on every API-key account there is and silently
degrading to round-robin exactly where the policy is most useful.

Three merge rules hold everywhere a window is folded:

| Rule | Statement |
|---|---|
| **Per kind, never wholesale** | A reading replaces the windows it names and leaves the ones it does not standing. A turn reporting `five_hour` says nothing about `seven_day`, and reading that silence as a refill puts traffic back onto an account a seven-day window still blocks. |
| **The fresher `lastCheckedAt` wins** | Freshness decides, not provenance. A live reading is newer than a stored row almost always — but not when another replica observed one since, and not when the quota floor retired an expired window, which is exactly the reading a stale in-memory copy would otherwise re-assert as a full gauge. |
| **Absent ≠ empty** | A provider that names no window has said nothing, and what is already known stands. `[]` is the different claim that the account holds no windows — on a fresh process, that claim would overwrite everything the last one persisted. |

Quota state is durable as well as warm: the replica that observed a reading persists it to
`quota_windows` on a `QUOTA_WRITE_INTERVAL_MS` timer, off the request path, coalesced per account.
The catalog hydrates those rows at boot and `overlayHealth` merges this process's own readings over
them, so a restarted replica renders the last known gauge instead of an empty one. It is not a
scheduled task — an advisory lock would let one replica persist its readings and drop everyone
else's — and it is not a queue: a window is state, so the newest reading supersedes the older one.

## Running out — two different failures, never conflated

"The account stopped working" has two causes with nothing in common, and treating them alike is
the mistake that makes a pool look broken when it is fine, or fine when it is broken.

| Condition | Meaning | Status | Recovery |
|---|---|---|---|
| **Rate limited / quota window hit** | Temporary. A subscription's 5-hour or 7-day window is spent; it refills on a clock. | `cooling_down` | Automatic at the reported reset time; a half-open probe confirms. |
| **Out of credits / balance exhausted** | Hard stop. A prepaid balance (OpenRouter, z.ai, Kimi, MiniMax) hit zero, a billing account went away (Gemini), a plan expired, or billing failed. **No clock will fix it.** | `exhausted` | **Human action** — top up, fix billing, replace the key. The router routes nothing to it and re-tests it only on the [bounded clock](#the-bounded-exhausted-re-test) below. |

Rules:

| Rule | Statement |
|---|---|
| **Detect, don't guess** | The classification comes from the upstream signal — status code plus the provider's error body. This is a **driver-level** concern ([03-providers.md](03-providers.md)), because every provider words it differently. The router records *which* signal produced the classification, so a misclassification is debuggable. |
| **A verdict outranks a header** | Limiter headers ride *every* response, including the `402` that says the balance is dead — a drained account very often answers `402` **and** `x-ratelimit-remaining-requests: 0` in the same breath. The classified failure is the verdict and lands first; the parsed headers are a reading and land second, where they may extend a cooldown but **never** overwrite `exhausted`, `needs_reauth`, or `disabled`. Without this, a dead balance becomes a countdown, gets retried on a timer, and the client is told `429 + Retry-After` for something no clock fixes. The reading is still recorded — refused, not discarded — so the console can show what the limiter said. |
| **An instant is not a duration** | `x-ratelimit-reset` is documented as a duration (`6m0s`), OpenRouter sends epoch milliseconds, and some gateways send epoch **seconds** (`1784000000`). Read as a duration, epoch seconds parked an account until 2083. A bare number from 1e9 up to the epoch-millis floor (1e11) is read as an instant in seconds, labeled `estimated` because the unit is the router's inference. It is checked against the response's own `Date`: capped at a week past it (`9999999999` is 2286, a misread), and with no `Date` it is not trusted as a reset at all, so the breaker uses its own backoff (`providers/rate-limit/duration.ts`). |
| **`Retry-After` is digits or a date** | RFC 9110 `delay-seconds` is digits (a fraction tolerated, as `retry-after-ms` and some gateways send one); anything else that is not an HTTP-date states no reset. `Number()` used to read `0x10` as 16 s and `1e9` as 31 years (`providers/rate-limit/parse.ts`, sweep 101, 04.2). |
| **A verdict outranks a later verdict, too** | The same precedence holds between two classified failures. Requests run concurrently, so a `429` can classify *after* the `402` that already marked the account `exhausted` — and must not demote it back to `cooling_down`. Once an account is in a state no timer changes (`exhausted`, `needs_reauth`, `disabled`), later failures of any kind leave it standing; the first terminal verdict wins. |
| **Remove immediately** | An `exhausted` account leaves every candidate set at once, for every key and every pool. |
| **Surface loudly** | `exhausted` gets a **red banner on the dashboard**, not a status buried on a detail page. This is the failure an operator most needs to see, because it silently shrinks the pool while everything still appears to work. |
| **Survive the process** | Which is why the verdict is written to the row rather than kept in memory. A block that only one replica remembers is a block the next deploy erases: routing re-learns it with one more failed request, and the banner that was supposed to tell the operator was reset by the same restart. The clear is the mirror image: the operator's **Re-check now**, or the [bounded re-test](#the-bounded-exhausted-re-test) that presses it. |
| **Warn before it dies** | Where a provider exposes a balance at all, a low-balance threshold flags the account *before* it hits zero. |

### When every candidate is unavailable

Fail honestly and specifically. The error names the actual condition — "all 4 accounts in pool
`team` are rate limited, earliest reset 14:32Z", "all accounts out of credits" — and the status
code follows the cause:

| Cause | Status | Body carries |
|---|---|---|
| Everything `cooling_down` / rate limited | **`429`** with `Retry-After` | earliest reset instant across the candidates |
| Everything `exhausted` / billing failed | **`402`** | which accounts need a top-up |
| Nothing configured, or nothing in the key's scope | **`403`** | the scope that resolved empty |
| Mixed causes | the code for the **soonest recoverable** one, `429` if any account has a reset | per-account breakdown |

Never a generic upstream `500`. Never a silent fallback outside the key's scope.

**The message accounts for every rejected member.** The leading clause counts and labels only the
accounts it describes — `2 of 3 accounts in pool cn-models-team are rate limited or out of quota
(zai, minimax)` — and every other rejection follows in a clause named by what fixes it: `; 1 more
needs a human (kimi needs re-auth)` for `disabled` / `needs_reauth` / `credential-rejected` (the
last rendered `kimi credential rejected upstream, re-checked after <t> (estimated)`), `; 1 more does not serve this
model — a client change (ollama)` for `model-unsupported`, `; 1 more account out of credits and
needs a top-up (…)` when the leading clause was the recoverable one. The numbers in one message
always add up to the pool the request saw: "2 of 3" with the third unmentioned read as though one
account were healthy (#88). A `probe-in-flight` hold is the router's own and is never worded as quota: it reads `is settling a
recovery probe`, and a group mixing it with cooldowns reads `rate limited or out of quota, or
settling a recovery probe`. Still a `429` — clock-recoverable. A `needs_reauth` member also closes
the rendered sentence with who to reconnect and where
([06-protocol-translation.md](06-protocol-translation.md#reconnect-needed)).

Two details of the `429`'s honesty:

- **A reset instant is rendered with its provenance.** A provider-reported instant is stated
  plainly; one the router computed from its own backoff schedule renders as
  `earliest reset <iso> (estimated)`. A guessed reset presented as fact is worse than no reset
  at all.
- **An unknown reset gets a pause, not a countdown.** A `cooling_down` account with no recorded
  instant (a hand-set row that never went through the breaker) still answers `429` +
  `Retry-After` — but the wait is a configured floor, default **30 seconds**
  (`ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS`), because nothing is scheduled to clear the
  condition and a 1-second floor was a standing retry-per-second storm against it.

### An attempt that throws after the upstream answered

A driver hook that throws reading an answered upstream (provider drift: an unexpected header or body
shape) is an attempt like any other, because the upstream may have billed it: one row attributed to
the account (`upstream_error`, `errorClass` = the thrown class name), one breaker strike as a
`server-error`, and the chain fails over (plan 101, 02.7). Its clocks are released and the body
cancelled where it threw. A typed router error thrown after start stays the router's own answer.

### What a chain that failed answers

Attempts were made and every one failed with no answer worth relaying (a reset, an answer the
router could not read): the client hears **`503 upstream_unavailable`**, an upstream
fault recorded as `upstream_error`, never `no_healthy_account`, which says the pool had nobody to
ask (through 2.83.1 a single reset on a one-account pool read as the operator's capacity). When
every failure was capacity — `overloaded`, `server-error`, `connection`, `timeout`, and nothing
else — it carries wall `capacity` (`retryable: true`) and a `Retry-After`: the soonest breaker
cooldown among the accounts it tried, else `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` (plan 101,
13.8). Any other failure in the chain names no wait. A timeout is held as its own verdict, so a
chain ending on one deadline answers `504 upstream_timeout`, not this.

Before that, a walk that ends on a dropped **connection** (reset or refused, no byte to the
client) asks the account that dropped it again, `ROUTING_CONNECTION_RETRIES` times (1),
`ROUTING_CONNECTION_RETRY_MS` (250 ms) apart: one socket failed, not the account, and with one
account in scope there is nobody to walk to. An untried sibling is still asked first, with no wait,
and so is an account that answered `overloaded`, while `ROUTING_OVERLOAD_RETRIES` lasts.
A `timeout` is not retried in place: its deadline already waited.

A gateway that lost its own socket to the model server is the same event one hop further: an HTTP
`502`, `503` or `504` the driver reads as `server-error`, that came back within
`ROUTING_GATEWAY_RETRY_WITHIN_MS` (3 s) and names no wait of its own, follows the same rule and
spends the same count (prod, 14 days to 2026-12-22: 75 requests on a lone account, answered in 30 to
1500 ms). A slower one waited out the gateway's deadline and is the client's answer at once. One
request is one incident: the retry's own failure adds no breaker strike to the first ask's, and a
served retry clears it. A recovering account is not asked again in place, since its permit starts
one attempt. The Agent-SDK path has its own recovery and never takes this branch for a status.

When the planner stopped on a **request wall** — the request
itself refused wherever it goes (`requestAttributable`, e.g. `claude-sdk:extra-usage-gated` in its
third-party-apps wording) — the
answer is the request's own `400` (wall `request`), never a `429` a retry would meet again (05.14).

### When the chain is empty

The table above is only half the ways a chain empties. Selection drops an account for its **health**
("cooling down until 14:32"); planning then drops one for its **shape** — no translator for the
dialect pair, no driver for the provider, or no endpoint for the operation the route performs
(`POST /v1/embeddings` on an Anthropic-dialect account). Selection can hand planning a
candidate and planning can drop it, and neither layer sees the other's answer. So a request can end
with candidates found, none planned, and two competing explanations for it:

    pool = [ gemini (cooling down, 90s), anthropic-api (active) ]
    POST /v1/embeddings

**The verdict on an account that could have served the operation wins.** Reporting the plan's
reason here — `503`, "no account can embed" — is wrong twice over: it tells the operator to add an
account they already have, and it hands the client a permanent-looking refusal for a condition a
clock fixes in ninety seconds. That is non-negotiable 7's `cooling_down` ≠ `exhausted` rule, made
one layer above where it usually is. So the answer is the `429` and `Retry-After` from the table
above, naming the cooling account.

Only a verdict a clock or a human resolves takes precedence — `cooling_down`, a spent quota window,
a probe in flight, `exhausted`. A capable account dropped as `disabled`, `needs_reauth`, or
`model-unsupported` leaves the plan's own message standing, because that message is the more useful
of the two.

**An empty chain has three answers, in this order.**

| | Answer | When |
|---|---|---|
| 1 | The router's own **labelled estimate** | A token count whose every remaining candidate states no counting endpoint — Claude subscriptions, OpenAI-dialect accounts, or both. There is no provider to ask; the router answers with its own number and says so — `estimated: true` beside `input_tokens`, plus `estimate_basis` ([06-protocol-translation.md](06-protocol-translation.md#counting-tokens)). No upstream is addressed and no account is disturbed, so no account's health withholds it |
| 2 | The **health verdict** — `429` + `Retry-After`, or `402` | An account that could have served the request was held back, and nothing can be estimated |
| 3 | The **named refusal** | Every other scope that cannot perform the operation. The shape gap is the whole truth and is reported as such |

The estimate was once second, below the health verdict, and reserved for subscription-only scopes.
Production (2026-12-14) showed both halves wrong for a client that counts before it compacts: every
gpt-* count was a `503`, and one exhausted account's `429` answered counts while healthy
subscriptions were serving the same key. A scope where **no** account is left at all is still
selection's own `429`/`402`: the estimate needs a candidate to answer for.

### Which failure the client hears

The table above decides a chain that never started. A chain that *did* start has the same problem
one attempt at a time: three candidates, three different reasons, one status to return. It is
resolved by the same rule — **the most actionable failure wins, never simply the last one.**

| Rank | Failure | The caller's next step |
|---|---|---|
| 1 | A clock fixes it — `429` | Wait the `Retry-After`, then the pool serves. |
| 2 | A human fixes it — `402` top up, `502` re-authenticate the Account | One named action, by the operator. Reachable only once the chain is over: a `401`/`403` mid-chain is walked past (the account parked, the next candidate tried), so a `502` here means the eligible walk ended. It still outranks a later candidate's relayed `400`, the same way `402` does — a pre-existing property of this table, not a new one. |
| 2½ | The upstream was reached and hit its deadline — `504` | Retry; transient, but names no instant. A chain whose every attempt timed out answers this, never the empty-pool `503` — that status says nothing was attempted, and a coding agent's retry policy reads the two differently. A *connect* failure contributes nothing: the account was never reached, which is what "nothing" means. |
| 3 | The upstream answered — relayed verbatim | Whatever the provider said, in the provider's own words. |
| 4 | *This one Account* could not take *this request* — `400` no faithful conversion into its dialect, `500` a credential this router cannot read | Nothing the caller can use. |

Two arguments produce that order, and they are the same argument twice:

- **A pool is serviceable again at its earliest reset.** So one account's `429` outranks any verdict
  a *different* account gave. Answering `402` — "no timer will fix this" — while another candidate
  cools down for thirty seconds is false, and it is non-negotiable 7 read from the caller's side.
- **An Account that answered has proved the request itself was fine.** So a refusal specific to one
  Account never speaks for the chain. A mis-encrypted credential on candidate 3 is the *router's*
  broken state; surfacing it as a `500` erased candidate 1's honest `429` and the wait that came
  with it, leaving the client to retry blind.

Ties keep the earliest attempt's, so the account named is the first one that failed that way —
except between two spent windows, where the **sooner** wait wins, for the same reason the
"every candidate unavailable" table reports the soonest reset.

The two descriptions stay distinct all the way to the client. A clock fixes a resettable periodic
key cap: a fresh, provider-reported `spend_limit` window that is spent and names a future reset
yields `quota_exhausted` (`429`, `wall: clock`, `reset_at`, `retry_after_s`) and temporary
`upstream rate limited (...)` wording, never a top-up instruction. Only a genuinely drained balance,
where no such reset evidence exists, says `credits-exhausted` (`402`, "needs a top-up, no timer will
fix it"). A spend refusal borrows a key cap's reset only on evidence that the
refusal is about that cap, and the evidence is the refusal's own words, never the reading alone:

- The driver flags a refusal `keyCap` when it names the key's own cap (`limit_source:
  openrouter_key_limit`, `Key limit exceeded`, `… create a key with a higher daily limit`) or names
  neither the key nor the balance. A flagged refusal borrows the reset of the key's fresh
  `spend_limit` reading when the cap is at or past the near-cap bound (default 0.9), not only at
  100 %: OpenRouter refuses a request the cap's remainder cannot cover, so the refusal lands while
  the reading is still under 100 % (prod 2026-11-23: parked `exhausted` at 17:00Z, answered "needs a
  top-up" until 03:03Z, three hours past its 00:00Z reset; #441). It is then a clock: `429` +
  `Retry-After`, `cooling_down` until the cap's reset.
- A refusal that names the prepaid balance is flagged `namesBalance` (`limit_source:
  openrouter_credits`, `Insufficient credits`, `settings/credits`) and borrows nothing, **whatever
  the cap reads, 100 % included**: no key reset refills a balance. It stays `402` and `exhausted`.
  `namesBalance` outranks `keyCap`.
- `limit_source: openrouter_credits` is classified `credits-exhausted` (`openrouter:credits`) from
  the field itself, ahead of every wording rule and after the oversized-request exception (`reason:
  weight_exceeds_budget`, which shares the source and is about one request). Without it, one worded
  neutrally on a `403` with no numeric `error.code` fell to the status and read as `auth`, a refused
  credential.
- A `credits-exhausted` refusal that says nothing either way (no flag: a `402` no rule could read)
  borrows only from a cap the reading says is fully spent, where refusal and reading agree and
  nothing contradicts them.
- A reset the refusal states itself always stands and nothing is borrowed: a reset or `Retry-After`
  in its headers first, the body's `metadata.resets_at` when the headers state none. A
  `total` cap names no reset and stays a human's. A stale reading lends nothing.
- The breaker and the client's error read one predicate (`keyCapResetFor`), so the status a client
  is told and the state the account lands in cannot disagree.

The developerz.ai client's frozen-sentence regex contract
(`upstream rate limited`, `earliest reset ... (estimated)`) still holds unchanged.

Every attempt still writes its own `UsageRecord`, so the account that could not be dispatched to
stays visible to the operator. It just does not answer the client.

### Overflow (optional, opt-in)

A Pool may designate one of its **members** as the **overflow Account** — typically a paid API key
— selected for a new session only when every other member is ineligible.

| Property | Value |
|---|---|
| Default | **Off.** Spending real money is opted into, never inferred. |
| Membership | **The overflow must be a member of the Pool.** The designation withholds that membership from the policy; it never admits an Account from outside. |
| Trigger | The primary candidate set — the members *other than* the overflow — is empty after filtering. Not on a single 429, not on latency. |
| Existing session | A healthy, in-scope binding to the overflow remains first when primary members recover. A disabled, removed or out-of-scope overflow cannot regain eligibility through the binding. |
| Scope | The same intersection as everything else, `pool_members ∩ key_scope`, with no exception for the overflow. |
| Visibility | **A `UsageRecord` carries no overflow marker** (it records `pool_id` and `account_id`, nothing that says an attempt was overflow-served). "Why did we spend money last night" is answered by *where attempts landed*: the [weekly usage report](08-observability.md#weekly-usage-report) derives, per service key and per pool with an overflow account, the share of that key's attempts in the pool that landed on the pool's overflow account (2 of 8 attempts is 25%). It reads the pool's overflow designation as it stands when the report is generated, not as it stood during the week, and says so in a caveat. The usage page's account and pool breakdowns show the same spend by account. |

Overflow is distinct from `priority-failover`: that policy orders the pool's own members;
overflow is a member of last resort, included only when primary candidates are unavailable or an
existing session is already bound to it.

**Why membership is required.** The candidate set is `pool_members ∩ key_scope` and nothing
widens it. An overflow outside the membership sits outside that intersection: a key scoped to
pool `team-a` would spend a corporate Account it never named — and see its models in `/v1/models`
— the instant every member of `team-a` cooled down. Requiring membership keeps the invariant true
by construction and costs the operator nothing: put the paid key in the pool, mark it the
overflow, and it stays held back for new sessions until it is the only thing left. The admin plane refuses a write
that would break the rule (`overflow_not_member`, `400`), including an edit that drops the
overflow's own membership, and routing ignores an overflow reference that predates the rule
rather than honoring it.

### The deployment roster, and the check that reports drift

Membership is normally written through the admin plane. A deployment can also **declare** the pools
it expects in a version-1 JSON roster, mounted read-only and named by `POOL_ROSTER_PATH`; the mount
rules, boot refusal and env reference are in
[09-deployment.md](09-deployment.md#optional-deployment-pool-roster). The shape:

```json
{"version":1,"pools":[{"name":"team-a","members":["claude-1","claude-2","api-key"],"overflow":"api-key"}]}
```

| Field | Meaning |
|---|---|
| `pools[].name` | The Pool's name — exact, case-sensitive, unique in the file. The name is how a roster entry finds its live Pool. |
| `pools[].members[]` | **Account labels**, not ids — the label an operator gave the Account. At least one, no duplicates within a pool; the same label may appear in different pools. A roster never creates, renames or relabels an Account. Labels are not required to be unique across Accounts: where two share one, the check reads the first Account it sees holding it, and a Pool holding a *different* Account with that label reports `missing_member` — so give every Account its own label. |
| `pools[].overflow` | **Required, not optional.** A label that **must also appear in that same `members` list**, and must not be its sole member. |

The overflow rule is the one above, restated declaratively: the overflow is a **member of last
resort**, withheld from the policy until every other member is ineligible for a new session, and
never an account from outside the pool. The roster's schema is stricter than the admin plane's
writes: an `overflow` that is not a member, or that is the Pool's only member, refuses the file at
boot, while an admin write only refuses `overflow_not_member` (`400`) — the sole-member shape it
still accepts is the one a roster refuses to declare. Because `overflow` is a required field, every
roster entry names a member of last resort: a Pool the operator deliberately runs with **no**
overflow cannot be declared, and listing it anyway reports `no_overflow` on every run until the Pool
is given one or removed from the roster.

A live Pool the roster does not name is **not** drift: the roster governs the pools it lists, and an
operator's ad-hoc Pool is configuration, not a discrepancy.

#### Keeping the members independent

**The roster's members are the operator's assertion that those Accounts are independent upstream
subscriptions.** Five Claude Max subs side by side is the shape this whole page rests on — five
quota windows, five cooldowns, five resets. Two Accounts minted from the *same* subscription are
one window wearing two labels: the pool fails over from one to the other and lands on the same
wall, and the roster that lists both reads as redundancy that does not exist. So declare one entry
per subscription, not one entry per Account row you happened to create, and retire or re-label the
duplicate rather than leaving it in a pool.

#### The drift check

`pool_roster_check` is a **read-only** scheduled task: pools, their memberships and account labels
are read, then folded against the roster by the pure `diffRoster`. It **reports; it never
reconciles** — no pool, membership or Account is created, edited or deleted by it. A drift is a
decision (an Account was retired, a label was typo'd, a member was meant to be added), so the
check's whole output is one alert line per item and one gauge series per (pool, kind); a task that
"fixed" the roster by writing the database would silently change what the operator declared.

| Kind | What drifted |
|---|---|
| `pool_missing` | The roster names a Pool no live Pool carries. Reported under the **roster's name** — that Pool has no id, and the name is the only handle an operator has to go fix it. |
| `missing_member` | A roster member whose label resolves to no Account at all, or resolves to an Account the Pool's membership does not hold. |
| `unexpected_member` | The Pool holds an Account the roster's members do not name. |
| `no_overflow` | The roster names an overflow and the live Pool engages none — the pool has no member of last resort, so it serves nothing once every ordinary member is ineligible. |
| `overflow_mismatch` | The live overflow is a member the roster does not name as the overflow, or is not a member at all. The item names the Account that **is** engaged, because that is the row to change. |

The check resolves a member **by label to the live Account's id**, so a pool whose membership holds
the right Account compares equal even though the roster never mentions an id. It runs on
`POOL_ROSTER_CHECK_INTERVAL_MINUTES` through the ordinary scheduler (advisory lock, `ScheduledTaskRun`
outcome) and is constructed **only** when `POOL_ROSTER_PATH` is set. Metric, alert line and the
monitoring condition are in
[08-observability.md](08-observability.md#pool-roster-drift).

## Reset visibility and manual re-check

The operator's two questions when a pool degrades are *"when does it come back?"* and *"is it
back yet?"* Both are answerable in the UI, without reading logs.

**Every unavailable Account carries a reset timestamp**, shown as an absolute local time *and* a
live countdown — "resets 14:32, in 47 min". The source of that timestamp is **labeled**, because
a guessed reset presented as fact is worse than no reset at all:

| Source | Shown as | Where it comes from |
|---|---|---|
| **Provider-reported** | the time, plainly | `resetsAt` on a Claude `rate_limit_event`, a `Retry-After` header, or a provider-specific field. The truth; always preferred. |
| **Computed estimate** | the time, explicitly marked an estimate | derived from the window type when the provider reported nothing. |
| **Unknown** | "unknown — will retry with backoff" | nothing reported and nothing inferable. No invented number. |

**Per-window breakdown, not one number.** A Claude subscription runs several concurrent windows —
5-hour, 7-day, and the per-model 7-day windows — that **reset independently**. Each is shown with
its own utilization and its own reset time; the account is blocked by whichever is exhausted, and
the UI says which.

**Label the signal kind next to the number.** A utilization figure sourced from a
**threshold-triggered** signal (the SDK's `rate_limit_event`) is absent for most of a window by
design — an empty gauge there means "nothing near the limit", not "no data" and not "broken". A
figure from a **continuous** signal (the OAuth usage endpoint) is a real reading at any time.
Showing both as an identical bar makes a correct empty gauge look like a fault, and makes a missing
continuous signal invisible — the one case an operator needs to act on, because `quota-aware`
silently stops working without it.

**`exhausted` has no reset.** That absence is exactly what distinguishes it from `cooling_down`.
Display **"needs top-up"**, never a countdown, and never invent an ETA. Its bounded re-test (below)
is a recheck the router presses, not a reset: it names no instant the account will serve again.

### "Re-check now"

A button, per account and for all accounts at once. It records an explicit recovery intent and
installs the resulting account state in the local warm catalog before completing.

| Property | Behavior |
|---|---|
| What it does | Atomically increments the account lifecycle and full-health recovery epochs, clearing a currently stored `exhausted` to `active` only when the current guarded authentication evidence permits recovery. Reconciliation clears breaker/backoff state while preserving usage accounting and provider quota evidence. It does not query an upstream quota endpoint. |
| Throttled | A short **server-side**, per-account cooldown shared across replicas and restarts. The database reserves authentication work before CLI execution. |
| Inline outcome | Reports whether the recheck committed, when another is allowed, and any configured status it cleared. A CLI-managed account may also report its local Claude authentication check. No absent quota reading is invented. |
| Last checked | The database records requestedAt for the durable generation, including automatic recovery; cooldown refusal returns its held timestamps. |
| **Claude authentication** | Before the recovery commit, a reserved local `claude auth status` check receives the captured account facts; no database lock crosses the subprocess. Only a confirmed check against the exact observed `needs_reauth` may recover authentication. The check itself bills no turn. |
| **Live-healthy accounts** | An account nothing holds out of rotation — overlaid status `active`, no breaker clock running, no spent window, no recovery generation still gating it — gets a **settled** generation: the epochs bump and the cooldown applies, but no permit is published and no probe is demanded. Through 2.55.0 every re-check published a pending generation, so "Re-check all" on five serving subscriptions gated each behind one permit and every other request waited `RECOVERY_REQUEST_WAIT_MS` and got `429` (plan 101, 03.1). Anything blocked or cooling still gets its one probe. |
| **Re-check all** | Commits each account with bounded concurrency (`ACCOUNT_RECHECK_ALL_CONCURRENCY`, default 4), then installs the catalog **once**, then demands and audits per account: one five-table reload for the fleet rather than one per account. |
| **The probe** | The pending generation is demanded at once; its permit is spent by a client request or, after `RECOVERY_REQUEST_WAIT_MS`, by the router's own probe (*The router sends the recovery probe itself*). The response returns before that probe is sent and does not report its verdict; the account's recovery state does. |
| **Stored status authority** | Recheck preserves `disabled` and `needs_reauth`, and a committed recheck of a parked refreshable OAuth account buys one more refresh attempt, off-path. It clears only current `exhausted`; a successful guarded Claude auth check recovers `needs_reauth` before the atomic recovery request captures current intent. The catalog barrier precedes audit and response work. |
| **Recovery admission** | A durable generation reserves at most one designated attempt across replicas. Pending/issued state gates further starts; only its captured old quota revisions may be bypassed. Success supersedes that captured blocking authority without changing provider utilization/reset, while a newer provider reading remains authoritative. PR147 is reviewed and merged; release/deployment remain pending. |

Reset instants and utilization are also exposed on the API so an operator can alert on them
externally; see [08-observability.md](08-observability.md).

### "Test now"

A second, distinct button, per account. **Re-check now answers before any provider turn**: it
records recovery intent and may run a local Claude auth check; the one probe its permit earns is sent
afterwards, through this button's transport, only if no client spends the permit first. Test now
answers synchronously whether this credential
completes a request: it addresses the account directly, bypassing pool membership, key scope and
failover, and sends the smallest real completion the account's dialect can make.

| Property | Behavior |
|---|---|
| What it does | One real, minimal completion (capped output) against this account's own credential, via the exact same attempt path a live request takes — same headers, same failure classification. |
| Cost | Real, every time. An HTTP account spends a token or two of a real quota window; a Claude subscription spends a turn **and** spawns a `claude` subprocess. |
| Confirmation | The Agent-SDK path refuses to run without an explicit `confirmed: true` on the request — the console shows a confirmation dialog naming the subprocess and the spend before it ever fires. Every other provider's press goes straight through. |
| Throttled | Its own **server-side** per-account cooldown, longer than Re-check now's and never shared with it — a free button's presses must never spend a paid one's window, or the reverse. Only the operator's press stamps it: a router recovery probe or a background turn reuses the same probe but never spends the button's cooldown (plan 101, 03.8). |
| Model | The operator names it, same as a client would. The account's declared set is not a substitute: it says what the upstream *accepts*, not which name this press should spend. |
| Outcome | `ok` or `failed`, plus a short, safe message — a router-authored sentence, the account's own one-word reply, or a failure signal, never a raw upstream body or credential material. |
| No fan-out | There is no all-accounts form. A button that spends a real request — and on the Agent-SDK path a subprocess — per account in a pool is not one this console offers. |

### Discover models — the third button, and the free one

| Property | Behavior |
|---|---|
| What it does | One `GET` at the provider's own model listing, on this account's own dialect and credential, through the same attempt path — then **merges** the ids into `supportedModels` so selection and `GET /v1/models` both see them. It adds every listed id the account lacks and keeps every id it already has. |
| Never removes | An id on the list the catalogue does not carry — a pinned variant, a hand-added id — is kept and answered as `notInCatalogue`, beside `added`. Removing one is a separate, deliberate `PATCH /:id/models {"remove": [...]}` (the console's "Remove these from the account"). Prod 2026-11-15: a discovery that replaced the list dropped a hand-added id, and ~320 tasks over 19 h were refused `model-unsupported`. |
| Cost | None. A listing bills no tokens and spends no quota window, which is why it carries neither a cooldown nor a confirmation — the opposite of Test now on both counts. |
| Its scheduled twin | The button itself is never scheduled, but the hourly catalog sweep runs the same add-only merge for every Account it lists, with four extra refusals: an empty `supportedModels` is never written (it would narrow a passthrough), an id in `supported_models_removed` is never re-added, an Account whose `auto_add_models` is off is skipped, and on an aggregator (OpenRouter) only a newer version of a model the list names is added. Nothing on a timer **removes** an id: an upstream retiring one name must never quietly take an account out of selection mid-deployment. |
| Empty answer | Written as *nothing*, never as `[]`. An upstream that listed no models has told the router nothing; declaring "serves no model" would turn a config gap into a `503` per request. |
| Refused for | Claude subscriptions — the Agent SDK owns that catalog and there is no listing endpoint to ask — and any provider with no implementation. Refused by name, before a socket is opened. |
| Where the write goes | Through the one `supportedModels` writer (below), so it holds the row lock, audits the ids that moved and refreshes the warm routing catalog exactly like an operator's edit would. A second audit row, `account.models_discovered`, records that the question was asked at all. |

### Every write to `supportedModels` goes through one function

`services/accounts/supported-models.ts` is the rule; `supported-models-writer.ts` runs it inside the
repository's row lock (`editSupportedModels`: `SELECT … FOR UPDATE`, decide, write, one
transaction). The field-wise account `update` cannot write the column at all. Its writers:

| Writer | Shape | Removes an id when |
|---|---|---|
| "Discover models" | add | never |
| `model_catalog_refresh` sweep (`catalog-sweep`) | add, only to a non-empty list, never an id in the removal memory, only when `auto_add_models` is on; on an aggregator, only newer versions of what the list names | never |
| `PATCH /api/admin/accounts/:id/models` `{ add?, remove? }` | add / remove single ids | the caller named it in `remove` |
| `PUT /api/admin/accounts/:id/models` `{ models, removing }` | full replace | the caller named it in `removing`; an id the replacement drops that `removing` does not name refuses the write `409 supported_models_removal_unacknowledged`, naming it |
| `PATCH /api/admin/accounts/:id` `{ supportedModels, supportedModelsRemoving? }` | full replace | same rule as `PUT`; refused before any other field in the body is written |
| `POST /api/admin/accounts` | the initial list | — (there is nothing to remove) |

**The invariant: an id leaves the list only when its caller named it.** A client holding a list read
before another edit cannot drop the id that edit added, and two operators adding one id each both
land — the add/remove operation never round-trips the list, and the lock serializes the two writes.

**Every change is audited** as `account.supported_models_changed` with `added`, `removed`, the
`source` (`discover`, `catalog-sweep`, `operator-edit`, `operator-replace`, `account-update`) and the caller as the
row's actor, plus one `account supported models changed` info line. An edit that changes nothing
writes no row.

**A removal is remembered** in `accounts.supported_models_removed` (`[{ model, removedAt, by }]`) for
`MODEL_REMOVAL_MEMORY_DAYS` (default 30), pruned on each write and filtered at catalog load. Routing
reads it for one thing only: an account dropped `model-unsupported` for an id it recently removed
carries the removal on its rejection, the `404 model_not_found` sentence names it in place of
"a client change" (`"<id>" was removed from <label>'s supported models at T by X`), and the refusal
writes one `warn` line `model refused: removed from the account's supported models` with the
account, the id, when and by whom. It never admits or excludes an account.

## Worked example

Pool `default`, policy `priority-failover`. Four accounts — note that three are the *same
provider*:

| Priority | Label | Provider | Kind |
|---|---|---|---|
| 1 | `claude-a` | `anthropic-oauth` | Max subscription |
| 2 | `claude-b` | `anthropic-oauth` | Max subscription |
| 3 | `claude-c` | `anthropic-oauth` | Max subscription |
| 4 | `openrouter-1` | `openrouter` | metered API key |

| Time | Event | Candidate set after filter | Serves | Note |
|---|---|---|---|---|
| T0 | Steady traffic | a, b, c, or-1 | **claude-a** | Strict order. b and c sit idle by design. |
| T1 | `claude-a` five-hour window hits 100% | b, c, or-1 | **claude-b** | Quota signal filtered a out *before* any 429. Zero failed requests. `cooling_down`, with a countdown from the provider-reported `resetsAt`. |
| T2 | `claude-b` returns `429` with a reset instant | c, or-1 | **claude-c** | The 429'd request retried onto c and succeeded. b is `cooling_down` until the reported reset. |
| T3 | `claude-c` seven-day Opus window exhausts | c (for Sonnet), or-1 | **claude-c** for Sonnet, **openrouter-1** for Opus | Filtering is per requested model *and* per window — c's 5-hour and 7-day-Sonnet windows are still healthy, so c keeps serving what it can. |
| T4 | `claude-c` exhausts every window | or-1 | **openrouter-1** | The pool is now spending money. Exactly the intent: subscriptions first. |
| T5 | `openrouter-1` returns `402` / out-of-credits | ∅ | — | or-1 becomes **`exhausted`**, not `cooling_down` — red banner, "needs top-up", no countdown. a/b/c are still cooling, so the request fails **`429` + `Retry-After`** naming a's reset: the soonest recoverable cause. Never a `500`, never a hop outside the key's scope. |
| T6 | `claude-a`'s window resets | a | **claude-a** | Highest priority is eligible again; the pool climbs straight back to free capacity. `openrouter-1` stays `exhausted` until a human tops it up — no timer will do it. |
| T7 | Operator hits **Re-check now** on `claude-b` | a, b | **claude-a** (priority) | The provider lifted the limit early. b returns to `active` immediately instead of waiting out a clock the router computed for itself. |

Two variations on the same four accounts:

- **Policy.** Swap to `quota-aware` and traffic tracks whichever of a/b/c has the most headroom
  instead of draining `claude-a` to zero — keeping all three usable and deferring
  `openrouter-1` for longer. **Two conditions.** It needs a *continuous* headroom reading for
  a/b/c — the OAuth usage endpoint, since the SDK's events say nothing until a window is nearly
  spent — or the three tie at unknown and the pool rotates instead of ranking. And because a, b,
  and c are subscription accounts, the policy may only re-rank Sessions that are **unbound**; an
  in-flight conversation stays on its Account until its binding is invalidated.
- **Key scope.** A key scoped to `[claude-a]` only never sees b, c, or or-1. At T1 its candidate
  set is empty and it gets `429` + `Retry-After` — it does **not** fall through to `claude-b`,
  even though `claude-b` is healthy and in the same pool. That is the scope guarantee working
  as designed, not a bug.

## Testability

| Property | Consequence |
|---|---|
| Health is an **injected snapshot**, not a live lookup | Construct any pool state in a test literal. |
| The clock is **injected** | Cooldowns, resets, and backoff are tested without waiting. |
| Selection is **pure** | Same inputs, same account. No mocks, no fakes, no network, no DB. |
| Rendezvous hashing is **pinned** | A set of `(session, accounts) → expected account` triples is asserted against hard-coded literals. If the hash changes, every *unbound* session reshuffles onto a cold cache on upgrade — a breaking change with a migration note, not a test to update casually. Persisted SDK-path bindings are what stops the same change from breaking live conversations outright, which is precisely why they are stored rather than recomputed. |
| The Session → Account binding is **an input, not a side effect** | Selection receives the existing binding in its snapshot and returns the same Account, or returns "invalidate and rebind" — both assertable in a pure test, with no SDK and no subprocess. |
| I/O lives only in step 5 | Integration tests cover dispatch and streaming; unit tests cover every decision. |

## Read next

| Doc | Covers |
|---|---|
| [01-architecture.md](01-architecture.md) | Where selection sits in the request lifecycle |
| [02-domain-model.md](02-domain-model.md) | Pool, Account, Session field definitions and state machines |
| [03-providers.md](03-providers.md) | Where quota and rate-limit signals come from, per provider |
| [11-anthropic-agent-sdk.md](11-anthropic-agent-sdk.md) | Why the Session → Account binding is load-bearing (§4), and which quota signals are continuous vs. threshold-triggered (§5) |
| [04-api-keys-and-access.md](04-api-keys-and-access.md) | Key scope — how a key resolves to a candidate set |
| [06-protocol-translation.md](06-protocol-translation.md) | What happens to the request once an account is chosen |
| [08-observability.md](08-observability.md) | Usage records, health surfaces, metrics |

### Authorized recovery and stale verdicts

Lifecycle versions fence stale observations; they do not alone clear breaker or quota state. Full-health recovery has its own cumulative version and authentication recovery another. Explicit enable/recheck clears breaker/backoff state while preserving in-flight accounting, recent usage and quota evidence. Authorization recovery clears authentication-associated verdicts only where the current configured status permits. Successful login or routine refresh never implicitly enables a disabled account or clears billing exhaustion. Same-lifecycle delayed success also carries the local verdict version, preventing it from erasing a newer failure.

Recheck commits its lifecycle/full-health recovery intent atomically, clears only a currently exhausted configured status, after any guarded Claude authentication check has completed outside the transaction. A confirmed auth check recovers only the exact observed needs_reauth lifecycle/ciphertext/status. Durable queued writes compare all original facts, including NULL credentials. The durable generation permits at most one designated start across replicas, without remote exactly-once or instantaneous catalog visibility guarantees. Recheck preserves provider quota readings and retires only captured blocking authority after success.

### Durable quota observation ordering

Quota writes compare provider-observation timestamps per account/window; older observations cannot replace newer evidence. Equal timestamps conservatively retain greater utilization and the later reset on a live reading rather than inventing headroom. A floor-retired window rejects observations with the same or an older timestamp; only a strictly newer provider observation clears its retirement tombstone. Each accepted mutation advances the durable window revision. The idle quota floor compares the exact observed revision and reset and requires expiry against both its scheduler cutoff and the database clock. The floor also checks current configured status in its guarded write, preserving an account concurrently parked as exhausted. It clears utilization/reset to unknown while retaining the original provider observation age and records retirement separately; a concurrent newer reading survives, and replay of retired evidence cannot resurrect it. This ordering does not grant a global recovery probe or bypass persisted spent-quota evidence during recheck.

### Background work and open recoveries

Background turns (credential keepalive, idle probe, model-catalog reads) stay off an account only
while its recovery may still have a call on the wire: an `issued` permit, or a `failed`/`uncertain`
attempt before its `next_allowed_at`. A designated probe settles `succeeded` at its first model
output, not at the end of the stream, so a long turn does not hold the account's gate for its whole
duration; the end-of-stream verdict still reaches the breaker through `followAttempt`, and a stream
that breaks later still strikes. A candidate with no permit is dropped before its body is built. A
recovery that ended `succeeded` owes no wait: if the account
trips again, the next automatic generation may begin as soon as the breaker's own cooldown has
passed. The gate (`beginAutomaticRecovery`) ignores `next_allowed_at` for a `succeeded` row; the
column is still written and still governs the operator's Re-check cooldown, and it gates what
follows a `failed` or `uncertain` attempt. A `pending` generation has nothing in flight and advances only
when it is demanded (a live request, a re-check, or the router's reopen sweep); gating background work on it left an account no key routes
to un-kept-alive until its login went cold (prod, 2026-10-07). The durable predicate
(`background-account-eligibility.ts`) and the warm one (`recoveryBlocksBackground`) agree.

### Durable recovery progress

Recheck first atomically reserves a database-time operator check; a held cooldown or busy lease returns progress without a CLI call or authentication mutation. The acquired claim captures account facts for a local Claude authentication check, with no database lock held across the subprocess, then finalization validates the claim and atomically commits or joins current recovery intent. Positive authentication recovery publishes its own settled generation (no admission probe) before finalization, which joins that authoritative cooldown without resetting health intent or demanding a probe; negative evidence is eligible only while its original lifecycle and credential still match. A concurrent disable remains authoritative. The database owns the cooldown across replicas and restarts; a declined press returns the existing generation and its timestamps.

Public recovery progress exposes only generation, state, outcome time and next allowed time. Pending means awaiting admission; issued means a designated attempt has been reserved and its outcome is still awaited, rather than proof that a provider request is running. Failed, uncertain and cancelled states do not claim recovered health. The UI continues showing progress during cooldown. Private boot identity and admission permits never enter account DTOs. Actual PostgreSQL integration coverage uses independent boot identities, catalogs and dispatchers; concurrent requests reserve one designated mocked upstream start. PR147 merged this reviewed implementation; release and deployment remain pending.

Recovery ownership and pending preparation leases are durable; an issued permit is never reassigned to another boot. If its outcome cannot be established it becomes uncertain, rather than silently opening another start. `uncertain` is bounded like `failed`, not terminal: once its `nextAllowedAt` passes, an automatic hint (`cooldown-expired`, filed by a client's `probe-in-flight` rejection or by the router's reopen sweep) supersedes it with a fresh pending generation, and the superseded permit stays fenced. An owner-recorded `uncertain` (translation failure, shutdown) has settled, so it waits `RECOVERY_COOLDOWN_MS`, unless a client leaving is what ended it (next paragraph); a permit fenced while possibly still on the wire (credential or lifecycle changed under it) holds until `issuedAt + RECOVERY_MAXIMUM_OUTCOME_MS`; one whose owner boot vanished without a shutdown (a hard crash, or a shutdown that lost the database or ran past `RECOVERY_SHUTDOWN_DRAIN_MS`) is marked `uncertain` only after that same bound, then is immediately supersedable, because no replica can tell a dead owner from a live one holding a long stream. A graceful shutdown does not leave that wait behind: issuance closes with request admission at the signal, and once in-flight requests are aborted the coordinator writes every queued verdict, then marks each permit this boot still holds `uncertain` under the `RECOVERY_COOLDOWN_MS` rule (never `succeeded`, never another boot's permit) before the process exits. Prod 2026-11-02: a rollout dropped the queued `router_shutdown` verdict and held one account out of service for the full 600 s. Through v2.19.0 `uncertain` blocked routing until an operator pressed Re-check (prod, 2026-10-04: one cancelled Codex request held an account at 18% of its window out of rotation). A later explicit generation is a new operator decision and cannot guarantee the earlier remote call ended. Known local lifecycle, ciphertext, recovery or quota changes are checked again immediately before dispatch; other replicas observe committed intent through their bounded catalog refresh. Success retires only captured quota authority, retaining the original provider reading and age. Warm overlays honor that retirement, and expired continuous readings do not invent present headroom. Reviewed local validation passed 4,675 tests across 348 files, including observed-generation races; the isolated production-enabled recovery/guard benchmark passed 8,000 requests with no failures or buffering and maximum p99 0.65 ms. PR147 merged through the normal protected flow after all five required checks and nine resolved review threads; release and deployment remain pending.

A client that cancels a stream after the upstream has produced model output — a content, thinking, or tool-argument delta, not an envelope frame such as `message_start` or `ping` — settles the recovery attempt as `succeeded` and records health success: the account demonstrably served. A cancel before any model output, or while still queued for a slot, proves nothing: it settles `uncertain` and gives back the permit and the probe hold at once, so the very next request may probe. Clients that keep leaving with no verdict in between are what a dead account looks like, so from the second one the wait doubles from `RECOVERY_COORDINATOR_INTERVAL_MS` up to `RECOVERY_COOLDOWN_MS`: at most eight upstream starts in the first 30 s cooldown at the defaults, then one per cooldown. A `succeeded` or `failed` verdict, or a whole cooldown with no further leaver, starts the count over. The count is in the memory of the replica that held the permit; the wait it produces is the shared row's `nextAllowedAt`, which every replica honours, so a restart or another replica adds at most its own short series. A client that leaves before the answer has ended is recorded `client_error` / `client_cancelled`; one that leaves behind the answer's own last event changes nothing on its row ([08](08-observability.md)). A cancel never strikes the account.

The coordinator's tick (`RECOVERY_COORDINATOR_INTERVAL_MS`, 250 ms) touches Postgres only for work it holds: queued automatic requests and outcomes, and demanded accounts. The expired-permit sweep — the one read that ran on every tick unconditionally, 12.05 M calls and 64 % of all statements in prod — runs on its own cadence, `RECOVERY_EXPIRY_SWEEP_INTERVAL_MS` (default a tenth of `RECOVERY_MAXIMUM_OUTCOME_MS`, never faster than the tick), and at start; a failed sweep is retried on the next tick. A queued write that throws no longer aborts the tick: it is retried on later ticks and dropped with a warn after `RECOVERY_ENTRY_MAX_ATTEMPTS` (default 5), so one poisoned entry cannot keep every permit behind it from being exposed (plan 101, 10.9 / 12.13 / 03.11). Account rows are read once per tick phase (`findByIds` over the issued rows, then over the pending rows after all are assigned), not once per row and again to expose a fresh permit.

A recovery generation captures, as bypassable evidence, only quota windows that are not provider-reported with a future reset. A window whose reset the provider itself reported and which has not arrived is the provider's answer, not stale guesswork; only an operator Re-check captures it. Automatic generations capturing it spent a certain-429 probe every cooldown for days (prod, 2026-10-06: two spent `seven_day` windows reset 2 days out).

### The hourly cooldown recheck

The rule above is about the recovery permit, which retries every cooldown. `cooldown_recheck` is the owner-requested exception on a slower clock: it looks at accounts whose provider-reported reset is still ahead, once per `COOLDOWN_RECHECK_INTERVAL_MINUTES`. Providers do reset windows early, and a weekly window otherwise means days with no look. Expired cooldowns without spent windows instead use durable automatic recovery, including when no client requests arrive; a failed probe is bounded by its recovery deadline. The hourly probe holds no permit and clears no recovery state; its start guard admits `cooling_down` and spent windows and refuses every standing block and a `credential-rejected` key. A `2xx` probe does not reopen an account while a current provider-reported window is spent with its reset still ahead (`routing/cooldown-recheck.ts` `providerReportedSpent`): the probe model answering says nothing about a window charged to other models. Only a fresh reading that lifts the window, or its reset, reopens it (plan 101, 10.8: two opencode-go seats reopened 51 times in 37.5 h against a weekly window at 1.0, each followed by real `429`s).

| Transport | Signal | Cost per account per interval |
|---|---|---|
| Agent SDK (`anthropic-oauth`) | Turn-free usage read. A window re-read below the threshold ends the cooldown; a cold credential is skipped. | No turn, no billed usage. One `claude` subprocess |
| HTTP, any other provider | One minimal real request through "Test now", audited `trigger: cooldown_recheck`. The model is chosen, and one model's failure judged, by the recovery probe's rules above; it holds no permit, so it keeps the ordinary attempt deadline. | One small request. Billed only if the provider serves it, which is the case that ends the cooldown |

A `2xx` does not reopen an account while a window **the provider reported** is still spent with its reset ahead: the probe model answered, which says nothing about a weekly limit charged to the models clients actually ask for (prod, opencode-go: `seven_day utilization=1.000` reported until 11-16, reopened 51 times in 37.5 h, each followed by real `429`s). The probe's own reading still lands first, so a provider that re-reads the window open does reopen it; an estimated reset is not protected this way, because second-guessing our own estimate is what the recheck is for.

A still-limited answer records its window readings and moves nothing else. Every other failure settles through the recovery probe's verdict path: out of credits becomes `exhausted` and leaves this lane for the bounded re-test below, and a refused token parks `needs_reauth`, which earns its one refresh. A `5xx` or timeout counts against the streak, and can push a reset out only where our backoff is the later instant.

A refusal can ride a `200`, in a Codex stream or a MiniMax `base_resp`. Every "Test now" transport call reads its body through the relay's own observer and driver hook, so a recheck or recovery probe reaches the verdict a client's request would: in-stream `account_deactivated` or `insufficient_quota` is `exhausted` after one send, in-stream `usage_limit_reached` behaves like a `429`, and a failed stream nothing classifies stays `server-error`.

### The bounded `exhausted` re-test

Rule 7, amended 2026-11-06 (developerz.ai#7868): `exhausted` keeps every property that separates it from `cooling_down` — no reset, refused by every candidate filter, `402` to a client, "needs top-up" in the console — but it is no longer a park with no exit. A wall is read from words, words get misread, and a misread park cost a healthy MiniMax account 10-28 to 11-03 with nobody pressing the button. A re-test is cheap; an account lost for a week is not.

| | |
|---|---|
| What runs | The operator's own **Re-check now** (`services/accounts/recheck.ts`), pressed by the `cooldown_recheck` task, audited `source: exhausted_recheck`. It clears the stored `exhausted` and demands one recovery probe; that probe's verdict — the next real request, or the router's own probe — puts a still-drained account straight back. Nothing else sends a request |
| When | First `EXHAUSTED_RECHECK_FIRST_MINUTES` (60) after the task first sees the account `exhausted` — it looks once per `COOLDOWN_RECHECK_INTERVAL_MINUTES`, so the first re-test lands 1 to 2 h after the account went `exhausted` at the defaults — then a wait doubling per re-test, capped one `COOLDOWN_RECHECK_INTERVAL_MINUTES` timer-and-two-runs span below `EXHAUSTED_RECHECK_MAX_MINUTES` (1440): 1, 2, 4, 8, 16, 20.8, 20.8 … hours at the defaults. The re-test only fires inside a task, and the runner re-arms only after it settles, so the scheduled wait stops one worst-case actual-retest span (192 min at the defaults: 72 min jittered timer, plus one 60 min run after an early re-test and one before a late successor) under the cap — otherwise the actual re-test could land it past 24 h. A refused claim (an operator's own check holds the lease, or the recheck cooldown runs) is no re-test: no count, no alert, asked again next tick |
| Alert | Each re-test writes `exhausted account re-tested` at `warn` with `accountId`, `provider`, `retest` (count) and `nextRetestAt` — the line an alert rule matches ([08-observability.md](08-observability.md)). A re-test that could not run writes `exhausted account re-test failed` at `error` |
| Doubling memory | Shared, in `account_exhausted_watches` (count, next due instant, last re-test), read at the start of each tick and written back per account the tick stepped; the pure step is `services/routing/exhausted-retest.ts`. Whichever replica wins the advisory lock continues the same ladder, and a restart resumes it rather than dropping to the first wait. A re-tested account that reads healthy keeps its count until it has served a full cap, so a balance that drains again within a day resumes the doubling, its wait counted from the last tick that saw it healthy. While a re-test still awaits its verdict the account reads active but no tick counts as healthy, so the next re-test stays where the last one put it. A refused claim and a re-test that threw both leave the stored watch untouched: nothing was re-tested, so the next tick asks again |

### A wall inside a 2xx

Some upstreams answer a wall with a success status: MiniMax a drained balance as `200` and `base_resp.status_code: 1008`; Anthropic-shaped streams `200` then `event: error`; Codex `response.created` then `response.failed`. Relayed, that was a fake success — the client got an error body under a `200`, the account was struck only after the relay settled, and a healthy sibling went unasked. Until a byte reaches the client failover is still open, so the attempt reads the front of a `2xx` body before committing it (`services/dataplane/success-wall.ts`):

- **A client that is not streaming** sees nothing before the whole answer exists, so its status line is held until the front of the body decides.
- **A streaming client is held too, bounded by `UPSTREAM_STREAM_WALL_HOLD_MS`** (5 s). The first event that decides ends the hold at once; an upstream still silent when it expires is committed with what it sent, and the read in flight is carried into the relay, so a reasoning upstream that thinks for minutes cannot run a client's header timeout down. `UPSTREAM_STREAM_WALL_HOLD_MS` bounds the hold once the upstream has sent a byte. With zero bytes the status line waits past it, so a silent account can fail over. That extra silence is one budget per request, `UPSTREAM_IDLE_TIMEOUT_MS` minus the wall hold, shared by every attempt and recovery re-run (`dataplane/silent-hold.ts`): the first silent account spends all of it and fails over, the next silent one commits at the wall hold and no further account is tried. The commit comes after one idle clock plus one wall hold (about 60 s at the defaults), and since Bun 1.5 **it is a head on the wire, with no byte behind it**: `Bun.serve` sends the header block at commit (through 1.4.5 it waited for the first body byte), so the client of a second silent account has its head and waits for that account's first byte, up to two idle clocks (about 110 s); uncapped it was one idle clock per silent account, 165 s for three. Waiting for response headers is not part of it (`UPSTREAM_FIRST_BYTE_TIMEOUT_MS`, per attempt). The Agent-SDK and fast paths are not held. Through 2.76.1 an upstream that sent headers and nothing else was committed at the hold's expiry, and its later failure was in-stream. `SERVER_IDLE_TIMEOUT_SECONDS` is off while the handler runs (`middleware/idleClock.ts`), so the hold never trips it. A wall inside the hold fails over to a sibling in the same call (2.53.0; before it, a streaming client was committed at the upstream's headers and every such wall stayed in-stream).
- **An upstream stream** is read to its first event that is not a preamble (`message_start`, `ping`, `response.created`, `response.in_progress`, and since 2.77.0 Codex's `response.metadata` / `codex.response.metadata`, which arrive before its `error`; Codex answers a spent plan as `response.created` then `response.failed`). An error there is a wall; anything else (content, a completed keepalive comment) commits. A keepalive comment (`: OPENROUTER PROCESSING`) commits only when its frame closes and contains no event or data fields: an overload completing in the next read is still classified before a `200` is committed. Bytes of an in-flight frame whose `event:` name is still pending are charged to neither bound, so an error frame starting just below `UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES` is read and classified as a wall instead of being committed as `preamble-cap`. Unresolved bytes are themselves limited to the sum of the preamble and error budgets, with at most one read of overshoot, so an unclosed frame cannot grow the peek indefinitely.
- **A JSON body** is read whole, because an envelope is only an envelope once complete.
- **An HTML page** (`content-type: text/html`) is a wall before a byte is read: a gateway's error page, a captive proxy or a maintenance banner answered no model request in any dialect. It is a retryable `server-error` (`protocol:non-model-body`); the page is never relayed. Through 2.92.0 it reached the client as a `200` `text/html`, recorded `success`, with the sibling never asked (slice 17 stream sweep). Keyed on the declared type only: a missing `content-type` is not a page, since a real event stream has come without one (prod 2026-10-04). An HTML `403` on `openai-oauth` is the same thing outside a `2xx`: Cloudflare refused the call before the backend read the token, so it is a transient `server-error` (`openai-oauth:edge-forbidden`), never `needs_reauth`.
- **A body that ends with no answer in it** — no byte at all, a stream that closed after its preamble, or a bare `[DONE]` — answered nothing, so it is a failed attempt like the reset it stands for (`connection`: the next account is asked, a lone account once more, and with nobody left the client hears `503` with `Retry-After`). Its row keeps the upstream's own `2xx` with `errorClass` `upstream_incomplete`. Through 2.97.0 only a reset there failed over; a clean close was committed, and the client got an empty `200` with a healthy account standing by. After any content, or a commit at the hold, the relay's own ending applies.
- Either read stops at `UPSTREAM_ERROR_MAX_BYTES` and commits, and the upstream's own clocks (first-byte, idle, `UPSTREAM_TIMEOUT_MS`) bound the wait. Preamble frames read past do **not** count toward that bound: Codex echoes the request's instructions and tools in `response.created` and `response.in_progress`, so for a large agent the two outgrew 64 KiB before the `error` behind them arrived, and the peek committed every Codex overload as a `200` (prod v2.83.1: 130 of 130 `server_is_overloaded`, 49 `cyber_policy` refusals; no `success_wall` row for Codex since 2.58.0). The preamble is bounded apart, by `UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES` (2 MiB), so a stream of preamble alone still commits. Genuine exhaustion of either bound (a deciding event over `UPSTREAM_ERROR_MAX_BYTES`, or preamble over `UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES` with its frame resolved) still commits as `cap` / `preamble-cap`.
- Every commit logs why and how many bytes the peek read (`success peek committed`, `trigger` + `bytes`): `debug` for a deciding event, `info` for a byte bound (`cap`, `preamble-cap`), the hold, a keepalive `comment`, or an `unreadable` frame — the commits a wall could hide behind.
- The driver's own success hook decides first (MiniMax `base_resp`, Codex stream codes), then the dialect's explicit error shape worded into a kind by the driver's rules; an explicit error no rule names is a retryable `server-error`.
- A wall is the failure it names: the breaker settles it, the chain walks on, and with nobody left the client hears `429` (clock), `402` (human), `503` (capacity) — never a `2xx`.
- Its usage row records the upstream's own `2xx` with `errorClass` `success_wall` (2.58.0), so the rate is countable in prod: `router_upstream_errors_total{error_class="success_wall"}`, or `usage_records` where `error_class = 'success_wall'`.
- A committed body is replayed byte for byte, pulled on demand. The bytes held are bytes that precede the first token, so time to first token is unchanged.

A wall after the commit point is past failover. An `event: error` the upstream sent after content is relayed as it came (non-negotiable 10). An upstream that **breaks** after the first byte — reset, idle deadline, router shutdown — no longer cuts the client's connection: the stream ends with one router error event in the ingress dialect carrying `router` (`services/dataplane/relay-stream-end.ts`; shape in [06](06-protocol-translation.md#the-router-error-object)), then closes cleanly. A client that went away is owed nothing.

A transient edge `401`/`403` on a cooling OAuth account parks it like a real refusal, and `needs_reauth` drops the stated reset. If the refresh then succeeds the account is back early; if the token endpoint is also down past the retry budget, the attempt is spent until an operator's Re-check.

Each replica keeps its own timer, and the advisory lock only stops two runs overlapping. The sweep reads its installed health snapshot, including durable account clocks received through catalog refresh. Recovery still uses the existing durable generation and permit fences; a success cannot clear newer persisted evidence. The interval is a nominal, jittered gap, not a guarantee, and clock propagation follows the conditional budget above.

Successful CLI/browser authorization, guarded passive authentication recovery, manual credential replacement and explicit enable publish their recovery generation in the same account transaction, already settled (`cancelled`, outcome now, `nextAllowedAt` after `RECOVERY_COOLDOWN_MS`): the generation bump fences stale observations and supersedes any open probe, but routing is never gated on a probe after a credential was just verified or an operator just enabled the account. Through v2.22.0 these published `pending`, and the first requests after a reconnect were refused as `probe-in-flight` until a permit was issued on demand (prod, 2026-10-06). Routine refresh preserves operator intent.

The operator check lease bounds ownership, not the lifetime of every possible remote or local process. After expiry another claim may proceed; token-guarded authentication mutations and finalization reject the stale owner. The default 30-second lease exceeds the bounded 15-second CLI status timeout and pipe cleanup grace; configured values must be at least 17 seconds. Same-service calls share one promise, while independent replicas compete for the durable claim. Busy-without-history returns no recovery generation or requestedAt and reports checkInProgress plus the database retry instant.
