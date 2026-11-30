# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Console: a shared overflow `Menu` (ARIA menu button: roving focus with arrows and Home/End, items keyed by id so a poll never steals focus, Escape returns focus to its trigger, closes on an outside press, on blur and on select). Card actions beyond the primary one live there.
- The console shell is quieter (#554). Each page's subtitle sits behind a `?` beside its title (a new `InfoTip`: opens on hover and on focus, Escape closes it, and its text is always the button's description, so a screen reader hears it either way). Table captions are no longer printed; they still name each table's region for assistive tech. Labels, table headers and tile labels are sentence case instead of ALL CAPS; status pills keep their capitals. The sidebar shows a red count on Overview for accounts only a person can clear (needs reauth, exhausted) and quiet totals on Accounts, Pools and Keys, read from the same queries the screens use; a list that has not loaded shows no count rather than 0. The theme toggle is an icon button whose name says the current theme and what a press switches to, and the footer shows the signed-in operator's initials.
- Console tokens for the redesign (#553): `--text-subtle`, `--hairline`, `--surface-selected`, the status washes `--ok-soft` / `--warn-soft` / `--danger-soft`, `--on-solid` for text on a solid status fill, and a `--hatch` pattern for notional spend and spent windows. Nothing uses them yet. `apps/web/test/unit/contrast.test.ts` holds each one to AA in both schemes: the tone and body text on its own wash, text on a selected line, `--on-solid` on every status fill, and `--text-subtle` on every surface (its light value is darker than the design's `#6b7480`, which fell short on `--surface-sunken`). The test also empties its failure list per test, so a miss is reported once, by the test that made it.
- A model-scoped throttle paces its (account, model) to the requests a minute the vendor takes. A `429` after `n` successes in the trailing minute learns a pace of `n`; once the minute holds that many, the pair is held (estimated) until the oldest leaves it, instead of firing into the next `429`; that deadline is not cut to `ROUTING_MODEL_THROTTLE_WAIT_MS`, so a request that cannot wait for room hears the `429` with its `Retry-After` and the pair never reopens early. A model-scoped `429` that named no reset now answers the client with the hold the router took as its `Retry-After` (was the generic `UNKNOWN_RESET_RETRY_AFTER_SECONDS` wait, 30 s by default), and a throttle entry is kept for at least one pace window past its hold under a `ROUTING_MAX_BACKOFF_MS` below a minute. Each step down of the hold lifts the pace one, and it lapses with the strikes. A served reply whose headers read the model's own limiter spent holds the model to the refill it names, with no strike. Prod 2026-11-28: 36% of `/v1/messages` answered `429`, mostly one free key on one model, and one task drew 625 of them on its pinned model. Pinned by `test/unit/dataplane/model-pace.test.ts` and `test/integration/model-throttle-wait.test.ts`. Spec: `docs/idea/05-routing-and-failover.md`.

### Fixed

- Gemini: a tool call another vendor made (for example after a Gemini `503` failed one turn over to Groq) is now signed with Google's documented dummy thought signature (`skip_thought_signature_validator` at `extra_content.google.thought_signature`) before it reaches Gemini, on passthrough and translated bodies. Before, one failover put the conversation in a permanent `400 gemini:thought-signature` → failover loop, about 1 s lost per turn. The signature is placed by an exact walk of the root `messages` array: keys are compared decoded, so a `\u`-escaped spelling counts, only the first call of each assistant step is signed, any signature value that is not a non-empty string is replaced in place, and an `extra_content` or `google` that is `null`, a scalar or an array is replaced with an object carrying the dummy. Real signatures stay byte-identical, and step-shaped objects anywhere else in the body are sent as written. A body with neither `"tool_calls"` nor a `\u` escape costs two substring searches. Prod 2026-11-30: 16 such `400`s on `gemini-3.8-flash`. Cost: `bin/bench-gemini-signature`, about 1–2.3 ms per MB of walked history. Pinned by `test/unit/providers/gemini-thought-signature*.test.ts` and `test/integration/provider-scoped-failover.test.ts`. Spec: `docs/idea/03-providers.md`, `docs/idea/05-routing-and-failover.md`.
- Console card follow-ups (#557, #559). An overflow menu whose focused item disappears or is disabled in place moves focus to the nearest remaining item, or closes onto its trigger. An account card's primary action follows its status hero (exhausted → Re-check, disabled → Enable), with Reconnect kept in the overflow menu. Key cards: when Copy is pressed on several keys at once, only the last press lands on the clipboard; an earlier copy is dropped if it has not yet started writing, though a write already under way is not cancelled. `bin/ui-geometry` fails a phone-width layout whenever two cards share any vertical range.
- Groq's `413` "Request too large … (TPM)" is now account-scoped: it is the organization tier's per-minute token allowance, not a vendor-wide refusal, so failover follows the candidate order without skipping the other Groq accounts (a paid tier may serve the prompt). Through v2.83.1 every Groq account in the chain was skipped. Prod 2026-11-30: 32 such `413`s on one free-tier key. Pinned by `test/unit/routing/account-scoped.test.ts` and `test/unit/providers/vendor-code-tables.test.ts`. Spec: `docs/idea/03-providers.md`, `docs/idea/05-routing-and-failover.md`.

### Changed

- Console: pools are cards instead of a table (#562). Each member account is a chip, never one per provider, laid out as a policy overview: `priority-failover` by priority (`p1`), `weighted` and `quota-aware` rank only the members that can serve right now (`2nd · w 300`, `1st`) and list the rest unranked, and `sticky`, `round-robin` and `least-used`, whose head rotates, keep the declared order with no rank. A chip's fill is the capacity left in its binding window, ignoring readings whose reset has passed, with an amber edge under 15% left; cooling chips are hatched with "back 2h 9m", reauth chips say "reconnect", exhausted chips say "needs top-up" and show no time. The overflow member sits in a dashed "parked" tray. Hovering or focusing a chip opens a panel listing every window with countdown, local time and reported / estimated / unknown, plus Re-check and, for a lost login, Reconnect, which waits for the provider list instead of guessing. The chip menu has Test now, Edit and Remove from pool…, whose confirm names the pool's routable count before and after; the pool menu's Delete… names the live keys that would block it.
- The `upstream usage unread` log line now names why the salvage scanner could not read an over-cap frame (`salvageLoss`: `unclosed`, `in-string`, `trailing-bytes`, `mismatched-close`, `not-object`, `empty`, `over-budget`, `slot-unparseable`) and the frame's `data` length (`frameBytes`), never its content. `upstream response incomplete` carries the upstream's reason as `upstreamReason` only when it is a known code (`max_output_tokens`, `content_filter`, `max_messages`); any other string logs `<unrecognized>` with `upstreamReasonLength`, and a non-string reason logs `<absent>`, `<null>` or `<non-string>`. Diagnostics only: outcomes, rows and client responses are unchanged. Prod 2026-11-30: 122 Codex `response.completed` frames on whole streams were unreadable (`lostTo=salvage terminal=none`), so that usage went unrecorded; the next window names the malformation. Spec: `docs/idea/08-observability.md`.
- Console: the Accounts table is now account cards, grouped by provider (#557). Each card has a status hero: a cooling countdown with local time, "Needs top-up" with no digits, or "Login expired" with a reconnect press. It has one aligned row per quota window (reported trust is silent; estimated, unknown and spent are tagged; spent bars are hatched), 7-day traffic with metered and notional spend shown apart, and an always-visible footer with the last check, login time left, one contextual action and the overflow menu. Status and provider filters are chips with counts. The delete and disable confirms stay locked until pool membership is known (a failed pools read offers Retry), and name each pool the account leaves and its resulting member count. One column at 390px with no horizontal page scroll.
- Console: keys are cards, grouped Active / Expired / Revoked (#559). Each card shows its value masked with Reveal and Copy (the existing audited reveal; still retrievable any time, never shown once; Hide wins over a late copy failure), scope as pool or all-accounts badges, a 7-day trend with metered and notional spend side by side and never summed, and last used, expiry and rate limit. Copy snippet is the primary action; Edit, Mint successor, Open usage, Revoke… and Delete… are in the overflow menu. An expiry within 30 days turns amber and prints its countdown. The revoke and delete confirms name the owner, tool and last use, and follow a refetch. Revoked keys are quieter and keep their usage.
- `bin/ui-geometry` measures the account and key card grids at 390/1024/1280/1440px once usage has loaded: the whole cost block stays inside its card, nothing paints over a card's header pill, and 390px has one column and no horizontal page scroll.

## [2.83.1] — 2026-11-28

### Fixed

- A model throttle hold stays one a request can wait out. Prod 2026-11-28, the first hour of 2.83.0: the holds on one free key's models climbed to two to five minutes, past `ROUTING_MODEL_THROTTLE_WAIT_MS`, and the router itself refused 241 of 756 `/v1/messages` on them (the `429` share stayed at 36%, now mostly router-made: vendor `429`s fell from about 160 to 79 an hour). Two causes, both fixed: a request already in flight when a hold formed came back `429` inside it and stepped it again (a `429` inside a standing hold is now the same incident and steps nothing, unless it names a reset of its own), and an estimated hold had no ceiling but `ROUTING_MAX_BACKOFF_MS` (it now stops at `ROUTING_MODEL_THROTTLE_WAIT_MS` when that is above zero, so a fresh selection can always wait one out; a provider's own reset keeps its own ceiling). A throttle retry lands one millisecond past the hold it waited for. Pinned by `test/unit/dataplane/model-throttle-memory.test.ts`.

## [2.83.0] — 2026-11-28

### Fixed

- A model-scoped `429` (a vendor throttling one model on an account, such as a free NVIDIA key) paces that (account, model) instead of restarting its backoff on every refusal. The hold's strikes outlive the hold: each `429` steps it one doubling up the breaker's backoff schedule, a run of `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP` successes (default 3) steps it one down, and they are forgotten only once a whole `ROUTING_MAX_BACKOFF_MS` span has passed since the last hold lapsed. Through 2.82.1 a lapsed hold took its strikes with it, so with requests seconds apart every `429` restarted at the one-second first step. Prod 2026-11-28: one free key answered 36% of `/v1/messages` `429` (520 of 1,430 in three hours), and a model's `429` rate rose from 0.16 with nothing started in the minute before to 0.58 with seven. Pinned by `test/unit/dataplane/model-throttle-memory.test.ts` (an interleaved `429`/`200` sequence keeps stepping).

### Added

- `ROUTING_MODEL_THROTTLE_WAIT_MS` (default `30000`, `0` disables): a request waits a model throttle hold out instead of answering `429`. A chain whose walk ran out right after such a `429` asks the same account again once the hold it just took lapses, before any byte is on the wire; a fresh selection refused while an in-scope account holds the requested model re-selects every `RECOVERY_COORDINATOR_INTERVAL_MS` until the hold lapses. One budget per chain and one per request's re-selections; a hold past the budget is answered at once with its `Retry-After`. The model is never changed (non-negotiable 4). Pinned by `test/unit/routing/model-throttle-wait.test.ts` and `test/integration/model-throttle-wait.test.ts`. Spec: `docs/idea/05-routing-and-failover.md`.
- `ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP` (default `3`, `0` refused at boot).
- New `router_upstream_ttfb_seconds` histogram (`provider`, `model`): an account's time to its first relayed byte, measured from the attempt's start. Earlier failovers, selection and recovery waits are not in it; the attempt's own preparation (and a Claude subscription's slot wait) is, so it is attempt-to-first-byte rather than vendor time alone. The row's `ttfbMs` stays the client's wait from request entry. `model` is the name the router sent upstream, after the alias map, and only successful attempts are observed, so every label value is a model an account in the deployment served, cut at 64 characters, under the per-metric series ceiling. Fed from the usage drain, so no request pays for it. Spec: `docs/idea/08-observability.md`.

### Changed

- The `upstream usage unread` line tells a cut stream from a scanner refusal. An over-cap SSE frame the stream ended inside, before its JSON object closed, logs `lostTo: "trailing"`, as a small frame cut the same way already did; it logged `salvage`, which read as a salvage-scanner fault. `salvage` now means only an over-cap frame that ended but was not one closed object. Where the line carries `eventTypes`, the lost frame counts there as `lost.<event>`, so a Codex stream cut inside its over-cap `response.completed` reads `"lost.response.completed": 1`. These rows are still written as unknown usage (null tokens, cost basis `unknown`, `usage_unobservable`): no usage was salvageable from them.

## [2.82.1] — 2026-11-28

### Fixed

- `main` is green again: two egress vendor provenance comments (`egress/iproyal.ts`, `egress/decodo.ts`) named a private deployment, which the public-tree guard refuses (`apps/api/test/integration/public-tree.test.ts`). They now say where the values came from without naming it; the guard is unchanged. The `v2.82.0` tag was refused by the release gate for this failure and published no image, so 2.82.1 is the first published release carrying the 2.82.0 changes below.

## [2.82.0] — 2026-11-28

### Added

- Two residential backconnect egress proxy vendors, ITRoyal and Decodo, join Webshare as one the console can list and give to an Account (`services/accounts/egress/iproyal.ts`, `decodo.ts`; one is a file implementing the proxy-vendor interface and one line in `egress/index.ts`). ITRoyal answers its sub-user list with the password so its gateway URL is buildable here; Decodo lists usernames only, so its gateway credential is a second, explicit secret, and a sub-user that is no longer active yields an empty but ok listing so the probe still validates the URL. Both offer one country-targeted address per country (fifteen) so an on-failure swap rotates through different IP pools. A vendor is off until its key is set; a rejected key is `unauthorized`, a bad shape `unreadable`, a hang a timeout, and nothing a vendor answered reaches a log. The backconnect ones page once, so they take only the byte cap, not Webshare's page cap. New env: `IPROYAL_API_TOKEN` / `IPROYAL_TIMEOUT_MS`, `DECODO_API_KEY` / `DECODO_GW_USERNAME` / `DECODO_GW_PASSWORD` / `DECODO_TIMEOUT_MS`, all defaulted. No migration. Rollback pins the prior image; a vendor's absence changes nothing and an account already given a proxy keeps its own sealed copy.
- NVIDIA and Google free presets (`providers/free-presets.ts`): `nvidia-free` pastes the router's own `integrate.api.nvidia.com` surface, `gemini-free` matches the `gemini` driver's `/v1beta/openai` path. Both declare only the ids that cost nothing. The free-presets overlap test records both as intentional re-states of a driver that already exists, alongside `zai-free`.

### Fixed

- Groq's `400` "property '…' is unsupported" (`invalid_request_error`) is provider-scoped (`groq:unsupported-field`): the chain skips Groq's remaining accounts and tries the next vendor instead of answering the client `400`. Prod 2026-11-27: `reasoning` on `free` stopped at Groq and the vendors behind it were never asked. A malformed body still stops at Groq.

## [2.81.0] — 2026-11-27

### Added

- `CLAUDE_SDK_QUEUE_WAIT_MS` (default `60000`): the most one Claude subscription request waits at the shared Claude concurrency gate, in total (one budget per request, not per attempt). The gate's slots are taken by every Claude subscription turn, warm fast-mode HTTP turns as well as Agent-SDK subprocesses, so it can be full with no CLI child running: operators checking a full gate look at fast-mode traffic too. Test now, the idle probe, the credential keepalive, the model list and the usage-gauge read keep the unbounded queue. The caps (`CLAUDE_SDK_MAX_CONCURRENCY`, `…_PER_ACCOUNT`) do not change. The wait is bounded by one rule: with D the shorter of `UPSTREAM_TIMEOUT_MS` and `UPSTREAM_STREAM_TIMEOUT_MS`, a value the operator sets may be at most `min(240000, floor(D / 2))`; above it is refused at boot, naming the value and, unless the ceiling is the 240000 cap (D of 480000 ms or more), D and the knob that set D (a tie names both). When D is 2 ms or less the ceiling is `0`, so every explicit value is refused there. Only a value the operator sets is refused: unset, the wait is `min(60000, floor(D / 2))` (`0` when D is 2 ms or less), so an existing deployment that never chose this knob still boots.

- Two failure kinds for a full gate, both retryable and blameless (no cooldown, no strike, no recovery probe, no model hold): `account-full` (the account's in-flight limit) and `router-full` (the replica's global ceiling). The usage row's `errorClass` is `account-at-capacity` / `router-at-capacity`, with no `httpStatus`.

- `429 account_at_capacity` (wall `clock`, scope `pool`, `signal: account-at-capacity`, `Retry-After` 30 s from `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS`): the request waited the budget at its account gate. The replica's ceiling refusing is the existing `503 no_healthy_account` with wall `capacity`, scope `router`, `signal: router-at-capacity`. Behaviour is pinned by `apps/api/test/integration/claude-account-full.test.ts`.

- The `upstream attempt failed` log line carries refusal evidence for every provider (#509): `inFlight` (the account's in-flight count with the refused request included; Claude fast `refuse()` and HTTP drivers only), `transport` (`fast` or `sdk`, the Claude invoker that produced the outcome), `model` (the model sent upstream), `upstreamRequestId`, `retryAfter` and `rateLimitHeaders` (the upstream's own headers, tokens-limiter values logged `[REDACTED]`), and `scrubRules` (the harness-fingerprint rules that changed the system prompt). A field that does not apply is absent. No prompt text, credential or routing decision changes. Spec: `docs/idea/08-observability.md`.

### Fixed

- The request wall (`400`, `wall: request`) names the refusal that ended it in `error.router.signal` (`claude-sdk:extra-usage-gated`, `claude-sdk:structured-output-unsupported`) on both Claude transports; it was `null`. Pinned by `apps/api/test/integration/claude-fast-refusal-envelope.test.ts` and `claude-sdk-refusal-envelope.test.ts`.

### Changed

- A Claude subscription's fast-transport refusals the router words itself, of the kinds below, now carry `error.router`, rendered through the same mapping the Agent-SDK path uses (developerz-ai/multi-ai-router#508). A spent plan or model window, a bare upstream throttle and an out-of-extra-usage refusal answer `429 quota_exhausted` (wall `clock`, scope `account`, `signal` the classifier's token, `Retry-After` and `reset_at` the later of the reading's reset and the upstream's stated `retry-after`; when neither names one, `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` sets only `Retry-After` and `retry_after_s`, and `reset_at` stays `null`). Only the `invalid-request`, `rate-limited` and `overloaded` kinds carry the envelope: any other rewritten refusal (a server error relayed as `502`, an auth or payment refusal) keeps its status and the router's sentence with no `error.router`. The upstream's `Retry-After` is no longer forwarded for these; the envelope's own replaces it. An upstream's own error body stays relayed unchanged.

- A Claude subscription's overloaded answer (`529`, or the `503` beside it) is now `503 upstream_overloaded` with `Retry-After`, on both Claude transports, where it was an envelope-less `529`. The `claude-sdk:overloaded` rule's kind changes from `server-error` to `overloaded`: it is no longer a breaker strike, it gets the overload wait, and a recovery probe that reads it settles uncertain instead of striking, as an HTTP driver's `529` already does. `failureKind` in the audit detail and the Test now response reads `overloaded`.

- The rule "a router-made `429` while an eligible account is in scope is a bug" (`CLAUDE.md`) is narrowed, with the owner's authorization (developerz-ai/developerz.ai#10277), to allow this one capacity answer after the bounded gate wait. The `concurrency.ts` header and `docs/clients.md` no longer say a capacity wait never fails a request.

- `x-router-attempts` and `error.router.attempts` now count a candidate the router's own gate refused before an upstream was contacted, so they can exceed the number of upstream calls made (see `docs/clients.md`).

## [2.80.0] — 2026-11-26

### Fixed
- `cooldown_recheck` re-tests an account whose cooldown has expired but that holds no spent quota window
  and no recovery row (#525). Such an account in a `priority-failover` pool starved: a healthy fallback kept
  winning selection, so no client request ever arrived to send the half-open probe. The background task now
  sends it, and a success returns the account to `active`. Spec: `docs/idea/05-routing-and-failover.md`.
- `openrouter` attempts record the cost OpenRouter reports (`usage.cost`, USD credits; on BYOK the fee plus `cost_details.upstream_inference_cost`) as their metered `cost_estimate`, read off the usage object the response observer already parses for tokens — JSON bodies and the final stream chunk alike, with no extra parse and the passthrough bytes untouched. They recorded `unknown` before: 144k prod attempts in a week, Nemotron 3 Ultra among them, showed no spend. A missing or malformed figure stays `unknown`; an operator price override for the model still wins. A response the router writes states the figure with `cost_source: "reported"`, and Settings' price coverage no longer lists OpenRouter models as unpriced (`docs/idea/08-observability.md#a-cost-the-upstream-reports`).

### Changed

- Process only: the maintainer's inactivity clocks are 60 days: idle branches are archive-tagged and deleted, quiet issues swept, unanswered repro requests and PRs waiting on their author closed after 60 days (`.dz/maintainer/maintainer.yml`). No runtime change.

- Process only: releases are weekly: the Monday `release-due` checkup decides and files a **Release due** issue, and the release PR and tag follow from it; a PR no longer bumps the version or tags (`CLAUDE.md`, `CONTRIBUTING.md`). The one off-cycle release is a fix for a published advisory rated high or critical, or KEV-listed. The free-model re-rank runs weekly, dz advisory watch is off and Dependabot batches security bumps into one PR per ecosystem. No runtime change.

- Documentation only: repair `docs/idea/09-deployment.md` with reviewable implementation anchors for the scheduler advisory lock, the per-account refresh lease, Claude account ownership and the durable breaker path; cite the production breaker writer and catalog refresh symbols beside the propagation tests. Keep the one-supported-replica wording consistent and distinguish task-level advisory-lock safety from whole-router safety. Record that the earlier task text was discarded at intake as `task_problem:injection` (so no model read it) and that this pass restates the ask with anchors instead of reproducing it. Outstanding local-state and fleet-wide gates remain open; shared RWX/NFS storage and the unmerged ownership design are not claimed to clear them. No runtime change; no replicas enabled; no version bump for a documentation-only change.

## [2.79.0] — 2026-11-25

### Added

- Add a Cloudflare Workers AI preset with three models available on Workers Free.

- `OPENROUTER_PRICE_SORT_ACCOUNTS` gives named OpenRouter coding accounts a stored-preference-shaped
  default of `{sort: price, quantizations: [fp8, bf16], allow_fallbacks: true}`, injected at warm
  catalog load. Empty by default; a stored account preference, the client's own `provider` fields,
  other providers and unnamed accounts are unchanged. This is a non-spending mitigation: where the
  effective preferences and upstream prices allow it, the same model is served more cheaply, with no
  key, capacity, scope, model, pool-policy or alert change. A client that sends its own `sort` (for
  example `throughput`) keeps that choice, so savings are conditional rather than guaranteed.
  Spec: `docs/idea/03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles`.

### Changed

- Recovered findings for a metered OpenRouter coding account: pool `openrouter-coding` is
  `priority-failover`, not `quota-aware`; its
  `spend_limit` window is advisory and continuous; spend is driven by
  `deepseek/deepseek-v4.1-flash` and `tencent/hy4-flash`; the pool's other member serves only free
  models, so offloading paid traffic to it is impossible. `RouterSpendLimitNear` does not exist in
  this repo; it is an external OpenRouter key notification.
- The failed recovery attempt (PR #501) is not present in this checkout: no quota-aware soft-limit
  code or schema remains. Its failure causes were the wrong policy target (headroom ranking in a
  `priority-failover` pool with an advisory window), a 28-file diff that spread into types, schema
  and fixtures, a red `bin/check` gate (file-size on `types.ts`, Drizzle numeric/string and fixture
  type errors, lint) and 18 unresolved handoffs. Instead of resuming it, this change uses the lever
  that already ships: the account `providerPreferences` object, supplied as a config default only
  to the named coding accounts.
- Release path for this change: merging to `main` runs the quality gate and publishes no image.
  A `v*` tag runs `bin/verify-version` and `release.yml`, which publish the multi-arch `ghcr.io`
  image; deploy the version stamped by that tagged commit (source `2.78.1` at the time of writing).

### Fixed

- Native Claude subscription fast-path requests no longer forward harness fingerprints in system text that provoked pool-wide `claude-sdk:extra-usage-gated` refusals and retry storms. The shared scrub rules now run on native text before integrity stamping; conservative text and native attribution headers survive, and the Agent SDK path is unchanged.

## [2.78.1] — 2026-11-24

### Fixed

- Preserve native forced named/any tool choice on Claude Haiku 5.5 instead of weakening it to auto. Opus, Sonnet and Fable retain their required adaptation; SDK host-tool isolation stays unchanged.

## [2.78.0] — 2026-11-24

### Changed

- Recalibrate Claude subscription fast transport for CLI 2.1.331 / Agent SDK 0.3.331: verified native binary, request-class headers, checksum/suffix captures and local TLS comparison. SDK retains login/refresh and host tools stay disabled.
- Ship Haiku 5.5 in the subscription catalog and update Fable/Haiku fallback labels to the current family. Add Fable 5.2 prices and Haiku 5.5 prices, including its above-100k prompt tier and 1h cache writes.

## [2.77.0] — 2026-11-24

### Security

- Moving an account's `baseUrl` to another origin needs the `credential` in the same request (`400 credential_required_for_new_endpoint`). Before, an admin caller could point an account at a host of their own and read the stored upstream key out of the next request.
- `baseUrl` is an `http(s)` endpoint only: a username, password, query string or fragment is refused. The column is not sealed and is shown in views.
- An egress proxy is refused on an account that reaches a plain `http` endpoint with a credential (`400 egress_proxy_plaintext`), and so is an account edit that would make it one (an edit that leaves the endpoint and credential as they were is not judged): with no tunnel, the proxy would read the key.
- A crafted system prompt could hold the event loop for seconds (a quadratic scrub of harness fingerprints); the scrub is linear now.

### Added

- Egress proxies can be managed and repaired. Settings → Egress proxies and `GET /api/admin/egress-proxies` show every vendor's proxies, which accounts use each, and each assigned proxy's last check; `POST /test` and `POST /accounts/:id/test` try one now; `PATCH /accounts/:id/replace` sets `manual` (default) or `on-failure`. The `egress_proxy_check` task moves an `on-failure` account off a proxy that failed `EGRESS_PROXY_FAILURE_THRESHOLD` checks in a row onto another healthy one of the same vendor: same country first, unused by any other account, at most once per `EGRESS_PROXY_SWAP_COOLDOWN_MINUTES` (the swap and its cooldown stamp are one transaction). A proxy is dead only when it fails a neutral host too, so a provider blocking its address moves nothing. It reads its own CONNECT probe and the vendor's list only, never an AI provider's answer, and stays put with an alert when there is nothing to take. Accounts rows show the proxy they leave through. Migration 0059 (`account_egress_health`; `egress_proxy` gains optional `vendor`, `vendorId`, `country`, `replace`). Spec: `docs/idea/03-providers.md#egress-proxy`.
- `bin/bump X.Y.Z` moves the version everywhere a release restates it (source constant, manifests, `bun.lock`, image label, changelog heading and footer link) and runs `bin/verify-version`; `bin/bump --print-pin` prints a published release's `tag@sha256:…`.
- `bin/check --fast`: lint, typecheck and only the tests a change reaches. It says itself that it is not the gate. `bin/lib/require-bun` says how to get the pinned Bun, not only that it is missing.
- Shipped prices for `gpt-6.2-sol` and `gpt-6.1-terra` (OpenAI pricing page, standard tier, read 2026-11-24). Both were served on Codex subscriptions and recorded as `unknown` cost.
- Admin failures a retry can fix answer `503` with `Retry-After` and `error.router.retryable: true` (a vendor or device sign-in that did not answer, a model listing that timed out or got `429`/`5xx`); asking again too soon is `429` with `Retry-After`. They were `400`/`409`, which said never to resend.

### Fixed

- Router-made `429`s on a Claude account that was serving. Since 2.75.0 a refusal on the Claude direct path lost its classification (the ownership wrapper rebuilt the response), so one request the subscription would not serve cooled the whole account and everyone else got a router-made `429`. Production 2026-11-23: about 1,060 refusals and 245 router-made `429`s. The classification now travels beside the response, all the way to the breaker and the usage row: its `error_class` is the signal (`claude-sdk:extra-usage-gated`) and "upstream attempt failed" carries `requestAttributable`.
- Codex "servers are currently overloaded" before any output fails over to another account instead of reaching the client inside a `200`. Codex now sends `response.metadata` ahead of its `error`, which committed the stream before the wall was read (production: 26 such answers in 5.4 h, none retried).
- A streamed upstream that sent headers and no byte is not committed to the client: its idle clock ends it as a failed attempt and the chain fails over. That silence is bounded once per request, not per account: after the first silent account the next is committed at `UPSTREAM_STREAM_WALL_HOLD_MS` and no further account is tried. The client still sees no head until an upstream sends a byte, so two silent accounts can take up to two idle clocks (about 110 s at the defaults). Waiting for response headers is still `UPSTREAM_FIRST_BYTE_TIMEOUT_MS` per attempt. A streamed Claude direct-path turn now runs on the first-byte and idle clocks too (it had only the 600 s total).
- A `system` or `developer` message written mid-conversation on `/v1/chat/completions` stays where the client put it when the account speaks Responses (Codex): it is sent as a `developer` item in place, and only the leading run becomes `instructions`. Before, every one was joined into `instructions`, so a per-turn note landed ahead of the whole history and the prompt cache stopped there (one client in production: 43.3% cached on a warm first step against 94.2% later). Codex accepting the shape was verified live on 2026-11-24; the cache gain is to be read from prod cached tokens after the roll (#489). Toward Anthropic accounts such messages are still hoisted into `system`; that is known and deferred.
- A Responses answer the upstream called incomplete is never told as a clean finish. `max_messages` (Codex, 33 answers in 12 h) and any reason this build does not know now read as `length` / `max_tokens`, as `max_output_tokens` always did; an unknown reason still logs once. Before, the client got `stop` / `end_turn`.
- A translated stream whose upstream ended without its final event now ends with one retryable router error event (`upstream_incomplete`, with the `router` object and request id) in the client's dialect. Before, it ended on its last content delta, which most SDKs read as a finished answer. No finish, `[DONE]` or `message_stop` is ever synthesized; passthrough is untouched. A stream that produced nothing the client can read ends with the same event instead of an empty `200`, and so does an Anthropic stream that sent `message_stop` with no `message_delta` (it got a bare `[DONE]`). The attempt is recorded `upstream_error` / `upstream_incomplete`, never `success`, and an incomplete answer with no stated usage is priced `unknown`, never free.
- A refusal from an openai-chat upstream (`message.refusal`, `delta.refusal`) reaches Anthropic and Responses clients as answer text instead of an empty answer.
- `tools: []` from a Responses client is no longer sent to openai-chat or Anthropic accounts, which refuse an empty list; `tool_choice: "auto"` beside it goes with it.
- An image sent as `data:image/jpg` reaches Anthropic as `image/jpeg`, the only JPEG name it accepts.
- An empty network chunk between the `\r` and `\n` of a translated stream no longer drops the SSE `event:` name of the next event.
- Gemini errors are read again (Google wraps them in a one-element array): reset hints, bad keys and billing stops classify, a spent day waits for midnight Pacific, a `503` overload never strikes, a `429` holds one model, and model listing no longer fails `400`.
- A `4xx` about one vendor's wire (Gemini thought signatures and unknown fields) skips that provider's remaining accounts and fails over to the next provider instead of ending the request; with none left the client gets that upstream `4xx`.
- Codex: "servers are currently overloaded" is `overloaded`; content-policy refusals never strike the account; `usage_not_included` and API-key spend caps are `exhausted`; `resets_at` is read.
- OpenRouter: a `402` naming a daily, weekly or monthly key limit cools instead of asking for a top-up, and so does a key-cap refusal that lands before the cap's reading says 100 % (from 90 %): the account waits for the cap's reset instead of parking `exhausted`. A `402` or `403` that names the prepaid balance, in its wording or in `limit_source: openrouter_credits`, stays `402` and `exhausted` whatever the cap reads, a fully spent one included. Prod 2026-11-23: one key answered "needs a top-up" for three hours past its reset (#441).
- OpenRouter: an account's own provider filter or data policy no longer ends the request or skips its sibling accounts (the next account is tried, same provider included); stated limit sources and resets are honoured, so a full in-flight budget or an org budget no longer parks or rejects a key.
- A spent Opus or Sonnet weekly window on a Claude subscription no longer takes the account out for every model: it holds only the family it meters, and so does a model that "requires usage credits". A refusal whose window was not named clears on the next allowed reply.
- A "third-party apps now draw from your extra usage" refusal ends as a typed `400` request wall once every account refused it (an out-of-extra-usage refusal keeps its `429`), not a `429` that invites the same refused turn again (prod: one body refused 873 times in seven hours on a one-account pool).
- Claude ownership: a lease heartbeat that throws keeps the lease until its deadline instead of cutting every stream; a cancelled launch or a full owner helper no longer blocks an account until restart; a fenced Claude process gets its TERM grace.
- Claude direct path: a non-streaming error inside a `200` keeps its real status; citations fold correctly; a `403` about one model or from an edge page no longer parks the credential.
- A `null` in an upstream error's `type` or `message` no longer hides its `code`: `insufficient_quota` beside one was read as a throttle.
- The model catalog sweep survives one bad account: one with no usable credential (an unfinished ChatGPT login, a row that will not decrypt) or a refresh that throws is recorded as that account's failed attempt and stamped, so it stops sorting first forever and the accounts behind it are asked.
- Usage of a Codex response whose last SSE frame the upstream never terminated is read. The usage observer discarded that frame while the translator delivered it, so the client got its completion and the row said `success` with null tokens and `usage_unobservable` (prod: 2,306 rows in 7 days). Only a stream cut mid-frame is lost evidence now, and the "upstream usage unread" line names the loss in `lostTo`.
- `usage_rollup`'s daily full scan no longer stalls usage writes: it proves a clean table without the usage-history lock (it held it 10–14 s over 1.1M rows) and takes it only when it finds an unbanked row.
- Claude Sonnet 5.5 cache reads are priced at the published 0.05x ($0.10 / MTok). The shipped row carried the standard 0.1x, so every cached token on a Sonnet 5.5 row was valued at double. Rows already written keep their figure.
- A lock or statement timeout (`55P03`, `57014`) no longer discards usage rows: the batch is held and retried instead of bisected and dropped.
- A recovered account that trips again is probed on the breaker's own backoff. A `succeeded` recovery no longer makes the next automatic probe wait out `ACCOUNT_RECHECK_COOLDOWN_SECONDS`; `failed` and `uncertain` still do, and the operator's Re-check cooldown is unchanged.
- A recovering account is released at its probe's first model output, not at the end of the stream; a stream that breaks later still strikes, and a limit an Agent-SDK probe reports after that output still cools the account. An in-stream `overloaded` settles the recovery `uncertain`; an in-stream refusal of the request settles it `succeeded`. A request waiting out a recovery no longer builds its body and prepares a turn on every 250 ms poll.
- Passthrough edits (`thinking` beside a forced tool, account `provider` preferences) are byte splices. They re-serialized the whole body, so an integer past 2^53 reached the upstream changed.
- Small: the request log says `bodyBroken` when an upstream body broke, not `closedByClient`; an unknown `/api/*` path names where the admin routes are listed.
- The cooldown recheck, "Test now" and the router's own probes no longer read one model's limit as the account's: a `2xx` probe on a per-model provider (NVIDIA, Gemini, OpenRouter free variants) re-cooled the account it had just reopened.
- The router's recovery probe and cooldown recheck went around an account's egress proxy, from the router's own address. They use it now.
- Egress repair: a spare proxy ranked after three dead ones is reached; an account with an unreadable stored proxy no longer holds up every check behind it; assigning another proxy keeps the replace mode the account has when it is saved.
- Deleting any account that is not a Claude subscription answered `500` after the row was already gone, and wrote no `account.deleted` audit row (since 2.75.0). A subscription whose lease is elsewhere answers `cleanup: "deferred"`. A revoked key in scope no longer blocks deleting its account or pool.
- Admin SSO works with an IdP that publishes any key besides its RS256 signing key (Keycloak's encryption key) and with an issuer that ends in `/` (Auth0, Authentik). A sign-in that cannot be judged because Postgres or the IdP is down answers `503 admin_auth_unavailable` with a logged reason, not a `401` or a generic `500`; the IdP's own refusal code is logged; the failure wording is "Sign-in failed. Try again." for both doors. An unsolicited callback `error` is throttled and needs a valid state before it is logged as the IdP's refusal, which is now a `401` page (was `400`); a token endpoint answering `429` is an outage (`503`), not a refused sign-in.
- A NUL character in an account, pool, price or audit-filter field, or in the unauthenticated OAuth callback's `state`, is a `400`, not a `500`; so is one in a base URL. A Webshare credential that is not well-formed text is an unreadable list, not a `500`.
- `bin/admin set-password`: pasting both lines at once no longer hangs; arrow keys, Ctrl-D, Ctrl-U and paste markers no longer become part of the hidden password; a backspace never leaves half a character. If the password was changed but its sessions could not be signed out, it says so and names the command that does it.
- "Re-check all" publishes every account that committed even when one account's check, or publishing one, fails. Starting a second Claude login no longer races the first one's claim.
- z.ai: a spent 5-hour or 7-day window that mentions extra-usage balance cools until its stated reset instead of parking `exhausted`; an expired plan is `exhausted`; "temporarily overloaded" never cools the account.
- MiniMax: every published chat error code in a `200` is classified; a content refusal no longer strikes the account.
- Groq: limits hold one model, and a prompt over the per-minute allowance moves to another vendor. Alibaba: one model's spent free tokens hold that model only.
- Console, accounts: saving the Edit dialog no longer removes models discovered while it was open or re-adds ones removed elsewhere; Enter in the proxy URL field saves the proxy, not the account, and a proxy draft typed during a save is kept (a save clears only what it sent); failed Tests, Re-checks and Discovers are kept per account, named (under a filter too) and dismissible, and weekly report re-sends keep their answer per week; testing a proxy updates its own row only, and a proxy that refuses its target no longer shows as dead.
- Console: one failed background refresh no longer blanks a screen, its banners and its open dialogs; the last reading stays, labelled as such, on the overview too. The subscription banner's Reconnect button is no longer rebuilt every second (it dropped focus and clicks), and its login countdown moves.
- Console, keys and prices: an expired router key reads `expired`, not `active`; a re-added price override lists once and survives someone else's delete, and an unreadable rate can be discarded.
- Console, sign-in and Connect: signing in returns to the exact view, filters included, over SSO too, and the stored theme applies to the sign-in screen. Leaving Connect cancels a login being started (even when its replacement fails to start, or when it reaches the router after, or just as, a newer one completes, instead of waiting out its TTL) and never one whose code is being redeemed; Start again drops the refused code. The Claude Code setup block stops at its first failed step.
- Console, accessibility and secrets: banner and selected-segment text meets 4.5:1 contrast and button and control edges 3:1 in both themes (computed in tests); a busy button keeps keyboard focus; a saved egress proxy URL is dropped from the console's memory, and browsers no longer offer to store keys and proxy URLs as a password.

### Changed

- `router_overhead_seconds` / `routerOverheadMs` now include decrypt, header build and the body copy of an HTTP attempt, and exclude the overload pause. **Expect a step on deploy with no change in real latency.**
- Faster request path: the body scan costs 1.5–2.2 ms/MB instead of 2.8–4.3 with identical verdicts, and a relay is one pull stream instead of four stream layers.
- Two account edits that used to be accepted are now `400`: moving `baseUrl` to another origin without resending the `credential` (`credential_required_for_new_endpoint`), and giving an egress proxy to an account on a plain `http` endpoint that holds a credential (`egress_proxy_plaintext`). Scripts that edit accounts must send the credential with a new host. See Security.
- The usage summary reads its per-group latency in one statement and its six per-dimension series in another: 8 statements per summary instead of 18.
- `/accounts` uses about a fifth to a third of the script time it did (300 accounts: 229 → 40 ms per second).
- Console: an account edit that moves it to another host, by base URL or dialect, asks for that host's key and no other.
- The Claude direct path adds one cache breakpoint on the last block when the client cached its prefix but none of the conversation (never for one-shots).
- Claude Code setup leads with the `claudes` launcher (#215); `docs/clients.md` builds it from source until it is published, with the key pasted at a prompt and never placed in the shell environment.
- The image ships no `node_modules`: 1.65 GB → about 0.8 GB. The bundles in `dist/` already inlined every dependency, and the tree copied beside them was the whole development install, so every release through 2.76.1 carried a linter, a compiler, a browser driver and two bundlers beside the credentials. `bin/build` fails on a bundle that still imports a package by name, the image turns Bun's auto-install off, and CI's `image` job asserts both, with a positive control so the check cannot pass merely because the registry was unreachable. The Agent SDK is always given the staged `claude` by path; look there first if a Claude subscription turn fails after an SDK update.
- `bin/bench` measures overhead per request, unrounded, as how late the router made it, instead of reading percentiles off `router_overhead_seconds`, whose whole-millisecond samples made every fast scenario print the same 0.495 ms bucket edge. A stream's overhead includes how late each token reached the client, so per-chunk translation is visible, and added time-to-first-token counts from the request's start, so work before the upstream call is no longer free. New scenarios: 31 accounts in 11 pools behind a pool-scoped key, a Responses-API account, and short requests under 32 long streams. `bench/baseline.json` is version 3; a version-2 file is refused. Measured this way the 350 KB transcript scenarios are over the 5 ms p99 budget (committed baseline: about 6 ms passed through, 13.5 ms translated), which is where production has been reading them; the CI job stays a report.
- `bin/check` prints one line per stage and only a failing stage's output (`--verbose` streams everything), runs typecheck beside the suite, and stops its own children on a signal. A bare `bin/test` runs two shards at once, each on its own database (`router_shard2` is created on demand); a shard that fails, or whose database cannot be prepared, fails the run. The shard database is created and stamped by `bin/test`, and one it did not create is refused (the suites truncate); its URL reaches the helper on stdin, not in the process list. A type error is reported as soon as the compiler has it and stops the suite, and a signal to either script stops and reaps the `bun` processes underneath.
- CI and build: the `test` job's PostgreSQL is the exact build the compose files pin (18.6); the `test` and `build` jobs skip a needless `apt-get update`; `ui-geometry` installs only the headless shell; the dependency layer stages `claude` and deletes its per-libc duplicates, so they never reach the build cache.
- Dependencies: vite 8.3.6 → 8.3.7, and the transitive security pins glob 14.0.4, minimatch 11.0.5, ip-address 10.7.6, qs 6.17.1 and seroval 1.6.12, each the newest release at least 14 days old.
- Docs: the agent instructions no longer state a stale migration count or Bun range and list every `bin/` command; `README.md` and `docs/RELEASING.md` name the PostgreSQL build the compose files pin; `.env.example` documents the egress-proxy check and vendor-listing settings.
- Model membership is read through a set: selection and `/v1/models` no longer scan an account's whole model list per candidate.
- The spec states the translate path's cost as it is: about 5 ms per MB of request body (two JSON passes), so a large translated body is over the 5 ms overhead budget. It is measured and stated, not exempt. `docs/idea/06-protocol-translation.md#performance-rules-hard-requirements-not-preferences`.

## [2.76.1] — 2026-11-23

### Fixed

- A cooled account that answers its recovery probe comes back. Since the breaker became durable (#481), a limiter reading that changed nothing was still published, and a probe's own hold moved the breaker revision. Either one made that probe's success look stale, so it was dropped: the account served one request per hold and the router answered `429` for the rest. Production, 2026-11-23: a Claude account answered `200` every ~35 s for five minutes and never left `cooling_down`. An unmoved verdict is no longer published, and a hold no longer moves the revision. No migration.

## [2.76.0] — 2026-11-23

### Added

- One static egress proxy per Account (migration 0058), set in the account editor as an `http(s)` proxy URL or chosen from your own Webshare proxies when `WEBSHARE_API_KEY` is set. Every HTTP call for the Account uses it; a proxy that fails is a connection failure on that Account and is never bypassed. Stored sealed, shown as `host:port`. Providers that sign in are refused one. The router does not rotate addresses. Spec: `docs/idea/03-providers.md#egress-proxy`.

## [2.75.0] — 2026-11-23

### Changed

- Claude SDK session claims are durable across replicas, not per replica. `SessionTurn.prepare` awaits an advisory lease on the conversation key (and the account-scoped SDK session key on a resume) before launching the CLI; a lease held by another replica or a lock outage is an explicit refusal, logged with its reason and mapped to `fresh:session-busy`, never a silent cold start. The dedicated SDK session-claim advisory-lock pool uses its own pinned lock class, distinct from scheduler and credential-refresh locks, and closes on shutdown. Its connection budget reuses `SCHEDULER_LOCK_POOL_MAX_CONNECTIONS`.

### Added

- Free models, smartest first. Two providers are pinned: `kilo` (the Kilo gateway, whose free models need no credential) and `nvidia` (NVIDIA NIM on a free developer key), migration 0057. `GET /v1/free-models` lists what the presenting key reaches for nothing in the shipped ranking's order, and the model name `free` is served in that order: every account that gives the smartest model away, then the next model, until one answers. Never a billed model, and no other name is ever moved onto a free one. A driver states its free tier (`freeTier`) and the console's add form shows it with a link to the key page. The ranking and the notes are re-judged daily by `.dz/briefs/free-providers.md`. Spec: `docs/idea/03-providers.md`, `docs/idea/05-routing-and-failover.md`.
- A standalone credential-history record at [docs/idea/12-public-hygiene.md](docs/idea/12-public-hygiene.md) replaces the disposition drafted in PR #420, which was closed unmerged. It records issue #404's actual outcome (closed `not_planned`, no merged decision), applies the pull-request-refs principle to the historical local admin credential, and cites issue #405 and the completed audit and change legs for treating the value as compromised and changing the confirmed use sites. The run_4bef328a60cf41d9ad3170afe7fb9d39 platform log was unavailable and is named as such. No rotation, ref purge or history rewrite was performed here. The credential is named by a stable placeholder only.

### Fixed

- The Claude credential refresh window now fails closed under the cross-replica ownership lease: a non-owner replica never performs a second rotating-token refresh. No lock wired, a throwing lock, a busy or capacity-limited lease, an aborted or timed-out wait, a stale holder and unusable ownership state all wait or refuse before any `query()` starts, never granting a local claim; a refusal is one `CredentialRefreshLeaseUnavailable`, an admission-refused attempt that is not retried onto another account and never becomes a `2xx` (ultimately `NoHealthyAccountError`, `503`). Two guarantees hold across two router instances sharing one lease: a replica that does not own the account cannot admit a refresh, and concurrent refresh turns produce exactly one refresh-token exchange per account. The owner-preparation and host-tool regression gates are unchanged.
- A pending Claude login is now a durable, lease-fenced claim rather than only a process-local handle. `begin` requires a valid ownership lease for the account before provisioning or spawning, and records only the replica UUID, lease generation and `pendingLoginMinutes` expiry in Postgres, never the state, code or credential. `complete` on a replica that does not hold the matching claim returns `409 login_owned_by_another_replica` without calling `login.submit`; there is no owner-forwarding seam, so a paste on the wrong replica must be repeated on the owning instance or replaced with a new login. Claim and clear are fenced by owner and generation, so a stale generation cannot overwrite or clear a newer one, and success, expiry, malformed paste, state mismatch, submit failure and cancel all clear the claim. The OAuth device flow's existing Postgres-backed state is unchanged. Spec: `docs/idea/11-anthropic-agent-sdk.md`.
- The router's `.credentials.json` repair uses a unique sibling temp file and a rename, with the temp removed even when the write or rename is rejected. No failed repair leaves a truncated credential behind; the CLI still owns writing the login credential itself. Spec: `docs/idea/11-anthropic-agent-sdk.md`.
- A verified, resettable OpenRouter key cap now answers the client with a clock wall (`429 quota_exhausted`, `reset_at` and `retry_after_s` from the provider's reset, no top-up instruction) instead of a `402 credits-exhausted` error. Genuinely drained balances keep the top-up wording; missing, stale, estimated or past reset evidence invents no timestamp.
- A relay that aborted for an allowlisted router reason is no longer recorded as a client cancellation. The settle that wins the abort race (`chain-relay.ts:88-89`) tested a single class and filed every other reason as `ClientCancelledError`, which `request-accounting.ts` then marked `abandoned`; it now reads `ctx.request.signal.reason` through one shared classifier (`relay-cancellation.ts`: `cancellationError`, `relayCancellationError`, `isRouterAbort`). The classifier preserves only `RouterError`, `RouterShutdownError` and an error named `TimeoutError`; `AbortError`, no reason and unknown reasons, including a plain `Error` from a caller-side runtime disconnect, become `ClientCancelledError` so they cannot strike the account's breaker. All four settle call sites classify through it: the chain settle, `relay.ts`, `relay-translate.ts` and `relay-translate-body.ts`. The attribution rule in `request-accounting.ts` is unchanged. Spec: `docs/standards/cancellation-attribution.md`, which records the signal wiring that rules out the earlier deadline-`TimeoutError` reading and keeps the remaining production link labelled a hypothesis. Regression: `apps/api/test/unit/dataplane/router-abort-classification.test.ts`.

## 2.73.0 (never tagged; first released in [v2.75.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.75.0))

### Added

- Account ownership leases with migration 0054: database-time TTLs, process-unique owner incarnations and monotonic bigint fencing generations. Subscription operations require local ownership, including warm fast-mode inference; stale renewals and releases cannot modify a successor. Local monotonic admission and native guardian expiry fail closed on ownership loss.
- Nonlocal subscription candidates are omitted without widening key scope or changing model names. Bound foreign-owner sessions fail explicitly rather than silently cold-starting; no internal forwarding service is introduced.
- First provisioning acquires ownership before allocating a directory, without requiring serving readiness first. Allocation authority must distinguish a genuinely new account from missing previously assigned storage. Expired or failed local lease entries can reconcile again; uncertain filesystem drain is not permission to release or publish readiness.

### Fixed

- Removed the first-provisioning cycle that required a ready lease before creating the directory that readiness required. Production now constructs the configured storage attachment adapter rather than merely accepting injected attachment proof. Expired and failed retained lease entries no longer permanently prevent reacquisition.
- Runtime ownership supplies fencing generations to native authority checks. Stale activation and filesystem operations are refused; metadata callbacks and native guardians must drain before release. Uncertain drain blocks release and successor readiness, rather than treating lease expiry as proof that writers stopped.
- The local storage lock is held to the same file authority as the account state lock: a regular file owned by this uid, unshared (`nlink` 1) and unreadable to group and other (`0600`). A world-readable, hardlinked or symlinked lock is refused rather than trusted as the single-writer fence.
- Account breaker cooldown clocks persist off-path and hydrate on restart and routing-catalog refresh. **Half-open probe admission is durable too**: `account_breakers.probe_held_until` records the probe one replica's request took, so a peer never starts a second probe on the same account; a release clears it, a later deadline wins over an earlier one, and a hold belonging to a superseded lifecycle/recovery/credential generation is dropped rather than honoured. One bound covers both the clock and the hold: up to `1.2 × ACCOUNT_STATUS_WRITE_INTERVAL_MS + 1.2 × CATALOG_REFRESH_SECONDS × 1000`, plus measured persistence/read/install durations and overlapping refresh delay. That is bounded eventual consistency under healthy persistence and refresh, not immediate fleet visibility. Failed writes retain restrictions and retry with visible logs; a crash before flush can still lose new evidence.
- Recovery admission strengthens the existing Postgres generation and single-use permit authority, rather than adding a second lease. Persisted unexpired cooldowns block automatic begin/issue; lifecycle, credential and verdict fencing prevents late success or recovery outcomes from erasing newer restrictions. Stored `exhausted` and `needs_reauth` remain parked until authorized recovery. Local accounting and model holds remain local, and deployment still requires one replica for unrelated ownership, session, login and refresh constraints. Spec: `docs/idea/05-routing-and-failover.md`, `docs/idea/09-deployment.md`.
- Verification scope: manual flush/refresh checks do not establish the timer-driven propagation bound, and repository tests do not establish live two-replica deployment safety. The prior failed gate is not a passing result; live two-replica validation remains outstanding.

### Deployment

- Ownership is not serving readiness. Handoff drains operations, metadata callbacks and native guardians before release, invalidates generation-bound caches and re-attaches the same persistent account storage. The image packages the native ownership helper, not a storage authority. Cross-node takeover requires a deployment-supplied attachment helper backed by externally enforced exclusive attachment: a TTL alone cannot fence a paused host. Independent local disks, arbitrary RWX NFS, copied live credentials and empty replacement directories are unsupported. Uncertain drain, attachment or storage identity fails closed. Default single-node operation pins a persistent local volume identity and holds a local kernel lock; neither that lock nor a configured identity proves remote writer exclusion or authorizes cross-node takeover.
- Keep one replica for the remaining process-local routing, rate-limit, login-flow and session-coordination state. This release makes no claim of live two-replica deployment proof. The scoped release-note check verifies version consistency, not the broader distributed-state contract or deployment behavior.
- Exclusive reattachment validates a bounded, generation-bound JSON receipt from the deployment's storage authority. An echo helper cannot supply remote exclusion. Local mode refuses configured storage identities and attachment helpers, preserving its generated volume identity instead.

## 2.72.1 — 2026-11-20 (never tagged; first released in [v2.73.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.73.0))

### Fixed

- Admin login budgets are shared in Postgres across replicas and restarts. Local passwords, OIDC starts and callbacks reserve attempts atomically before expensive work. Storage failures refuse login without a memory fallback. Migration 0053 adds bounded throttle buckets and namespace locks; successful login clears its budgets. Password concurrency remains per-process. Deployment still requires one replica for the other process-local state.

## [2.72.0] — 2026-11-20

### Added

- **`/v1/catalog` states each ChatGPT/Codex model's reasoning levels and default.** The Codex listing's `supported_reasoning_levels` and `default_reasoning_level` are read into the row's `reasoning` (`providers/drivers/openai-oauth-models.ts`); before this the router read only the slug and the windows, so no ChatGPT model stated levels and a client fell back to its own id table, which stopped at `xhigh`. `gpt-6.2-sol` now reads `{ supported: true, effort: ["low", "medium", "high", "xhigh", "max"], default: "low" }`. `ModelReasoning` gains an optional `default` (lenient, `jsonb`, no migration); additive on `/v1/catalog` and `/v1/models`, so a reader that ignores it parses as before. Codex's `ultra` and `persistent` are left out: its client rewrites both before sending (codex-rs `resolve_reasoning_effort`). A model stating no levels has no `reasoning`, never `supported: false`. Information only: a requested effort is still never validated against it. Spec: `docs/idea/06-protocol-translation.md`, `docs/idea/03-providers.md`. Regression: `apps/api/test/unit/providers/codex-model-listing.test.ts`.
- **Translated Responses egress sends `text.verbosity: "low"` to the GPT-5/6 family unless the caller stated one.** Codex (`default_verbosity: "low"` on every bundled model) and opencode send it; the router sent none, so every Anthropic-wire GPT run took the `medium` default. The caller's own value always wins and is now carried: openai-chat `verbosity`, and `output_config.verbosity` on the Anthropic wire (a router extension, verbatim, toward openai-responses only). Never sent to a model outside opencode's `supportsVerbosity` set, where it can be a `400`. Decided on the post-alias model, after the conversion (`translate/shared/responses-model-dials.ts`, `dataplane/translate-body.ts`). Spec: `docs/idea/06-protocol-translation.md#known-lossy-edges`. Regression: `apps/api/test/unit/translate/responses-model-dials.test.ts`, `apps/api/test/unit/dataplane/translate-body.test.ts`.

### Changed

- **The Codex client version pin is `0.171.0`** (was `0.170.0`), the newest stable openai/codex release on 2026-11-20 and the first defaulting to `gpt-6.2-sol`; GPT-6.2 needs `0.166.0`. It feeds the listing's `client_version` only. As before, a ChatGPT account declaring `supportedModels` picks up newly listed models when an operator re-runs "Discover models" on it.

### Fixed

- **The system prompt is cacheable on GPT-6.2 and later.** From GPT-6.2, Responses appends top-level `instructions` after `input` and bills them uncached on every request (OpenAI prompt-caching guide, read 2026-11-20); the Anthropic and openai-chat translators put the whole system prompt there, so it was never a cache read on a `gpt-6.2-*` tool loop (opencode 2.3.2 measured ~14,000 uncached tokens per step falling to 3 after the same move). Toward a `gpt-6.2`-or-later upstream model the prompt now leads `input` as a `developer` message; `instructions` stays `""` where the surface requires it (Codex) and is absent elsewhere. A version threshold (`cachesTopLevelInstructions`), not an id list, decided on the post-alias model per attempt, so one cached conversion serves a `gpt-6.1` and a `gpt-6.2` account alike. Every older model is unchanged. Spec: `docs/idea/06-protocol-translation.md#known-lossy-edges`. Regression: `apps/api/test/unit/translate/responses-model-dials.test.ts`, `apps/api/test/unit/dataplane/translate-body.test.ts`.

## [2.71.0] — 2026-11-20

### Added

- **Single model ids are added and removed under a row lock, and a full replace must name what it removes.** `PATCH /api/admin/accounts/:id/models` takes `{ add?, remove? }` (at least one id) and answers `{ accountId, supportedModels, added, removed }`; two operators adding one id each both land, because nothing round-trips the list and the write is a `SELECT … FOR UPDATE` read-decide-write in one transaction (`editSupportedModels`, `packages/db/src/repositories/account-supported-models.ts`). `PUT /api/admin/accounts/:id/models` takes `{ models, removing }`: every id the replacement drops must be in `removing`, or it is refused `409 supported_models_removal_unacknowledged` naming the unnamed ids, so a client holding a list read before another edit cannot drop the id that edit added. The account `PATCH`'s `supportedModels` follows the same rule through a new `supportedModelsRemoving` field, and its refusal leaves every other field in the body unwritten; a `PATCH` sending the whole list plus one id (what an operator did by hand on 2026-11-20) still lands. Every writer of the column — discovery, both new operations, the account `PATCH` — goes through one function (`services/accounts/supported-models-writer.ts`); the field-wise repository `update` can no longer write it. Spec: `docs/idea/05-routing-and-failover.md#every-write-to-supportedmodels-goes-through-one-function`. Regression: `apps/api/test/unit/accounts/supported-models.test.ts`, `apps/api/test/integration/admin-api.test.ts`, `packages/db/test/integration/account-supported-models.test.ts` (eight concurrent add-one edits all land; without the row lock it loses updates).
- **Every change to an account's model list is audited with the ids.** `account.supported_models_changed` carries `added`, `removed`, `source` (`discover`, `operator-edit`, `operator-replace`, `account-update`) and `count`, with the caller as the row's actor, plus one `account supported models changed` info line. An edit that changes nothing writes no row.
- **A `model-unsupported` refusal for a recently removed id says who removed it and when.** Removals are remembered in the new nullable `accounts.supported_models_removed` (`[{ model, removedAt, by }]`, migration 0052, `ADD COLUMN IF NOT EXISTS`) for `MODEL_REMOVAL_MEMORY_DAYS` (default 30), pruned on each write and filtered at catalog load. When every account in scope is dropped `model-unsupported` and one of them removed the id (or the base id under an OpenRouter routing variant) inside that window, the `404 model_not_found` sentence names it in place of "a client change": `no account in pool P serves model "x" — "x" was removed from <label>'s supported models at T by <actor> (…)`; the rejection carries it as `removedFromList`, and the refusal writes one `warn` line `model refused: removed from the account's supported models` with the account, the id, when and by whom. Explanation only: nothing here admits or excludes an account. The sentence for an id never on a list is unchanged (`frozen-sentences.test.ts`). Regression: `apps/api/test/unit/routing/removed-model.test.ts`.
- **`GET /v1/providers` names what the router holds out on a clock, and until when.** Each provider row gains `cooling: [{ cooldown_until, reason, window, reset_source }]`, one entry per in-scope account held by the breaker (`cooling-down`, `credential-rejected`) or by a spent quota window (`quota-window-spent` with `window`), soonest first; `cooldown_until` is `null` for a hold with no stated instant. Key scope only, and no account id or label. Additive. Prod 2026-11-20: a ChatGPT account cooled on a weekly window, and a router-key holder saw only `cooling_down: 1`. Spec: `docs/idea/06-protocol-translation.md`. Regression: `apps/api/test/unit/dataplane/provider-listing.test.ts`.
- **An `account.tested` row says which model the probe used and what it hit.** `detail` gains `model` and, on a failure, `failureKind` (`rate-limited`, `client-error`, …). On 2026-11-20 `cooldown_recheck` probed a cooling ChatGPT account hourly from 02:08 to 08:55 and every row said only `outcome: failed`; whether the upstream still walled it lived only in a pod log a redeploy deleted. Regression: `apps/api/test/unit/accounts/test-now.test.ts`.

### Fixed

- **"Discover models" merges and never removes an id.** It replaced `supportedModels` with the upstream's catalogue; on 2026-11-15 that dropped a hand-added id the catalogue does not list and ~320 tasks were refused `model-unsupported` over 19 h. It now adds every listed id the account lacks, keeps every id it has, and answers `added` and `notInCatalogue` beside `models`; the console shows the kept ids with one deliberate "Remove these from the account" (`PATCH /:id/models`). The edit dialog sends the model list only when the operator changed it, naming what it removes. Regression: `apps/api/test/unit/accounts/discover-models.test.ts`, `apps/web/test/unit/DiscoverKeptNotice.test.tsx`, `apps/web/test/unit/AccountEditDialog.test.tsx`.

## [2.70.1] — 2026-11-20

### Fixed

- **A fast-mode Claude subscription is no longer cooled by a refusal the request provoked.** On the fast transport (`CLAUDE_FAST_MODE=true`, the default) Anthropic's request-scoped `invalid_request_error` "Third-party apps now draw from your extra usage, not your plan limits…" is classified `claude-sdk:extra-usage-gated` with `requestAttributable: true`, but `errorResponseFailure` dropped the flag on the way to the attempt's failure, so the breaker read a bare `429` and tripped a cooldown plus a recovery probe. Measured by developerz.ai on 2026-11-20: one pool's only subscription, at 27% of its 7-day window, took 797 such `429`s in 24 h and every one cooled it, and 2,905 requests were refused unstarted `quota_exhausted` while it cooled. The fast path now carries `requestAttributable` and `permanentForRequest` from its classification onto the failure, as the Agent-SDK path already did, so the refusal fails over without a cooldown or breaker strike and a second one in the chain still ends it as the request wall. A genuine rate-limit `429` on the same path still cools the account. The attempt's `upstream attempt failed` warn line now names the classifier rule as `signal` for every fast-path refusal, not only `invalid-request`. Client answers are unchanged: every kind but `invalid-request` keeps its status-shaped relay, `Retry-After` and router sentence included. Spec: `docs/idea/05-routing-and-failover.md`, `docs/idea/claude-fast-mode.md`. Regression: `apps/api/test/integration/claude-fast-request-attributable.test.ts`.

## [2.70.0] — 2026-11-20

### Added

- **A configured pool roster is checked against live state, and drifts are reported instead of reconciled.** With `POOL_ROSTER_PATH` set, `pool_roster_check` runs on `POOL_ROSTER_CHECK_INTERVAL_MINUTES` through the ordinary scheduler (advisory lock, `ScheduledTaskRun` outcome) — one task, no task at all when no roster is configured. Its whole output is the pure `diffRoster(roster, live)` over five kinds: `pool_missing` (a roster Pool no live Pool carries, reported under the roster's name because that Pool has no id), `missing_member` (a member label that resolves to no Account, or to one the Pool does not hold — resolution is by label to the live Account id), `unexpected_member` (a held Account the roster does not name), `no_overflow` (the roster names an overflow the live Pool engages none of) and `overflow_mismatch` (the engaged overflow is not the member the roster names, or is not a member at all). The check is **read-only**: no Pool, membership or Account is created, edited or deleted by it, so a drifted run leaves `accounts` / `pools` / `pool_members` unchanged. Each item emits one `warn` line `pool roster drift` with `pool`, `poolId`, `kind` and `account` (label, or the id when no Account answers it) and never a credential, and the count per (pool, kind) lands on the new gauge `router_pool_roster_drift{pool_id,kind}`, rebuilt every run so a repaired drift drops its series on the next run and a clean roster exports none; a failed run leaves the previous values rather than claiming clean. Alert on `router_pool_roster_drift > 0`. Spec: `docs/idea/05-routing-and-failover.md#the-deployment-roster-and-the-check-that-reports-drift`, `docs/idea/08-observability.md#pool-roster-drift`. Regression: `apps/api/test/unit/scheduler/pool-roster-diff.test.ts`, `apps/api/test/unit/scheduler/pool-roster-check.test.ts`.

### Fixed

- **The "awaiting a recovery permit" `429` names itself and reports the probe hold, not a one-second park.** A chain refused only because a recovering account's permit or half-open probe belonged to another request answered `QuotaExhaustedError("recovering accounts are awaiting a recovery permit")` with `error.router.signal: null`, `reset_source: null` and `Retry-After` / `reset_at` from `RECOVERY_RETRY_AFTER_MS` (1 s), after the request had already waited out `RECOVERY_REQUEST_WAIT_MS`. A client could tell it from a provider wall only by matching the sentence, and one that parked until `reset_at` walled again at once: measured by developerz.ai on 2026-11-20, 57 of 212 run errors on one key. Now `signal` is `awaiting-recovery-permit`, `reset_source` is `estimated`, and `reset_at` / `Retry-After` are the soonest refused account's probe hold ending (`ROUTING_HALF_OPEN_HOLD_MS`, default 30 s): a held half-open probe's own expiry, or a whole hold from the refusal when only a permit was missing, since the router does not know when another request's permit settles (`HealthStore.probeHoldUntil`). Additive: the sentence, status, `wall: clock` and `retryable: true` are unchanged, and a client that ignores unknown signals sees only a longer `Retry-After`. `RECOVERY_RETRY_AFTER_MS` no longer shapes this refusal; it still sets the re-check instant selection reports for a recovering account. Spec: `docs/idea/05-routing-and-failover.md`, `docs/idea/06-protocol-translation.md#the-router-error-object`. Regression: `apps/api/test/unit/dataplane/recovery-wait.test.ts`, `apps/api/test/unit/dataplane/health.test.ts`.
- **Corrected: the 2.68.0 Codex pin fix needs a re-discover to take effect.** 2.68.0's notes, the pin's comment and `docs/idea/03-providers.md` said the hourly sweep writes the Codex listing into `supportedModels`. It does not: `model_catalog_refresh` writes only `model_catalog`, which routing never reads, and `supportedModels` changes only through "Discover models" (by design — a timer must not change routing). An Account discovered before 2.68.0 keeps refusing `gpt-6.1-terra` / `gpt-6.2-*` until an operator re-runs "Discover models" on it. Comment and spec now say so. No code change.

## 2.69.0 — 2026-11-19 (never tagged; first released in [v2.70.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.70.0))

### Added

- **Optional boot-validated deployment pool roster.** `POOL_ROSTER_PATH` loads an absolute, deployment-mounted version-1 JSON roster before runtime startup; absent/blank disables loading. Invalid files refuse boot with a sanitized first issue. Pool/member uniqueness and overflow membership are validated. `POOL_ROSTER_CHECK_INTERVAL_MINUTES` defaults to 15 positive whole minutes with the scheduler timer bound. This is configuration only, not the future drift-check runner: no monitoring or membership mutations. Spec: `docs/idea/09-deployment.md#optional-deployment-pool-roster`.

## 2.68.1 — 2026-11-19 (never tagged; first released in [v2.70.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.70.0))

### Added

- **Persistence contract for a future pool roster check.** Forward migration 0051 appends `pool_roster_check` to the scheduled-task enum with `IF NOT EXISTS`; prior values, their order and existing runs are preserved. The schema snapshot and derived task-name/run-row types expose the name through the existing run repository. Compatibility coverage targets fresh installs, upgrades from 0050 with existing runs, repeated migration and direct SQL replay, plus success, failed and partial run outcomes. This adds no constructed roster task, interval, roster configuration, checks, metrics or alerts; those remain subsequent work. Spec: `docs/idea/01-architecture.md#the-periodic-tasks`.

### Changed

- **Task health requires a supplied cadence.** Settings omits persisted task names without a cadence rather than inventing a schedule; a supplied cadence allows normal rendering. Existing runtime tasks keep their cadences.

## [2.68.0] — 2026-11-19

### Fixed

- **ChatGPT accounts route `gpt-6.1-terra`, `gpt-6.2-sol` and `gpt-6.2-astra`.** The Codex model listing is requested with `client_version`, and the backend lists only the models that CLI release knows. The pin was `0.160.0` (2026-10-04), so the hourly catalog sweep wrote a `supportedModels` list without any model shipped since, and a request for one was refused `404 model_not_found` (`no account serves model "gpt-6.1-terra"`) before reaching the upstream — measured in production on 2026-11-19, where the listing held exactly the four gpt-6 slugs of the 0.160.0 CLI. `CODEX_CLIENT_VERSION` is now `0.170.0`, the newest stable openai/codex release. No schema change; the next sweep (or "Discover models") re-lists each ChatGPT account. Spec: `docs/idea/03-providers.md`. Regression: `apps/api/test/unit/accounts/codex-followups.test.ts`.

## [2.67.0] — 2026-11-19

### Added

- **Every audit row names who made the change, from where and through what.** On 2026-11-18 a batch through the shared `ADMIN_API_TOKEN` emptied a pool, revoked five keys and deleted two pools, and no row it left said who: the recorder wrote the kind, the subject and the detail, and the caller the guard had resolved never reached it. `audit_events` gains nullable `actor`, `actor_kind`, `actor_says`, `client_ip`, `user_agent` and `request_id` (migration 0049, plus `audit_events_actor_created_idx (actor, created_at)`), and the recorder stamps them on every append from an `AsyncLocalStorage` context: the guard sets it per admin request (the session's email or `admin-api-token`; the self-declared `X-Admin-Actor` header, trimmed, redacted and capped at 200; the client address under `TRUST_PROXY_HOPS`; the user agent; the request id), the scheduler runs every task as `system` saying the task's name, the credential refresher runs every flight as `system` / `credential-refresher` and the recovery probe as `system` / `router-recovery` (both fire on timers, which would otherwise carry the context of whichever request armed them), and the sign-in routes record `anonymous` with the attempt's address. A write with no caller is still written, as `unattributed` / `unknown`, with one `error` line `audit event without a caller` naming the kind — a missing caller never blocks an operator. `X-Admin-Actor` is optional and never authenticates. Old rows stay null. The data plane is untouched. Rollback is pinning the previous image: the columns are nullable and an older image never reads them. Spec: `docs/idea/08-observability.md#who-made-the-change`. Regression: `apps/api/test/integration/audit-actor-http.test.ts`, `apps/api/test/integration/audit-actor-postgres.test.ts`, `apps/api/test/integration/audit-emitters-attributed.test.ts`, `apps/api/test/unit/admin/audit-actor.test.ts`, `apps/api/test/unit/accounts/refresh-audit-actor.test.ts`, `packages/db/test/integration/migrations.test.ts`.
- **Audit rows say which members, scopes and pools a change touched, not only that something did.** The 2026-11-18 `pool.updated` recorded `memberCount: 0` with no hint of which account it had removed. `pool.updated` now adds `membersAdded` and `membersRemoved` (`[{ accountId, name }]`, diffed by `accountId` between the held and the replaced membership) whenever the body sent `members`; `pool.created` lists its initial `members`; `pool.deleted` lists the `members` it had and the `keys` whose scope it touched, from the operator's delete and from the empty-pool reaper alike (the reaper's keys also carry their `fate`: `revoked`, `detached` or `already_revoked`; `revokedKeyIds` / `detachedKeyIds` stay). `key.updated` with a scope change adds `scopeBefore`, `poolsAdded`, `poolsRemoved`, `accountsAdded` and `accountsRemoved` as ids with names; `account.disabled` and `account.deleted` add `pools: [{ poolId, name }]`, the pools the account was in at that moment, read before a delete's cascade. Names and ids only: every detail still goes through the redactor, and no new field carries a key or credential value. No schema change. Spec: `docs/idea/08-observability.md#what-changed`. Regression: `apps/api/test/unit/pools/audit-diffs.test.ts`, `apps/api/test/unit/keys/scope-audit.test.ts`, `apps/api/test/unit/accounts/pools-audit.test.ts`.
- **A connected account names the operator who started the connect.** The connect's last step lands on a request that is not its start: the provider's redirect arrives on the unguarded OAuth callback (`apps/api/src/routes/admin/oauth-callback.ts`, which carries no session, so its `account.connected` row was `unattributed`), and a device-code attempt is finished by whoever polls it next. `oauth_states` gains a nullable `initiated_by jsonb` (migration 0050) that the guarded start fills with its caller — actor, actor kind, declared `X-Admin-Actor`, client address, user agent and request id — and `account.connected` / `account.reauthorized` are written under that caller in every capture mode (redirect, paste, device), parsed back through Zod first. The starter wins over a live caller on the completing request. A state minted before 0050, or one whose stored value does not parse, completes exactly as before. Spec: `docs/idea/08-observability.md#who-made-the-change`. Regression: `apps/api/test/integration/audit-connect-initiator-http.test.ts`, `apps/api/test/integration/oauth-callback-attributed.test.ts`, `apps/api/test/integration/audit-emitters-attributed.test.ts`, `packages/db/test/integration/migrations.test.ts`.
- **Who made a change is readable in the audit API, the console and the admin request log.** `GET /api/admin/audit` returns `actor`, `actorKind`, `actorSays`, `clientIp`, `userAgent` and `requestId` on every event (`null` on a row from before migration 0049) and takes `?actor=<exact>`: the stored actor, matched exactly, at most 254 characters (the longest email address; an SSO username is one), empty or longer a `400`, filtered in SQL before the limit, alone or with `kind` / `subjectId` (alone it rides `audit_events_actor_created_idx`; with `subjectId` the subject index, narrowed by the rest). The repository's `list` / `listForSubject` take a `{ kind, actor }` filter in place of the positional `kind`. The console's audit log gains a **Who** column — the caller's declared name, else the credential's name, else "not recorded" — cut inside its cell, with the actor, kind, address and user agent in its tooltip. The one `request completed` / `request failed` line of every `/api/admin/**` request that reaches the guard or the sign-in routes adds `actor`, `actorKind`, `says` (absent when no `X-Admin-Actor` was sent) and `clientIp`, from the same audit context the row is stamped from, so a refused change that writes no audit row — the two 409 `DELETE /api/admin/pools/…` calls of 2026-11-18 — is attributable in the log; a request the guard refused logs its `clientIp` and no caller (under `/api/admin/auth`, `anonymous`). In the console the Kind cell now wraps only after a dot, so the added column does not break `pool.updated` mid-word. `/v1/**` lines are unchanged. The `X-Admin-Actor` contract (self-reported, verified by the credential and the address; suggested format `<agent or script> for <person>`) is written down. Spec: `docs/idea/04-api-keys-and-access.md#naming-the-caller-x-admin-actor`, `docs/idea/08-observability.md#reading-it-back`. Regression: `apps/api/test/integration/audit-feed-actor-http.test.ts`, `apps/api/test/integration/admin-request-log-caller.test.ts`, `packages/db/test/integration/audit-actor-filter.test.ts`, `apps/web/test/unit/AuditWhoCell.test.tsx`, `apps/web/test/unit/query-keys.test.ts`.

### Fixed

- **`GET /v1/catalog` publishes the same subscriptions' model set as `GET /v1/models`.** A Claude subscription (`anthropic-oauth`) has no HTTP listing, so both endpoints stand on the Agent SDK's handshake plus the shipped Claude table. `apps/api/src/services/models/listable.ts` unioned the two; `apps/api/src/services/dataplane/catalog-listing.ts` published the stored rows alone, so a shipped id the handshake had not spelled out — and every id, when the sweep had not reached the account — was listed by `/v1/models` and missing from the page an operator sizes a prompt from. `requestableNames` now unions the shipped table for an `agent-sdk` account exactly as `/v1/models` does. Nothing widens: every name still goes through `resolveModel` (an explicit `supportedModels` list still narrows both endpoints) and the account set is still the key-scope intersection, so an out-of-scope subscription contributes nothing. `CLAUDE_SUBSCRIPTION_MODELS` also gains `claude-fable-5-2`, which gets its own context-window row (`claude-fable-5-1` and its predecessor stand, nothing removed). Spec: `docs/idea/06-protocol-translation.md#ingress-surface`. Regression: `apps/api/test/integration/catalog.test.ts`, `apps/api/test/unit/dataplane/catalog-listing.test.ts`, `apps/api/test/unit/models/subscription.test.ts`.

### Changed

- **The console's two capacity hints say which one is a wait and which one is a hand.** The usage panel's "Rate limited" row carried a bounded claim ("a window is spent … comes back on its own") while the same class is what a windowed provider *key* cap lands in — OpenRouter's `Key limit exceeded (daily|weekly|monthly limit)` is classified rate-limited — and the "Out of credits" row said "needs a top-up" for every spend limit, reset or not. The rate-limited hint now names the resettable cap and keeps the one true claim (it refills on its own, no top-up, no invented instant: no reset time or source reaches this module), and the credits hint is scoped to a drained balance, dead billing or a cap that never resets, with the action that clears it (pay, or raise the key's limit). Ids, labels, statuses (`429`/`402`) and faults are unchanged; the class-to-outcome map is untouched. Regression: `apps/web/test/unit/failure-classes.test.ts`, `apps/web/test/unit/UsageFailures.test.tsx`.

## [2.66.0] — 2026-11-18

### Changed

- **A usage count nobody measured is NULL, never zero, and the reasoning count has a column.** `usage_records.tokens_in`, `tokens_out`, `cache_read_tokens` and `cache_write_tokens` were `NOT NULL DEFAULT 0` while the spec said missing is null: a Codex stream that stated no usage, a failed attempt, a count and a comment-only response were all stored as measured zeros. They are now nullable with no default, and a row records them only when the upstream stated a usage sample the observer read; zero stays a measurement. A new nullable `reasoning_tokens` keeps the part of `tokens_out` an OpenAI-dialect upstream states it spent reasoning (`completion_tokens_details` / `output_tokens_details`) — the one place a GPT reasoning count survives the Anthropic wire, which has no field for it. Pricing is unchanged, sums and rollups already coalesce, and the recent-attempts feed reports `tokensIn` / `tokensOut` as `number | null`. Migration 0048 is catalog-only and backward-safe (no rewrite, nothing dropped, nothing backfilled: a pre-0048 zero cannot be told from a measured one). Spec: `docs/idea/08-observability.md#usagerecord`. Regression: `apps/api/test/integration/codex-usage-unread.test.ts`, `apps/api/test/unit/dataplane/records.test.ts`, `apps/api/test/unit/usage/response-usage.test.ts`, `packages/db/test/integration/migrations.test.ts`.
- **A parameter the Codex surface refuses is named on the answer, never removed silently.** Codex takes no output ceiling, `temperature` or `top_p`, so a translated body still goes without them, but Anthropic's mandatory `max_tokens` used to vanish without a word. Every removal is now reported (as `max_tokens`, the caller's own name, on Anthropic ingress) and the answer carries `x-router-dropped-params` listing them, e.g. `max_tokens, temperature`. Refusing instead would fail every Anthropic-ingress turn and every small agent ceiling on a request an account can serve; honouring it is impossible, since the stream states no per-delta token count. Spec: `docs/idea/06-protocol-translation.md#surface-rules`. Regression: `apps/api/test/integration/codex-translate.test.ts`, `apps/api/test/unit/translate/responses-egress-rules.test.ts`.

## [2.65.1] — 2026-11-18

### Fixed

- **One account whose credential owner cannot be launched no longer shuts the router down.** Every subprocess against a Claude subscription's directory is launched through the credential-owner helper. When that launch failed before a process existed, the runtime returned a child with no pid and null protocol pipes, then emitted `error` on a later tick with no listener attached: an uncaught exception, so the scheduled `credential_keepalive` took every account and pool down (`uncaught exception — shutting down … ENOENT … posix_spawn '<helper path>'`), and the failed scope's exit never settled, so the `cli-owners` shutdown step timed out. The launch now fails as a named per-account error (`CredentialOwnerLaunchFailed`: `helper_unavailable`, `directory_missing` or `spawn_failed`) at the one seam every caller shares, and a launch that failed leaves no owner for shutdown to wait on. The reason is read from the filesystem because the runtime reports a missing working directory as `ENOENT` on the helper's path, which is what the shipped image hit: the helper was present and an account's directory was not. `credential_keepalive` and `login_lifetime_watch` park the account `needs_reauth` on a missing directory or helper (an `error` line `credential owner cannot be launched for this account`, an `account.updated` audit row with `source: "credential_owner"`) and carry on with every other account; an undiagnosed spawn failure is logged and never parks. Spec: `docs/idea/11-anthropic-agent-sdk.md`, `docs/idea/08-observability.md`. Regression: `apps/api/test/unit/claude-sdk/owner-launch-failure.test.ts`, `apps/api/test/unit/scheduler/credential-unownable.test.ts`.
- **A missing credential-owner helper is refused at boot.** When `CLAUDE_OWNERSHIP_HELPER_PATH` does not resolve to an executable file and any non-disabled Claude subscription account exists, the router exits before the listener opens with the resolved path on stderr, instead of finding out from the first scheduled task or request to spawn it. A deployment with no such account boots without the helper. Spec: `docs/idea/09-deployment.md`. Regression: `apps/api/test/unit/claude-sdk/owner-helper.test.ts`.

## [2.65.0] — 2026-11-18

### Added

- **A pool with no member for a week is deleted, with the keys it leaves reaching nothing.** A new `pool_reap` scheduler task (in-process, advisory-locked, bounded by `SWEEP_BATCH_SIZE`, one `scheduled_task_runs` row per run) deletes a pool memberless since `RETENTION_EMPTY_POOL_DAYS` (default 7) ago, every `POOL_REAP_INTERVAL_MINUTES` (default 60); both refuse `0` at boot. The clock is a new `pools.empty_since`, kept by a trigger on `pool_members` so an account deletion that cascades away a pool's last member starts it too; the trigger takes the pool's row lock before it looks, so two concurrent deletions of a pool's last two members cannot both miss the transition (migration 0047; existing empty pools start from the upgrade). Each pool is re-checked under its row lock, then every key naming it is settled in the same transaction: a key scoped to pools whose every pool is gone is revoked (`key.revoked`, `reason: "pool_reaped"`), and any other key just loses the pool. Each deletion is a `warn` line `empty pool reaped` with the pool and key ids, and each revocation a `warn` line `key revoked: every pool it was scoped to was reaped`. Spec: `docs/idea/02-domain-model.md#pool`, `docs/idea/01-architecture.md#the-periodic-tasks`. Regression: `apps/api/test/unit/scheduler/pool-reap.test.ts`, `apps/api/test/integration/pool-reap-postgres.test.ts`, `packages/db/test/integration/pool-empty-since.test.ts`.

### Documentation

- `router_quota_utilization`'s `window` label lists `overage` and `spend_limit`, which it already carried (`docs/idea/08-observability.md`).

## [2.64.0] — 2026-11-18

### Added

- **`GET /v1/providers` states each provider's accounts by live status.** Every entry gains `active`, `disabled`, `cooling_down`, `exhausted` and `needs_reauth`: counts of the key's in-scope accounts of that provider, read from the health-overlaid status routing uses (a breaker cooldown or a `402` counts the moment it lands, not the stored `active`). They always sum to `accounts`, and every status is present with `0` when none. `accounts` counts in-scope accounts whatever their status, so a reader sizing capacity from it counted spent and logged-out credentials as capacity; it now reads `active`. `id`, `accounts` and `available` are unchanged. Spec: `docs/idea/06-protocol-translation.md#ingress-surface`. Regression: `apps/api/test/unit/dataplane/provider-listing.test.ts`, `apps/api/test/integration/catalog.test.ts`.

## [2.63.1] — 2026-11-17

### Fixed

- **An `exhausted` account's re-test ladder leaves room for task execution as well as its timer.** Rule 7's bounded re-test doubles the wait per re-test up to `EXHAUSTED_RECHECK_MAX_MINUTES` (1440, the 24 h contract bound), but a re-test only fires inside the `cooldown_recheck` task. The scheduler jitters its hourly timer to 72 min at the defaults and re-arms only after a task settles; an account can be re-tested early in one bounded 60 min task and late in its successor. The ladder now caps at `max(firstMs, maxMs - tickMs)`, where `tickMs` includes that 72 min timer plus both bounded runs (192 min), so actual re-tests remain within 24 h: waits 60, 120, 240, 480, 960, 1248, 1248 … min at the defaults. Boot rejects a first wait plus this span above the cap. Spec: `docs/idea/05-routing-and-failover.md`. Regression: `apps/api/test/unit/scheduler/exhausted-retest.test.ts`, `apps/api/test/unit/env.test.ts`.

## [2.63.0] — 2026-11-16

### Fixed

- **An OpenRouter routing variant is served wherever its base model is.** `:floor`, `:nitro`, `:exacto` and `:online` are accepted on every OpenRouter model id and never appear in its `/models` listing, so a `supportedModels` list read from that listing refused them: once `openrouter-dz-coding-30d` was re-listed (2026-11-15 ~05:38Z), its hand-added `deepseek/deepseek-v4.1-flash:floor` was gone and ~2,000 requests over 19 h were refused `no account in pool openrouter-coding serves model "deepseek/deepseek-v4.1-flash:floor"` (`model-unsupported`) while `deepseek/deepseek-v4.1-flash` sat in the list. A driver now declares its `routingVariants` (only `openrouter`, from openrouter.ai/docs/guides/routing/model-variants); a requested name ending in one resolves against its base id and goes upstream unchanged. Catalog variants (`:free`, `:batch`, `:thinking`, `:extended`) are their own listed ids and are never stripped, and an unknown base is still refused. Spec: `docs/idea/05-routing-and-failover.md#routing-variants--served-by-their-base-id-sent-unchanged`. Regression: `apps/api/test/unit/routing/routing-variant.test.ts`.
- **Model discovery says what it removed.** The discover button overwrites `supportedModels` with the upstream listing; an id the operator had declared that the listing lacks used to disappear with only a count in the audit row. The `account.models_discovered` audit detail now carries `removed` (the declared ids the write drops) and a `model discovery removed declared models` warning names them. Regression: `apps/api/test/unit/accounts/discover-models.test.ts`.

## [2.62.0] — 2026-11-15

### Fixed

- **A Claude subscription turn on the `anthropic` wire states its cost.** An Agent-SDK account reached from `anthropic` ingress has no conversion pair, so the relay treated the SDK renderer's own answer as an upstream byte passthrough and stated no `usage.cost` unless the caller sent `x-router-usage: cost`, though its `UsageRecord` was priced (`notional`). A developerz.ai client on that wire, 2026-11-13..15: 0 of 94 cache-writing `claude-sonnet-5-5` rows carried a cost, while the openai-chat wire's Claude rows did. The SDK renderer writes every byte of those responses, so `relaySuccess` now stamps them like any other response the router writes: the body's `usage`, or the stream's `message_delta`, carries `cost`, `cost_source` and `cost_basis`, cache writes priced as the row prices them. A re-framed stream keeps the upstream's own `text/event-stream; charset=utf-8` header instead of dropping the charset. Same-dialect HTTP relays are unchanged: byte-for-byte, cost only on opt-in. Spec: `docs/idea/06-protocol-translation.md#per-call-cost-on-the-wire`. Regression: `apps/api/test/integration/usage-cost-wire.test.ts`.

## [2.61.0] — 2026-11-15

### Fixed

- **Structured output on a Claude subscription's Agent-SDK fallback fails typed instead of answering prose.** The SDK transport has no carrier for `output_config.format` (or the older top-level `output_format`): it read `output_config` for `effort` alone and launched the turn, so a `generateObject` caller got free text as a `200` on every fast-mode fallback (a credential inside the refresh lead, an unresolved alias, an uncalibrated profile). It now refuses before a subprocess slot is taken, classified `claude-sdk:structured-output-unsupported`: retryable, so the chain tries the next account (fast mode and API-key accounts carry the field natively), and request-attributable, so no account is struck or cooled. Two such refusals end as the `400` request wall (`error.router.wall: "request"`), and so does one when no untried account is left in scope (it never succeeds there, so a `503` would send the client back to the same refusal). The SDK's own `outputFormat` is not used: it is a CLI-executed end-turn tool outside the tool allowlist. Absent and `null` pass. Spec: `docs/idea/06-protocol-translation.md#agent-sdk-egress-claude-subscriptions`. Regression: `apps/api/test/unit/claude-sdk/structured-output-refusal.test.ts`, `apps/api/test/unit/dataplane/structured-output-chain.test.ts`.
- **A Mistral reasoning model's answer text is no longer dropped.** Magistral answers with `content` as an array (`{type:"text"}` and `{type:"thinking"}` chunks); every openai-chat reader typed `content` as a string, so the array read as absent and the answer went with the thinking. The shared openai-chat wire schema now folds it once for all four `openai-chat → X` pairs: text chunks become `content`, thinking chunks become the reasoning text unless the upstream also named `reasoning_content` / `reasoning` (which wins, never doubled). Regression: `apps/api/test/unit/translate/array-content.test.ts`.
- **A held forced-tool stream keeps the client's connection alive.** A think-by-default vendor (MiniMax, z.ai, Kimi, `anthropic-compatible`) opens every forced-tool stream with `thinking`, so the stream is held whole for coercion, and the client used to receive zero bytes for the whole reply. Each upstream chunk arriving after 5 s of client silence now writes an SSE comment (`:`), the translated relay's keepalive cadence. Regression: `apps/api/test/unit/dataplane/forced-tool-coercion-stream.test.ts`.
- **The Agent SDK never auto-compacts a resumed session behind the client.** The bundled CLI compacts by default; a resumed transcript could be summarised while the client still held and resent the full history. Every `query()` launch now sets `DISABLE_AUTO_COMPACT=1` (`DISABLE_COMPACT` stays unset, so a client's own `/compact` still runs). Regression: `apps/api/test/integration/claude-sdk-security.test.ts`.
- **A request-attributable refusal before the upstream starts is a verdict, not a preparation fault, and a lone one is a request wall.** The chain dropped any attempt that failed before its upstream started as "could not be prepared", rewinding the request-wall count and answering a generic `503 upstream dispatch could not be prepared` with the reason lost. A request-attributable failure now takes the ordinary failure tail (usage row, router sentence, wall count; the breaker already exempts it), and, for a refusal no clock clears on the pool (`permanentForRequest`, set only by `claude-sdk:structured-output-unsupported`), the planner stops with reason `request-wall` when every attempt was refused that way and no untried candidate is left, so a one-account pool answers the same typed `400` as a two-account one. `claude-sdk:extra-usage-gated` clears with time and keeps its held `429` on a one-account pool. Spec: `docs/idea/05-routing-and-failover.md`. Regression: `apps/api/test/unit/dataplane/structured-output-chain.test.ts`.

### Documentation

- `docs/idea/05-routing-and-failover.md` gains a known-limits table with a trip condition per row: no idempotency key on non-streamed retries, in-memory breaker clocks, sealed Codex reasoning per account, router-minted thinking signatures, the fast-mode `system[0]` rewrite, and the stream wall hold and idle clocks.

## [2.60.1] — 2026-11-15

### Changed

- **A re-cut of 2.60.0, with no code change.** The `v2.60.0` tag was pushed on the release PR's head commit, not its squash commit on `main`, so the release gate refused it before a layer was built. Nothing was published under 2.60.0, and tags cannot be deleted here, so this patch carries the same tree as 2.60.0's `main` commit.

## [2.60.0] — 2026-11-15

### Added

- **OpenRouter accounts carry standing `provider` routing preferences.** `providerPreferences` on an account (admin API create/PATCH, and a JSON box on the console's account edit form) is OpenRouter's request `provider` object: `sort`, `quantizations`, `allow_fallbacks`, `order`, `only`, `ignore`, `require_parameters`. It is the only way to ask for fp8/bf16, since a slug suffix like `:floor` states a sort only. It is validated strictly at the write (an unknown field or value, or `{}`, is a `400`; `null` clears), and a provider whose surface reads no such field is refused with `provider_preferences_unsupported`. On egress it is merged into the body, passthrough and translated alike, and a client's own `provider` fields win field by field. A body with no `"provider"` bytes is spliced, not parsed. Accounts without preferences, and every non-OpenRouter account, are sent byte-identical bodies. Migration 0046 adds the nullable `accounts.provider_preferences` column. Spec: `docs/idea/03-providers.md#openrouter--provider-preferences-key-caps-and-per-model-throttles`. Regression: `apps/api/test/integration/openrouter-provider-preferences.test.ts`, `apps/api/test/unit/dataplane/provider-preferences.test.ts`, `apps/api/test/unit/accounts/provider-preferences.test.ts`, `apps/web/test/unit/ProviderPreferencesField.test.tsx`.

### Security

- **`@hono/node-server` resolves to 2.1.8, clearing the two advisories that turned `bin/advisory` and `main`'s CI red.** It arrives through `@modelcontextprotocol/sdk`, whose own range (`^1.19.9 || ^2.0.5`) already allows the fixed releases, so this is a lockfile refresh of that one entry, not an override: GHSA-jpvv-r467-5p4w (a backslash in the request path parsed as a separator, bypassing path-based access control at a reverse proxy) and GHSA-qv5m-9pm6-hqp3 (an unhandled `ECONNRESET` during an asynchronous WebSocket upgrade crashes the process), both fixed in 2.1.6. `bin/advisory` now assesses the resolved set clean (445 packages).

### Fixed

- **An OpenRouter key that hits a resetting spend cap comes back at the reset.** A key past its own `limit` answers `402` / `403 Key limit exceeded`, read as `credits-exhausted`, so the account parked `exhausted` whatever the cap's `limit_reset` was (prod: `openrouter-glm53-fallback`, `exhausted` since 2026-10-08). `openrouter` now reads `GET /api/v1/key` through `plan_quota_read` into a `spend_limit` window. Its reset is the next documented boundary: daily 00:00 UTC, weekly Monday 00:00 UTC, monthly the 1st 00:00 UTC. With that window fresh and spent, the same refusal cools the account until the refusal's own stated reset, or else the boundary, and the breaker's ordinary half-open probe restores it. A cap with headroom left, `limit_reset: null`, or a stale reading stays `exhausted`, as before. Regression: `apps/api/test/unit/dataplane/health-key-limit-reset.test.ts`, `apps/api/test/unit/models/openrouter-key-recovery.test.ts`, `apps/api/test/unit/providers/openrouter-key-limit.test.ts`.
- **A throttle on one OpenRouter model no longer cools the whole account.** Prod 2026-11-14: one `google/gemma-4-31b-it:free` `429` cooled `openrouter-dz-coding-30d`, and its next request, for paid `deepseek/deepseek-v4.1-flash:floor`, was refused `1 of 1 account in pool openrouter-coding is rate limited or out of quota`. Two kinds of `429` now hold only that (account, model) pair, in the per-account `refusedModels` map the delisted-model rule already used: OpenRouter's relayed upstream-provider throttle (`Provider returned error`, signal `openrouter:upstream-throttle`) and any `429` for a `:free` variant. The hold lasts until the refusal's own reset, or the breaker's backoff stepped per repeat, and is answered `429` + `Retry-After` for that model. The account keeps serving every other model, and a key-level `429` on a paid model still cools the account. Spec: `docs/idea/05-routing-and-failover.md`. Regression: `apps/api/test/integration/openrouter-model-throttle.test.ts`.
- **An Anthropic cache write is visible on the openai-chat wire.** Translating Anthropic usage toward `openai-chat` folded `cache_creation_input_tokens` into `prompt_tokens` and stated it nowhere else, so a client could not see the cache-write premium. Over 7 days to 2026-11-14, only 297 of 3,988 Claude calls a developerz.ai client made through this wire recorded a cache write. The translated usage now also carries `prompt_tokens_details.cache_write_tokens` (OpenRouter's spelling, already read back by `usageToAnthropic`) whenever Anthropic reported a write. The value stays folded into `prompt_tokens`, so `prompt_tokens`, `total_tokens` and `cached_tokens` are unchanged; an unreported write leaves the field off the wire. Covers the streaming and non-streaming paths, which share `usageToOpenAiChat`. Spec: `docs/idea/06-protocol-translation.md#usage-and-token-fields`. Regression: `apps/api/test/unit/translate/usage.test.ts`.

### Removed

- **The internal sweep/audit plans and their evidence left the public tree** (developerz-ai/multi-ai-router#390). `docs/plans/2026/` held three internal working plans — the 2026-10-02 deep bug sweep, the 2026-10-02 full router audit and the 2026-11-10 end-to-end deep sweep — plus the audit's `evidence/` directory, which included raw production database and log captures, internal organisation and private-repo names, and customer deployment detail. All 83 files are deleted; `docs/plans/README.md` remains and records the removal. The `.gitignore` carve-outs that pinned two never-committed evidence artifacts are gone (the broad `*.sql`/`*.log` rules already cover those paths), the guard tests now assert exactly that, and `docs/idea/08-observability.md` no longer links to the deleted evidence. Git history is untouched — this purge covers HEAD only.

### Fixed

- **The no-IdP install instructions were deadlocked.** `README.md` and `docs/idea/09-deployment.md` told the operator to set the first local admin password with `docker compose exec router bun run dist/api/admin.js set-password` after `docker compose up -d` — but boot refuses to start when no sign-in method is configured, so under `restart: unless-stopped` the router container crash-loops and `exec` never has a running container to attach to. Both now document the working path: `docker compose run --rm --no-deps --entrypoint bun router run dist/api/admin.js set-password` (the entrypoint override keeps the image entrypoint, `tini -- bun run dist/api/index.js`, from booting the server instead of the admin verb) followed by `docker compose restart router`, because the sign-in method list is evaluated at boot and the refusing boot is the only evaluation. Documentation only: no compose, schema or runtime change, no version bump.

## [2.59.0] — 2026-11-11

### Added

- **An answer says which account needs reconnecting, so a client agent can tell its human.** An account in `needs_reauth` (a lost subscription login or OAuth grant) used to show up only as `kimi needs re-auth` inside a pool sentence, with nothing saying what to do or where. A router-authored error now ends with `. Reconnect needed: account <label> (<provider>) lost its login — a router admin must reconnect it at <PUBLIC_URL>/accounts`, which Claude Code prints after `API Error:`. That covers the pool verdict that names such a member (`503`, or the `429`/`402` it rides on) and any `clock`/`capacity`/`human` failure while selection skipped one. `error.router.reconnect` carries the same accounts as `{account, label, provider, url}` (`[]` when none). Every data-plane answer, a success included, carries `x-router-reconnect-needed: <labels>` when the key's scope held such an account, and the upstream body is left untouched. Labels are the ones pool sentences already print to the same key holder, and only accounts in that key's scope are named. The thrown messages are not edited and the suffix is added at render, so the frozen sentences developerz.ai reads still open the rendered text verbatim. Spec: `docs/idea/06-protocol-translation.md#reconnect-needed`. Regression: `apps/api/test/integration/reconnect-needed.test.ts`, `apps/api/test/unit/errors/reconnect.test.ts`.

## [2.58.0] — 2026-11-11

### Fixed

- **A wall read out of an upstream `2xx` is countable in prod.** The peek (2.49.0, streaming since 2.53.0) renders the wall at the status the client is owed, and the usage row copied that status, so a MiniMax `base_resp`, an `event: error` or a Codex `response.failed` under a `200` was stored as `http_status 429` with a NULL `error_class`. That is indistinguishable from an upstream that answered `429` itself, and it contradicts `docs/idea/08`, which defines `httpStatus` as the upstream's status, never the client's. As a result the wall-in-2xx rate (developerz.ai plan 101 slice 07, step 4) could not be measured: over 7 days to 2026-11-11, 133,381 upstream `2xx` attempts showed no wall at all. Such a row now records the upstream's `2xx` with `error_class` `success_wall`, and `router_upstream_errors_total{error_class="success_wall"}` counts them. The client-facing answer is unchanged. Regression: `apps/api/test/unit/dataplane/success-wall-record.test.ts`.

- **A dead apt mirror no longer times out the CI jobs that install packages.** The runner image's apt lists the Azure mirror first, and when it fails DNS apt retries it with a timeout for every index and package, which outlasts the job timeout. `bin/ci-apt-mirror` now probes each listed mirror once and, if any does not resolve, rewrites `/etc/apt/apt-mirrors.txt` to `archive.ubuntu.com` alone; resolving mirrors and an absent file are left untouched. The `test`, `ui-geometry` and `build` jobs run it before `apt-get`, which retries three times, and the installs fail the step if a package is unreachable.

## [2.57.1] — 2026-11-11

### Fixed

- **A streamed completion whose upstream stated no usage was booked as free.** On developerz-ai prod, 1,644 `openai-chat → openai-oauth` successes over three days carried zero tokens and `cost_estimate 0.000000 notional`, so cost and quota quietly under-counted. Each affected Codex session flipped from normal usage to zero and stayed there. The usage record never asked whether the response observer had read a usage sample. Only the client-facing cost line did. The observer now reports `usageStated`, and a pure `usageUnread()` (`services/usage/usage-unread.ts`) names the reason: `usage_unreported`, `usage_invalid` or `usage_unobservable`. Such a row keeps outcome `success`, because the client was served. It records `cost_estimate` NULL with `cost_basis` `unknown` and the reason in `error_class`, which is "absent, never zero", as `docs/idea/06` and `08` already specify. A warn line, `upstream usage unread`, logs the stream's terminal state and its event names by count, so the next occurrence shows what the upstream actually sent. Responses that state usage are unchanged (#389).

### Notes

- Sweep 101 close-out numbers were recorded in the plan's `status.yml`, removed from the public tree in #390. Translate-egress overhead stays linear in transcript size because every turn parses, validates, converts and serialises the whole transcript, about 5 ms per MB measured. The per-session prefix cache that would fix it needs a spec decision and is tracked in #388.

## [2.57.0] — 2026-11-11

Sweep 101 wave 3 (#373): the findings 2.56.0 deferred.

### Changed

- **Key names are unique in the database** (migration `0045`, `api_keys_name_key`). A boot with existing duplicates fails with `MigrationPreconditionError` naming each one; key create/rename clashes are decided by the index (`409`, unchanged wording) (08.10).
- **Every data-plane request is counted in `router_requests_total`**, including ones refused before dispatch (unknown key → `key_revoked`, `key_id="none"`; key store down → its typed `503`) (12.3 follow-up).
- **The request log line is written when the response settles**, not at its headers; `durationMs` is the whole response and streamed lines carry `timeToHeadersMs` (01.12).
- Console dates use one short date-time format everywhere (09.11).

### Fixed

- **Codex streams the upstream ends at its ~15-minute cap are labelled `codex:stream-cap`** (with the Responses event types that arrived) instead of a bare `upstream_error`; no router-side cut (12.8). Threshold `UPSTREAM_STREAM_CAP_MIN_SECONDS` (default 840).
- Anthropic 1-hour cache writes are priced at their own rate when the response states the split (07.8).

### Performance

- The usage summary reads totals and all six breakdowns in one `GROUPING SETS` statement (07.7 / 10.11): −42 % shared buffers on the 30-day bench fixture.
- Fast transport builds the request body in one serialisation pass and parses each SDK chunk once (05.6, 05.10): ~⅓ less work at 850 KB and 3 MB.
- Recovery coordinator batches its account reads (03.11); warm stores share one jittered refresh timer (04.5); the console re-renders only the countdown on each clock tick (09.8).

### Internal

- File-size gate (`file-size.test.ts`, ≤300 lines, shrinking allowlist) (11.12); `credential-freshness.ts`, `recovery/coordinator.ts`, `main.ts`, `core/errors.ts`, `api-key-repository.ts` split. Fast-transport bench leg `apps/api/bench/claude-fast.ts`. Docs say PostgreSQL 18, the only major CI tests (11.14).

## [2.56.0] — 2026-11-11

Sweep 101 (#373): 197 findings from code, both production deployments, consumers and CI. The ledger lived at `docs/plans/2026/11/10/101-end-to-end-deep-sweep/`, removed from the public tree in #390 (git history untouched).

### Changed (client-visible)

- **A model no account in scope serves is `404 model_not_found`**, not `503 no_healthy_account` (10.21).
- **A request refused by two or more accounts for a request-attributable reason** (a Claude subscription's "Extra Usage" gate) ends as `400` wall `request`, never `429`; the refusal no longer cools or strikes the account (05.14).
- **An undecodable upstream tool call is a typed `502 translation_protocol_error`** on non-streamed cross-dialect answers, never a tool call with `input: {}`; streamed answers end with the typed error event (06.4).
- **`503 no_healthy_account` carries `Retry-After`** when every attempt failed on capacity (13.8).
- **Key verification survives a Postgres outage**: a warm key is served from memory; a cold one gets `503 key_verification_unavailable` + `Retry-After`, never a generic `500` (01.1, 01.8, 12.3).
- OpenAI-hosted built-in tools (`web_search`, `file_search`, `code_interpreter`, …) on `/v1/responses` translated to another dialect are dropped and reported instead of rejected (06.9).

### Fixed

- **Kimi's weekly-window 429 no longer parks the account `exhausted` / answers 402** (10.1); wording rules read only a cleaned prefix of the upstream message on named statuses, so echoed client text cannot mark a healthy account out of credits (04.1). 408/425 fail over as server errors, 529 as overloaded (04.8). Provider-reported resets are capped by `ROUTING_MAX_REPORTED_RESET_SECONDS` (04.2).
- **Structured output on Claude subscriptions no longer hangs ~180 s then 400s** (10.4, regression from 2.55.0): schemas are reduced to the subset Anthropic accepts, complexity-gated, header-timed, and re-sent once on the adapted tool on a schema rejection.
- **Silent upstream event streams are no longer cut after 60 s** with zero bytes (12.1): the idle clock now resumes at the first body byte.
- **Shutdown withdraws readiness before closing admission** (12.2); stray promise rejections no longer kill the process (01.5).
- **Re-check / Re-check all no longer gate accounts that are serving** (03.1); recovery waiters past their budget ride the in-flight probe (12.5); a successful re-check probe no longer reopens a seat whose provider-reported window is still spent (10.8).
- **`count_tokens` releases its active-request lease** (02.3).
- **Usage batches survive a database outage** (bounded by `USAGE_RETRY_BUFFER_MAX`, oldest dropped and counted) and a poison batch costs only its bad rows (07.4).
- **The first request in a Claude token-refresh window no longer waits 20 s on its own claim** (05.1 / 10.10); a busy-session retry keeps its own claims (05.5).
- Scheduler runs have a deadline (`SCHEDULER_TASK_MAX_RUN_MINUTES`) and a throwing tick never disarms a timer (07.5, 07.10); the exhausted re-test ladder is persisted (07.6) and a thrown re-test does not advance it (03.7).
- Admin sessions can be revoked (`bin/admin revoke-sessions`; password/allowlist changes revoke) (01.2); OIDC callback throttled; client IP from the right of `X-Forwarded-For`.
- `/assets/*` misses and dot-paths are `404`, not the SPA shell; expired keys can be renamed.
- Operator console: polls reconcile rows by id instead of rebuilding the screen (09.1), error boundary + stale-chunk reload (09.2), and the carry-over fixes in slice 09.

### Performance

- Router overhead on prod-shaped bodies (bench, p99): 350 KB stream 20 → 2.6 ms, 1 MB passthrough 75 → 8 ms, 350 KB translate 39 → ~8–17 ms (noisy box). Body scanner, response observer (~10× cheaper), SSE parser (quadratic → linear: 4 MiB 7.4 s → 11 ms), request parse dispatches on `type` and parses once per request (02.1, 07.1, 06.1, 06.2). Recovery wait is no longer counted as overhead (12.4).
- Fast transport reads the account credential from an in-process cache keyed on the credential file's identity instead of spawning two processes per request (05.2).
- Hourly usage backfill starts at its banked watermark instead of a full anti-join (08.2 / 10.5 — 28 % of prod DB time); the recovery coordinator no longer polls Postgres every 250 ms (03.11 / 10.9 — 64 % of prod statements); `accounts.last_used_at` stamps are throttled and its unread index dropped (08.6).
- Usage summary labelling O(rows × points) → linear (07.2); identical concurrent summaries coalesce (`USAGE_SUMMARY_CACHE_SECONDS`).

### Database

- Migration `0044`: request-id lookups use the uuid index, new `usage_records (account_id, created_at)` covering index, six unread indexes dropped, `account_exhausted_watches` table, `NOT VALID` CHECKs on closed text sets; pools set `statement_timeout` / `lock_timeout` / `idle_in_transaction_session_timeout` (`DB_*_TIMEOUT_MS`), and migrations wait on the migration lock with a bound.

### Security

- Claude subprocess env is an explicit allowlist (05.3); a build gate enumerates every Agent SDK `query()` site (05.9). OpenRouter key-management URLs are redacted (10.3).

### CI / release

- Tests, bench and tooling are type-checked (11.1). `release.yml` refuses to build unless the tag is on `main` and main's CI passed on that commit (11.2); the image carries signed build provenance; `latest` only moves to the highest stable version. New CI `image` job.

### Configuration

New optional env keys (defaults keep prior behaviour where one existed) are listed in `.env.example` and `docs/idea/09-deployment.md`.

## [2.55.0] — 2026-11-09

### Fixed

- **Claude subscriptions on the fast transport now serve a forced tool choice** (#370). On 2026-11-08 and 2026-11-09 prod saw Anthropic answer `400` to `tool_choice {type:"tool"}` for `claude-opus-5-5` and `claude-sonnet-5-5` on `anthropic-oauth` fast mode, with or without `thinking`. That broke `/v1/chat/completions` `response_format` too, which travels as the forced `router_structured_output` tool. The same replay showed `tool_choice {type:"auto"}` and native `output_config.format` served on opus-5-5, sonnet-5 and sonnet-5-5. Fast mode now adapts a forced choice before sending (`claude-fast/tool-choice.ts`):
  - **Forced tool.** `{type:"tool", name}` keeps only that tool, and `{type:"any"}` keeps the declared tools. Both are sent as `{type:"auto"}`, with `disable_parallel_tool_use` kept and the `thinking: disabled` that only permitted the force removed. An undeclared name or a tool-less `any` is still sent as-is and refused.
  - **Unmet force.** A non-streaming answer that never makes the call fails as `claude-sdk:forced-tool-unmet`: a retryable `502`, with the same sentence and rule as the Agent-SDK transport. Streaming turns are not checked, matching the SDK path.
  - **`response_format`.** When every object node of its schema states `additionalProperties: false`, it now travels as `output_config.format` json_schema, merged into any existing `output_config`, with no tools. Otherwise it stays the `router_structured_output` tool adapted as above. That covers `json_object` (a bare `{type:"object"}`) and any json_schema left open, because Anthropic refuses those natively: `output_config.format.schema: For 'object' type, 'additionalProperties' must be explicitly set to false` (claude-opus-5-5, local 2.55.0 against a real subscription, 2026-11-09). The tool's input returns as `message.content`, and the non-stream forced-tool-unmet check still applies. The JSON comes back as `message.content` with `finish_reason: "stop"`, streaming or not. This happens in the fast transport, not the translator: translation runs before the invoker picks direct HTTP or its SDK fallback, and the SDK path still needs the forced tool.

  Vendor forced-tool handling (MiniMax, z.ai, Kimi, `anthropic-compatible`) and the Agent-SDK transport are unchanged. `docs/idea/claude-fast-mode.md` records the replay and no longer says fast mode preserves the caller's choice.
- **Fast-path refusals are typed and leave a trail.** A fast-transport `invalid-request` now reaches the client as the router's `InvalidRequestError`, carrying `error.router` (`wall: "request"`, `scope: "account"`, `signal` such as `claude-sdk:api-status-400`) in every dialect. developerz.ai can classify it on `error.router.wall`. For every fast non-2xx, Anthropic's own text reaches the `upstream attempt failed` warn line as `upstreamMessage`, with the selected account's token and pattern-shaped credentials redacted. Clients still receive only the router's sentence.

## [2.54.2] — 2026-11-08

### Added

- **Interactive Claude request capture through a real PTY.** `bin/claude-trace pty --model <model>` starts native Claude without `-p` or the Agent SDK, keeps its system prompt and optionally reads one prompt with `--prompt-stdin`. A run-local Stop hook ends the turn with bounded process cleanup. Inherited entrypoint overrides are removed and captured Messages requests must report `cc_entrypoint=cli`; missing traffic or SDK attribution fails the run. HTTP capture remains redacted by default, with exact bodies and terminal output available only through `--private-wire`. Offline PTY fixtures cover terminal descriptors, hook completion, isolation and timeout cleanup. No production inference behavior changes.

## [2.54.1] — 2026-11-07

### Fixed

- **OpenCode prefill capacity refusals no longer cool a healthy account.** Production returned `429 Upstream request failed: [prefill_cap_refused] the cell is at capacity; retry shortly (after 30 s)` on the Go lane at 14:56, 15:06 and 15:07 UTC. The unrecognized tag fell through to the HTTP 429 default, cooling the seat and causing later requests to fail without reaching upstream. Both OpenCode lanes now share the overload matcher: this body uses the existing bounded overload retry path, never strikes the breaker or folds a limited reading, and yields `503 upstream_overloaded` if the retries are spent. `Go usage limit exceeded` and `FreeUsageLimitError` remain real rate limits. Regression coverage includes retry/recovery, a limited sibling, the next request after overload, and Test now's quota reading.

## [2.54.0] — 2026-11-07

### Added

- **OpenCode Console device login** (`opencode-oauth`), alongside existing Go API-key accounts. Enter the short code on OpenCode’s site; the router stores and refreshes the workspace-scoped OAuth token, sends `x-opencode-org-id` and a stable conversation id, and uses the current `/inference/openai/v1` endpoint. Catalog sizes and thinking modes share Go’s reader. Migration 0043 adds the provider id. Free limits retain their upstream `Retry-After`; a Console login does not unlock extra free quota.
- **Opt-in OpenCode MITM diagnostics**, `bin/opencode-trace`: isolated config and standalone client, pinned loopback mitmproxy, process-local CA trust, streaming capture, redacted auth/identifiers and optional private inference bodies. Device initiation and pending polls, anonymous Big Pickle/DeepSeek and saved-login Big Pickle were captured on CLI 2.2.5. All free inference attempts returned the upstream free quota limit; no successful free inference is claimed.

### Changed

- **Claude fast mode is on by default.** `CLAUDE_FAST_MODE` now defaults to `true`; set it to
  `false` to force every Claude subscription request through the Agent SDK. The SDK still owns
  login and refresh, and fast inference falls back to the SDK *before* the upstream call for cold
  credentials, unresolved aliases, uncalibrated profiles and native requests whose `cc_version`
  is not the calibrated one, so a deployment without the verified profile keeps the SDK path.
  `.env.example`, the deployment table and the fast-mode/security docs state the new default.
- **Claude calibration moves to CLI `2.1.319` / SDK `0.3.319` / Bun `1.4.4`.** The SDK pin stays
  exact (no range) and its Linux x64 CLI checksum is
  `dabafec82ca1319fa43d8be36a10fc61b1d11821cb98ad5df04ad95e199b8eed`
  (`@anthropic-ai/claude-agent-sdk@0.3.319`, manifest CLI `2.1.319`). The per-version xxHash64
  seed and the three-hex version suffix are unchanged: **15/15** private `2.1.319` captures
  (print, sdk, conversation, subagent, autocompact) reproduced their `cch` and suffix. The
  `2.1.301` seed remains in the table for verifying older artifacts.
- **New native wire fields are mirrored.** `2.1.319` adds the `tool-provenance-2026-10-26` beta and
  the `x-claude-code-sandy-plover` header — a JSON array of tools already used in the history,
  client tools first, capped at 64 entries/7168 bytes with the
  `unreadable-tools-used-before-summary` sentinel. Fast mode derives it from `tool_use` blocks and
  reports the native `X-Stainless-Runtime-Version` (`v26.12.1`). The collector now records that
  bounded tool-name header instead of redacting it.

## [2.53.0] — 2026-11-07

### Fixed

- **A wall in a streaming client's `2xx` fails over to a healthy sibling in the same call.** 2.49.0 read the front of a `2xx` only for a client that was not streaming; a streaming client was committed at the upstream's headers, so an `event: error` (rate limit, overload), a Codex `response.failed` or a MiniMax `base_resp` reached it under a `200` while a sibling went unasked. Its status line is now held until the first event that decides, at most `UPSTREAM_STREAM_WALL_HOLD_MS` (new, default 5000): a wall fails over, and with nobody left the client hears `429` / `402` / `503` with `error.router`, never a `200`. The first content event ends the hold at once, so time to first token is unchanged; an upstream still silent at expiry is committed with the read in flight carried, nothing lost. Anthropic's `ping` is now read past as a preamble. Regression: `apps/api/test/unit/dataplane/stream-wall.test.ts`, `apps/api/test/unit/dataplane/success-wall.test.ts` (the two cases that pinned commit-at-headers now assert the failover).
- **A stream the upstream breaks after its first byte ends with a router error event, not a cut connection.** An upstream reset, its idle deadline or the router shutting down used to error the client's stream mid-body. It now ends with one event in the ingress dialect carrying `router` (`wall: capacity`, `signal: upstream_error | upstream_timeout | router_shutdown`, the serving account, `attempts`, `request_id`) and closes cleanly (`services/dataplane/relay-stream-end.ts`). Not retried: bytes were already sent. Regression: `apps/api/test/unit/dataplane/stream-wall.test.ts`.

### Added

- **Every router-authored error carries `error.router`, admin plane included.** Admin service refusals (`400`/`404`/`409`), the sign-in routes (`400`, `401`, `404`, and the lockout `429` as `wall: clock` with `retry_after_s`) and the `/metrics` `401` now carry it; sentences unchanged. `refusalBody` in `errors/render.ts` is the one seam. Sentences frozen in `apps/api/test/unit/errors/frozen-sentences.test.ts` (admin and stream-end cases added); wire checks in `apps/api/test/integration/admin-local-auth.test.ts` and `composition.test.ts`.
- Tests: the integration harness now passes the production stream clocks with a 20 ms wall hold (`HARNESS_STREAM_DEADLINES`), so a stream a test has not released yet commits as in prod. Tests that pinned a cut connection after bytes, a `ping` committing, or a streaming client committed at headers now assert the new rule (`transport-boundaries`, `dataplane`, `idle-clock`, `upstream-stream-deadlines`, `overhead`, `hung-relay-cancellation`).
- Docs: 05 (*A wall inside a 2xx*), 06 (*The router error object*: coverage, the stream-end event per dialect), 09 and `.env.example` (`UPSTREAM_STREAM_WALL_HOLD_MS`).

## [2.52.2] — 2026-11-07

### Fixed

- **Overload waits and stale-session replays have separate budgets.** Both counted `FailoverProgress.inPlaceRetries`: a request that replayed a stale session once entered the overload wait with `ROUTING_OVERLOAD_RETRIES` already part-spent (all of it at `1`) and answered `503` without waiting out the busy seat; an overload wait likewise spent the one replay a later stale session was owed, and doubled the backoff from the wrong count. Overload waits now count `overloadRetries`. Regression: `apps/api/test/unit/routing/overload.test.ts`.
- Test: the Test-now overloaded case asserts exactly one folded reading, carried `limited: false` (it passed before on a service that folded nothing). `apps/api/test/unit/accounts/test-now.test.ts`.

## [2.52.1] — 2026-11-07

### Fixed

- **A probe that draws Go's overloaded `429` no longer cools the seat.** 2.52.0 skipped the reading only in the chain; the stock header parser reads any `429` as `limited: true`, and Test now, the idle probe and the router's recovery probe fold an attempt's reading as-is, so a probe landing in Go's busy spell cooled a seat that was out of nothing. An `overloaded` attempt now carries its reading `limited: false` (its stated wait still reaches the `Retry-After`). Regression: `apps/api/test/unit/accounts/test-now.test.ts`.
- **The busy seat is waited out whatever the last seat said.** The overload wait ran only when the *last* account asked answered `overloaded`: seat A overloaded then seat B at its own Go limit stopped the chain and answered `429 quota_exhausted` while A, never cooled, would have served after the wait. The planner now remembers the account that last answered `overloaded` (`FailoverProgress.overloadedAccountId`) and retries that one. Regression: `apps/api/test/integration/opencode-go-overloaded.test.ts`, `apps/api/test/unit/routing/overload.test.ts`.

## [2.52.0] — 2026-11-07

### Fixed

- **A provider's busy backend is `overloaded`, never a rate limit: retried, never cooled, `503` at worst.** OpenCode Go answers `429 … [overloaded] the server is overloaded; retry shortly` when its shared backend is busy; read as `rate-limited` it cooled both Go seats, spent their recovery permits and the router answered 199 requests `429 quota_exhausted` (prod 2026-11-07 00:22..01:56Z) with neither seat out of anything. New failure kind `overloaded` (Go `[overloaded]`, Anthropic `overloaded_error`, Kimi `engine_overloaded_error`): the breaker never strikes, no limiter reading is folded in, a recovery probe settles `uncertain`. The chain walks the other accounts, then asks the last again after `ROUTING_OVERLOAD_RETRY_BASE_MS` (1000) doubling, `ROUTING_OVERLOAD_RETRIES` (2) times; still busy, the client hears `503 upstream_overloaded` + `Retry-After`. `Go usage limit exceeded` stays a rate limit. Regression: `apps/api/test/integration/opencode-go-overloaded.test.ts`, `apps/api/test/unit/routing/overload.test.ts`.
- **OpenCode Go's catalog carries sizes and thinking modes.** Both prod seats serve on the anthropic surface, whose `/v1/models` names ids only, so `model_catalog` held 60 Go rows with no context window and 0 of 148 rows had `reasoning`: `/v1/catalog` stated neither. The Go listing is now read off `/openai/v1/models` whatever surface the seat serves (`ProviderModelListing.dialect`). Regression: `apps/api/test/unit/models/listing.test.ts` (the live listing shape).
- **A thinking-required model keeps the client's effort.** For MiniMax-M3.1-Flash a `thinking: disabled` (a forced tool, a structured output, `reasoning_effort: none`, or the client's own) was removed, so MiniMax ran at its default `max`. It now becomes `adaptive` at the client's `output_config.effort` when that is one the vendor names, else `low`. OpenCode Go's `minimax-m3.1-flash` is listed as thinking-required too (Go relays MiniMax's `2013`). Regression: `apps/api/test/unit/dataplane/forced-tool-thinking.test.ts`, `apps/api/test/integration/forced-tool-thinking.test.ts`.

### Added

- README: operator section on pooling several subscription seats (one key per real member). Docs: `overloaded` (05), catalog `reasoning` and the listing surface (06, 03), the thinking-required rule (06), the two new env vars (09, `.env.example`).
- Investigated (no change needed): `x-opencode-session` is a pure function of router key and session key, so a large or concurrent prompt in one conversation always goes up under one id; a new client `x-session-id` is a new conversation by design. Regression: `apps/api/test/integration/opencode-go-session.test.ts`.

## [2.51.0] — 2026-11-06

### Added

- **MiniMax, z.ai and Kimi plans show their quota windows.** `plan_quota_read` now reads three more usage endpoints, one sibling file per driver: MiniMax `GET /v1/token_plan/remains` (`general` bucket: interval → `five_hour`, weekly → `seven_day`; status `2` reads spent), z.ai `GET /api/monitor/usage/quota/limit` (`TOKENS_LIMIT` 5 h / 1 week; the MCP `TIME_LIMIT` is not read), Kimi `GET /coding/v1/usages` (`limit_5h`, `limit_7d`). Every window is advisory with the provider's own reset. Shapes are the live replies the production router got on 2026-11-06; z.ai's weekly `nextResetTime` matched its `1310` stamp read as UTC+8 to the second. Regression: `apps/api/test/unit/providers/plan-quota-readers.test.ts`. Documentation: `docs/idea/03-providers.md` § MiniMax, z.ai and Kimi plans.
- **`GET /v1/catalog` pricing states a long-context tier.** A tiered model's `pricing` (and each offer's) carries `long_context: { from_prompt_tokens, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok }`; absent means one price. Additive. Documentation: `docs/idea/06-protocol-translation.md`.

### Fixed

- **A limit refusal that names no reset cools until the plan says it lifts, not for five minutes.** MiniMax's `429 … Token Plan usage limit reached … (2056)` carries no reset and Kimi's limit `403` only an estimated re-test, so a spent weekly window was walked into every five minutes for days (prod, 2026-11-06: 92 consecutive failures on `minimax`, `resetSource: estimated`). A `rate-limited` failure without a stated reset now borrows the latest future `provider-reported` reset among the account's spent quota windows, labeled `provider-reported`. A reading alone still cools nothing, a stated reset is never replaced, and only a reading younger than two `PLAN_QUOTA_READ_INTERVAL_MINUTES` lends. The `2056` body classifies as `minimax:token-plan-limit`. Regression: `apps/api/test/unit/routing/plan-reset.test.ts`, `apps/api/test/unit/dataplane/health-plan-reset.test.ts`. Documentation: `docs/idea/05-routing-and-failover.md` backoff table.

## [2.50.0] — 2026-11-06

### Added

- **`error.router`: a machine-readable verdict on every error the router renders, in every dialect.** Inside the `error` member, beside the unchanged sentence: `wall` (`clock` / `capacity` / `human` / `scope` / `request` / `internal`, fixed per error code so it cannot disagree with the status: `429` clock, `402` human, `403` scope; a `503` `no_healthy_account` is `capacity` unless its throw site names `human` — only disabled / re-auth / credential-rejected members, a missing base URL or config directory, a provider with no driver — or `scope` — no account serves the model, or none performs the operation; the type admits no other), `scope` (`pool` / `account` / `session` / `key` / `request` / `router`), `retryable`, `reset_at`, `reset_source`, `retry_after_s` (equal to `Retry-After`), `accounts` (`{account, state, reset_at}`, every pool member by filter reason or each attempted account by outcome), `pools`, `signal` (the classifier token or filter reason that decided it), `attempts`, `request_id`. Accounts are opaque: `acct_` + 16 hex of SHA-256 of the router id — but the frozen session-bound sentence (`session is bound to account <id>, …`) still prints the raw router id, so opacity holds only once developerz.ai stops reading sentences. `signal` and `pools` pass the same credential scrub as the message. Additive; the old sentences are frozen by `apps/api/test/unit/errors/frozen-sentences.test.ts` until developerz.ai reads the object alone. Not on an upstream's own relayed error or an in-stream error event. Regression: `apps/api/test/integration/router-contract.test.ts`, `packages/core/test/unit/wall.test.ts`. Documentation: `docs/idea/06-protocol-translation.md` § The router error object.
- **`x-router-*` headers on every data-plane answer.** `x-router-request-id` on every answer; `x-router-attempts` on every `/v1` inference answer and every error the transport renders (`0` when the request was refused before the dispatcher; one count for success and failure, a stale-session replay included); `x-router-served-model` (post-alias), `x-router-provider` and `x-router-account` (opaque) whenever an account answered, including its own relayed error. A stream carries them before its first byte. Documentation: § Router response headers.
- **`x-router-usage: cost` opts a same-dialect answer into `usage.cost` (#335).** 2.48.0 stated the cost on translated answers only. With the header, a passthrough is re-framed through the translated relay with an identity pair: the JSON body or the final usage frame gains `cost`, `cost_source`, `cost_basis`; content and order are unchanged, byte identity is not kept. Without it nothing changes. Any other value is refused `400 invalid_request` before an upstream is asked; the header is never forwarded. A cost the upstream stated itself is kept as sent. Regression: `apps/api/test/integration/usage-cost-wire.test.ts`.

### Fixed

- **The usage observer reads a Codex passthrough as SSE.** The driver declares the surface answers only as a stream, and it sends no `content-type`; observation keyed on the header alone, outside the translated path. Its declaration now decides, on both paths — and the `x-router-usage: cost` relay streams such an answer frame by frame instead of buffering it.
- **The `openai-chat` usage frame is found by parsing.** The final `choices: []` chunk with a `usage` object, whatever its spacing; a provider that puts usage on every content chunk no longer has each one stamped.
- **`x-request-id` reaches data-plane answers.** It was set only on responses the transport built itself; every `/v1` route returns its own `Response`, which bypassed it. Stamped on what leaves now.

## [2.49.0] — 2026-11-06

### Added

- **`exhausted` has a bounded exit (rule 7 amended, developerz.ai#7868).** Through 2.48.0 only an operator's "Re-check now" ever looked at an `exhausted` account again, so a misread wall parked a healthy one for good (MiniMax, 10-28 to 11-03). The `cooldown_recheck` task now presses that same button for an `exhausted` account: first after `EXHAUSTED_RECHECK_FIRST_MINUTES` (default 60), then on a wait doubling per re-test (the first lands 1-2 h after the account went `exhausted`; a refused claim is no re-test), capped at `EXHAUSTED_RECHECK_MAX_MINUTES` (default 1440; below the first wait refused at boot). The recheck clears the stored `exhausted` and demands one recovery probe, whose verdict puts a still-drained balance straight back; audit `source: exhausted_recheck`. Each re-test is an alert line, `exhausted account re-tested` at `warn` (`accountId`, `provider`, `retest`, `nextRetestAt`). `exhausted` still carries no reset and is never routed a request. Regression: `apps/api/test/unit/scheduler/exhausted-retest.test.ts`. Documentation: `docs/idea/05-routing-and-failover.md` § The bounded `exhausted` re-test.
- **`GET /v1/catalog` publishes `offers[]`**: each in-scope provider's own `provider`, `accounts`, `context_length`, `max_output_tokens`, `context_source` and `pricing` for the name. Additive.

### Fixed

- **A wall inside a `2xx` fails over instead of reaching a non-streaming client as a success.** MiniMax answers a drained balance `200` + `base_resp.status_code: 1008`; Anthropic-shaped streams send `200` then `event: error`; Codex sends `response.created` then `response.failed`. Each was relayed as a `200` while a healthy sibling went unasked. For a client that is not streaming (it sees nothing before the end anyway) the attempt now reads the front of a `2xx` body before committing it: an upstream stream to its first non-preamble event (a keepalive comment commits), a JSON body whole, both bounded by `UPSTREAM_ERROR_MAX_BYTES` and the upstream clocks. A streaming client is still committed at the upstream's headers — holding its status line until a first event would trip the server idle timeout on a slow-first-token upstream — so a wall in its stream stays in-stream, as before. A wall is the failure it names: the breaker settles it and the chain walks on; with nobody left the client hears `429` / `402` / `503`, never a `200`. A committed body is replayed byte for byte. Regression: `apps/api/test/unit/dataplane/success-wall.test.ts`.
- **A failed recovery probe no longer cuts the failover walk short.** The chain drops a failed designated probe from its candidate list while its attempt stays counted, and the bound was taken from the shrunken list: `[probe, b, c]` stopped after `b` with `c` healthy. The bound is now the planned candidates. Regression: `apps/api/test/unit/routing/failover.test.ts`.
- **The shared credits rule: codes first, a status guard, a stated reset wins.** A `429` carrying OpenAI's `insufficient_quota` behind a pinned vendor or an escape hatch read as a throttle with no reset and cooled for one second, forever; it is now `exhausted`. "Quota exceeded" on a `429`, quota wording on a `5xx`, and quota wording beside a `retry-after` or depleted limiter no longer park an account `exhausted`; balance wording ("insufficient balance") still does, reset or not. Regression: `apps/api/test/unit/providers/failure-vendors.test.ts`.
- **An epoch-seconds `x-ratelimit-reset` no longer parks an account until 2083.** A bare number from 1e9 to 1e11 is read as an instant in seconds, labeled `estimated` because the unit is inferred, and checked against the response's `Date`: capped a week past it, and not trusted at all without one. Regression: `apps/api/test/unit/providers/rate-limit.test.ts`.
- **A streamed attempt's error body is bounded by the idle clock.** An upstream that sent error headers and went silent held the attempt to the total stream deadline. Regression: `apps/api/test/unit/dataplane/attempt-error-body-idle.test.ts`.
- **`GET /v1/catalog` sizes are safe to size a prompt against.** `context_length` and `max_output_tokens` are the smallest known across the accounts behind a name, not the first account's answer; a prompt sized from a 204,800 listing failed on a 128,000 sibling. Regression: `apps/api/test/unit/dataplane/catalog-listing.test.ts`.

## [2.48.1] — 2026-11-06

### Fixed

- **`GET /v1/catalog` states thinking modes too.** 2.48.0 published `reasoning` only on `/v1/models`, but developerz.ai reads `/v1/catalog`, so it never saw them. The same `{supported, toggle?, effort?}` object now rides each catalog row beside the price, absent when no serving account stated one.

## [2.48.0] — 2026-11-06

### Added

- **Thinking modes come from the upstream catalog.** `opencode-go` reads `capabilities.reasoning` into a new `model_catalog.reasoning` column, and `GET /v1/models` publishes it as `reasoning` on both wire shapes. Information only: a client's requested effort is neither validated nor rewritten. Migration 0042.
- **Plan quota is read off the request path.** New `plan_quota_read` scheduler task (`PLAN_QUOTA_READ_INTERVAL_MINUTES`, default 15, `PLAN_QUOTA_READ_BATCH_SIZE`, default 25) calls a driver-declared usage endpoint and folds the reading in as `advisory` windows, so it ranks accounts and never blocks one. `opencode-go` declares `/zen/go/v1/usage`. A `monthly` window travels as a limiter window, not a named one.
- **A response the router writes states its cost (#335).** `usage.cost`, `cost_source: "estimated"` and `cost_basis: metered|notional`, on translated bodies and final stream frames, from the same calculation as the usage row. A byte relay carries none, because rewriting it would break byte passthrough; absent means unknown, never zero.

### Changed

- **Operator console pass.** The add form no longer carries a typed key or base URL into the next account, or submits hidden fields after a provider switch. `opencode-go` shows its three surfaces and the personal-key note. The status cell names the next action; a lost OAuth login reads "login lost" instead of a green "stored" pill; a refused API key reaches the Overview banner. Disable confirms and names any pool left with nothing to serve it. Row actions report failures, the pools Routable count excludes accounts with a spent window, and Overview tiles stop shimmering on a failed read.

## [2.47.0] — 2026-11-06

### Added

- **`opencode-go` provider: OpenCode Go accounts by API key, poolable one personal key per team member.** Chat Completions, Anthropic Messages and Responses surfaces, chosen per account, so a same-dialect client stays a byte relay. The endpoint answers `400 MissingSessionID` on every surface to a request that does not name its conversation, and the trust-boundary allowlist strips client headers, so the router now names it: `ProviderSurface.sessionHeader` declares the header and `runAttempt` sends a hash of router key and session key, stable across turns and failover and carrying no client value. Model listing and account tests are no conversation and go under a one-off id; without one neither could ever pass. Requests state `user-agent: developerz.ai`. `402 Insufficient account funds`, `429 FreeUsageLimitError` and `400 Model is unavailable` are classified from bodies observed live. The log redactor scrubs `oc_sk_` keys. Context and output sizes are read from the catalog's `limit`, and a list-price table attributes spend. Migration 0041 adds the `provider_id` value.

## [2.46.0] — 2026-11-06

### Added

- **An account on a long cooldown is rechecked hourly instead of only when its stated reset passes.** Providers do reset windows early, and a weekly window meant days with no look. New `cooldown_recheck` task, `COOLDOWN_RECHECK_INTERVAL_MINUTES` (default 60), advisory-locked, at most `IDLE_ACCOUNT_PROBE_BATCH_SIZE` accounts per tick, oldest look first. It never touches `exhausted`, `needs_reauth`, `disabled` or a `credential-rejected` key, and it skips a block that clears before the next tick. A Claude subscription gets the turn-free usage read and is never sent a request. Every HTTP account gets one minimal real request per interval through "Test now", audited `trigger: cooldown_recheck`; that request is billed only if the provider serves it, which is what ends the cooldown. A `429` keeps its window readings and moves nothing else, so the stated reset, its source and the failure streak stand. Any other failure settles through the recovery probe's verdict path (`dataplane/probe-verdict.ts`): out of credits becomes `exhausted` and is never asked again, and a refused token parks and earns its one refresh. Regression: `apps/api/test/unit/scheduler/cooldown-recheck.test.ts`. Documentation: `docs/idea/05-routing-and-failover.md` § The hourly cooldown recheck.

### Fixed

- **"Test now" reads a refusal inside a `200`.** Codex answers only as a stream, and a failed stream was hard-coded `server-error`, so `account_deactivated` and `insufficient_quota` cooled and were retried on a timer on every router-sent probe, the same defect 2.28.1 fixed on the relay path. A MiniMax `base_resp` refusal on a `200` read as the account serving. The probe now reads its body through the relay's `createResponseObserver` and the driver's own hook (`services/accounts/test-now-probes.ts`). This reaches every caller of the transport: a recovery probe now settles those cases as their real class, and a request-shaped in-stream code settles `uncertain` instead of striking. Regression: `apps/api/test/unit/scheduler/cooldown-recheck-stream.test.ts`.
- **A `401` saying the token expired now runs a refresh before `needs_reauth` sticks.** Prod, 2026-11-06 13:28:24Z: an openai-oauth account answered `401` "Your authentication token has expired. Please try refreshing it." with a stored expiry a week out, and was parked with no refresh attempted. A committed `needs_reauth` now starts the single-flighted refresh off the request path. Success replaces the grant and ends the park in one transaction, audited `account.reauthorized`; failure stays `needs_reauth`, audited. One attempt per credential generation: `accounts.auth_refresh_spent_on` (migration 0040) records the credential whose attempt is used, and a credential a parked refresh produced is born spent, so a provider refusing every token cannot loop. An account already parked gets one attempt at the next boot, and **Re-check now** buys one more. `anthropic-oauth` stays out: the SDK owns those refresh tokens. Regression: `apps/api/test/unit/accounts/refresh-auth-failure.test.ts`. Documentation: `docs/idea/01-architecture.md` § Credential refresh is not a cron job.

## [2.45.9] — 2026-11-05

### Fixed

- **A forced tool on a MiniMax model that requires thinking no longer states thinking off.** From 2026-11-05 22:41 UTC developerz.ai's MiniMax-M3.1-Flash-Preview rung drew 61 `400`s: `model "MiniMax-M3.1-Flash" requires adaptive thinking; thinking.type="disabled" (including reasoning.effort=none) is not allowed (2013)`. Every structured call forces a tool, and the passthrough edit `body/forced-tool-thinking.ts` states `thinking: {type: "disabled"}` beside a forced tool for every vendor that thinks by default. That edit exists because MiniMax-M3 ignores a forced tool while thinking and answers in prose (2026-10-15, v2.37.3); it is kept for those models. A driver now names the models that refuse thinking off (`ProviderSurface.thinkingRequiredModels`; minimax: the `MiniMax-M3.1-Flash` family, from the vendor's own 2013 refusal; the router has no model-capability metadata to read it from). Toward such a model a stated `disabled` is removed, whoever wrote it — the client, the forced-tool edit, the translator's forced tool, structured output or `reasoning_effort: none` — and the vendor's default thinking stands, logged `thinking kept on`. The forced `tool_choice` is kept rather than degraded to `auto`: MiniMax takes a forced tool beside thinking (it ignored the force rather than refusing it on M3), and a forced tool answered in prose is still coerced into the tool call downstream (`dataplane/forced-tool-coercion.ts`). Regression: `apps/api/test/integration/forced-tool-thinking.test.ts` (an upstream that answers the prod `400` to any `disabled`), `apps/api/test/unit/dataplane/forced-tool-thinking.test.ts`. Documentation: `docs/idea/06-protocol-translation.md` § the forced-tool rows.

## [2.45.8] — 2026-11-05

### Fixed

- **The router's recovery probe asks for a model the account declares, and a refused probe no longer reads as a recovery.** Prod, 2026-11-05: MiniMax's recovery settled `succeeded` on `http-status:404 The model "MiniMax-M2" is no longer available`. Two causes. The probe preferred the shipped per-provider default (`IDLE_PROBE_MODELS`), which goes stale when a vendor retires a model; it now takes the account's first declared `supported_models` entry and falls back to the provider default only when the account declares none. And a refusal of the probe's own request (`client-error`, `model-unsupported`) was settled `succeeded`, borrowing the client-path rule where a refused client request proves the account served; a refused router ping proves only that the endpoint answered. It now settles `uncertain` with no health verdict either way, warns once naming the model and whether it was declared or the provider default, and the router offers that account nothing more until its lifecycle changes or the process restarts; client traffic, which brings its own model, still recovers it. Editing `supported_models` alone does not change the lifecycle (only a credential or status change does), so the operator's fix is: correct `supported_models`, then re-check. No retry with a second model: the permit is single-start, and a second send would need an admission path that spends no permit. The cost: an account whose declared list leads with a retired model stays gated until a client request, or a corrected list plus a re-check; and any one-off `400`/`404` on a good model stops re-probing the same way, until a re-check or a restart. On a Claude subscription the first declared model may cost more than the provider default for that one probe turn. Regression: `apps/api/test/integration/recovery-router-probe.test.ts`. Documentation: `docs/idea/05-routing-and-failover.md` § The router sends the recovery probe itself.

## [2.45.7] — 2026-11-05

### Fixed

- **A recovery no longer depends on a client request to settle: the router sends the one recovery probe itself.** A recovery permit was spent only by a client request, so with no traffic, or a client backing off past `RECOVERY_MAXIMUM_OUTCOME_MS`, the permit waited out that bound and was marked `uncertain`, and the next generation again needed a client request to demand it. "Re-check now" opened a permit and sent nothing. Prod, 2026-11-05: zai and MiniMax sat `uncertain` and out of rotation, each permit expiring at exactly 600 s with no attempt. Now (`apps/api/src/services/dataplane/recovery-probe.ts`): a permit still unspent after `RECOVERY_REQUEST_WAIT_MS` (the budget a waiting client gets first) is spent by one "Test now" completion through the same designated start guard a client uses, so the two can never both spend it; and each coordinator tick reopens an account whose `failed`/`uncertain` recovery is past `nextAllowedAt` with a usable status, no running breaker clock and no spent window (`recoveryAwaitsProbe`). An answer, or a refusal of the request itself, settles `succeeded`; any other failure settles `failed` and strikes the breaker as a recovery probe, whose clock holds off the next reopen; a spent permit with no verdict settles `uncertain`. One offer per permit, one permit per generation; a dead account is re-probed on the breaker's backoff, never faster than `RECOVERY_COOLDOWN_MS`. A Claude subscription spends one turn per generation, the turn its first client request would otherwise have spent. A client request that arrives during the probe is handled as before (`probe-in-flight`, inside the request wait budget). The shutdown signal cancels pending probes and none is sent once issuance closes. The reopen covers only accounts some usable router key reaches (`recovery-reach.ts`). The probe skips "Test now"'s per-account press cooldown, which would otherwise let the permit expire unspent, and its `account.tested` audit row carries `trigger: router_recovery` (`operator` and `idle_probe` for the other two callers). The verdict is recorded before the probe's rate-limit reading is folded, as on the client path. An account the transport cannot test (no driver, no Agent-SDK probe, no config directory) is logged once and not offered again until its lifecycle changes. Known limit: the breaker clock that bounds the reopen is per replica; production runs one. Regression: `apps/api/test/integration/recovery-router-probe.test.ts`, `apps/api/test/unit/recovery/awaits-probe.test.ts`. Documentation: `docs/idea/05-routing-and-failover.md` § The router sends the recovery probe itself.
- **"Test now" over HTTP folds the provider's rate-limit reading into the health store**, as the Agent-SDK half always has. The reading was discarded, so a provider-reported reset never reached routing from a test; the router's recovery probe now relies on it to stay off a window the provider said is closed (and receives the reading itself, to fold after its verdict).
- The `findIdle` contract comment (`packages/db/src/repositories/account-types.ts`) said `pending` and `uncertain` recoveries exclude an account; the predicate (`background-account-eligibility.ts`) excludes an `issued` permit and a `failed`/`uncertain` attempt only until its `next_allowed_at`, and never `pending`. The comment now says what the code does.

## [2.45.6] — 2026-11-04

### Fixed

- **Claude Code's billing-attribution system block no longer reaches an OpenAI-dialect upstream, so its per-request `cch=` checksum stops busting prefix caches.** A Claude Code request opens `system` with `x-anthropic-billing-header: cc_version=…; cch=<checksum>;`, and the checksum changes every request. Translated toward openai-chat or openai-responses it became the first bytes of the system message / `instructions`, so no two requests shared a prefix and the upstream cache (OpenAI, Codex, relayed vendors) never hit. A `system` block whose text starts with that prefix is now dropped in `systemText` and `markedSystemParts` (`apps/api/src/services/translate/shared/`); a request without it, and the same text anywhere else, is untouched. **Same-dialect Anthropic passthrough is deliberately unchanged**: it is byte-passthrough and never parses the body, Anthropic's own cache tolerates the header, and `claude-fast` already pins `cch=00000`. Regression: `apps/api/test/unit/translate/billing-header.test.ts`. Documentation: `docs/idea/06-protocol-translation.md` § System prompts.

## [2.45.5] — 2026-11-04

### Added

- **A registry of vendor-priced offerings that have no published model id.** Anthropic's fast mode is a request flag (`speed: "fast"`) on the ordinary model id, not a separate model, so there is no `claude-opus-5-5-fast` for a shipped row to key on — but the vendor does publish the rate the flag costs. `apps/api/src/services/cost/offerings.ts` now records such an offering as provider, the vendor's own name, its published figure and why no model id exists. It is a record, not a price card: no rate fields, no row, so a request naming one of these prices as unknown until an operator writes an override. Exported from the cost barrel as `PRICED_OFFERINGS_WITHOUT_PUBLISHED_ID` and `PricedOfferingWithoutPublishedId`. The registry carries the three fast-mode offerings (Opus 5.5, Opus 5, Opus 4.8) and **Claude Mythos 5.1**, whose published figure ($10 / $50, cached read 0.025x / $0.25) the pricing page states under no model id at all.
- **The model-catalog sweep's per-replica attempt history is now durable.** `model_catalog_attempts.last_attempted_at` (migration `0039_catalog_refresh_attempts`, additive-only) records each account asked **without a write** — a failed or skipped refresh — shared across replicas and across restarts, so an endpoint whose listing always fails rotates with the rest instead of being re-asked from scratch by whichever replica wins the next tick. The sweep clears the row when its own ask succeeds, because the refreshed catalog's `refreshed_at` then orders the account; a successful refresh from elsewhere — the login-completion hook, which writes `model_catalog` and never touches `model_catalog_attempts` — leaves the row standing, harmless to the ordering, since a position is the later of the last write and the last attempt and the fresh write postdates the stamp; the upsert is monotonic (`GREATEST`, so an out-of-order write never moves the timestamp backwards) and the table cascades with its account. The migration is additive-only, so rollback is pinning the previous image tag — the old binary ignores the extra table and `model_catalog` rows are never touched; the worst case is the old per-replica behavior, one extra ask per failing account.
- **A `count_tokens` request against a subscription-only scope is answered with an explicitly labelled local estimate instead of a `503`.** Claude subscriptions reach the router through the Agent SDK, which states no token-count call, and the router will never forge an `api.anthropic.com` request out of a subscription's credentials — so a scope holding nothing but subscriptions has no provider to ask, and used to answer `503` naming the gap. It now answers with the router's own estimate, **labelled**: `{ "input_tokens": 1234, "estimated": true, "estimate_basis": "chars-per-token-v1" }`. `input_tokens` keeps Anthropic's field name so an unmodified client (Claude Code) reads it as its compaction threshold, and the three fields always travel together — an `input_tokens` alone would be a fabricated number indistinguishable from a measurement. The basis is a documented approximation (characters per token over the body's serialized prompt content — within the content, keys and primitive leaves included; a tool call's input and a tool's schema count whole, delimiters included, because they reach the model as serialized JSON; only the request envelope excluded), rounded **up** because a compaction threshold that fires late blows the context window. Pure: no clock, no network, no store, no second body read.
- The estimate is **never accounted as tokens and never priced** — every token column is zero and the cost is `cost_estimate` NULL / `cost_basis` `unknown`, the same rule the provider's own count follows, because a count measures a prompt nobody ran. Its usage row is `outcome: "success"`, with no error class and no account, provider or egress mode: no upstream was addressed, so no account is cooled down, marked unhealthy, or otherwise disturbed. **The `no_healthy_account` / `NoHealthyAccountError` row the estimate replaces is gone from the usage feed** — a request the router answered is not a routing failure.
- The precedence is three-way and unchanged where it was already decided: a **health verdict on an account that could have counted still wins** (`429` + `Retry-After`, or `402` for exhausted credits) — never an estimate over a clock-recoverable condition; then the labelled estimate, for a scope holding nothing but Claude subscriptions with nothing held back; then the named `503` refusal, for every other scope that cannot count (an OpenAI-only pool, say). An Anthropic-dialect account in scope is still answered by the provider's own number, relayed byte for byte — the estimate is never reached. Regression: `apps/api/test/integration/count-tokens.test.ts`.
- The committed-migration drift guard now sweeps columns as well as enum values. Every table the schema barrel exports is compared against the same table in the latest committed migration snapshot, and a schema column the snapshot does not carry fails the suite naming the table and the column; a table the snapshot never created is reported with all of its columns missing. The tables are discovered from the schema barrel, and a fixture proves the comparison reports a missing column rather than passing quietly. Test-only: no runtime behaviour change.

### Changed

- **The Agent-SDK failure-classification table was split out of `failure-rules.ts` into four sibling modules, so the module comes under the 300-line rule without changing a single classification.** `apps/api/src/providers/claude-sdk/failure-rules.ts` had grown to 393 lines; the table is now split by responsibility — the shared vocabulary (matchers, `Haystack`, `SdkRule`, and the four status constants) in `failure-rules-vocabulary.ts`, the table's rows in three contiguous modules named for what a rule is about (`failure-rules-request.ts` for the six request-shaped rows, `failure-rules-quota.ts` for the six quota-shaped rows, `failure-rules-account.ts` for the four account-shaped rows plus the unclassified fallback), and `failure-rules.ts` composing them. **Every rule body moved verbatim**, and the composed `SDK_FAILURE_RULES` array carries the same sixteen rows in the same order — the order is load-bearing, because the first match wins, so regrouping the rows by theme across module boundaries would have changed which rule classifies a failure. The public surface of `failure-rules.ts` is unchanged: the twelve names it exported before (`Haystack`, `SdkRule`, `Matcher`, `any`, `statusToken`, `apiStatus`, `WINDOW_SPENT`, `EXTRA_USAGE_GATED`, `NEEDS_REAUTH`, `CREDITS_SPENT`, `SDK_FAILURE_RULES`, `UNCLASSIFIED_SDK_RULE`) are still exported from it, and the matchers the row modules share are internal to the split. No runtime behaviour change, no test edited. `apps/api/src/services/accounts/test-now.ts` was already inside the rule at 238 lines — its probe half having been extracted earlier into `test-now-probes.ts` — so it is untouched by this change. Documentation: `docs/idea/11-anthropic-agent-sdk.md` now names where the table lives.
- **Every shipped vendor price table was re-read against its vendor's own published page on 2026-11-03, and each source now records the date it was actually read.** A source whose page was not read keeps `verifiedAt: null` with its inherited snapshot date, because an inherited snapshot is not a verification and the console must be able to say "nobody checked". The per-source date and URL live in `apps/api/src/services/cost/provenance.ts`; the row-level figures live with the vendor in `apps/api/src/services/cost/tables/`. Rows changed as a result:
  - **Anthropic** — the fast-mode discrepancy is resolved against the published pricing page and its fast-mode page. The page prices fast mode for Opus 5.5 at **$8 / $40** per MTok and for Opus 5 and Opus 4.8 at **$10 / $50**, and it publishes **no fast-mode model id at all**: fast mode is `speed: "fast"` on the ordinary id. **Opus 4.7 has no fast mode**, so the row that carried $30 / $150 — six times its base, a figure Anthropic published for no model — is gone, along with the `claude-opus-5-fast` and `claude-opus-4-8-fast` rows, whose ids Anthropic does not serve. The published fast figures are recorded in the new registry instead. **Mythos 5.1 has no published model id either** — the pricing page states its figure ($10 / $50, cached read 0.025x / $0.25) but publishes no id for it, and the id appears in no catalog and on no context-window table — so it is a registry entry rather than a shipped row, and a request naming `claude-mythos-5-1` prices as unknown (cost basis unknown, null estimate) until an operator writes an override. Cache rates are now rounded to four decimal places so a spend column carries no binary floating-point error from the published multiple.
  - **OpenAI** — `gpt-5.6-sol` is **$4 / $20** standard (promotional "at least through November 21, 2026") and **$8 / $30** long-context, not $5 / $30 and $10 / $45; `gpt-5.6-terra` is $2 / $12 and $4 / $18; `gpt-5.6-luna` is $0.20 / $1.20 and $0.40 / $1.80. `gpt-5.5-pro` and `gpt-5.4-pro` publish no long-context rate, so their $60 / $270 tier is gone. The fast and ultrafast service tiers are deliberately omitted, as batch is: the router never sends a request to either.
  - **Google** — `gemini-3.6-flash` is **$0.75 / $3.75** (promotional through 2026-12-31), not $1.50 / $7.50, and `gemini-3.8-flash` was added at the same published figures. `gemini-3.5-flash` was **removed**: the vendor has deprecated it and auto-routes it to `gemini-3.6-flash`.
  - **z.ai** — `glm-5.3-flashx` was added at $0.37 / $1.25 / $0.075. `glm-5-turbo` was removed: it is not on the published list.
  - **MiniMax** — `minimax-m3.1-flash` was **added at $0.15 / $0.60 / $0.015**, so the served-but-unpriced preview now has a vendor price and the `MINIMAX_UNPRICED` registry is gone with it. The M2 line was removed: it is off the published list.
  - **Cerebras** — `qwen-3.8-27b` was added at $0.99 / $1.49. `zai-glm-4.7` and `gemma-4-31b` were removed: they are no longer on the published table.
  - **DeepSeek** — `deepseek-flash` was **added at $0.30 / $1.20 / $0.006**, the peak rate, and `deepseek-v4-pro` is **$1.32 / $3.96 / $0.044**. The off-peak discount is back on both price pages (half the peak rate, 01:00–04:00 and 06:00–10:00 UTC on weekdays), so the row carries the **peak** rate — the one that always applies — rather than a clock-dependent figure. `deepseek-v4-flash` was removed: the vendor retired it and serves it under the Flash price.
  - **Groq** — `qwen/qwen3.8-27b` was added at $0.80 / $4.00, replacing the off-list `qwen/qwen3.6-27b`. The two Llama rows were removed: Groq lists them as Enterprise models whose price is "Contact Sales", so there is no published per-token rate to state.
  - **Kimi coding** — `k3.1-pro` ($2 / $10) and `k3.1-pro-highspeed` ($4 / $20) were added from the coding identities Kimi Code publishes; `kimi-for-coding` stays unpriced because K2.8 Preview has no verified platform rate.
  - **Mistral** — the price list now carries Mistral Large 4 (**$0.7 / $2.1 / $0.07**), Mistral Small 4 ($0.15 / $0.6 / $0.015), the Ministral 3 family and Codestral, so `mistral-large-latest` was corrected and the Devstral, Magistral, Mixtral and Nemo rows were removed as off the list.
  - **Together** — the serverless list was replaced with what the vendor publishes now: DeepSeek V4 Pro and V4.1 Flash, the Muse models, MiniMax M3.1 Flash, Kimi K3, Nemotron 3.5, GPT-OSS 120B, the Qwen 3.5–3.8 lines, Beam, and GLM 5.2 / 5.3 / 5.3-Flash. `Qwen/Qwen3.7-Max` stays absent: the vendor's two pages still disagree on its price.
  - **xAI** — `grok-4.7` and `grok-4.6` were added at $2 / $0.50 / $6 and $4 / $1 / $12, and `grok-build-latest` was added as the published alias of `grok-4.5`. The `grok-code-fast*` names stay, because xAI's own model manifest lists them as published aliases of `grok-build-0.1`.
  - The **Moonshot platform price table was removed** (`tables/moonshot.ts`). No provider maps to it — `ProviderId` has no Moonshot id, and the Kimi provider is the coding endpoint served by `tables/kimi-coding.ts` — and `PRICE_SOURCES` carried no Moonshot source, so none of its ten rows could ever price anything. `services/models/windows/moonshot.ts` is a different, live table and is untouched.
- Every retained row of every shipped table is now pinned by an **independent** test file, `apps/api/test/unit/cost/vendor-rates.test.ts`: the expected card of each row is written out as a literal, with no production card builder, no `rates()` helper and no tier multiplier, so a rate that moves fails the suite. A row that publishes a long-context tier is pinned with **both** of its cards and the threshold that selects between them — including every alias that carries another model's card (`gpt-5.6`, `grok-4.5-latest`, `grok-build-latest`, the `grok-4.20-*` line, the `grok-code-fast*` spellings): an alias pinned only at its standard card would price every long prompt at the short rate without failing a thing. The registry is pinned there too — every named offering is asserted with the vendor's own published figure, and no invented id prices.

- **The error-tracking SDK moves to `@sentry/bun` 11.10.0, and the SDK defaults being off is now pinned by a test.** The upgrade changes nothing the router can observe: all eight allowlisted integrations still exist upstream under the same names (`EventFilters`, `FunctionToString`, `LinkedErrors`, `Dedupe`, `OnUncaughtException`, `OnUnhandledRejection`, `Context`, `Modules`), none was renamed and none was removed, and every option the router sets is still declared by the new SDK's types — `defaultIntegrations: false`, `tracesSampleRate: 0`, `traceLifecycle: "static"`, `enableOpenTelemetrySetup: false`, `tracePropagationTargets: []`, `sendClientReports: false`, the `dataCollection` block — extended with v11.10's MCP tool inputs/outputs, a collection category the SDK added and defaults to on — `beforeSendLog`/`beforeSendMetric` dropping everything, and `beforeSend` running the shared redactor. For those options a renamed or removed name is a compile error, not a flag the SDK silently ignores. `enableRuntimeChannelInjection: false` is the one exception: `@sentry/bun`'s `BunOptions` omits it — it is a Node option — so the router supplies it through its own intersection type, and an upstream rename or removal of it would be silent; nothing mechanical guards it. What changed is the guard: the transport fixture now projects the `defaultIntegrations` option off the client's options and the test asserts it is `false` — the router's own literal echoed back, not a value the SDK derived, because the client copies the whole init object into its options — and it reads the **installed** integration set from the client's own registry and pins it to exactly the eight allowlisted names. That installed set is what fails by name if upstream installs a default that adds or renames a request-path integration (`RequestData`, `Http`, `HttpServer`, `Fetch`, `BunServer`, `BunHttpServer`) instead of quietly instrumenting the request path; the exact eight-name list the test already pinned against the client's `integrations` option pre-dates this change and is unchanged by it. The fixture also proves the boundary holds: global `fetch` and `Bun.serve` stay unpatched and no `sentry-trace`/`baggage` header leaves the router. `beforeSend` is still `logging/redact.ts`. `@sentry/bun` is declared as `^11.10.0` — the newest 11.x that still supports the pinned Bun 1.4.4 — and `bun.lock` resolves exactly 11.10.0. The `2.45.2` version bump.

### Fixed

- **The two audit-evidence files the plan documents link directly became committable again.** The repo-wide `*.sql` rule (database dumps) matched `docs/plans/2026/10/02/102-full-router-audit/evidence/production.sql` — the queries-only capture linked from `13-production.md` — and the repo-wide `*.log` rule matched `docs/plans/2026/10/02/102-full-router-audit/04-06-unit-tests.log`, the baseline unit-run capture linked from the `04-` (providers), `05-` (Claude SDK) and `06-` (translation) slices, so every one of those links was dead on a fresh checkout: the evidence could never be committed. Two scoped negations in `.gitignore` carve out exactly those two paths, each with a comment saying why, placed after the broad rules they escape; every other SQL dump and log stays ignored and the `!packages/db/migrations/**/*.sql` carve-out is unchanged. A guard test (`apps/api/test/integration/audit-artifact-tracking.test.ts`) holds eligibility to git's own `git check-ignore -v --no-index` verdict — rule evaluation, never artifact presence. The evidence files themselves are not added by this change: they stay absent from the tree until a future audit regenerates them, and nothing in the diff carries production data or credentials. Superseded: the #390 purge deleted the whole audit plan and removed the two negations, and the guard now asserts the broad `*.sql`/`*.log` rules ignore those paths (they were never committed).
- `bin/bench` now enforces the repository's runtime contract before the benchmark runs: `bin/lib/require-bun` compares `bun --version` against the pinned `.bun-version`, and an unsupported Bun is rejected with a non-zero exit and a stderr message naming the pinned version and `.bun-version` — before `apps/api/bench/run.ts` is invoked, so no measurement is produced by a runtime the test suite and the released image never ran. With the pinned Bun on `PATH`, argument passthrough, the harness's exit code and the committed `bench/baseline.json` are unchanged. Regression coverage: `apps/api/test/integration/bench.test.ts`.
- The subscription-only `count_tokens` estimate now counts the **decoded prompt content** — every string value of the parsed body, punctuation included — instead of stripping JSON punctuation characters from the raw body. That filter also stripped `{`, `}`, `[`, `]`, `,`, `:` and `"` *inside* prompt strings, so a prompt that grew by 100,000 colons estimated exactly what it estimated before it grew, and a client compacting on the number compacted too late. Keys, structure and whitespace are still excluded outside a tool input or a tool schema — the envelope is not prompt, and those two regions count whole — content is counted decoded rather than as its JSON-escaped bytes, and a body that will not parse still estimates, raw text whole, instead of answering nothing. Regression: `apps/api/test/unit/dataplane/count-estimate.test.ts`, `apps/api/test/integration/count-tokens.test.ts`.
- The subscription-only `count_tokens` estimate now counts the **serialized prompt content** — within the content, object keys and primitive leaves (numbers, booleans, null), not only string values — and excludes only the request envelope. The string-only walker ignored numeric leaves, so a `tool_use.input` array growing from empty to 100,000 numbers — a tool-call history growing — left the estimate unchanged, and a client compacting on it never compacted; a tool input and a tool schema reach the model as serialized JSON, so their keys and primitives are text the model reads. The envelope is now excluded by name — `model`, `max_tokens`, `stream`, the sampling and thinking config — key and value alike, and a top-level field that set does not name counts as content, because an uncounted unknown is an under-estimate, the one direction a compaction threshold cannot afford. Regression: `apps/api/test/unit/dataplane/count-estimate.test.ts`, `apps/api/test/integration/count-tokens.test.ts`.
- The subscription-only `count_tokens` estimate now counts a **tool call's input and a tool's schema whole, delimiters included**. Both reach the model as serialized JSON — the subscription path renders a tool call as `[the assistant called plot with {"…"}]` — so every brace, comma, colon and quote of them is text the model reads. Counting only their keys and leaves dropped the structure, and the structure is where a growth hides: a `tool_use.input` holding 100,000 empty objects is about 300 KB of prompt JSON, and the estimate did not move at all when it grew, so a client compacting on the number never compacted. The rest of the content is unchanged — strings decoded, keys and primitive leaves counted, the request envelope excluded. Regression: `apps/api/test/unit/dataplane/count-estimate.test.ts`, `apps/api/test/integration/count-tokens.test.ts`.
- Anthropic prompt-cache breakpoints now reach OpenRouter. The `anthropic` → `openai-chat` translation stripped every `cache_control`, on the premise that no non-Anthropic target has an equivalent — false for OpenRouter, whose OpenAI-compatible API takes `cache_control` on content parts and at the top level and maps it to each provider's own marker. Claude Code through the router to `anthropic/*` on OpenRouter carried zero breakpoints and re-billed its whole prefix every turn. A surface now states `cacheControl` (only `openrouter` does); toward it each marker lands on the part its block became — a marked system array stays one part per block, a marked `tool_result` carries the rolling breakpoint on its tool message — and the top-level marker is carried. Every other openai-chat vendor still gets none. The conversion cache keys on the flag, so a chain mixing OpenRouter and a strict vendor converts once per shape. Regression: `test/unit/translate/cache-control-carry.test.ts`, `test/integration/openrouter-cache-control.test.ts`.
- An OpenAI-wire client routed to Anthropic now gets prompt caching. Anthropic caches only at a `cache_control` breakpoint; the chat parser stripped the markers an OpenRouter-style client writes on its parts, and a plain OpenAI client writes none, so every such request re-billed its whole prefix. The `openai-chat` → `anthropic` translation now keeps a client's part markers on the blocks they became (a marked system message as its own system block, a marked tool message on its `tool_result`), and toward `anthropic-api` — the one anthropic surface stating `cacheControl` — a request with no marker anywhere carries Anthropic's top-level automatic `cache_control`; `openai-responses` → `anthropic-api` always does, as Responses has no marker of its own. A compatible vendor's anthropic surface still gets block-level markers only. Regression: `test/unit/translate/cache-control-reverse.test.ts`, `test/integration/automatic-cache-session.test.ts`.
- A translated request to OpenRouter now carries `session_id` beside `prompt_cache_key`, with the same session-derived key, so OpenRouter pins the conversation to one provider from the first turn rather than from the first observed cache hit. Declared per surface (`bodySessionId`); `openai-api` is never sent it.

### Documentation

- **The PR and merge guidance now names the checks that gate a merge today.** `CONTRIBUTING.md` and `.claude/commands/feature.md` (step 9) list the `ci` workflow's required checks as they are read at merge time — lint, typecheck, test, advisory, ui-geometry and build — and state that the `bench` job is a **report** (job-level `continue-on-error: true`) that never fails the build, while a regression in `router_overhead_seconds` is still a bug worth running `bin/bench` over. Both now require **every applicable gate** before a merge — the required CI checks read at merge time, the required review approval, and branch protection on `main` — instead of a remembered job list, which is what let a gate nobody remembered go unchecked. `bin/check` remains the offline subset of the same gate (lint, typecheck, test, build): the advisory gate needs the network and the ui-geometry layout gate needs a browser, so both stay CI-only. What changed: the merge-gate guidance in `CONTRIBUTING.md`, `.claude/commands/feature.md` and `README.md`, one guard test that pins it — per job now: every job must be classified the way the workflow itself runs it (job-level `continue-on-error` is a report, the rest are gates), with a reversed-classification fixture proving the matcher reads each job's classification rather than the coexistence of the words — and the `2.45.1` version bump. No workflow file, no branch-protection configuration and no runtime behaviour changed.
- **Babel 8 and `babel-preset-solid` were tested against this repository's actual Solid JSX build, and the shipped build's Babel 7 is now a recorded blocker rather than a claim.** The test-side compile was already on Babel 8 — `apps/web/package.json` declares `@babel/core@^8.0.10`, `@babel/plugin-syntax-jsx@^8.0.1` and `@babel/preset-typescript@^8.0.7`, `bun.lock` resolves `@babel/core@8.0.10`, and `apps/web/test/support/solid-plugin.ts` runs `babel-preset-solid@^1.9.16` over every `.tsx` suite the `bunfig.toml` preload picks up — and the new suite `apps/web/test/unit/solid-jsx-build.test.ts` names that combination: it compiles JSX through the repository's own compile step, asserts the output is Solid DOM output, asserts a call with type arguments survives Babel 8's AST-field rename (`createSignal<string>("x")` compiles to `createSignal("x")`, so the compile cannot silently slide back onto a Babel 7 core), and reads the installed `@babel/core`, `babel-preset-solid` and `vite-plugin-solid` manifests to assert `@babel/core` is major 8 while the preset's declared peer range (`^7.0.0`) and `vite-plugin-solid`'s declared dependency range (`^7.23.3`) still say Babel 7. The range guard is **semantic as well as literal**: reading the declared majors catches the widening upstream actually writes (`^7.0.0 || ^8.0.0`), but satisfaction is semantic, and a range can admit Babel 8 while naming only 7 — `>=7.0.0` parses as `[7]` and installs 8 all the same — so `expectBabel7Range` also offers a concrete Babel 8 release (`8.0.0`) to the range through `Bun.semver`, the same engine `bun install` resolves with, and admission fails the suite; the closure is pinned with rejection fixtures (`>=7.0.0`, and a `>=7.0.0 <9.0.0` window that names no 8). The **shipped Vite build stays on Babel 7**: `vite-plugin-solid@2.11.14` depends on `@babel/core@^7.23.3` and `babel-preset-solid@1.9.16` peers `@babel/core@^7.0.0` (`babel-plugin-jsx-dom-expressions@0.40.11` peers `^7.20.12`), so the SPA `bin/build` bundles compiles its JSX on Babel 7 while the tests compile on Babel 8. That is a declared-range constraint, not a compiler crash, and nothing inside this repository can lift it: the shipped build moves when upstream ships a `vite-plugin-solid` that takes `@babel/core@^8` and a `babel-preset-solid` whose peer range admits Babel 8 — the stable lines are `vite-plugin-solid@2.11.14` and `babel-preset-solid@1.9.16`, and their next tags (`3.0.0-next.27`, `2.0.0-rc.2`) are prereleases. **Reproducing it**: `bun pm ls --all` — a read-only listing, nothing installed — is the command a reader runs, and its diagnostic is the two `@babel/core` versions side by side: `8.0.10` at the root (`bun.lock:109`), `7.29.7` nested under `babel-preset-solid@1.9.16` (`bun.lock:905`) and under `vite-plugin-solid@2.11.14` (`bun.lock:925`), plus a third copy under `babel-plugin-jsx-dom-expressions@0.40.11` (`bun.lock:899`). **No command in this repository fails**: that listing exits 0 and the shipped Vite build compiles its JSX on Babel 7 exactly as it did before, so there is no failing command and no stack trace to quote — the blocker is the declared ranges the new suite machine-checks, and only upstream can widen them. **No dependency range changed**: `apps/web/package.json` and `bun.lock` keep the versions above. What changed: this entry, the Babel accounts in `README.md` and `apps/web/README.md`, one test suite, and the `2.45.3` version bump — no runtime behaviour, no migration, no dependency change.

## 2.44.0 — 2026-11-03 (never tagged; first released in [v2.45.5](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.5))

### Added

- **A `count_tokens` request whose scope is subscription-only is answered with an explicitly labelled local estimate instead of a `503`.** The Agent SDK states no token-count call and the router never forges an `api.anthropic.com` request out of a subscription's credentials, so a subscription-only scope has no provider to ask. It now answers `{ "input_tokens": 1234, "estimated": true, "estimate_basis": "chars-per-token-v1" }` — Anthropic's own field name, so an unmodified client reads it as its compaction threshold, with a label that makes the number distinguishable from a measurement. The basis is a documented approximation rounded **up** (a compaction threshold that fires late blows the context window). The estimate is never accounted as tokens and never priced, its usage row is `outcome: "success"` with no error class and no account, provider or egress mode, and the `no_healthy_account` / `NoHealthyAccountError` row it replaces is gone from the usage feed. The precedence is unchanged where it was already decided: a health verdict on an account that could have counted still wins (`429` + `Retry-After`, or `402`), an Anthropic-dialect account in scope is still answered by the provider's own number, and every other scope that cannot count still gets the named `503`.

## 2.43.0 — 2026-11-02 (never tagged; first released in [v2.45.5](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.5))

### Added

- **A live dependency advisory gate.** `bin/advisory` reads the resolved packages out of `bun.lock` and asks the live advisory database (`https://api.osv.dev`) about each one; `.github/workflows/ci.yml` runs it as its own gate job, named `advisory`, with no `continue-on-error` — so an advisory affecting the resolved dependency set turns the default branch red. Three outcomes, three exit codes, never conflated: `clean` → 0 (the assessment completed and found no advisory), `finding` → 1 (the assessment completed and found at least one advisory — **any** advisory fails, whatever its severity and whatever fix exists), `unavailable` → 2 (the assessment did not complete: a network error, a non-2xx after the retries, an unparsable body, a query/result count mismatch, or an unparsable lockfile). An unavailable assessment is never reported as a clean pass: the gate has proved nothing about the dependencies, and a red "unknown" beats a green "clean" — the difference is visible in the exit code, in the report's `status` field and in the printed summary. The report file is written on **every** outcome, clean, finding and unavailable alike, and CI uploads it as the `advisory-report` artifact, so each run leaves evidence; the job summary names the assessment status, so a reviewer sees clean / finding / unavailable without reading the log. The check needs the network and is deliberately **not** part of `bin/check` — it is a CI job of its own. The gate adds no dependency to any manifest, and no test reaches the real OSV service — the tests use a synthetic package name and a synthetic advisory id served by a local fixture server. The live database did have something to say about the resolved tree, though: it flags the versions below the eight transitive packages this release now pins. Every declared range floor is flagged (`body-parser@2.2.1`, `fast-uri@3.0.1`, `glob@13.0.6`, `happy-dom@21.0.3`, `ip-address@10.2.0`, `minimatch@11.0.0`, `qs@6.14.0`, `seroval@1.6.8`), several packages well above the floor too, and `glob` sharpest of all: GHSA-3g3m-2fjr-6pw4 holds across every version its consumer's own `^13.0.6` range allows, so no in-range resolution of it is clean. The stale `esbuild` that `drizzle-kit` inherits through `@esbuild-kit/core-utils` is flagged the same way (GHSA-67mh-4wv8-2f99). The root `package.json` gains an `overrides` block holding those nine packages on versions the database records as clean — at or above each advisory's recorded fix version — and `bun.lock` carries the re-resolved set: **`bun.lock` and the root manifest did change in this release**, the lockfile gaining the `overrides` section and the re-pinned resolutions and the manifest gaining the `overrides` block, though still no manifest gained a dependency. Each pin, its advisory, and the rule for keeping or dropping a pin are documented in `docs/idea/07-security.md`. Verified against the live database on 2026-11-03: `bin/advisory` assesses all 444 resolved packages `clean`. The rules live in `docs/idea/07-security.md`; the CI job is described in `docs/idea/08-observability.md`.

### Changed

- The Claude Agent SDK updater now records the selected version as an **exact** dependency instead of a caret range. `bin/claude-trace update-sdk` passed `@anthropic-ai/claude-agent-sdk@^<version>` to the installer, which wrote a range into `apps/api/package.json` and `bun.lock` — a manifest that no longer matched the exact pin the repo has always shipped (`"0.3.301"`) and a lockfile whose resolution could drift past the calibrated SDK. The install spec now names the exact version, with no range operator. Regression coverage drives the updater's update path with a selected version (no network, no live npm) and asserts the recorded dependency is exact, and the same suite asserts the manifest declares `@anthropic-ai/claude-agent-sdk` as an exact pin. The selected SDK version (`0.3.301`) and the fast-mode calibration (CLI `2.1.301`) are unchanged; no version bump and no new release heading.

### Fixed

- The Claude subscription refresh-window gate no longer admits a second refresher onto one credential while the first may still be inside it. `ensureFresh` now returns a **claim** (`CredentialRefreshClaim`) whose idempotent `release()` the spawning turn calls when it ends, closing three races that are proven in code, not observed in production: admission happened *before* the concurrency-slot wait and nothing re-checked after the slot was granted, so a token that crossed the CLI's refresh lead while queued spawned an uncoordinated refresher — the window is now re-asked once the slot is granted and re-admits the caller through it; a waiter that exhausted `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS` erased the holder entry on its way out, clearing the path for a second refresher mid-refresh — it now leaves the holder entry intact and refuses; and an owner interrupted after admission never exited, because nothing released the entry the winner set — takeover is restricted to released or older-than-cap entries, and a local holder alone never grants refresh ownership: the cross-replica credential lease is the authority. That lease rides the existing per-account credential-refresh advisory-lock pool (`packages/db/src/credential-refresh-lock.ts`), which the OAuth refresher already holds around its own token exchange (`services/accounts/refresh/refresher.ts:194`): the window's winner holds it until release, self-released on abort, pool stop, or connection loss; a busy or capacity-limited lease, a throwing or unwired lock, an aborted or timed-out wait, a stale holder and unusable ownership state all wait or refuse before any `query()` starts, never granting a local claim. Refusal is one `CredentialRefreshLeaseUnavailable`, an admission-refused attempt that is not retried onto another account and never becomes a `2xx`. Contention the gate cannot prevent stays `claude-sdk:credential-refresh-contended` (retryable server error, `503`); a dead credential stays `credential-expired` (auth). Regression suites drive the gate, the lock pool and the invoker with deterministic local fakes only — no live provider calls, no real `claude` CLI, no real-time sleeps. The gate's own coverage now also drives two independent router instances — separate gates, readers, clocks and holder maps — over one credential and one cross-replica lease, so the second instance is refused the lease while the first holds it and takes over once it is released, plus the interrupted-owner-without-release case, in which a waiter that exhausts its patience erases neither the abandoned holder's entry nor its lease and admits no competing owner while the stale entry ages out — all with injected fakes, no live provider, no real `claude` CLI and no real-time sleeps. **Unverified, stated as such:** neither the production trigger of the 2026-09-06/07 deauthentications nor the stale-token consequence has production evidence, and this change asserts nothing about that incident.

### Documentation

- `docs/idea/09-deployment.md`, `docs/RELEASING.md` and `README.md` now describe the shipped PostgreSQL 18.4 image pin, the `postgres-data-18` / `dev-postgres-data-18` volume names and the `/var/lib/postgresql` mount point, instead of the superseded PostgreSQL 16.15 pin and its `postgres-data` volume. Documentation only: no compose, schema or runtime change, no version bump.

## [2.42.2] — 2026-11-02

### Fixed

- A bare model name no longer reaches an undeclared `openrouter` account. Every OpenRouter id is `vendor/model`, so its driver now declares that shape as its model family. With the only account carrying `k3` cooling down, a request for `k3` went to OpenRouter as the last candidate and the client read `400 k3 is not a valid model ID`; it now reads the `429` and `Retry-After` of the cooling account. An alias onto a namespaced id and an explicit `supportedModels` still admit the account. OpenRouter's `is not a valid model ID` refusal is classified `model-unsupported`, so the next account gets its turn.
- Salvage numeric canonicalization preserves repeated decimal points: malformed MiniMax `base_resp.status_code:1008.0.0` is dropped instead of rewritten into a credit-exhaustion code. Complete zero exponents are normalized before capture budget checks, so equivalent escaped `usage:1e0`, `1E+0`, and `1e-00` repeats keep usage beside a 63-byte status at cap 64. Numeric state lives in a bounded streaming helper; scanner regressions pin malformed ceilings and parity with frozen 2.41.0 and `JSON.parse`.
- Salvage canonicalization checks each output byte against the capture budget, including end-of-value output, rather than charging source bytes. Deferred fraction zeros stream directly to the budgeted sink and stop on rejection, avoiding unbounded temporary arrays; equivalent escaped `usage:1.0` still fits beside a 63-byte status at cap 64. Numeric tokens reset their own state, preserve interior fraction zeros, and handle exponent digits separately. Regression tests cover multi-number usage, million-zero fractions, sink rejection, and end-only output under required, escaped, optional, and ceiling-slot budgets.

### Changed

- Integration coverage for the fast-mode credential fence at the real request-services composition boundary (`apps/api/test/integration/claude-fast-response.test.ts`). The suite builds the production `createRequestServices` with `CLAUDE_FAST_MODE=true` and drives the captured `FastInvokerDeps.credential` closure, proving that fast-mode credential access is bound to the selected Account's own config directory and to that Account's metadata ownership scope: a directory that does not belong to the selected Account is refused with `UpstreamAdmissionRefused` before any credential read happens (the ownership and credential-reader spies record zero calls), and the authorized read is asserted to run with the selected Account as the active metadata owner both before and after the read. Every fixture is synthetic — per-run `mkdtemp` roots used as `CLAUDE_CONFIG_ROOT`, with synthetic `.credentials.json`/`.claude.json` written per Account — and no HOME directory, real Account directory, real credential or live provider is read. Test-only: no runtime behaviour change.

## [2.42.1] — 2026-11-02

### Fixed

- **A restart at the wrong second no longer takes a whole account out for `RECOVERY_MAXIMUM_OUTCOME_MS`.** `stop()` set `stopped` and returned, so a designated attempt's `router_shutdown` verdict sat in the in-memory queue unwritten and the row stayed `issued` under a boot that was gone. No later boot may hydrate another boot's permit, so every request to that account answered `429` until the row aged out (prod, 2026-11-02, v2.41.0 rollout: 600 s of one z.ai account). Shutdown now writes every queued verdict and then marks each permit this boot still holds `uncertain`, with the ordinary `RECOVERY_COOLDOWN_MS` before a successor, within `RECOVERY_SHUTDOWN_DRAIN_MS`; a second pass catches an issue that was already committing when stop began. Another boot's permit is never touched and `succeeded` is written only for an observed verdict. New permits stop at the shutdown signal, alongside request admission, while issued permits and outcomes keep flowing through the HTTP drain. A hard crash, or a database lost during shutdown, still waits out the 600 s bound: nothing distinguishes a dead owner from a live one holding a long stream. That default is unchanged.
- The `bin/smoke` informational `responses.function_call` leg explicitly sends the boolean `store: false` in its outgoing `/v1/responses` request. An outgoing-request regression drives `runLegs` and inspects the captured JSON, rather than relying on translation coverage. This corrects the diagnostic client only: other smoke legs, required/informational exit-code semantics, router same-dialect byte-passthrough, and runtime versions are unchanged.
- The Codex usage-gauge integration suite (`apps/api/test/integration/codex-quota-gauge.test.ts`) now reads the admin plane on the harness clock: the reply's `Date` header, the reported reset instant, the accounts service's `now` and the availability overlay's `now` are one controlled clock, and `GET /api/admin/accounts` is answered by the production `adminAccountRoutes` handler instead of a hand-written one. The fixture used to pin a reset date, so once that date passed `isWindowSpent` reported "not spent" for every window — advisory or not — and the suite's `spent: false` assertion no longer told the advisory marker from an expired reset. The suite now also injects a non-advisory twin window carrying the same reading and asserts it reads `spent: true` beside the two advisory windows' `spent: false`. Test-only: no runtime behaviour change.

### Changed

- **A captured salvage value is kept in its canonical form, written as the value is read.** Whitespace is dropped, string and key escapes are resolved and a number's redundant digits are removed while the bytes arrive, so a slot's room is what its value costs and not what its spelling spent. An escaped repeat of a literal slot therefore fits the room that slot freed: at cap 64 a 53-byte usage object repeated with an escaped padding character (`\u0070`), and a `1` repeated as `1.` followed by sixty-four zeros, keep both slots against frozen 2.41.0 — including when the repeat arrives after the literal slot and the status have filled the budget, where the repeat used to be dropped at the overflow and the slot lost with it. The rewrite changes no decoded value and never grows a capture; malformed input stays malformed (an invalid escape, a number's stray point and the whitespace between two primitives are written as they stand, so invalid JSON cannot become valid), and the differential regressions pin the canonical form against `JSON.parse` for nested values, exponent numbers and overflowing numeric literals.
- Repeated salvage parents preserve priority eligibility for children actually recaptured, without retaining stale child bytes. An identical escaped `response` repeat at cap 64 keeps its 55-byte `usage` instead of losing it to later optional `code` evidence. The parity oracle now compares every retained value with the `JSON.parse` projection, except the intentional dropped-root-error `{}` placeholder; a mutation regression rejects `status:"failed"` in place of `status:"completed"`.
- Salvage compares repeated literal/escaped slots by semantic JSON fingerprints rather than source bytes. Whitespace-only changes no longer lose non-stale usage to optional code evidence at the cap. Historical captures now retain only fixed-size SHA-256 metadata instead of unaccounted payload arrays; regressions cover the 60,000-byte replacement and whitespace variants against frozen 2.41.0.
- Independent GPT-6 rate regression coverage pins literal standard and long-context cards for all four models on both OpenAI surfaces, plus exact subscription notional arithmetic. Provenance wording separates the recorded 2026-10-10 model-page evidence from the router convention: whole-request tier replacement at total prompt (`tokensIn + cacheReadTokens + cacheWriteTokens`) >=272_000, including cache reads and writes. The older OpenAI rows in the same table were not re-read for this change and keep their inherited evidence. No runtime repricing, threshold changes, provenance metadata changes or fresh external verification.
- **Mutation probe recorded (#197).** Each of the 32 rate fields the recorded cards pin (4 models × 2 tiers × 4 fields) and the shared `LONG_CONTEXT_FROM` threshold — 33 mutations — was applied one at a time to `apps/api/src/services/cost/tables/openai.ts`, and the cost unit suite was re-run after each one. Every mutation was caught: the mutated model's standard and long cards fail on both the `openai-api` and the `openai-oauth` surface, and the threshold also fails the long-context and shipped-table cases. The table was restored byte-for-byte afterwards (sha256 `433e919010e43b7ff2f562e95bd6cdc3dfb39b574b132aa14d14236e1b25acda`, unchanged) and the unmutated cost suite is green: 90 pass, 0 fail across 5 files. The per-mutation matrix — every field, the value it was changed to, and the test that caught it — is recorded in the header of `apps/api/test/unit/cost/gpt-6-rates.test.ts`.
- The required typecheck gate retains the production solution build and additionally checks API smoke sources and all recursive API tests, support helpers and TypeScript fixtures through a strict, non-composite no-emit project. Imported benchmark and database-test helpers are included without changing production output paths or inherited strictness. A coverage regression enumerates sources, checks representative compiler errors in smoke, unit, integration and support, and pins the `bin/check` → `bin/lint` → typecheck wiring. Runtime versions are unchanged.

## 2.42.0 — 2026-11-02 (never tagged; first released in [v2.42.1](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.42.1))

### Changed

- The required typecheck gate retains the production solution build and additionally checks API smoke sources and all recursive API tests, support helpers and TypeScript fixtures through a strict, non-composite no-emit project. Imported benchmark and database-test helpers are included without changing production output paths or inherited strictness. A coverage regression enumerates sources, checks representative compiler errors in smoke, unit, integration and support, and pins the `bin/check` → `bin/lint` → typecheck wiring. Runtime versions are unchanged.
- **An Anthropic structured-output constraint is refused `400` on a cross-dialect hop instead of being silently dropped.** Anthropic's Messages API states structured output as `output_config.format` (`{type: "json_schema", schema: {...}}`); `output_format` is the deprecated beta-era spelling of the same feature — the one Anthropic's own `messages.parse(output_format=…)` takes and sends as `output_config.format`. `anthropicRequestSchema` is a `z.object`, so it stripped the constraint out of the body before a translator ever saw it: on the `anthropic → openai-chat` and `anthropic → openai-responses` hops the constraint never left the router, the upstream answered in prose, and the caller's `JSON.parse` failed naming nothing. Both spellings are now refused by name — the field the caller wrote, never the schema — before any upstream call, by one rule (`assertNoAnthropicStructuredOutput`, `services/translate/shared/reject.ts`): no carrier exists for a constraint that starts in the `anthropic` dialect, since both carriers in this build (openai-chat `response_format` → openai-responses `text.format`, and → anthropic as a forced tool call) run the other way. Absent and `null` state nothing and pass, and an `output_config` without a `format` is the reasoning dial (`output_config.effort`), which is carried. **A same-dialect anthropic body is relayed untouched** — passthrough never parses the body — so an `anthropic-api` account receives the constraint exactly as the client wrote it and Anthropic enforces it itself.

### Fixed

- **A repeated root parent no longer keeps the children of the copy it replaced.** The scanner that salvages an over-cap upstream frame released only the ceiling child (`base_resp.status_code`) when a root key repeated, so the members captured under the earlier copy stayed captured and were merged into the later copy's parent: `{"response":{"usage":{"input_tokens":1}},"response":{"status":"x"}}` rebuilt `{response:{usage:{input_tokens:1},status:"x"}}`, while `JSON.parse` reads `{response:{status:"x"}}`. A repeated parent now releases every member captured under the earlier copy before the new copy is read — `message.usage`, `response.usage`, `response.status`, `response.incomplete_details`, `response.error`, `base_resp.status_code` — and nothing is lent at that moment: a member lent to an error capture in progress is given back, or forgotten, when that capture ends, which is before the next root value starts, so a give-back cannot resurrect a superseded member. The byte budget, the ceiling and optional slot rules, the structural-violation block, the fail-closed `null` and the retained-bytes accounting are unchanged.
- **A later non-object root `error` keeps its own value.** The flag that remembered "a root error object was seen" was set when a root error object started and never cleared, so `{"error":{"code":"x"},"error":"boom"}` rebuilt `{error:{}}` — the last root error value, the string, was lost and the frame read as an empty error object. The flag now records the *shape* of the last root `error` value — whether that value began with `{` — and it is set for every root `error` value, whatever its shape. `{}` is synthesized only when the last root `error` was an object that could not be kept, so the frame still reads as a failure. A last root `error` that was not an object keeps its own value when it fits; when it is too large to keep it is dropped, and the frame is then left with no root `error` at all — the placeholder stands in for an object only, so such a frame does not read as a failure.
- **An escaped slot key is matched as the key it decodes to.** Slot keys were compared as raw bytes, so `{"\u0075sage":{...}}` was not the `usage` member although `JSON.parse` reads it as one, and the scanner rebuilt a frame the client's own parse would not produce. Keys are now compared decoded (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t` and `\uXXXX`). Recorded dispositions: a key that is not pure ASCII is not a slot (every slot name is ASCII), an invalid escape is not a slot, and a raw key longer than `KEY_MAX_BYTES` (32) stays the bound on the key the scanner holds. Newly recognized escaped-key captures give way at a full budget and are released before literal-key evidence needs room, so an oversized escaped `usage` cannot hide a later literal `status`. A repeat of an already retained literal slot inherits its priority until the budget fills, but gives way before retained literal error/code evidence is evicted, before a full-budget optional capture drops itself, or the frame fails; every repeated slot releases its earlier bytes before capturing its replacement. The parity corpus pins a 64-byte cap with literal `usage:0`, an escaped `usage` containing 45 padding characters, a `code` of one or eight characters, and `status:"completed"`: both non-stale literal members survive.
- **An escaped repeat of a literal slot no longer fails the frame.** `{"usage":0,"\u0075sage":{...}}` is one slot spelled twice: the escaped copy replaces the literal one, whose bytes are released before the replacement is captured. The replacement then inherited the literal slot's priority, so at a full budget it neither gave way nor let a later member have the room — it failed the salvage, and `{"usage":0,"\u0075sage":{"pad":"<65 bytes>"},"status":"completed"}` yielded nothing where the 2.41.0 scanner kept the later `status`. An escaped capture now gives way at a full budget whatever it replaces: it drops itself instead of failing the frame, and a repeat of a literal slot gives way before the frame fails, so the member is lost and the frame survives. The slot reads as absent — the earlier literal value is not resurrected, since `JSON.parse` reads the escaped copy as the member.
- **Oversized optional evidence no longer discards non-stale inherited usage.** At a 64-byte cap, identical literal and escaped `usage` objects with 45 padding characters were both lost when followed by `code:"12345678901234567"`: the inherited escaped capture was released before the code exceeded its own 16-byte share. Optional evidence now borrows inherited captures and restores them if it drops, discarding them only when the optional capture is kept. A borrowed capture is one of *another* value; an identical copy is that slot itself (see the entry below). Differential tests against frozen 2.41.0 pin the exact case for `code`, `error`, and `response.error`, including retained-byte accounting.
- **A full-budget optional capture yields its room to an escaped repeat before it drops itself.** The escaped repeat of a literal slot was released only before a *retained* optional capture was evicted, so an optional capture still being read gave way itself at the cap while the escaped copy held the room: at a 64-byte cap, `{"usage":0,"\u0075sage":{"pad":"<45 padding characters>"},"code":"12345678","status":"completed"}` lost the `code` — which the 2.41.0 scanner kept, and which `JSON.parse` reads — and rebuilt `{status:"completed"}`. The escaped repeat now yields before a full-budget optional capture drops itself, the rule it already followed before retained literal error/code evidence was evicted, so the `code` and the `status` survive and the escaped slot reads as absent. The optional share of the budget (a quarter of the cap), the ceiling slots and the fail-closed `null` are unchanged.
- **An identical escaped repeat of a literal slot no longer loses the slot to optional evidence.** At a 64-byte cap, `{"usage":{"pad":"<45 padding characters>"},"\u0075sage":{"pad":"<45 padding characters>"},"code":"12345678"}` — the literal and the escaped copy holding the *same* value — lost the `usage`: the escaped copy inherited the literal slot's priority, and the optional `code` borrowed its room, a loan the 2.41.0 scanner never made, since it dropped the `code` and kept the `usage` instead. An escaped copy that holds the same value the literal slot held is that slot, not a replacement of it: its room is never lent to optional evidence and never released for room, so the optional evidence yields and the key the previous release kept survives. An escaped copy of a *different* value still gives its room up, as before.

**Evidence.** The cases are reproduced as failing tests in `apps/api/test/unit/usage/response-salvage.test.ts`. `apps/api/test/fixtures/response-salvage-v2.41.0.ts` and `apps/api/test/fixtures/response-salvage-slots-v2.41.0.ts` freeze the previous release's scanner as an oracle that still shows the two known 2.41.0 divergences — the stale child on a repeated parent, the `{}` in place of a later non-object root error — while the current scanner does not, so a fixture frozen from the wrong tree fails. `apps/api/test/unit/usage/response-salvage-parity.test.ts` fuzzes valid JSON from a fixed seed across the slot surface, comparing the current scanner with the frozen 2.41.0 scanner and with `JSON.parse`, asserting the retained bytes never exceed the cap after any push and reporting every discrepancy with its seed and its input. The tight-cap corpus includes oversized usage values and rejects new failures or lost non-stale keys against frozen successes; explicit cases cover escaped root slots, parents and children, and the mixed-spelling repeat — a literal slot and its escaped spelling in one frame — whose escaped copy must yield at the cap without failing the frame, with a `code` of one and of eight characters behind it. The corpus plants the budget shape — a root slot spelled both ways, the escaped copy padded until it fills the cap, and a short `code` behind it — in every third document, so the differential fuzz reaches it every time and reports it with its seed and its input. The dropped 40-byte non-object root error regression now asserts that no stale `{}` is resurrected. The differential corpus pins the identical-value repeat beside the frozen 2.41.0 scanner: a literal `usage` and an escaped `usage` holding the same value, with a short `code` behind them, and the slot the frozen scanner kept survives while the optional evidence yields. The borrow-and-restore path is pinned separately, with an inherited capture of another value.

### Documentation

- `05-routing-and-failover.md` and `09-deployment.md`: the salvage scanner's rules — last wins for a repeated parent, the decoded-key match with its recorded dispositions, and the `{}` placeholder for a root error object too large to keep.
- `docs/research/anthropic-structured-output.md` records Anthropic's contract: the current field `output_config.format`, the deprecated `output_format` spelling, the `{type: "json_schema", schema: {...}}` shape, the source and the date checked (2026-11-02), and the blast radius if Anthropic moves the field again.
- `docs/idea/06-protocol-translation.md` gains the `output_config.format` / `output_format` row under "Known lossy edges" and names the third spelling of one feature in the "Unsupported" paragraph above the translation matrix; the `anthropic-api` row in `docs/idea/03-providers.md` points at the rule, and `docs/reusable-code.md` lists the new refusal helper.

## 2.41.1 — 2026-11-02 (never tagged; first released in [v2.42.1](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.42.1))

### Fixed

- **Query-string credential tails escaped both redactors (#208).** Server and boot redaction now consume query credentials whole before the later userinfo rules, including `postgres://db?password=Ab:cd@ef` and the boot-only `postgres://db?password=x@y` repro. Both accept the same credential parameter names. To preserve previous userinfo coverage, an earlier guard scrubs ambiguous `scheme://X:Y?…@…` URLs whole (scheme retained), including numeric passwords (`user:1234?key=1@host`) and non-credential tails (`user:pw?TAIL@host`). That guard stops at a nested `scheme://` instead of swallowing it: a tail that is a URL of its own (`postgres://u:p?x=@postgres://v:a"…"@db`) is handed to the query and userinfo rules, so its own credential is scrubbed and only its host survives — swallowing it whole took the `://` with it and left the nested password in the clear, where the previous release had removed it. The ambiguous scrub intentionally sacrifices host:port and query diagnostics for that indistinguishable shape rather than leaking a possible password. Ordinary DSNs and unambiguous queries keep their diagnostics. Unit tests pin the exact issue inputs, frozen previous-release redactors verify their leaking tails and preserved coverage, and the seeded differential comparator rejects planted secrets even when both outputs are identical.

## [2.41.0] — 2026-10-30

### Added

- **Reasoning replay on Anthropic-wire tool loops against Responses reasoning models.** Each step's encrypted reasoning item was dropped on the next step, so the upstream prompt cache broke at the previous step's output every step (prod: router `gpt-6.1-sol` cache hit 0.07 / 0.64 / 0.89 by step; `gpt-6-luna` 0.59, the weakest route). Translated anthropic → openai-responses requests now ask for `include: ["reasoning.encrypted_content"]` under the selected account's **reasoning seal** (`crypto/reasoning-seal.ts`: HKDF-derived from `ENCRYPTION_KEY`, per account, deterministic `mrs1.<blob>.<mac>`). Each reasoning item goes back to the client as a `thinking` block whose signature is the sealed handle, or as `redacted_thinking` when there is no summary. The stream emits it on the item's own `output_item.done`, so nothing is buffered. On the next turn the block is replayed in place as a `reasoning` input item only when the seal of the account the turn lands on opens it; another account's handle, a tampered one, Anthropic's own and the stateless `mar1:` tag are dropped as before. The seal is deterministic, so the replayed prefix is byte-identical across turns. `mar1:` stays on every block that carries no sealed handle.
- **First-byte, idle and total deadlines for streamed upstream attempts**: `UPSTREAM_FIRST_BYTE_TIMEOUT_MS` (5 min, fails over), `UPSTREAM_IDLE_TIMEOUT_MS` (55 s) and `UPSTREAM_STREAM_TIMEOUT_MS` (1 h). The total was the shared 600 s `UPSTREAM_TIMEOUT_MS`, which cut healthy long generations mid-stream; non-streamed attempts keep `UPSTREAM_TIMEOUT_MS` ([05](docs/idea/05-routing-and-failover.md#upstream-deadlines)).
- Body `prompt_cache_key` on translated requests to `openai-api` and `openrouter` (`bodyCacheKey`): the caller's key, otherwise one derived from the router session, so a conversation keeps one cache prefix on those surfaces too.

### Changed

- **Sticky half-open affinity.** Under `sticky`, a session's home keeps rank 0 while it is only half-open (a rejected credential is still demoted), and a recovering account's permit is spent only by a session homed on that account. Before, every policy promoted the permit holder for every request and demoted a half-open home behind healthy accounts, so a transient `429` cost a conversation two cold prefills. The other policies keep the general rule.
- **`USAGE_REPORT_SETTLE_MINUTES` defaults to `75`** (was `30`). The weekly report compares its settle gap with the longest upstream attempt, now the 1 h stream deadline, so every default report carried a "missed for good" coverage caveat. 75 is that hour plus 15 minutes for the attempt's off-path row and a late tick.

### Fixed

- **Context overflow is recognisable on every wire.** A Codex in-stream `response.failed` with `context_length_exceeded` reached an Anthropic client as a 500 `api_error` with the code dropped, so the client's compact-and-retry never ran. An upstream `context_length_exceeded`, or a message saying `prompt is too long`, now renders as `invalid_request_error` in both dialects, streamed and not. The OpenAI shape carries `code: "context_length_exceeded"`. The Anthropic message reads `prompt is too long: <upstream message> (<code>)`, and an Anthropic upstream's own wording is left as written.
- **Usage cache counts.** A `message_delta` that repeats `input_tokens` without the cache fields (MiniMax, z.ai) no longer zeroes the cache read and write `message_start` reported; a delta restates only the fields it names. OpenRouter's `prompt_tokens_details.cache_write_tokens` and DeepSeek's `prompt_cache_hit_tokens` are now read, both for the `UsageRecord` and on the Anthropic wire (`cache_creation_input_tokens` is carried through when reported and stays absent when not).

## [2.40.3] — 2026-10-27

### Changed

- **Bun 1.4.4** (image builder + runtime digests, CI `BUN_VERSION`, `.bun-version`, `engines`, `@types/bun`). The fast-mode calibration moves with it: `fastProfileState` now verifies Bun `1.4.4`. `bin/claude-trace transport` against the same CLI 2.1.301 binary reported identical JA3 (`1523504b38f0fae0d881d4b6554aac1b`, unchanged since 1.4.2) and header order, so `CLAUDE_FAST_MODE=true` deployments keep the direct transport.

## [2.40.2] — 2026-10-24

### Changed

- **Bun 1.4.3** (image builder + runtime digests, CI `BUN_VERSION`, `.bun-version`, `engines`). No lockfile change. The fast-mode calibration moves with it: `fastProfileState` now verifies Bun `1.4.3`. `bin/claude-trace transport` against the same CLI 2.1.301 binary reported identical JA3 (`1523504b38f0fae0d881d4b6554aac1b`, unchanged from 1.4.2) and header order, so `CLAUDE_FAST_MODE=true` deployments keep the direct transport instead of falling back to the SDK at boot.

## [2.40.1] — 2026-10-23

### Fixed

- **A non-streamed answer that took longer than `SERVER_IDLE_TIMEOUT_SECONDS` was cut by the router's own listener.** A `stream:false` request writes no byte until the upstream finishes, and `Bun.serve` closes a connection that carried no bytes for the idle timeout (default 60 s) — measured on Bun 1.4.2, the clock runs from the moment the handler's headers are out with the body still pending, which is exactly a Codex `stream:false` call (the upstream is made to stream and its SSE is folded into the one JSON body). On prod (2026-10-23) every non-streamed gpt-6.1-sol request through a ChatGPT/Codex OAuth account on a large prompt was recorded as `client_cancelled` / `client_error` with zero tokens at 59–61 s — 269 of them and zero successes all-time — while the same model's streams succeeded. Raising the global was no fix (255 s is Bun's ceiling). Every data-plane inference route now takes its request off the idle clock once the router key verifies (`server.timeout(request, 0)`, `middleware/idleClock.ts`), leaving `UPSTREAM_TIMEOUT_MS` as the bound on a slow upstream, and restores the configured value as soon as an event-stream response's headers are out (a stream that goes silent past the timeout is still cut, as before) or after the last byte of any other body (Bun keeps the per-request value on the socket, so without the restore an idle keep-alive socket whose peer vanished would never be reaped). An integration test drives a real `Bun.serve` at a 1 s idle timeout: a late upstream answer and a late body behind early headers both reach the client (the second failed before the fix), a keep-alive socket is still reaped after a held response, and a silent stream is still cut.

### Documentation

- `09-deployment.md`: the `SERVER_IDLE_TIMEOUT_SECONDS` row says which requests are held off the clock, why, and when it is restored.

## [2.40.0] — 2026-10-19

### Changed

- `coverage(lifetime)` no longer walks every retained `usage_records` row. Its `pending` check is an anti-join against `usage_contributions`, whose predicate cannot stop early, so the lifetime window paid for the whole table on every summary (about 1.8 s at prod's 334k rows after #277 removed the other two scans; #275, part of #250). `usage_history_state` gains `banked_through_at` / `banked_through_id` (migration 0038, two nullable columns plus a CHECK that they are both NULL or both set): the `(created_at, id)` W through which every raw row at or above the retention horizon has a non-pending contribution. The backfill advances it, and only from a sweep that started at the top of the table, ended short of its limit and adopted no `legacy_overlap` row, which proves the whole table banked in one transaction; the check then scans only rows after W. NULL scans everything, as before, so an image rolled back across 0038 reads the same answers. In-contract `coverage` output is unchanged for lifetime and the named windows tested (with and without W), because every writer that takes the history lock admits a row's contribution in the same transaction, so a backdated row below W is never pending.
- **Out of contract:** a write that bypasses the history lock (hand SQL, a restore, or a 2.15.x replica during a rolling upgrade) can land an unbanked row at or below W. For a window reaching back past the raw-retention horizon on an install older than `RETENTION_USAGE_DAYS` (lifetime included), nothing reliably flags it until a cursorless sweep adopts it (normally the next rollup run; up to about two intervals after an aborted one), after which `legacy` does; a window wholly inside raw retention still sets `incomplete` via the raw-vs-history count. Remedy: `update usage_history_state set banked_through_at = null, banked_through_id = null`.
- `bin/bench-usage` gains a lifetime leg and `--lifetime-buffers-budget` (default 50,000): it banks the fixture's raw rows through the real backfill, rolls back, and judges the `r` and `c` buffers of the lifetime `pending` check. Measured on the 200k fixture: 5 buffers with the watermark floor, 401,095 with the floor removed. Skipped under `--no-explain` and on an empty table.

### Upgrade notes

- Migration 0038 `ADD COLUMN`s on `usage_history_state`, which takes an ACCESS EXCLUSIVE lock on that one-row table and may wait behind a long-running query at boot (as the 0025–0030 entries did). While the ALTER waits for that lock it queues history-lock admissions and coverage reads on old replicas behind it; no `lock_timeout` is set (0035 is the precedent).

### Documentation

- `08-observability.md` replaces the "deferred to its own migration" note with the watermark, its invariant, and the exact out-of-contract writers.

## 2.39.19 — 2026-10-19 (never tagged; first released in [v2.40.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.0))

### Fixed

- The Agent SDK subprocess for a Claude subscription no longer advertises the router-side working directory — and with it the Account's internal id — to the client's model. Every inference `query()` ran with `cwd` set to the Account's `CLAUDE_CONFIG_DIR` (`<CLAUDE_CONFIG_ROOT>/<account id>`), and the CLI stamps its cwd into the environment context it sends the model ("Working directory: …"), disclosing a router path and the Account id into whichever key holder's request landed on it, and misdescribing where the tools run — they execute on the *client* (issue #296). All inference launches (dispatch, idle/keepalive, the account test probe, the usage-gauge probe, model listing) now run in one shared neutral `<CLAUDE_CONFIG_ROOT>/workspace`, created at provisioning, baked into the image, and self-healed at spawn. Per-Account credential isolation is unchanged: it always lived in the `CLAUDE_CONFIG_DIR` environment variable, which the spawn fence still enforces (`env.CLAUDE_CONFIG_DIR` must be the Account's own directory; the fence's cwd rule now admits the neutral workspace beside it), and the guardian helper's child no longer `fchdir`s into the config directory. Login spawns still run in the Account's own directory — no model sees their output. A regression test asserts the advertised context contains neither the Account id nor the config-dir path, and that two Accounts launch into the identical workspace while keeping distinct config dirs. Upgrade note: the CLI names its transcript project directory after the cwd, so a session bound before this release resumes fresh once (its legacy transcript sits under the old account-id slug); failover still carries legacy transcripts until the retention sweep retires them, and new transcripts carry verbatim under the workspace slug — its path is identical on both Accounts, so the rewrite is a no-op.

### Documentation

- `07-security.md`: subprocess isolation — the neutral workspace cwd rule, the fence, and the regression gate.
- `11-anthropic-agent-sdk.md`: launch options, the scratchpad trap, the config-root `workspace/` bullet, and the session-carry row updated for the shared slug.
- `09-deployment.md`: `CLAUDE_CONFIG_ROOT` names the `workspace/` subdirectory.

## 2.39.18 — 2026-10-19 (never tagged; first released in [v2.40.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.0))

### Fixed

- Claude-subscription turns now deliver PDF (`document`) content blocks to the model instead of flattening them to transcript text. The SDK's input message is a Messages API `MessageParam`, which carries a `document` block exactly like an `image` one, so a base64 `application/pdf`, a `text/plain`, or a `url` source crosses the `query()` boundary as real content — live, Claude Code's Read tool reached the model as only "PDF file read: note.pdf (614 bytes)" and the model could not quote the file it was told about (#212). A `tool_result`'s nested documents hoist to sibling blocks like its nested images do, and the transcript line names how many of each follow. A source this transport cannot forward — a Files-API `file` id, which names a file uploaded to the client's own API account that the subscription's CLI cannot see, or a nested-`content` source — is omitted **by name** (`[document omitted: unsupported source type …]`), never silently, so the model can ask the client to extract the text.

### Documentation

- `11-anthropic-agent-sdk.md`: the prompt-fidelity rules now state that `document` blocks cross as real content, with the named-omission floor.

## 2.39.17 — 2026-10-19 (never tagged; first released in [v2.40.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.0))

### Fixed

- A client-cancelled Agent-SDK turn is recorded as a client cancel, not an upstream `502`. When Claude Code cancels an in-flight `/v1/messages` request itself — which it does around `/context` and other background requests — the SDK's transport answers the aborted launch with its own plain `Error("Operation aborted")` (stamped `errorClass: "aborted"`), which is neither an `AbortError` nor the signal's reason, so the cancellation attribution missed it and the throw fell to `claude-sdk:unclassified`: a `502` row under `outcome: upstream_error` and a circuit-breaker strike against an account that had done nothing wrong (seen live on 2.25.8, one such row 3.8 s into a request at the moment `/context` fired). The echo is now recognized as abort-shaped — only while the router's own composed attempt signal is actually aborted — and attributes to the first cause like every other wrapped abort: a client disconnect records the `499` `client_cancelled` row the HTTP relay already writes for a hang-up, leaving account health untouched; a deadline records a timeout. The same wording on a live signal is the SDK aborting on its own and stays an upstream error.

### Documentation

- `11-anthropic-agent-sdk.md` §9: the SDK's abort echo and its attribution rule, beside the classification table.

## [2.39.15] — 2026-10-19

### Fixed

- Reverts 2.39.14: a `cache_control`-marked text block no longer ends its turn's openai-responses `message` item. The split rested on the claim that Codex reads a cached prefix back only to an item boundary, and that claim is false: a byte-level repro showed Codex reads back only up to where an earlier request ended, wherever the item boundaries fall, and after the 2.39.14 deploy 41 developerz.ai review calls read 16.4% of input from cache, the same share as before (developerz-ai router `usage_records`, 2026-10-19). Every text block of a turn again merges into one item; the mark is still dropped, and the text-block schema strips it again. A test pins that a marked block does not split the item.

### Documentation

- `06-protocol-translation.md`: the lossy `cache_control` row no longer states an item-boundary rule.

## [2.39.14] — 2026-10-19

### Fixed

- Anthropic-ingress turns routed to a ChatGPT (Codex) account ended a message item at a text block's `cache_control` mark, on the premise that Codex reads a cached prefix back only to an item boundary. The premise was wrong and the change had no effect on cache reads; reverted in 2.39.15.

## [2.39.13] — 2026-10-18

### Fixed

- A reasoning model reached over openai-chat now shows its thinking to an Anthropic-dialect client. `delta.reasoning_content` / `delta.reasoning` (Qwen, DeepSeek, GLM, QwQ) was dropped toward `anthropic`, so a translated `/v1/messages` stream carried `message_start` and then only SSE keepalive comments for as long as the model thought. A comment is no event to an SDK reader, so a caller's silence policy read a healthy stream as dead: `qwen3.8-max` thought for 341 s before its first text delta (in-pod probe, 2026-10-18), and the developerz-ai router recorded 20 such `client_cancelled` streams on one account in three days (200–308 s, 0 output tokens), which the client surfaced as `provider stream idle` and `Failed to process successful response`. The text now becomes a `thinking` block signed with the router's `mar1:` tag, stream and non-stream, the same treatment a Responses reasoning summary already gets; every `anthropic → X` request translator drops it again on replay.
- An account test (the console's "Test now" and every scheduled background probe that runs through it) now sends its JSON body as `application/json`. The probe has no client to inherit a `content-type` from and sent none, so a strict upstream refused it: z.ai answered `400 Invalid request body: body: Input should be a valid dictionary or object to extract fields from` (prod, 2026-10-18), and a healthy account read as `invalid-request`.

### Documentation

- `06-protocol-translation.md` moves openai-chat reasoning toward `anthropic` from "dropped" to "router-signed thinking block", with the measurement.

## [2.39.12] — 2026-10-17

### Fixed

- Anthropic-ingress turns routed to a ChatGPT (Codex) account now carry a per-conversation prompt cache key. An Anthropic body has no `prompt_cache_key`, so `/v1/messages` traffic (Claude Code, developerz.ai) reached Codex with neither the field nor the `session-id` header: 17.4% of input read from cache over 7d on the developerz-ai router and 7.0% on a customer deployment, against 91–96% via minimax/qwen/kimi passthrough, with 43% of a growing conversation's later turns reading 0 on one account (prod, 2026-10-17). A translated request to a cache-keyed surface (`cacheKeyHeader`) with no caller key is now sent `sessionCacheKey` — a UUID-shaped SHA-256 of the router key id and the session key `body/session.ts` resolves, so it is as stable as sticky routing — in the body and as `session-id`. A caller's own key still wins; an unbound session sends none; no client value is sent verbatim. Without a client session header the key is the opening fingerprint's, shared by concurrent conversations with one opening; clients should send `x-session-id` (developerz.ai will).

### Documentation

- `05-routing-and-failover.md`, `06-protocol-translation.md` and `03-providers.md` describe the session-derived cache key and replace the "router never mints a key" rule.


## [2.39.11] — 2026-10-17

### Fixed

- A caller's `prompt_cache_key` now reaches a ChatGPT (Codex) account (#291). The openai-chat → openai-responses translator rebuilds the body field by field and had no slot for it, so `/v1/chat/completions` traffic routed to Codex reached the backend with no cache key: a customer deployment measured 16–22% of input read from cache on later steps of one turn — identical prefix, seconds apart — against 98.5% for the same turns via OpenRouter (prod, 2026-10-16). The field is carried verbatim (absent, `null` or `""` sends none; the router never mints one), as the first-party Codex CLI sends it (openai/codex `codex-api/src/common.rs` `ResponsesApiRequest`).
- The Codex surface is also sent the `session-id` header the backend derives cache affinity from (codex-rs `core/src/client.rs`: "ChatGPT derives cache affinity from the Responses session-id header"). A new `ResponsesEgressRules.cacheKeyHeader` names it once in `CODEX_RESPONSES_EGRESS`; `dataplane/egress/cache-key-header.ts` picks the value — the caller's `prompt_cache_key` on a translated request, the client's own `session-id` on a `/v1/responses` byte relay (where the trust-boundary allowlist used to strip it from real Codex CLI traffic), nothing when neither states one, and never over a driver header.

### Documentation

- `06-protocol-translation.md` lists `prompt_cache_key` among the carried fields and `cacheKeyHeader` among the surface rules; `03-providers.md` names the Codex `session-id` header. Account stickiness on `/v1/chat/completions` already keys on `x-session-id` (`body/session.ts`); a new integration test pins it on Codex accounts, with a headerless control that spreads.

## [2.39.10] — 2026-10-17

### Fixed

- The id-type parity test covers every usage dimension at runtime (#289, review follow-up to #288). `packages/db/test/unit/repositories/usage-filter.test.ts` claimed a new `UsageDimension` member without an `EXPECTED` case "is a compile error" — but tests are excluded from the typecheck (`packages/db/tsconfig.json` includes only `src`), so the `Object.entries` walk would have skipped a future dimension silently. The test now pins `EXPECTED`'s keys to `historyDimensions`' keys at runtime (`packages/db/src/repositories/usage-history-source.ts`, indexed by `UsageDimension` in typechecked source, so its keys track the union), and the comment states the actual guarantee instead of the compile-time fiction.

## [2.39.9] — 2026-10-17

### Changed

- Usage-summary review follow-ups (#284). The dimension-to-id-type mapping (`text` for the model column and the owner/tool buckets, `uuid` for the column dimensions) lives once in `dimensionIdType` in `packages/db/src/repositories/usage-filter.ts`, read by both id-probe call sites — the raw breakdown's `idsMatch` and the history `seriesQuery`. Spelled as an inline ternary at each site, a future text dimension added to one and not the other would bind text ids to `::uuid[]` and fail every read of it with 22P02; a new parity test walks every `UsageDimension`, renders both call sites' statements and fails the moment either disagrees (`packages/db/test/unit/repositories/usage-filter.test.ts`).
- `bin/bench-usage`'s default wall budget is the operator bound itself: `--budget-ms` now defaults to 60 s (was 240 s), the same bound `SERVER_IDLE_TIMEOUT_SECONDS` puts on a live summary, so a run the bench passes also survives the idle timeout. A loaded host inflates the wall leg and not the buffers, so raise `--budget-ms` there and read the buffers leg as the load-insensitive gate; the help text, the runner docstring and the spec say so.

### Fixed

- `bin/bench-usage` no longer counts spills as shared-buffer traffic. The EXPLAIN (ANALYZE, BUFFERS) parser matched `\bread=` anywhere in a plan line, so a spilled node's `temp read=` inflated the shared-buffer budget total — the load-insensitive leg overcounted exactly when a sort spilled. The read count is anchored on `shared`, the way the hit count already was (`apps/api/test/unit/bench/usage-summary-instrument.test.ts`).
- The observability spec now names what an operator sees past the 60 s idle bound — the listener closes the HTTP connection and the snapshot is aborted mid-flight, so the summary surfaces as a failed admin read, not a slow one — and this changelog's 2.39.6 entry and the spec state where the typed id probe actually rides: the outer `select` over the `facts` / `folded` / `labelled` CTE for history reads and the grouped select's `where` for raw current-period reads, never inside each facts-union arm (that is where the window/filter predicate rides).

## [2.39.8] — 2026-10-17

### Fixed

- `bin/bench-usage` marks a database fresh only after it creates it (#286, follow-up to #283). The exit drop gate's `fresh` was set from the `pg_database` probe before `create database`: another actor creating the same name in between failed the create, yet the `finally` still dropped a database this run never created. Ownership now begins at a successful create and the probe result no longer claims a database by itself; the whole probe → gate → create → body → exit-drop sequence moved into `withFixtureDatabase` in `apps/api/bench/usage-summary-lifecycle.ts`, pinned against an injected executor — the race fingerprint first — in `apps/api/test/unit/bench/usage-summary-lifecycle.test.ts`.
- `bin/bench-usage --drop-existing` authorizes only a database that existed when the run probed it (#286). The flag still reached the exit drop gate raw, so a `create database` that failed after a clean probe — another actor won the name — left `fresh` false yet the `finally` force-dropped the other actor's database. `withFixtureDatabase` now passes `dropExisting && !absentAtProbe` into `dropsOnExit`; `USAGE` and the gate's docstring state the authorization is probe-bound, and a raced-create-under-`--drop-existing` unit test pins zero drops.

### Changed

- `--reuse-db` together with `--drop-existing` is a documented composition, not a surprise: `--reuse-db` wins the seed decision (the existing seed is benchmarked as-is) and `--drop-existing` still authorizes the exit drop. `USAGE` states the precedence, the truth table pins the row, the live authorized-drop leg asserts the reuse fingerprint, and the authorized-reseed path (`--drop-existing` alone) is pinned at the seam (#286).
- The `bin/bench-usage` lifecycle tests hand `DATABASE_URL` to the harness subprocess through its environment instead of `--url` in argv, so a URL password cannot appear in the process list (#286).

## [2.39.7] — 2026-10-16

### Fixed

- `bin/bench-usage` no longer destroys a database it did not create (#283). The seed step truncated the usage tables of whatever database `--db` named and the `finally` block dropped it with `with (force)`, so pointing a run at a real database destroyed it without confirmation. A pre-existing `--db` database is now refused before anything touches it — no migrations, no truncate, no drop — unless the run carries an explicit flag: `--reuse-db` benchmarks the existing seed as-is (unchanged semantics, but its database now also survives the exit), and the new `--drop-existing` authorizes reseeding and dropping it. The exit drop fires exactly when the database was fresh or `--drop-existing` was passed, and never under `--keep-db`; both gates are pure functions in `apps/api/bench/usage-summary-lifecycle.ts` with a tested truth table, plus end-to-end refusal and authorized-drop assertions against throwaway databases.

## [2.39.6] — 2026-10-16

### Fixed

- Usage-summary performance at large history sizes (#250). The per-dimension series and the raw latency breakdown narrowed to the selected group ids with one `::text is not distinct from` OR-chain term per id: at the 100-row breakdown cap every retained row of a ~400k-row windowed facts scan paid up to 101 uuid→text casts and text comparisons, and the 101-id key series alone ran 59.5s exec (EXPLAIN ANALYZE, BUFFERS on the seeded fixture; 156,600 rows removed by that filter, group sort spilled). Id lists now bind as ONE typed array probe (`= any($n::uuid[])`, `text[]` for the model column and the owner/tool buckets, explicit `is null` for the null group) riding the grouped read's own `where` — the outer `select` over the `facts` / `folded` / `labelled` CTE for history reads, the grouped select over the raw table for current-period reads; the same statement measures 12.0s exec under the same host load, 1.3s client-side in a warm pass. Owner/tool reads joined the unnested key-label relation per fact row (~400k hash probes plus the bucket CASE per read) and spilled; the facts now fold to one row per key — per time bucket for the series — BEFORE the label join, so the join runs at ~775-row grouped cardinality and those spills are gone. Sums of sums are exact (`sum(bigint)` is numeric), so the wire rows are unchanged.

### Added

- `bin/bench-usage`: seeds the #250 fixture into a throwaway database, runs the real `readSummary` in its repeatable-read snapshot, re-runs every statement under EXPLAIN (ANALYZE, BUFFERS), and exits non-zero when the wall clock (default budget 240s; on the same harness against the same warm fixture the pre-fix build measured 149.7s wall and the post-fix build 43.9s — the cold pre-fix dump was 351.8s) or the total shared-buffer traffic (default 1.2M; ~0.95M measured, pre- and post-fix alike — the buffer leg guards scan volume, the wall leg per-row cost) crosses its budget. Deliberately not in `bin/check` — a timing gate on a shared runner flakes; the plan-shape pins live in the repository unit tests.

## [2.39.5] — 2026-10-16

### Fixed

- The packaged fast-mode profile check no longer depends on workspace SDK package links absent from the runtime image. Build the SDK manifest into `dist/libexec` before pruning and read it when the bundled server cannot resolve the SDK by package name. The CLI binary checksum, version and runtime calibration remain required. The v2.39.4 production enablement exposed the failure by falling back to SDK despite a matching staged CLI binary.

### Added

- A final-image profile gate for amd64 and an offline bundled-layout regression test, including missing/wrong manifest refusals. Unsupported arm64 remains SDK-only.
- Boot logs explicitly identify a verified direct HTTP transport; fallback warnings include a safe reason code so a configured flag cannot be mistaken for an active transport.

## [2.39.4] — 2026-10-16

### Fixed

- Claude fast credentials are read after concurrency admission, so expiry, rotation or deletion while queued cannot reuse a pre-queue token snapshot. SDK fallback releases the direct permit before acquiring its own capacity.
- Claude fast mode rejects successful HTTP responses without an SSE content type or body before forwarding client bytes. Proxy HTML/JSON errors become safe 502 responses and release the account permit without SDK retry.
- Nonstream fast responses reject malformed JSON frames, repeated message boundaries, duplicate/invalid block indices, deltas outside open blocks and unmatched block stops instead of reporting partial output as a successful completion. Streaming SSE remains byte-preserving.

### Added

- `bin/claude-trace fast --config-dir PATH --model MODEL`: opt-in MITM diagnostics of the real direct invoker, with a synthetic client tool round trip, cache usage, streaming completion and permit-release checks. Credentials are never captured; exact private request bodies remain opt-in and gitignored.

## [2.39.3] — 2026-10-16

### Fixed

- Production sweep: stop emitting router-made 4xx on requests an eligible account could serve (#274). A forced `tool_choice` beside `thinking` `enabled`/`adaptive` on anthropic passthrough is now rewritten to `thinking:{type:"disabled"}` and served instead of refused with a `TranslationError` 400 (538/wk on MiniMax-M3 since 2.37.3); the force is the contract, the reasoning dial yields, and a prose answer is still coerced to the forced tool downstream.
- A recovery probe answered with a `client-error`/`model-unsupported` now records the account **healthy** rather than a failed recovery, so a 4xx on the probed *request* no longer re-gates a reopened account (kept `qwen3.8-max` out of rotation ~44h, 10-13→10-15). The upstream judged the request, not the account.
- anthropic→openai-chat drops a client-sent `thinking`/`reasoning_effort` when the surviving `tool_choice` forces a tool, so reasoning models that reject forced tool choice in thinking mode (qwen) are served. OpenAI/Codex (`openai-responses`) are untouched.
- Upstream error bodies that are not JSON are now surfaced in the `upstreamMessage` log field (previously dropped), still passing through the tested redactor.

### Added

- `OPENAI_CHAT_THINKING_DEFAULT_MODELS` (comma-separated upstream model ids / `prefix*` globs, default empty): for a listed think-by-default model, a forced `tool_choice` on openai-chat egress is sent `enable_thinking:false`, so e.g. `qwen3.8-max` serves forced-tool requests instead of returning `tool_choice … not supported in thinking mode`. Dormant until set; the model is never changed. See `docs/research/thinking-and-tool-choice.md`.

### Changed

- The admin usage summary no longer runs an unwindowed history `coverage()` for window resolution (a cheap `clock()` read replaces it) and bounds the facts-source day range to the requested window, removing ~2–2.5 s of DB time per summary at production history sizes (#250; lifetime-window tail tracked in #275).
- The expected every-request `max_output_tokens` drop on Claude-Code→ChatGPT turns is no longer logged at `warn` (174 lines/hr of noise).
- Dependency refresh across the workspace (Sentry, Zod, Drizzle, SolidJS, Vite, happy-dom 21 and others); the Claude Agent SDK is held at its calibrated version and Babel 8 is deferred.

## [2.39.2] — 2026-10-16

### Fixed

- `bin/verify-version`'s changelog footer-link order check compared numeric triples only, so an rc section followed by its final release (`2.40.0-rc.1`, then `2.40.0`) compared equal and the gate refused the pair as out of order — blocking the rc re-spin flow `docs/RELEASING.md` documents. The order comparison is now full semver precedence (§11.3/§11.4): on equal cores a pre-release sorts before its final, and pre-release identifiers compare one by one, so `rc.1` ascends into `rc.2`; the final-before-its-rc reversal and exact ties are still refused. Pinned by tests; the rule is stated in the script comment, `RELEASING.md` and the observability spec (#267).

## [2.39.1] — 2026-10-16

### Fixed

- In the console's weekly-reports list, one row's **Resend** no longer disables every row's button: the busy state is tracked per week and rendered as `aria-disabled` + `aria-busy` with a click guard in place of `disabled`, so the acting row stays focusable and announces its in-flight post, the other rows keep working, and a re-click on the busy row issues no second POST (#270).

## [2.39.0] — 2026-10-16

### Added

- Opt-in `CLAUDE_FAST_MODE` for direct Claude subscription HTTP inference with account-scoped SDK credentials, preserved client tools/thinking/cache controls, SSE passthrough, quota reporting and SDK fallback before inference. Disabled by default; SDK retains login and refresh ownership. Calibrated for CLI 2.1.301 and Bun 1.4.2.
- `bin/claude-trace`: isolated MITM workflows for TTY, print, SDK conversations, subagents and compaction; redacted summaries, offline integrity verification and local TLS/header-order comparison. Wire findings and a pinned Dario deep dive are documented under `docs/research/`.

### Changed

- Upgrade Claude Agent SDK from 0.3.289 to 0.3.301.

## [2.38.0] — 2026-10-16

### Added

- The weekly usage report (#227) is delivered to a Discord incoming webhook (#229). After the report task stores the row, the same task claims it with a conditional `UPDATE ... WHERE delivery_status = 'pending' AND delivery_attempts = $read` and posts a rendered Discord embed — people and services tables truncated with "+N more" to named embed limits, a link to the filtered Usage view when `PUBLIC_URL` is set, and the report CSV as an attachment — then records `sent`. Only the latest period's `pending` row is ever posted by the task; older rows never burst through. Unset `USAGE_REPORT_DISCORD_WEBHOOK_URL` records `not_configured` with no network call. A 5xx or 429 retries on later ticks up to `USAGE_REPORT_MAX_DELIVERY_ATTEMPTS` (default 6, bounds 1-50); any other 4xx stops at once. Give-up or stop records `failed` with a redacted `last_error` and exactly one Sentry capture per failed period, tied to the persisted `pending` → `failed` transition. The embed and CSV carry only what the stored payload holds (owner, owner kind, tool, buckets, totals, top models, overflow key/pool names) — never account labels, never live state re-read.
- `POST /api/admin/usage/reports/:periodStart/deliver` re-sends a stored report (admin session + CSRF like the rest of the group). It claims the row the same way — a row already claimed by a concurrent tick makes zero requests — posts again even when the row is `sent`, writes one `usage_report.delivered` audit row per call, and returns `{ periodStart, deliveryStatus, deliveryAttempts, deliveredAt }`. Malformed or non-Monday period → 400; no row → 404 with no network call and no generation; unset env → `not_configured` with no network call. A failed re-send writes `failed` and a redacted `last_error` whatever the prior status and captures exactly once per failed call, surfaced as `200 { deliveryStatus: "failed" }` so the error handler never double-captures.
- The console's reports list (#228) gains a per-row **Resend** button that calls the endpoint and shows the returned status; the button states that it posts to the channel.
- Settings shows only whether the Discord webhook is configured (yes/no) and the last delivered time — never the URL.

### Security

- The Discord webhook URL is treated as a credential: `apps/api/src/logging/redact.ts` redacts it — token path segment included — across `discord.com`, `discordapp.com`, `ptb.`/`canary.` hosts, an optional `/api/v<N>/` prefix and `?wait=` / `?thread_id=` query suffixes, in log lines, HTTP error bodies, `usage_reports.last_error`, scheduler error text, the Settings task outcome and the captured Sentry event (message, breadcrumbs, extra). Env validation for the URL never echoes the value.
- `USAGE_REPORT_DISCORD_WEBHOOK_URL` now accepts only an `https` URL on `discord.com`, `discordapp.com`, `ptb.discord.com` or `canary.discord.com` whose path starts with `/api/webhooks/` — exactly the shape the redactor recognizes. An `http` URL, a proxied/foreign host or a wrong path is refused at boot, naming the variable and never echoing the value; previously any absolute URL passed, and a URL the redactor did not recognize would have leaked unredacted into `usage_reports.last_error`, log lines and Sentry captures.

## [2.37.10] — 2026-10-16

### Fixed

- A hand-edited Usage-page link with a non-ISO `from`/`to` (`?from=2026-10-01`) now falls back to the default 7-day window instead of reaching the API's `400` through the error boundary: the console's URL parser and the API's window schema gate on one shared ISO shape (`isoDatetimeSchema` in `@multi-ai-router/core`), so the two sides cannot drift apart (#258).
- The Usage page's custom-range inputs no longer hold stale dates after switching to a named window — the form clears them, so it never offers to re-apply a range the page has already left (#258).
- The `zai` price source records its 2026-10-15 vendor-page verification instead of reading `inherited` with `verifiedAt: null` — #256 read docs.z.ai on that date, and the provenance list said otherwise (#258).
- The weekly report's firing-window refusal never displays a slowest tick rounded onto the window itself: 13.4 minutes against a 13-minute window refused while printing "= 13", which reads as a window refused for being equal to itself. The display keeps one decimal (`13.4`), rounds up when the decimal also lands on the window (`13.04` shows `14`), and keeps `13.0` for a tick exactly equal to the window; the comparison stays exact (#258).

### Changed

- `apps/web/test/unit/UsagePage.test.tsx` (386 lines) split by concern into `UsagePageUrl` / `UsagePageTiles` / `UsagePageBreakdowns` / `UsagePageReports` over a shared mount harness — a pure move, no test logic changed (#258).
- The glm-5.3-flash pricing describe names the z.ai vendor list the row cites since #256, not the OpenRouter list its numbers originally came from (#258).

### Documentation

- `CONTRIBUTING.md` states the version-bump rule: an addition (a new price row, endpoint, env knob or provider) takes a minor bump; fixes, docs, tests and refactors take a patch (#258).
- `docs/idea/09-deployment.md` follows the refusal-message display rule.

## [2.37.9] — 2026-10-16

### Fixed

- Restored the missing `[2.37.0]`–`[2.37.4]` footer links in `CHANGELOG.md` — every section again names its release, and the whole footer list is back in ascending order (#265).

### Changed

- `bin/verify-version` now also reads `CHANGELOG.md`: a section since 2.25.0 (the start of the fully-linked era) whose footer link is missing or duplicated fails the gate, as do footer links out of ascending order — the 2.37.0–2.37.4 gap cannot recur silently.

### Documentation

- `docs/RELEASING.md` and `docs/idea/08-observability.md` record the changelog gate and why the footer link is part of the release checklist.

## [2.37.7] — 2026-10-16

### Added

- Tests closing the weekly report's remaining gaps (#252): exact per-row cache-token sums (distinct non-zero reads/writes, loud out-of-week rows proving the clip) and a ceiling-equal week read that must not throw in the database integration suite; the over-cap preview driven through `POST /api/admin/usage/reports/preview` with the CSRF token, asserting `400 report_too_large` and that nothing was stored; and a unit suite pinning the too-large message below and at the row cap.

### Changed

- At the `USAGE_REPORT_MAX_ROWS` ceiling (100000) the too-large failure now says building the week needs a code change instead of suggesting a raise boot would refuse; below the ceiling it still says to raise, naming the cap.
- The boot refusal for the report's firing window rounds the displayed slowest tick to whole minutes (the comparison stays exact) and names `USAGE_REPORT_INTERVAL_MINUTES` when a configured interval or jitter closed a window the defaults fit, `USAGE_REPORT_SETTLE_MINUTES` otherwise.
- The scheduler jitter default (0.2) is one exported constant, `DEFAULT_SCHEDULER_JITTER_FRACTION`, instead of four literals.
- A preview generated inside the upstream timeout says an attempt "would be missed in a stored report", not "is missed for good" — a preview stores nothing. `anchorOffsetMinutes` now takes only the schedule fields, keeping `maxRows` out of the schedule type.

### Documentation

- `docs/idea/08-observability.md` and `docs/idea/09-deployment.md` follow the refusal naming, the at-cap wording and the preview caveat.

## [2.37.6] — 2026-10-15

### Documentation

- `MiniMax-M3.1-Flash-Preview` stays deliberately unpriced (#254). The vendor's public price list (platform.minimax.io/docs/guides/pricing, read 2026-10-15) carries no row for the preview — MiniMax serves it from the coding plan, and the per-token figures that circulate for it are resellers' and aggregators', not the vendor's price. `services/cost/tables/minimax.ts` now pins this in `MINIMAX_UNPRICED`, a registry of deliberately unpriced models whose entries must keep looking up null (asserted in `test/unit/cost/account-prices.test.ts`), so the documentation cannot drift from the table: its tokens keep recording `costBasis = unknown` and roll up as unpriced until an operator override prices it.

## [2.37.5] — 2026-10-15

### Added

- `glm-5.3` joins the shipped `zai` price table (#253). The #217 model census found it served on the production router with no price, so its tokens recorded `cost_basis = unknown`. Rates are z.ai's own published list (docs.z.ai/guides/overview/pricing, read 2026-10-15): input $1.4, output $4.4, cached input $0.26 per Mtok, no cache-write price published. A coding-plan account reports the row as a `notional` attribution, as with every zai model.

### Changed

- The `glm-5.3-flash` row keeps its numbers and moves its citation from OpenRouter's reseller list to the vendor's own pricing page, which now lists the model at the same figures.

## [2.37.4] — 2026-10-15

### Fixed

- A forced tool a third-party vendor answered in text is now returned as the tool call. MiniMax treats `tool_choice` as a hint even with thinking disabled: given a forced tool it answers `end_turn` with a text block holding the JSON and no `tool_use` (live matrix, 2026-10-15), so developerz.ai's structured-output probe (`generateObject`: tool `json`, `tool_choice any`) still failed with "no content parts". For an Account whose driver declares `thinkingOnByDefault`, when the upstream body forces a tool (`tool_choice` `tool` naming X, or `any` with exactly one tool) and the answer has no `tool_use` block, the text, trimmed and optionally inside one json fence, is parsed; if it is a JSON object it becomes that tool's `tool_use` block (`toolu_` id, `stop_reason: tool_use`, other text dropped, usage kept). The object is not validated against the schema. Prose, arrays, truncated answers (`max_tokens`), `any` over several tools and Anthropic accounts pass through unchanged. A forced request to these vendors is buffered whole, a stream included, and re-emitted as a valid SSE sequence; this costs only their forced calls' time-to-first-token. It applies on `/v1/messages` and on the openai-chat translation, so `tool_choice: "required"` and `response_format` (the `router_structured_output` tool) get it too. Each coercion logs one `forced_tool_coerced` line (account, provider, streamed; no content).

## [2.37.3] — 2026-10-15

### Fixed

- A forced `tool_choice` (`any` or `tool`) on an anthropic request relayed to a vendor that thinks by default (MiniMax, Z.ai, Kimi, `anthropic-compatible`) now states `thinking: {type: "disabled"}` when the client stated no `thinking`. MiniMax ignores the force while thinking, so `@ai-sdk/anthropic` `generateObject` (developerz.ai's structured-output probe: tool `json`, `tool_choice {type: "any", disable_parallel_tool_use: true}`, no `thinking`) got `end_turn` prose and failed with "no content parts". An explicit `thinking` of `enabled` or `adaptive` beside a forced tool is refused 400 in Anthropic's error shape (`invalid_request_error`, "thinking may not be enabled when tool_choice forces tool use"), as Anthropic itself does, instead of being sent to a vendor that would ignore the force. Real Anthropic accounts are untouched and still relayed byte for byte, as is any body without a forced choice. This is the second passthrough body edit after the model name; it parses a body only when it contains `tool_choice` and the account's driver declares `thinkingOnByDefault`.
- An anthropic completion that carries a tool call now reads `finish_reason: "tool_calls"` on openai-chat (non-streaming and streaming) when the vendor wrote `end_turn` beside the call, as MiniMax does under a forced tool. It read `stop`, which an OpenAI client takes as the end of a plain answer.

## [2.37.2] — 2026-10-15

### Fixed

- openai-chat `response_format` (`json_schema`, `json_object`) on an anthropic-dialect account is carried instead of refused `400`. It travels as the standard forced-tool technique: one synthesized tool (`router_structured_output`) whose `input_schema` is the caller's schema, forced with `tool_choice {type: "tool"}` and thinking disabled. The tool's input comes back as `message.content` (a JSON string) with `finish_reason: "stop"` and no `tool_calls`, non-streaming and streaming (as `delta.content`). `response_format` beside the caller's own `tools` is refused `400` naming `tools`, a non-object schema root is refused naming the field, and a client tool named `router_structured_output` is refused as reserved. Caught on MiniMax-M3.
- A forced `tool_choice` (`"required"` or a named function) on an openai-chat to anthropic hop now states `thinking: {type: "disabled"}`. The `any` / `tool` choice was already sent, but a forced tool and extended thinking cannot share a request on this dialect, and MiniMax's endpoint ignored the force while thinking was on and answered in prose with `finish_reason: "stop"`, so the constraint was lost at the upstream rather than in translation.

### Changed

- `assertPlainResponseFormat` is removed: no hop refuses openai-chat `response_format` wholesale any more. `docs/idea/06-protocol-translation.md` rows updated.

## [2.37.1] — 2026-10-15

### Added

- Tests pinning that `POST /v1/messages?beta=true` and `POST /v1/messages/count_tokens?beta=true` — the query Claude Code sends — route, relay and account exactly like the bare paths (#214). Covered on a passthrough (Anthropic API-key) account against a mocked upstream and on a subscription account stubbed at the `SdkInvoker` boundary; the suite fails if routing ever matches the full URL instead of the path. No runtime change.
- An optional `bin/smoke` leg `messages.claude_code_turn` (#214). It replays the redacted Claude Code 2.1.299 main-turn capture (`apps/api/test/fixtures/claude-code/`) as a streamed request carrying an `x-claude-code-session-id` header, and passes on a well-formed SSE answer (`message_start`, at least one content block, `message_stop`). Optional, so it never decides the exit code. A test enforces the capture's public-safe shape: `metadata.user_id` is `"<user_id>"`, every system and user text is a placeholder, and the bytes carry no `@`, no non-loopback IP, no credential shape and no home path.

### Documentation

- `docs/idea/11-anthropic-agent-sdk.md` notes that Claude Code posts with `?beta=true` and that the route is tested.

## [2.37.0] — 2026-10-15

### Added

- Input tokens and Output tokens tiles on the Usage page. Input counts every prompt token the upstream read (uncached, cache reads and cache writes, which the router stores apart) and its note gives the cache-read count and hit rate; output includes reasoning tokens. The Notional spend note now says it is the subscription traffic priced at list rates.

### Fixed

- The Overview's "Get your first working key" panel no longer stays up forever on a deployment that never created a pool. `onboardingComplete` needs an account and a key; a key scoped straight to accounts is a working deployment, so a pool is no longer required for the walk to count as done.

## [2.36.0] — 2026-10-15

### Added

- Usage page filters (#228). Owner, Tool and Model multi-selects narrow every figure, breakdown and the Export CSV link. Options come from the unfiltered summary for the page's window (owners deduped by slug, a selected value missing from the capped table still shown and removable). The window, a custom range and the filters live in the URL as `window` or `from` and `to`, plus `owner`, `tool` and `model` repeated once per value; a deep link restores the view and a window the server would refuse falls back to 7 days. The client sends repeated params, never comma-joined ones.
- Owner and Tool in the Usage page's "Break down by" switch and leaderboards. An owner row shows its kind (`person`, `service`, or `unknown` for a key that names none) so a person and a service sharing a slug are two rows; `unassigned` renders under its own label, and a key that survives only as a tombstone carries a `retired` marker.
- An Unpriced attempts tile (a dash when the window predates measurement, never 0) and a read-only weekly reports list on the Usage page, showing each stored week with its delivery status (`pending`, `not_configured`, `sent`, `failed`). A failure's error text is not shown.

### Changed

- The unfiltered usage summary keeps its cache key `["usage", "summary", <window>]`, so the keys and accounts tables still hit the Usage page's cache; filters append a sorted segment only when one is set.
- `UsageRoute` is split (headline tiles, custom range, filters, reports list and URL state are components), `usage.ts` sheds its window types to `usage-window.ts`, and the ui-geometry fixture splits into `fixture.ts`, `fixture-usage.ts` and `fixture-time.ts` and carries the new required `byOwner`, `byTool` and `retired` fields. No API behaviour changes.

### Documentation

- `docs/idea/08-observability.md` ("Where the numbers appear", new "The Usage page") and `docs/KEYS.md` ("Where your usage shows") describe the page. The null-pool gloss in the web client's usage header now matches the documented meaning.

## [2.35.0] — 2026-10-15

### Added

- Weekly usage report (#227), generated and stored in-process. The `usage_weekly_report` scheduled task makes one report per UTC Monday-to-Monday week, once its anchor has passed (the latest Monday 00:00 UTC plus `USAGE_REPORT_WEEKDAY`, `USAGE_REPORT_HOUR_UTC` and `USAGE_REPORT_SETTLE_MINUTES`) and the last complete week has no row; three missed weeks make one late report for the latest week. It is stored in the new `usage_reports` table (migration 0037, unique `period_start`, inserted `ON CONFLICT DO NOTHING`, `delivery_status` text typed against a core union and starting `pending`); delivery is a later change. The payload has people, services and unknown-kind sections by owner x tool, the `unassigned`, `deleted` and `none` buckets, totals, top models, the overflow share per (service key, pool with an overflow account) with the key name, pool name and overflow provider, and caveats. METERED and NOTIONAL are separate fields, summed exactly, and an unmeasured unpriced count is `null`, not 0. It never carries an account label.
- `GET /api/admin/usage/reports`, `GET /api/admin/usage/reports/:periodStart` (`400` for a malformed or non-Monday date, `404` when absent) and `POST /api/admin/usage/reports/preview` (builds the last complete week, stores nothing; needs the CSRF token like every admin `POST`).
- `USAGE_REPORT_INTERVAL_MINUTES`, `USAGE_REPORT_WEEKDAY`, `USAGE_REPORT_HOUR_UTC`, `USAGE_REPORT_SETTLE_MINUTES`, `USAGE_REPORT_MAX_ROWS` and `RETENTION_USAGE_REPORTS_DAYS` (default 730). Boot refuses `RETENTION_USAGE_REPORTS_DAYS` below 14, by name: the task regenerates a missing last-complete week, so a row swept while its week is still the target would be generated again. Boot also refuses a schedule whose remaining firing window (the time from the anchor to the end of the week) is not longer than one slowest jittered tick plus a 5 minute margin, which could skip a week while the task reported success; `USAGE_REPORT_INTERVAL_MINUTES` is capped at a day. `USAGE_REPORT_MAX_ROWS` (default 50000) bounds the week read: over it the task fails, and the preview answers `400 report_too_large`, naming the variable, never a truncated report. The report's coverage states the real gap between the week's end and generation, the unpriced share is divided by attempts on measured days, and every line carries cache read and write tokens. The janitor sweeps `usage_reports` on the `period_start` instant, strictly.

### Changed

- The `scheduled_task` enum gains `usage_weekly_report` (one-way; an older image reading a run row under the new name is covered by the removed-task rollback test).
- `historySource` gains a named week read beside it (`readUsageWeekRows`, key x account x pool x model, no day dimension). The scheduler's re-export tail moves from `tasks/index.ts` to `tasks/exports.ts` to keep the registry under the file cap.

### Documentation

- `docs/idea/05-routing-and-failover.md` no longer claims overflow-served requests are marked in `UsageRecord` (there is no such marker) and says how the question is answered now: the report's overflow share, read against the pool's designation at generation time. Weekly report spec in `01`, `08` and `09`.

## [2.34.0] — 2026-10-15

### Added

- `GET /api/admin/usage` returns `byOwner` and `byTool` (#246). Rows are folded in SQL, before the breakdown row cap, from the key labels the service already loads (live keys plus tombstones), passed as one `unnest(uuid[], text[], text[], text[])` relation so a large key set costs four binds. The history, raw latency and per-row series queries share one bucket expression, so their group keys match. `byOwner` ids are `<ownerKind>/<owner>` with an `ownerKind` field (a person and a service sharing a slug are two rows; an owner with no kind uses the segment `unknown` and `ownerKind: null`); `byTool` ids are the tool slug. Three non-owner buckets are their own rows with `id: null`, `label: null` and a `note` of `unassigned` (key present, no owner or tool), `deleted` (key id with neither a live row nor a tombstone) or `none` (no key); the SQL tells them apart by sentinels outside the slug grammar, so their latency and series cannot collapse. `byKey` rows gain a boolean `retired`, true only for a key that survives solely as a tombstone. `coverage.breakdown.truncated` names `owner` and `tool` when capped. Owner and tool attribution follows each key's current label. `UsageDimension` gains `owner` and `tool`; the history and raw `breakdown` and `seriesByDimension` are overloaded so `owner` and `tool` require a key-attribution argument (an absent one throws), and `UsageDailyRepository.breakdown` is narrowed to the four column dimensions. `KeyLabel` gains `retired`. The `/recent` feed is unchanged.

### Documentation

- The `usage_records.pool_id` gloss now says it is null whenever no pool was in play, including an attempt that failed before an account was selected on a pool-scoped key, in the schema comment, the observability spec, the recent-feed and web wire-type comments and the repository types.

### Changed

- The Usage page's truncated-breakdown notice names Owner and Tool instead of "Other groups".

## [2.33.0] — 2026-10-15

### Added

- `GET /api/admin/usage/export.csv` (#226): the usage the summary shows, as a CSV attachment, with the same window and the same six filters. One row per UTC day x key x account x pool x model, read from the same sources and predicate as the summary totals, so each column sums to the summary. Header `day, owner, owner_kind, tool, key_name, key_prefix, pool, account, provider, model, requests, attempts, errors, tokens_in, tokens_out, cache_read, cache_write, cost_metered_usd, cost_notional_usd, unpriced_attempts`. Absent labels are empty cells; `unpriced_attempts` is empty before the measure started. Every text cell is guarded against spreadsheet formulas (a leading `=`, `+`, `-`, `@` or tab, their full-width forms, or the same lead after `;`, tab or `,`, gets a leading `'`; CR, LF, VT, FF, U+001C-U+001E, NEL, U+2028 and U+2029 inside a text cell become a space), because any router-key holder chooses the `model` string. No key value or ciphertext is ever written; `key_prefix` is the public display prefix. `USAGE_EXPORT_MAX_ROWS` (default 50000, 1..100000) is decided before the first byte: over it answers 400 naming the cap; the body then streams in chunks of at most 1000 rows or about 32K characters, yielding to the event loop between them, instead of one synchronous render. The file carries no ids and no coverage signal (stated in `docs/idea/08-observability.md`). The Usage page gains an **Export CSV** link built from the params the summary sends.

### Changed

- `KeyLabel` carries the key's display `prefix` (live row or tombstone). The window resolution shared by the summary and the export moves to `read-window.ts`.

## [2.32.0] — 2026-10-15

### Added

- `GET /api/admin/usage` filters by owner, tool, model, key, pool and account (#225). Each is a repeated query param (`?owner=a&owner=b`, never comma-split); values within one dimension are OR-ed and dimensions are AND-ed. `owner` and `tool` match a key's stored slug exactly, resolved to key ids from the live keys plus tombstones, so a purged key still counts; an owner or tool that matches no key returns zeros, never the unfiltered totals. `keyId`, `poolId` and `accountId` must be uuids (a malformed one is a 400). The predicate is applied inside every history source (legacy `usage_daily`, both v2 rollups, receipt contributions) and inside the raw latency, outcome and breakdown panes, so totals, series, breakdowns and `failures` agree; metered and notional stay separate and `unpriced` is filtered like every other measure. `coverage` stays unfiltered, which can only over-report `incomplete`. `filter` is a required argument on the history and raw usage repositories (`{}` = no filter), so a read that forgets to forward it fails to compile. Ids are lowercased; values are non-empty, NUL-free and at most 500 per filter. The usage label loader now reads live keys before tombstones, sequentially. `usage-filter.ts` (the array-bound predicate) is new. Before this, the params were silently dropped and a filter returned unfiltered totals. The `/recent` feed and the breakdown rows' own shape are unchanged.

### Changed

- `GET /api/admin/usage` now answers `400`, naming the key, for any query parameter outside `window`, `from`, `to` and the six filters. It was ignored before, which let a misspelled filter return unfiltered totals.
- `usage-read-repository.ts` and `usage-read-types.ts` are split by responsibility (`usage-tokens-since.ts`, `usage-token-spans.ts`); exports are unchanged.

## [2.31.0] — 2026-10-15

### Added

- A purged or deleted key keeps its attribution (#224). Migration `0036_key_tombstones` adds `api_key_tombstones` (`id, name, prefix, owner, owner_kind, tool, purged_at`; no value or ciphertext column). The janitor's revoked-key purge deletes the key and writes its tombstone in one statement, and `DELETE /api/admin/keys/:id` does the same in one statement, both stamped from the injected clock. The usage label loader names a key by its live row, else its tombstone, so `byKey` and the recent-attempts key subject keep the name (and the loader carries owner, owner kind and tool) instead of showing "deleted". The janitor sweeps tombstones at `RETENTION_USAGE_DAILY_DAYS` plus one day, since rollups age by whole UTC day and the tombstone must outlive the rollups it labels. Verification, reveal and the admin key list never read tombstones; the `GET /api/admin/usage` wire shape is unchanged. Keys purged before this release have no tombstone and stay "deleted"; there is no backfill.

## [2.30.1] — 2026-10-15

### Documentation

- `docs/KEYS.md`: the router-key runbook for operators and requesters (mint with owner, kind, tool and purpose; scope to a pool; client setup; planned rotation through Mint successor under a new name; a separate leaked-or-lost path that revokes first; revoke, including the per-replica `KEY_CACHE_TTL_SECONDS` bound and the `RETENTION_REVOKED_KEYS_DAYS` attribution window; hand back is revoke, never delete), the key, scope and capacity errors a key holder sees, and where per-key usage shows today. Linked from `README.md` and `docs/idea/04-api-keys-and-access.md`, whose revocation row now states the per-replica bound, as do the two revocation lines in `docs/idea/02-domain-model.md`. The per-key spend budgets row in `docs/idea/10-roadmap.md` gains its current-state reason. A test (`apps/api/test/integration/keys-runbook-docs.test.ts`) holds the file and both links in place, and checks every status/code pair in the runbook's error table against the error classes. Refs #230.

## [2.30.0] — 2026-10-15

### Added

- Unpriced traffic is counted instead of reading as $0 (#220). The attempt rollup gains `unpriced_attempts` (attempts with unknown cost that used tokens; NULL = not measured, never back-filled). The usage API reports `unpriced: { attempts, since }` on totals and breakdown rows, across the daily tables and the receipts query that answers `today`. Migration `0035_unpriced_attempts` adds the columns and records `unpriced_since` as the day after it runs; a window wholly before that date reads `attempts: null`, never 0. This differs on purpose from `router_cost_basis_total`, which also counts token-less failed attempts. Rolling back past 2.30.0 and upgrading again requires moving `usage_history_state.unpriced_since` forward past the last day the old image wrote, or those days read as measured.

## [2.29.0] — 2026-10-15

### Added

- `bin/ui-geometry`: a layout gate that drives pinned headless Chromium (Playwright, DejaVu fonts, deviceScaleFactor 1) against the built SPA, with the admin API answered by in-process route mocks (no router, database or provider involved), and fails the build when cost text or a cost block paints outside its cell or through a credential badge (`/accounts`) or into a neighbouring cell (`/keys`) at 1024, 1280 and 1440px (#223). It measures painted ink (a Range over the contents), not element boxes, so text overflowing a too-narrow flex item is caught; it also holds the badge background opaque and fails on any empty selector scope, the gap that let #94 undo the #62 fix with CI green. It runs as a CI job and has pure rule tests in `apps/web/test/unit/ui-geometry-rules.test.ts`.

### Documentation

- Corrected stale cost-column passages: the accounts table folds metered and notional spend into the usage cell (TrafficCell), and only the keys table has a Cost column of its own.

## [2.28.1] — 2026-10-15

### Fixed

- **A Codex spent balance is `credits-exhausted`, in a stream and over HTTP.** `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded` and `project_spend_limit_exceeded` (the four codes the Codex CLI maps to a fatal `QuotaExceeded`, openai/codex `codex-rs/codex-api/src/sse/responses_error.rs` at `f82e3659`) classified `codex:stream-error:other` in a stream and `rate-limited` on a `429`, so a spent account cooled down and was retried on a timer. A new `CODEX_QUOTA_CODES` list (`apps/api/src/providers/drivers/openai-oauth-stream-errors.ts`) feeds the stream hook (only from `response.error.code` of a frame whose own JSON `type` is `response.failed`, the one place the CLI reads them, and there even beside a root `code` or `error`; a type-only frame, a root `code` or `error`, a bare `error` event, or a frame typed only by its SSE event name is retried or skipped there, so each stays `server-error`) and two new HTTP rules in `openai-oauth.ts` that apply only on a `429`, as the CLI reads them (the CLI reads the `error` envelope only; the driver also reads the `detail` envelope it reads every Codex code from) (signal `openai-oauth:insufficient_quota`; the CLI's fifth 429 code, `organization_usage_limit_exceeded`, is left as `rate-limited`, since its name says a usage window). The account goes `exhausted`. The CLI never retrying these does not by itself make them permanent (it does not retry a usage limit either); their meaning does, a balance or a spend cap, as on OpenAI's API. No production frame was captured; the test frame is the shape the CLI's own test uses.
- **An oversized MiniMax in-body failure is no longer read as success.** A MiniMax body over the observation cap went through the salvage scanner, which kept no `base_resp`, so the driver hook saw no envelope and a `1008` (spent balance) on a 200 settled as a success. `base_resp.status_code` is now a salvage slot with its own 32-byte ceiling (`apps/api/src/services/usage/response-salvage-slots.ts`; the scanner is `response-salvage.ts`); the free-text `status_msg` is never kept, so a long one cannot push the code out, and a code over 32 bytes, or one that would cross a full budget, drops itself without evicting other evidence, is released first, before the optional `error` and `code`, when a required member needs room, and is lent to error evidence that needs the room and given back if that evidence drops anyway, rather than failing the salvage; a repeated `base_resp` (or `status_code`) replaces the earlier one, so the last wins, as in `JSON.parse` (for byte-identical keys; escaped keys are matched since 2.42.0); a malformed code is dropped, never failing the salvage, and when the frame shows one of two structural violations at depths 1-2 (a second value under one key, or a non-string value where a key or its colon belongs, as in `"status_code":0 1008` or `"base_resp":{...} {"status_code":1008}`), no code is kept from that frame, including one kept earlier. The scanner is not a JSON validator: other malformed frames (for example stray or doubled commas or colons, a wrong closer, errors inside arrays or deeper, bad literals; the full list is on #209) can still yield the code they contain; accepted; losing it reads as before the slot existed. Also fixed in the same scanner: a root key named like an `Object` built-in (`constructor`, `toString`) holding an object threw a `TypeError`; slot lookup now reads own keys only.
- **The attempt-failure log line redacts before it cuts.** `upstream attempt failed` cut the upstream message to `LOG_REASON_MAX_CHARS` and left redaction to the logger, so a credential across the cut could survive as a fragment. The HTTP path redacts earlier; the Agent-SDK path does not. Both log lines now share one redact-then-cut helper (`apps/api/src/services/dataplane/attempt-log.ts`). This also closes the same gap in 2.25.8's `upstream stream failure` line, whose 4,096-character window could keep a fragment once a long credential before it collapsed to `[REDACTED]`; that window is gone. Up to 64 KiB (the upstream error-body cap) the whole message is redacted before the cut, so every credential is matched with its own terminator and the words before a collapsed token are still logged. Past 64 KiB (an Agent-SDK message is not bounded by the upstream caps) the scan ends at the last whitespace before the 64 KiB mark; no credential's secret part spans whitespace (a `Bearer`/`Basic` gap comes before its token), so none can straddle the cut. A message with no whitespace at all in its first 64 KiB is one token nothing can safely be cut from, so only `…` is logged. A cut never splits a `[REDACTED]` marker, and the quote is re-redacted and pulled back until it fits, so the logger's own pass cannot push it past `LOG_REASON_MAX_CHARS`.
- **A userinfo password holding an unencoded `/` is scrubbed** (`postgres://u:p/ss@h`), in the server redactor (`apps/api/src/logging/redact.ts`) and the boot-path scrub (`packages/core/src/scrub-credentials.ts`). It is a new first branch beside the unchanged original pattern, so it only adds matches. It is bounded to 256 characters and stops at `:`, so redaction stays linear and cheap; neither its username nor its password crosses `?`, `#`, `&`, `=` or `"`, so it can never swallow the `password=` key of a query-string secret holding an `@` (`postgresql://db:5432/app?password=p@ss`), which the query-string pattern then redacts as before, nor run across a JSON field. A slash password holding one of those characters is not caught, as before, except base64 `=` padding just before the `@`. In the boot-path scrub the padding is not allowed right after a key name of its key=value pattern (`jdbc:postgresql://h:5432/db;password=@S` stays that pattern's), since that pattern anchors on a word boundary rather than `?` or `&`. Price: a URL with a port and an `@` later in its path (`https://host:8080/a@b`) loses its host.
- **The boot-path credential scrub is linear.** `scrubCredentials` carried the two quadratic shapes 2.25.8 removed from the server redactor; on this host the old code took 12.7 s on the new cost case's inputs (64 KB of `a-`, 64 KB of `eyJ-`, 72 KB of `eyJaaaaa-`, and the `://` runs), and over a minute on the first alone under heavy load. The scheme now stays outside the userinfo match (a linear lookbehind still requires the real scheme `main` required, so `x_y://a:password=@S` stays the key=value pattern's), and the JWT header is bounded with a lookbehind-anchored long-header pattern beside it. Timing cases in `packages/core/test/unit/scrub-credentials.test.ts`. Price, as on the server: a JWT whose header is over 512 characters and is glued straight after `-`, `_` or a letter is no longer scrubbed by this boot-path backstop.
- Not changed: the original userinfo branch can still match across a JSON field boundary (`"url":"http://h:1","note":"x@y"`). That only mangles log text and leaks nothing; excluding `"` from it would let a password containing `"` through, and a scrubbed line costs less than a leaked one.
- Tests: `test/unit/dataplane/attempt-log.test.ts` (new), `test/unit/redact.test.ts`, `packages/core/test/unit/scrub-credentials.test.ts`, `test/unit/providers/openai-oauth-stream-errors.test.ts`, `test/unit/providers/openai-oauth.test.ts`, `test/unit/services/usage/response-observer-codex.test.ts`, `test/unit/usage/response-salvage.test.ts`. Refs #206.

### Documentation

- `docs/idea/03-providers.md`: an `openai-oauth` row in the credits-exhausted signal table. `docs/idea/05-routing-and-failover.md`: the quota codes and the `base_resp` salvage slot in the in-stream row. `docs/idea/07-security.md`: slash passwords in the value-shape list. `docs/idea/08-observability.md`: `upstream attempt failed` scrubs before it cuts. `docs/idea/09-deployment.md`: the salvage members and the lent 32 bytes in `UPSTREAM_RESPONSE_OBSERVATION_MAX_BYTES`.

## [2.28.0] — 2026-10-14

### Added

- **Structured output is carried from openai-chat onto openai-responses.** `/v1/chat/completions` with `response_format` against a Responses account (ChatGPT/Codex `openai-oauth`, or `openai-api` on Responses) was refused `400 translation_failed` ("this build translates no structured-output constraint onto another dialect"; production, 2026-10-14, `gpt-6-luna`), although the Codex backend honours `text.format`. It is now translated (`shared/structured-output.ts`): `{type: "text"}` / absent → no constraint; `{type: "json_object"}` → `text.format: {type: "json_object"}`; `{type: "json_schema", json_schema: {name, schema, strict?, description?}}` → `text.format: {type: "json_schema", name, schema, strict?, description?}`, every value verbatim. `name` is validated as OpenAI does (`^[a-zA-Z0-9_-]{1,64}$`) and defaults to `"response"` when omitted, since Responses requires one. A malformed `response_format` (no `json_schema` object, a bad name, no `schema`, a non-boolean `strict`, a non-string `description`, an unknown `type`) is still a `400` naming the field, never the value. Every other crossing (openai-chat → anthropic, openai-responses → openai-chat / anthropic) still refuses structured output, and `stop` is still refused toward Responses, which has no stop parameter.
- `glm-5.3-flash` is priced in the `zai` table at OpenRouter's list (read 2026-10-14): input 0.15, output 0.50, cached read 0.03 USD per Mtok. Before this it priced as unknown. `gpt-6-luna` already had a row (OpenAI card, 0.10 / 0.50 / 0.01), so that row is unchanged.

### Changed

- A Responses `refusal` part reaches an openai-chat client in Chat's own refusal field: `message.refusal` collected, `delta.refusal` streamed. Before this it was joined onto `content`, which a structured-output caller would then fail to `JSON.parse`. A refusal-only answer is `content: null` plus `refusal`, with `finish_reason: "stop"`. Anthropic clients still get the refusal as text.

## [2.27.0] — 2026-10-14

### Added

- `ADMIN_OIDC_REQUIRED_CLAIMS`: claim-based admin OIDC admission, IdP-agnostic. Comma-separated `name=value` pairs (e.g. `kind=dev_user`), every one of which the **verified** ID token must satisfy: a string claim exactly equal to the value, or an array claim containing it (case-sensitive). A missing claim, or one of any other shape, is rejected. The OIDC block now needs `ADMIN_OIDC_ADMIN_EMAIL`, `ADMIN_OIDC_REQUIRED_CLAIMS`, or both; neither is a boot error naming both, and a malformed pair (`kind`, `=x`, `kind=`) fails boot. With both set, both must pass, so adding claims to an email-allowlist deployment only narrows it. Email-only configurations behave exactly as before. `email_verified: true` is still required, a claim rejection is a `principal` failure with the same log line and `admin.login_failed` audit row as an email mismatch (naming the claim, never the token's value), and it is still one admin principal. Setting it alone trusts the IdP's own user gating; see `docs/idea/13-admin-oidc.md`.

### Changed

- ID-token claims beyond the standard ones are now kept on the verified payload instead of being stripped at parse time, so the claim gate reads the signed token, not a second decode.

## [2.26.1] — 2026-10-14

### Fixed

- A pool-scoped key's pools are tried in the order they were listed, as the spec promises (#221). The order was never stored: the scope table had no position and its reads had no `ORDER BY`, so an index scan could return pools by id and silently swap a primary pool with its fallback. Migration `0034_pool_scope_position` adds `position` (default 0, so a previous release's insert still works) and backfills the order a sequential read returns today (on a large table read through the `(api_key_id, pool_id)` index, keys switch from pool-id order to the backfilled physical order). A key whose scope the previous release edited after the upgrade ties at position 0 and should be re-saved.

## [2.26.0] — 2026-10-14

### Added

- Router keys carry four optional attribution labels: `owner`, `ownerKind` (`person` | `service`), `tool` and `purpose` (#219). They are set on create, cleared with `null` on PATCH, and filterable with `GET /api/admin/keys?owner=<slug>&tool=<slug>`. The console form edits them, the Keys table shows `owner / tool` with filter chips, and a **Mint successor** action prefills a rotation (never the key value). An owner is a label for usage attribution, not a router user. Request authentication is unchanged. Migration `0033_key_attribution` adds nullable columns only, so existing keys keep working. A key `name` or `purpose` containing U+0000 is rejected with `400`.

### Changed

- `GET /api/admin/keys` validates its query strictly: an unknown parameter now answers 400 instead of being ignored (#219).

## [2.25.8] — 2026-10-12

### Fixed

- **An in-stream Codex error is classified from its code, so a request-shaped refusal no longer cools the account.** A `response.failed` event or a bare `error` event inside an HTTP 200 stream was read as a fixed `server-error`; three in a row cooled the account and the router answered its own `429` (production, 2026-10-11). The `openai-oauth` driver now installs `responseObservation.inspectPayload` (`apps/api/src/providers/drivers/openai-oauth-stream-errors.ts`), pure and stream-only (the HTTP `rules` are unchanged). It returns `null` for any frame whose type (`payload.type ?? event`, as the protocol reader reads it) is not `response.failed` or `error`. Otherwise the code decides (top level, then `error.code` / `response.error.code`); only when there is no code is the nested error object's `type` read, and only for the limit and deactivated codes (the HTTP rules' lists; unlike them, a code present always decides) (`invalid_request_error` is OpenAI's catch-all type, carried by account-level refusals too, so a type never marks a refusal request-shaped). The flat event's own `type` is never read. The closed list: `invalid_prompt`, `invalid_request_error`, `context_length_exceeded`, `unsupported_parameter`, `unsupported_value`, `invalid_json_schema` → `invalid-request` (outcome `client_error`, no breaker strike); `usage_limit_reached`, `rate_limit_exceeded` → `rate-limited` (the breaker trips on the first hit, with an estimated backoff); `account_deactivated` → `credits-exhausted` (`exhausted`); any other code, or no code → `server-error`, as before. The driver's HTTP rules import the same limit and deactivated lists.
- **A frame past the observation cap keeps its error.** Codex echoes instructions and tools into `response.failed`, so a large prompt pushed the frame through the salvage scanner, which dropped `response.error` and with it the code (`apps/api/src/services/usage/response-salvage.ts`). Root `error` and `code` and `response.error` are now kept when small; an error member over a quarter of the cap, or one that would cross the cap, is dropped, and a required member that needs the room evicts kept error members first, so error evidence can never fail the salvage: the frame still reads as a failure (`server-error`), never as success.
- **The usage row records which error it was.** `errorClass` is the driver hook's signal when a hook answered (`codex:stream-error:<listed code>` or `codex:stream-error:other`; MiniMax's existing in-body hook now records its closed `minimax:base_resp-<code|unknown>` there too), and `upstream_protocol_error` when none did. `relay-terminal.ts` accepts a hook signal only in the `<driver>:<rule>` shape, which bounds the `error_class` label's charset and length and turns an upstream sentence into the protocol default; cardinality rests on each hook building its signal from a closed list, as both do. Codex in-stream rows' `outcome` follows the classification (`client_error`, `quota_exhausted`, `credits_exhausted` or `upstream_error`) instead of always `upstream_error`.
- **The upstream's words are logged once, safely.** A new `upstream stream failure` warning (`logStreamFailure`, `apps/api/src/services/dataplane/attempt-log.ts`) names `accountId`, `errorClass` and `upstreamMessage`: the hook's reading of the message, redacted first (only the part that can be kept, plus 4,096 characters, so a credential straddling the cut, a ChatGPT access token included, is matched whole) and then cut to the operator's `LOG_REASON_MAX_CHARS`. It is written after the breaker update and the usage row, and the message never reaches a usage row.
- **Two log-redaction patterns no longer backtrack quadratically** (`apps/api/src/logging/redact.ts`). The URL-userinfo pattern no longer matches the scheme (it stays in the text), and the JWT pattern bounds its header segment to 512 characters, with a second, lookbehind-anchored pattern for longer headers (a DPoP proof's key, an x5c chain). A userinfo URL with an empty username (`redis://:password@host`) is now scrubbed too. Before, a long `a-a-a-…` run took about 3 s per 16 KB and an `eyJ-eyJ-…` run about 13 s per 64 KB on the event loop; 64 KB of each now takes at most about 0.1 s. A userinfo URL behind a scheme of any length is still scrubbed. This applies to every value redacted by `apps/api/src/logging/redact.ts` (logs and client-facing error bodies), not just the new line. A long-header JWT glued straight after `-`, `_` or a letter is not matched, the price of staying linear.
- Tests: `test/unit/providers/openai-oauth-stream-errors.test.ts` (the closed list, both wire shapes, nested `type`, frame-type precedence, the non-error early return), `test/unit/services/usage/response-observer-codex.test.ts` (observer facts, `errorClass` through `relay-terminal` for Codex, MiniMax and a hookless driver, the signal-shape guard), `test/unit/dataplane/codex-stream-warn.test.ts` (passthrough: three refusals in both shapes leave the account active, three unknown codes cool it, the bounded warn line) and `test/unit/dataplane/codex-stream-translated.test.ts` (the production shape, a translated non-streamed `/v1/messages`: three refusals, a frame past the cap, an error too large to keep, a credential across the cut).

### Documentation

- `docs/idea/05-routing-and-failover.md`: the in-stream refusal row (code then nested type, the salvage rule, what each class does to the account).
- `docs/idea/08-observability.md`: `errorClass` is a closed signal, never a message; the `upstream stream failure` line.

## [2.25.7] — 2026-10-11

### Fixed

- **Codex backend refuses tool-schema `pattern`s containing a regex lookaround.** A new `stripLookaroundPatterns` flag on `ResponsesEgressRules` (`apps/api/src/services/translate/shared/responses-egress.ts`) is `true` on `CODEX_RESPONSES_EGRESS` (`apps/api/src/providers/drivers/openai-oauth.ts`). On a translated request to that surface, `apps/api/src/services/translate/shared/schema-lookarounds.ts` removes every `pattern` containing a lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`; a named group `(?<name>…)` is not one and is kept) from each tool's `parameters`, walking `items` (object and array form), `additionalItems`, `unevaluatedItems`, `prefixItems`, `additionalProperties`, `unevaluatedProperties`, `propertyNames`, `contains`, `contentSchema`, `not`, `if` / `then` / `else`, `anyOf` / `oneOf` / `allOf`, and the subschema values of `properties`, `patternProperties`, `$defs`, `definitions`, `dependentSchemas` and `dependencies` (its property-list arrays are kept as they are). Data keywords (`default`, `enum`, `examples`, `const`) are never entered; `patternProperties` regex keys are out of scope. Each removal is reported by tool name and schema path (a `patternProperties` entry by index), never by value, through the existing "translation dropped fields" warning. The walk never mutates its input (the parsed source is reused for later failover candidates), keeps a property named `__proto__`, returns the original object when nothing changed, skips the walk for a tool whose serialized schema holds no lookaround anywhere, and refuses a walked schema nested deeper than 64 levels, or walked schemas holding more than 10,000 subschemas across the whole request, with a `400`, so the walk's CPU per request is bounded. The flag is part of the conversion-cache key (`egressKey`, `apps/api/src/services/dataplane/translate-body.ts`). Same-dialect `/v1/responses` is relayed untouched (non-negotiable 10). Tests: `apps/api/test/unit/translate/schema-lookarounds.test.ts` (each lookaround form, named groups kept, every walked keyword with its reported path, data keywords kept, `__proto__`, the depth bound, the request-wide node bound, exact output with only the reported patterns removed, no mutation, report contents), `apps/api/test/unit/translate/responses-egress-rules.test.ts` (surface flags; the strip through the translators), `apps/api/test/unit/dataplane/translate-body.test.ts` (cache key), and `apps/api/test/integration/codex-translate.test.ts` (`/v1/messages` and `/v1/chat/completions` to a mocked Codex account send no lookaround upstream; a same-dialect `/v1/responses` body reaches the upstream byte-identical).

### Documentation

- **`docs/idea/06-protocol-translation.md`**: the "Surface rules" table gains `stripLookaroundPatterns`; the "Known lossy edges" table gains a row listing the walked keywords and what is out of scope; the "Tool and function calling" table names the strip under "Dropped and reported". **`docs/idea/03-providers.md`**: both `openai-oauth` rows (the summary row and "Translated bodies") name the strip. Refs #187.

## [2.25.6] — 2026-10-11

### Fixed

- **`bin/smoke`: a malformed reply on an informational leg is proven not to gate the run.** A new integration test drives all eight legs with well-formed `/v1/messages` replies and malformed `/v1/chat/completions` (`choices: [null]`) and `/v1/responses` (`output: [null]`) replies: the run resolves, both informational legs are FAIL `malformed-body`, and the exit code is `0`. It goes red if the chat grader's null-element guard is removed. `gradeResponses` now rejects the whole body when any `output` element is not a `{type}` object (it used to skip bad elements, so `[null, {type:"function_call"}]` passed). The `legs.ts` header names `run.ts` as the reader of the legs.
- **Tool-call tests that can fail.** The `openai-oauth` forced-tool test now sends `temperature` and `top_p`, so its "absent upstream" assertions fail if `CODEX_RESPONSES_EGRESS` stops stripping them. The reasoning-shape cases again assert the usage row's `outcome` and `costBasis` (2.25.5 had relaxed them to a row count) and now check the client body (`stop_reason`, and the `tool_use` id `call_1`). The chat-completions stream case asserts the tool name and id, and both chat cases pin whether a stream was sent upstream. The `openai-oauth` forced and `any` stream cases assert the upstream `tools` and `tool_choice` and the client `tool_use` id.

### Documentation

- **`docs/idea/06-protocol-translation.md` and `docs/idea/03-providers.md` separate the two edges.** `temperature` / `top_p` are forwarded on `openai-api` and rejected by the upstream when reasoning is on; the Codex path strips them (with `max_output_tokens`) from every translated request, reasoning on or off. `text.format` / `response_format` other than plain text is refused on every cross-dialect hop (a same-dialect body is relayed untouched), so a call that will be translated must carry it as a forced tool call. The GPT-6 row now says how `openAiEffortFromAnthropic` produces a level (a client's explicit effort passes through; an `enabled` budget is bucketed; `adaptive` and `disabled` produce no level). `docs/idea/08-observability.md`: the GPT-6 long card applies once the prompt including cache tokens reaches 272,000.
- **Release notes for 2.24.0 to 2.25.5 corrected.** 2.25.5 no longer lists a fix that did not ship, no longer presents the pre-existing `openai-api` sampling assertions as new, and no longer claims the router never emits a `reasoning_effort` value. 2.25.4 no longer claims the casts in `grade.ts` are gone. 2.25.2's documentation line and 2.25.1's subprocess and malformed-body lines say what shipped; 2.25.4's "total graders" claim is scoped; 2.25.3's long-card threshold counts cache tokens. 2.25.0 no longer names a file added in 2.25.4, and restores its `docs/clients.md` pointer. 2.24.0 no longer duplicates the 2.25.0 entry, and the duplicate 2.25.3 heading is removed.

Refs #183, #194, #196, #198, #199.

## [2.25.5] — 2026-10-11

### Fixed

- **Test coverage and claims for the tool-call integration tests (`apps/api/test/integration/openai-tools.test.ts`).** The four primary cases — forced tool, `tool_choice: any`, tool-result follow-up, parallel function calls — now each carry a non-stream and a stream variant on the `openai-oauth` path (the tool-result and parallel cases were non-stream only at 2.25.2). Each case now runs in both reasoning shapes (absent and `thinking: {type: "adaptive"}` plus `output_config: {effort: "low"}`) instead of only the forced case. Fixtures now use a distinct item id (`fc_*`) and call id (`call_*`), so a translator that mints the client `tool_use.id` off the item id rather than the `call_id` is detected. The streamed tool_use frame is parsed to assert the `tool_use.id` is `call_*` and that the `input_json_delta` frames accumulate into the arguments. The parallel stream case asserts two `content_block_start` blocks with distinct ids and per-block `input_json_delta`. The `/v1/chat/completions` case into a Responses-speaking account mocks a JSON Responses reply (was SSE) and asserts `content-type: application/json`, `choices[0].message.tool_calls[0]` with `id = call_*`, and `finish_reason: "tool_calls"`. The forced-tool test on `openai-api` already sent `temperature` and `top_p` and asserted they reach upstream (unchanged). The `openai-oauth` any-stream test asserts a `content_block_start` of type `tool_use` (substring checks; the `openai-api` stream cases likewise). The tool-result follow-up drops its forced `tool_choice` and asserts that the upstream `input` carries `function_call` (with `call_id`, `name`, `arguments`) before the `function_call_output`. Every test asserts exactly one `usage.rows` row. The header and a chat-completions comment that asserted "the openai-responses dialect always streams" and "SSE regardless" are corrected to the actual split (`openai-oauth` forces a stream; `openai-api` does not). The forced-tool OAuth test was recording its assertions as if the request body sent `temperature` / `top_p`; the request body never sent them, so the assertions could not fail — the assertions stay and pin the no-injection rule, while the openai-api test exercises the actual field path.

- **Mutation probe recorded.** Changing `toolChoiceToOpenAiResponses` (`apps/api/src/services/translate/shared/tools.ts`) to return `"auto"` for an object choice makes the three forced-tool tests that assert `tool_choice` fail; the mutation was reverted. No source file changed in this version.

### Documentation

- **`docs/idea/06-protocol-translation.md`.** The "Tool calls against GPT-6" row dropped the false parenthetical "(the only shapes Anthropic sends here)" and its unclosed bold. The `temperature` / `top_p` row was rewritten but still tied the structured-output rule to the sampling-field rule; 2.25.6 separates them.

- **`docs/idea/03-providers.md` points the `openai-api` and `openai-oauth` rows at the two edges.** Both rows now state that `temperature` / `top_p` are rejected on reasoning-on Responses (Codex drops at the egress; `openai-api` forwards verbatim and lets the upstream refuse), and that `response_format: json_schema` is refused across dialects, so a structured call must arrive as a forced tool call. The `openai-oauth` row was previously silent on both.

- **CHANGELOG 2.25.2 entry made accurate.** The 2.25.2 description now matches what the file actually delivered (forced + `tool_choice: any` cases in both non-stream and stream variants; tool-result follow-up and parallel cases on non-stream only; reasoning-shape exercise on the forced case only). The false "Each non-stream case is repeated as a stream case" claim is removed and "Reasoning shape is exercised twice" is qualified to the forced case.

Refs #182, #193, #196.

## [2.25.4] — 2026-10-11

### Fixed

- **`bin/smoke` second follow-up from the #192 review.** The OpenAI-shape graders (`/v1/chat/completions`, `/v1/responses`) do not throw on the listed shapes: each is FAIL `malformed-body`, not a throw that escapes `driveLeg` and rejects `runLegs`. A `finish_reason` or `error.message` that cannot be coerced to a string still throws, and the `driveLeg` backstop reports it as FAIL `malformed-body:<error>`. Not every malformed shape is caught at this version: a `/v1/responses` `output` mixing a bad element with a `function_call` still passed (fixed in 2.25.6), and the elements of `tool_calls` are not inspected. Every documented malformed shape is covered — `{"choices":[null]}`, `{"choices":[{"finish_reason":"tool_calls","message":{"tool_calls":null}}]}`, `{"output":"x"}`, `{"output":{}}`, `{"output":[null]}` and `{"output":null}` — and a `driveLeg` try/catch catches any throw the type guards let through (a body whose `stop_reason` is a non-coercible object, used in a template literal) so the runner reports FAIL `malformed-body:<error>` and `runLegs` still resolves for the remaining legs. The reasoning leg no longer double-emits `missing-tool-use`: the `end_turn` cases return exactly `stop-end_turn,missing-tool-use` (no tool_use block) or `stop-end_turn` (a tool_use block with the expected name is present). Process-level tests spawn the `bin/smoke` wrapper with `--key=abc` and `--url http://127.0.0.1:1 --model m --key-env mar_live_x` and assert exit `64` and that neither stdout nor stderr contains the typed value, and a connection-refused test confirms every required leg is INCONCLUSIVE with a non-`key-unset` reason and the exit code is `2`. The reasoning leg's upstream body is asserted to carry `tools`; the rendered report contains `thinking=no` for a leg that came back without a thinking block. The dead `responses_function_call` case in `buildChatCompletionsBody` is gone (the `/v1/responses` leg's expectation never reaches the chat-completions body builder). `apps/api/smoke/grade.ts` stays under the 300-line ceiling with the OpenAI graders split into `apps/api/smoke/grade-openai.ts`. Type casts on parsed response bodies remain in `grade.ts` and `grade-openai.ts`; the shape guards that run before them are what make a malformed body FAIL, not the casts. Refs #183, #189, #192, #194.

## [2.25.3] — 2026-10-11

### Added

- **GPT-6 price rows.** Four new entries in `apps/api/src/services/cost/tables/openai.ts` — `gpt-6-luna`, `gpt-6-sol`, `gpt-6.1-sol` and `gpt-6-astra` — in the same `tiered(...) at LONG_CONTEXT_FROM` shape the GPT-5.6 rows use. Standard card: input / cached input / cache write / output USD per 1M tokens, with recorded source evidence from the model pages under `https://developers.openai.com/api/docs/models/`, read 2026-10-10; no fresh verification is implied. Shipped long card: 2× input and cache, 1.5× output. Separately, the router convention replaces the standard card for the whole request at total prompt (`tokensIn + cacheReadTokens + cacheWriteTokens`) >=272_000, including cache reads and writes (the same threshold the GPT-5.6 rows already use); this is not a claim of verbatim agreement with those pages. Both `openai-api` and `openai-oauth` read the one table, so the new rows cover metered API traffic and the connected ChatGPT subscription. The unit suite (`apps/api/test/unit/cost/estimate.test.ts`) pins the three documented arithmetic cases on `gpt-6-luna` (200k + 200k = 0.120000, 1M + 1M = 0.950000 on the long card, 300k in and no output = 0.060000) and pins `gpt-6.1-sol` on an `openai-oauth` subscription as `notional` with a non-null cost. The unit suite (`apps/api/test/unit/cost/account-prices.test.ts`) pins `unpricedModels` reporting none of them as `missing_rate` on either surface, and still flags `gpt-reserve` and `codex-auto-review` as unpriced. `PRICE_SOURCES` is unchanged (`openai` keeps `verifiedAt: null` and `inherited(...)`): the older OpenAI rows in the same table were not re-read for this change and keep their inherited evidence, and only the four GPT-6 rows above carry a recorded page read. The diff touches no file under `apps/api/src/services/models/windows/` and not `apps/api/src/services/cost/provenance.ts`. Docs: `docs/idea/08-observability.md` "Cost estimation" gains a paragraph that names the four models, their provenance page and date read, and the long-context rule.

## [2.25.2] — 2026-10-11

### Added

- **Tool-call integration tests through the OpenAI drivers.** New `apps/api/test/integration/openai-tools.test.ts` covers four tool-call shapes that GPT-6 model traffic actually produces — a forced tool call (`tool_choice: {type: "tool", name}`), `tool_choice: {type: "any"}`, the tool-result follow-up turn, and parallel function calls — against `/v1/messages` into an `openai-oauth` account (Codex subscription, dialect `openai-responses`). The forced tool and `tool_choice: any` cases are exercised in both a non-stream and a stream variant; the tool-result follow-up and parallel cases run on the non-stream leg only. The same file covers `/v1/messages` into an `openai-api` account pinned to `openai-responses` for the forced tool and `tool_choice: any` cases on the stream leg, and a `/v1/chat/completions` case into a Responses-speaking account over an SSE upstream reply. Reasoning shape is exercised twice on the forced-tool `/v1/messages` + `openai-oauth` case alone (absent and `thinking: {type: "adaptive"}` plus `output_config: {effort: "low"}`). A `UsageRecord` row per request, with `cost_basis: "notional"` for `openai-oauth` and `cost_basis: "metered"` for `openai-api`, pins the billing model the operator saw.

### Documentation

- **`docs/idea/06-protocol-translation.md` records one rule and one edge.** (The structured-output refusal described below was already a separate row and was not restated as an edge here.) The GPT-6 rule: Chat Completions accepts tool calls only when the client sent `reasoning_effort: "none"`; the router never adds that (`openAiEffortFromAnthropic` produces no level for `adaptive` or `disabled`), so an OpenAI account that must serve tools speaks Responses. The edge: `anthropicToOpenAiResponsesRequest` forwards `temperature` / `top_p` verbatim, and the Responses API rejects them when reasoning is on — the Codex subscription path drops them at the egress (`CODEX_RESPONSES_EGRESS`); `openai-api`'s Responses surface does not. It points at the existing structured-output row: `response_format: json_schema` is refused across dialects, so a structured call must arrive as a forced tool call. `docs/idea/03-providers.md` carries the GPT-6 rule on the `openai-api` row.

## [2.25.1] — 2026-10-11

### Fixed

- **`bin/smoke` follow-ups from the #186 review.** The redaction test now drives the real runner with a real env var and asserts the key never reaches plain stdout, plain stderr, or the JSON `keyEnv` field — the earlier test pinned a value (`sk-test`) that never entered the runner and passed regardless of what the runner printed. A new subprocess test (`bun spawn` of `apps/api/smoke/run.ts`) covers what `main()` itself writes. The reasoning leg sends `thinking: {type: "adaptive"}` plus `output_config: {effort: "low"}` (the spec the Luna route returned on 2026-10-11) and grades PASS on a `tool_use` block alone — adaptive makes the block optional, and the Responses-translated route never returns one when the upstream gives no summary text. The grader reports thinking presence as `thinking=yes` / `thinking=no` on the report line. The grader call now sits outside the fetch `try`, so a body whose `content` is `"x"`, `[null]` or has an element without a type grades FAIL `malformed-body` and exits 1 (a `stop_reason` or `error.message` that cannot be coerced to a string still threw out of the runner, exit 64, until the 2.25.4 backstop); the OpenAI-shape graders are NOT total at this version, so an OpenAI-side malformed body still throws out of the runner (fixed in 2.25.4). `parseArgs` refuses `--key-env` values that are not identifiers or that start with `ROUTER_KEY_PREFIX` (`mar_live_`), and reports "unknown option at position N" without echoing the typed value, so `--key=abc` and `--key-env "$KEY"` are usage errors that never print the value. The runner file split (`args.ts`, `legs.ts`, `sse.ts`, `report.ts`, `grade.ts`, `run.ts`) keeps every file under the 300-line ceiling in `CLAUDE.md`; `run.ts` is now the composition root. The unit suite (`apps/api/test/unit/smoke/grade.test.ts`) pins the grader's verdict for every documented shape, including the malformed-body and thinking-optional cases; the integration suite (`apps/api/test/integration/smoke.test.ts`) drives the runner end to end, asserts `harness().upstream.calls` carries `tools`, the mapped `tool_choice` and the reasoning effort upstream, and spawns `bun apps/api/smoke/run.ts` as a subprocess for the redaction check (the `bin/smoke` wrapper itself is spawned from 2.25.4). Refs #183, #186, #194.

## [2.25.0] — 2026-10-11

### Added

- **`bin/smoke`, a one-command live check against a deployed router.** Sends the same six legs the router promises end to end (`/v1/messages`: plain text, forced tool call, `tool_choice: any`, the tool-result round trip, a streamed forced tool, and reasoning plus a forced tool) plus two informational legs on `/v1/chat/completions` and `/v1/responses` that an account may legitimately refuse and that never gate the exit code. The grader is a pure function in `apps/api/smoke/grade.ts`; no request or response body is logged in full, just the leg name, status and verdict reason. Reads the API key from the named environment variable only — at 2.25.0 an unknown argument's value, or a key-shaped `--key-env` value, could be echoed (fixed in 2.25.1); from 2.25.1 on the key is never accepted as an argument and never printed. Exit codes: `0` every required leg PASS, `1` any required FAIL, `2` no FAIL but at least one INCONCLUSIVE (key unset, DNS, timeout), `64` usage error. Docs: `docs/clients.md` ("Run the live check"); CLAUDE.md Commands table. The unit suite (`apps/api/test/unit/smoke/grade.test.ts`) pins the grader's verdicts for every documented shape; the integration suite (`apps/api/test/integration/smoke.test.ts`) drives the runner end to end against a mocked upstream so no real provider is ever reached. At this version the key-redaction test could not fail and the reasoning leg sent `thinking: enabled`; both are fixed in 2.25.1.

- **Codex usage gauge: `x-codex-primary-*` and `x-codex-secondary-*` headers on every ChatGPT reply are now parsed into the router's `QuotaWindowState` vocabulary.** A complete set (used-percent, window-minutes, reset-at) maps to `five_hour` (300 minutes) or `seven_day` (10,080 minutes); an unmatched minute count travels as a generic `RateLimitWindow`. Every named window carries `advisory: true`, a display-only marker that survives persistence: `isWindowSpent` returns `false` for it, so `quota-window-spent` never fires on a header reading. The admin view shows `spent: false` for an advisory window even at utilization 1 — the marker is what the operator's display-only ruling is recorded against. The rule exists because the `openai-luna` pool has one member — letting a 100% reading drop it would switch Luna off for up to seven days on the router's own say-so. The credits headers (`x-codex-credits-has-credits` / `-unlimited` / `-balance`) are deferred to #185. Schema: a new `advisory boolean NOT NULL DEFAULT false` column on `quota_windows` (migration `0032_quota_windows_advisory.sql`). Sibling file `apps/api/src/providers/drivers/openai-oauth-quota.ts` keeps `openai-oauth.ts` under its 300-line ceiling. Verified against the live upstream code (`openai/codex/codex-rs/codex-api/src/rate_limits.rs`, lines 70..79 on 2026-10-10). Docs: `docs/idea/02-domain-model.md` ("Quota window state"), `docs/idea/03-providers.md` ("`openai-oauth`"), `docs/idea/05-routing-and-failover.md` reading table, and `docs/idea/08-observability.md` ("Quota, resets, and manual re-check"). CLAUDE.md "33 migrations (through 0032)" reflects the new schema state. Test suites: the unit suite (`apps/api/test/unit/providers/openai-oauth.test.ts`) pins every documented parse shape and the driver's `parseRateLimit` end-to-end; the unit suite (`apps/api/test/unit/routing/quota-advisory.test.ts` and `apps/api/test/unit/recovery/quota-advisory-roundtrip.test.ts`) pins the marker on `isWindowSpent` and the in-memory round-trip through `toQuotaEvidence`; the integration suite (`apps/api/test/integration/codex-quota-gauge.test.ts`) drives the dispatcher against the real database end-to-end; the integration suite (`apps/api/test/integration/codex-quota-advisory-roundtrip.test.ts`) walks the marker through the SQL path (`upsertQuotaWindow` → `loadCatalog` → `overlayHealth` → `toQuotaEvidence`) without dispatching a request.

### Rollback note

A pin-back to `2.24.x` or `2.23.6` keeps the new `quota_windows.advisory` column but the older `toQuotaEvidence` drops the marker on read. Any `openai-oauth` window persisted at `advisory = true` while on 2.25.0 falls back to the old path: a 100% reading with a future reset will block the one-member `openai-luna` pool as `quota-window-spent` until either reset-at (up to seven days for `seven_day`) or a manual **Re-check** on the account retires the window through the recovery path. Before a pin-back: either retire the affected windows first (operator `Re-check` after the utilization comes back under the threshold) or accept the temporary single-account outage. Cross-reference #185.

## 2.24.0 — 2026-10-11 (not released; its contents first ship in 2.25.0)

Never tagged. The `bin/smoke` addition is listed under 2.25.0.

## [2.23.6] — 2026-10-07

### Fixed

- **Claude Code subagents get their own SDK session.** Claude Code sends the parent's `x-claude-code-session-id` and `metadata.session_id` on every subagent request, and opens each one with the same `<system-reminder>` blocks, which filled the whole 1,024-byte fingerprint window. The parent and all its subagents resolved to one session key: parallel subagents detached and replayed fresh, and sequential ones overwrote the parent's lineage so its next turn replayed too. The scanner now skips reminder blocks while it streams, so the window holds the task text. Verified against 51 requests captured from Claude Code 2.1.292 running three subagents on a stub upstream: one key before, four after (parent plus one per subagent). Claude Code conversations start fresh once after the upgrade; other clients' keys are unchanged.

## [2.23.5] — 2026-10-07

2.23.4 matched only the untitled form of the 2.1.289 refusal. Two resumes still answered `502` (prod, 2026-10-07 13:28).

### Fixed

- **A titled session's busy refusal is recognised.** CLI 2.1.289 leads the refusal with the session's quoted title (`"<title>" is running in the background (<job>).`) and says "That session" only for an untitled one. Claude Code's sessions are titled, so they still fell to `claude-sdk:subprocess-exit`. The rule now matches the predicate, `is running in the background`, and the in-place fork recovery runs. Read from the bundled CLI's message builder.

## [2.23.4] — 2026-10-07

2.23.3 confirmed in prod: Claude Code turns resume, cache writes fell from 240 k to 48–983 tokens a turn. Two resumes still answered `502` (prod, 2026-10-07 05:15).

### Fixed

- **The CLI's 2.1.289 busy-session wording is recognised.** A resume that arrives while the previous turn's process is still exiting is refused with "That session is running in the background", on stderr behind `exit 1`. It fell to `claude-sdk:subprocess-exit` (`502`) instead of `busy-session`, so the in-place fork recovery never ran. Verified against the bundled CLI: the refusal now classifies busy and `--fork-session` answers.

## [2.23.3] — 2026-10-07

2.23.2 lifted the tool-result rule, but Claude Code turns still started fresh in prod: turn 2 read as `diverged`, later turns as `no-rollback-point`.

### Fixed

- **A message re-sent as a string hashes the same as its single text block.** Claude Code (2.1.292) sends its mid-conversation `system` message as a `cache_control`-marked block array on the turn it is newest and as a bare string afterwards. Lineage hashed the two apart, so the next turn never matched the stored history and replayed it all. Verified against bodies captured from the real CLI on a stub upstream: every turn now classifies as `continuation`. Existing session lineages hashed string content the old way and start fresh once after the upgrade.

## [2.23.2] — 2026-10-07

Claude Code behind the router burned its Claude subscriptions roughly ten times faster than it should, then hit `429`s with every window spent (prod, 2026-10-07). Each agentic step ran as a fresh SDK session that replayed the whole conversation as text: `cache_read` sat at the tools+system floor (86 k) on every turn while `cache_write` grew with the transcript, to 240 k tokens a turn.

### Fixed

- **Claude Code tool rounds resume their SDK session.** A fingerprint-keyed turn ending in a `tool_result` always started fresh, to keep concurrent headerless loops apart — and Claude Code ends every step that way. Its `x-claude-code-session-id` header now lifts that rule and is mixed into the fingerprint, so its own conversations stay apart without keying on an id the CLI reuses for one-shots and subagents. Lineage still decides resume vs fork vs fresh.

### Added

- `sdk session plan` log line per Agent SDK attempt: plan kind, and the reason when it is `fresh`.

## [2.23.1] — 2026-10-07

Every Claude subscription request since 23:16 the night before landed on one account while five others sat behind recovery rows that never cleared (prod, 2026-10-07).

### Fixed

- **A recovery permit is spent, not wasted.** The account holding a designated recovery permit now ranks ahead of healthy accounts, so the next request settles it. Ranked last, the permit expired unused every cycle (38 times on one subscription) and the account never rejoined rotation.
- **A pending recovery no longer starves the credential keepalive.** Background turns are held off only by an `issued` permit or a `failed`/`uncertain` attempt inside its `next_allowed_at`. A `pending` row has nothing in flight; gating on it skipped the keepalive of an unrouted subscription every tick until its login went cold.

### Added

- `recovery-promoted` policy note.

## [2.23.0] — 2026-10-07

When accounts go bad the router now finds a good one instead of answering `429` while a healthy subscription sits in scope. A request may take a few seconds longer; it lands. Prod, 2026-10-06: the four Claude subscriptions behind one key answered `429` for minutes after two of them were reconnected, while the other two kept being probed although their weekly windows were spent until 2026-10-08 (#167).

### Upgrade notes

- **New optional setting:** `RECOVERY_REQUEST_WAIT_MS` (default `5000`, `0` disables) — how long a request waits for the router's own recovery hold before answering `429`.
- **A reconnect or enable is routable immediately.** Its recovery generation is published settled (`cancelled`) rather than `pending`; the console shows the generation as cancelled.

### Fixed

- **Reconnect no longer gates the account.** A just-verified login published a `pending` recovery and every request was refused as `probe-in-flight` until an on-demand permit arrived.
- **Spent windows are not probed.** Recovery permits no longer capture a quota window whose reset the provider reported and has not arrived; the filter reports a provider-reported spent window or cooldown before the router's own holds, so the `429` names the real reset instead of "settling a recovery probe, <1 s".
- **A blocked binding moves.** With session carry on, a session bound to an account that cannot serve now is placed on another eligible account and its transcript carried, for every clock-recoverable reason including a probe in flight. With no alternative the binding is kept and the `429` carries its reset.
- **Router-own holds wait instead of `429`.** A request blocked only by a recovery awaiting its permit (or another request's probe) waits up to `RECOVERY_REQUEST_WAIT_MS` and re-selects; a chain that sent nothing and ended on a permit refusal re-plans the same way, and its give-up `429` carries the short refusal `Retry-After`, not another account's days-away reset.
- **A client cancel after model output is a success.** It settled the recovery `uncertain` and re-gated an account that had just answered.
- **A failed attempt no longer claims the conversation.** The CLI names its session before it learns the window is spent; that report is now withdrawn, so the binding stays where the conversation was answered and the retry carries from there.

### Added

- Info logs for every candidate the chain drops without an upstream attempt, and for every bound turn that starts fresh instead of carrying (with the reason).

## [2.22.0] — 2026-10-05

A Claude subscription conversation now survives a switch to another subscription. When the bound account runs out of quota, cools down, or loses its login, the next subscription carries the conversation's SDK transcript into its own config directory and continues it — the router's equivalent of a local `/login` mid-session — instead of restarting it.

### Upgrade notes

- **New optional settings, both defaulted:** `CLAUDE_SDK_SESSION_CARRY` (`true`), `CLAUDE_SDK_SESSION_CARRY_MAX_BYTES` (32 MiB). `false` restores restart-on-failover.
- **`x-router-session-restart` is now set only when history was actually lost.** A turn that carried its session to another account sends no header.

### Changed

- **Failover keeps the conversation.** A turn that lands on a different subscription than its binding (preflight `rebind`, an exhausted / `needs_reauth` / out-of-scope bound account, or a mid-chain hop off a spent window) copies `projects/<slug>/<session>.jsonl` from the bound account's `CLAUDE_CONFIG_DIR` to the serving one's — transcript only, never a credential; symlinks refused on both sides; atomic rename; both accounts' owner holds — and continues it with the same delta a resume would send, forked at the last recorded answer so a failed attempt's appended tail stays behind. Previously the binding was dropped and the whole history was replayed as framed text on a fresh session: lossy, and in production ~670k tokens per turn.
- **A refused binding is kept, not cleared.** Only the turn that answered on the new account re-points it. A carry that cannot happen (transcript swept, too large, owner refused) starts fresh exactly as before and is logged and surfaced.

## [2.21.1] — 2026-10-05

### Fixed

- **Claude subscriptions lost the user's message after a hidden one-shot.** Claude Code fires a prompt-suggestion request after each answer; it resumed and advanced the conversation's SDK session, so the real next turn arrived with the stored tail replaced. The lineage read that as a modified continuation and sent only what lay past the stored end — the bare `<total_tokens>` reminder — and the model answered "I don't have the earlier conversation". A replaced tail is now its own `rewrite` class: fork at the last shared answer and send the turn from there (fresh replay when no rewind point is known).
- **Every resumed turn re-sent the session's own last answer** inside a "could not be resumed" `<prior_conversation>` frame. A resume delta now skips the echoed answer, so a normal turn reaches the model as itself.

## [2.21.0] — 2026-10-05

Claude subscription logins: see when each one needs renewing, renew the expiring ones in one guided run, and keep idle accounts' access tokens fresh.

### Upgrade notes

- **Migration 0031** adds two scheduled-task names (`credential_keepalive`, `login_lifetime_watch`). Additive only.
- **New optional settings, all defaulted:** `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS` (28), `CLAUDE_LOGIN_RENEWAL_WARN_DAYS` (5), `LOGIN_LIFETIME_WATCH_INTERVAL_MINUTES` (1440), `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS` (180), `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_RETRY_MINUTES` (60).
- **A small, bounded number of extra subscription turns.** The credential keepalive spends one minimal turn on an idle subscription only when its access token enters the CLI's own 5-minute refresh lead — roughly one turn per idle account per access-token lifetime. Never for `needs_reauth` or disabled accounts.

### Added

- **Login lifetime.** Each Claude subscription shows "Login renews in N days", `reported` when the CLI wrote `refreshTokenExpiresAt`, otherwise `estimated` from the last interactive login plus `CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS`. The admin account API carries `renewsAt`, `renewsAtSource`, `daysUntilRenewal`, `renewalRequiredSoon`, `lastLoginAt` and `accessTokenExpiresAt` (timestamps only).
- **Reconnect expiring.** A console action runs the guided reconnect over only the subscriptions inside the warn window; the dashboard banner lists them.
- **`claude subscription login renewal due`** — one warn log line per account per day inside the window, for alerting.

### Fixed

- **Idle subscriptions' access tokens lapsed for hours.** The idle probe ticked every 6 h and only warmed a token inside a 10-minute window, while the CLI refreshes only in its last 5 minutes, so idle tokens almost always expired first. The new keepalive checks timestamps every 180 s and turns only when the CLI would refresh, logging whether the refresh moved the login expiry.

## [2.20.0] — 2026-10-04

### Added

- **Model sizes on `/v1/models`.** Anthropic-shape entries carry `max_input_tokens` / `max_tokens` (null when unknown); OpenAI-shape entries carry `context_length` / `max_completion_tokens` when known. Values come from each provider's own listing where it states them (Anthropic `max_input_tokens`/`max_tokens`, Codex `context_window`, OpenRouter `context_length`/`max_completion_tokens`, vLLM `max_model_len`), otherwise the shipped tables, served from the warm catalog. Note: Claude Code does not read sizes from a custom endpoint today; set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` client-side.

### Fixed

- **`gpt-6.1-sol[1m]` (Claude Code's "Default" with a context tag) was a 503 "no account serves model".** A trailing context tag like `[1m]` is a client hint: on providers that don't understand it the router matches and sends the base name. Claude subscriptions still receive the tag. An explicit alias or listing of the tagged name wins.
- **Usage recorded zero tokens when the final stream event exceeded `UPSTREAM_RESPONSE_OBSERVATION_MAX_BYTES`** (Codex `response.completed` echoes the request, ~224 KB in prod). Oversized frames are now scanned once as they pass, retaining only the usage/status fields within the same cap.

## [2.19.1] — 2026-10-04

### Fixed

- **Claude Code on a ChatGPT/Codex account got a malformed response.** The Codex backend answered with an event stream and no `text/event-stream` content-type, so the router took the JSON path and passed the raw Responses SSE through: streaming clients saw no events, non-streaming clients got SSE. A translated request to a forced-stream account now sends `Accept: text/event-stream` and reads the body as SSE regardless of content-type, and its usage is observed as a stream.
- **ChatGPT/Codex "Test now" and the idle probe failed with "Input must be a list".** The probe now sends `input` as a list of message items.
- **An `uncertain` recovery blocked an account until an operator pressed Re-check.** It now holds only until its `nextAllowedAt` (the recovery cooldown when its owner recorded it; the maximum outcome age when the permit may still be on the wire), then the next automatic hint starts a fresh probe. A probe hold is reported as "settling a recovery probe", not as quota.


## [2.19.0] — 2026-10-04

One key can now span Claude subscriptions, a ChatGPT/Codex subscription and Chinese-model accounts, and the model name picks the family. Reasoning settings reach every path. (#160)

### Upgrade notes

- **No migrations, no new settings.**
- **Claude and ChatGPT/Codex subscription accounts no longer accept every model name** when they declare no supported models. They accept their own family: `claude-*` plus the CLI aliases (`opus`, `sonnet`, `haiku`, `fable`, `best`, `default`, `opusplan`, with `[1m]` tags) for Claude, and `gpt-*`, `codex-*`, `o<n>` for ChatGPT/Codex. An Account's explicit supported-model list still wins.
- **ChatGPT/Codex accounts connect only with a code.** The paste-back flow is refused with `device_only` for providers that declare device sign-in.

### Fixed

- **Mixed keys sent models to the wrong family.** `k3` and `MiniMax-M3` reached a Claude subscription and `claude-opus-5-5` reached a ChatGPT account. Each failure struck the account's breaker and pinned the session to it, so later requests got `429` "settling a recovery probe".
- **A model refusal now fails over.** "Issue with the selected model" (Claude) and "not supported when using Codex" are a retryable `model-unsupported` failure before any bytes are sent, with no breaker strike.
- **Native names before aliases.** When some accounts serve a name natively and others only through an alias rename (`claude-opus-5 → glm-5.2`), the native accounts are tried first.
- **ChatGPT/Codex model discovery and Test now returned `400`.** Discovery now sends `client_version`; the account test and idle probe send a Codex-valid streamed request. Both failures now log the provider's (scrubbed) message.
- **OpenRouter "Key limit exceeded (total limit)" is credits-exhausted**, not a rejected credential.
- The device sign-in dialog keeps checking while its tab is in the background, and a completed sign-in logs `device login completed`.

### Added

- **Thinking and effort on Claude subscriptions.** `thinking` and `output_config.effort` are passed to the Agent SDK when the client sends them. The tool lockdown is unchanged.
- **Effort across dialects.** `reasoning_effort` / `reasoning.effort` ⇄ `output_config.effort`; encrypted reasoning items from Responses clients are dropped and reported instead of refused; Responses reasoning summaries come back as Anthropic thinking blocks.

## [2.18.0] — 2026-10-04

Sign in to ChatGPT/Codex with a code, the way `codex login --device-auth` does on a remote server. (#158)

### Upgrade notes

- **No migrations, no new settings.** The code-based sign-in uses the existing `RETENTION_OAUTH_STATE_MINUTES` (default 10) as its time limit.

### Added

- **Device-code sign-in for ChatGPT/Codex accounts.** In the connect dialog, **Get a code** shows a short code and `https://auth.openai.com/codex/device`; enter the code from any browser and the dialog completes by itself. Nothing has to reach `localhost:1455`, so it works when the browser cannot follow the loopback redirect. Keep the dialog open until it says Connected: its status poll is what checks back with OpenAI (at most once per OpenAI-stated interval, backing off on `429`). OpenAI's device id and the exchanged tokens never leave the router; only the user code and the page link are shown.

## [2.17.0] — 2026-10-04

ChatGPT/Codex subscriptions work end to end, from any client dialect. (#156)

### Upgrade notes

- **No migrations, no new required env vars.** `PUBLIC_URL` no longer affects ChatGPT/Codex connect: auth.openai.com only accepts the Codex loopback `http://localhost:1455/auth/callback`, so connect is always paste-back. After signing in, the browser shows a "can't connect" page on localhost; copy the whole address bar URL into the console. An `openai-oauth` account created on 2.16.x and left in `needs_reauth` connects with a fresh **Reconnect**.

### Fixed

- **ChatGPT/Codex connect never completed when `PUBLIC_URL` was set.** The authorize URL named the router's own callback, which the Codex client id does not register, so no code was issued. The console also reported "Connected" off the `updatedAt` bump that starting a connect writes; it now reports success only when the account shows a new credential.
- **A stalled Claude subscription turn could hang forever.** Upstream pings and SDK `keep_alive` messages re-armed the 90 s idle deadline; only real model output does now. A timer that fires late after an event-loop stall re-reads buffered data once before answering `504`.
- **Mid-conversation `role: "system"` messages were a `400`.** They are accepted on Claude subscriptions (including `clear_at` and `tool_addition`/`tool_removal`) and translated to `system` (chat completions) or `developer` (responses) for OpenAI-dialect accounts.

### Added

- **Anthropic `/v1/messages` and OpenAI `/v1/chat/completions` clients can use ChatGPT/Codex accounts.** The driver declares Codex's request rules (streamed, `instructions` set, `max_output_tokens`/`temperature`/`top_p` dropped); a client that did not ask to stream gets the upstream stream collected into one response, and a streaming client is forwarded unbuffered. `/v1/responses` stays byte-passthrough.
- Codex requests carry the `originator` header and the authorize URL the Codex CLI parameters; the ChatGPT account id is also read from a top-level token claim.

### Changed

- `@anthropic-ai/claude-agent-sdk` 0.3.289 (CLI 2.1.289), `hono` 4.13.13.

## [2.16.0] — 2026-10-04

Driven by the full-router audit (plans 101 and 102): credential containment, multi-replica correctness for recovery, refresh and quota, durable usage history, and bounded resources everywhere. (#141–#154)

### Upgrade notes

- **Six migrations, 0025–0030, all additive at the data level.** None rewrites or scans a large table. They add `accounts` lifecycle, health-recovery and auth-recovery versions plus `authorization_attempt_id`, and `oauth_states.authorization_lifecycle_version` (0025). They add `quota_windows.revision` and `retired_at` (0026), then `evidence_state` and `blocks_routing` (0027). They create `account_recoveries` (0027) and `account_operator_checks` (0028). 0029 makes `usage_records.model` nullable and adds `response_status`. 0030 adds `usage_request_terminals`, `usage_contributions`, `usage_history_state`, `usage_attempt_daily_v2` and `usage_request_daily_v2`. It also adds `price_overrides.account_id`, replacing the `(provider, model)` unique index with `(account_id, provider, model)`, and adds `usage_records.ingested_at`, which is nullable and defaults to `clock_timestamp()`. On `usage_records`, 0030 drops the foreign keys to `api_keys`, `accounts` and `pools`, so historical dimensions survive deletion of what they name. Changes to `usage_records` and `usage_daily` touch catalog metadata only. They still take a brief exclusive lock, so the migration waits behind any long-running query on those tables.
- **0030 seals `usage_daily`.** A trigger refuses every insert and update, so the legacy rollup can no longer write it. A second trigger skips deletion of a raw `usage_records` row whose history has not been registered yet. **During a rolling upgrade, a 2.15.x replica's usage rollup fails against the sealed table, and its janitor's raw deletes are silently held back, until that replica is replaced.** Existing raw rows are adopted into the new history in bounded batches by the usage-rollup task (`USAGE_ROLLUP_INTERVAL_MINUTES`), not by the migration.
- **A pending browser authorization started before the upgrade needs a fresh login.** Its OAuth state carries no lifecycle binding.
- **Shutdown takes longer, and is bounded at 55 s with defaults.** The bundled compose `stop_grace_period` goes from `30s` to `60s`. On Kubernetes, set `terminationGracePeriodSeconds` to at least `80` with the default drains and a 20 s readiness window. Shutdown now runs every cleanup phase even after one fails, and exits `1` when any phase reported failure.
- **Each replica opens up to two more Postgres connections.** The scheduler (`SCHEDULER_LOCK_POOL_MAX_CONNECTIONS`, default 1) and the OAuth refresher (`OAUTH_REFRESH_LOCK_POOL_MAX_CONNECTIONS`, default 1) each have a dedicated advisory-lock pool outside `DB_POOL_MAX`. Count all three ceilings against the server's connection budget.
- **Claude subscription work requires the native ownership helper.** The image ships it at `/usr/local/libexec/router-cli-owner` and sets `CLAUDE_OWNERSHIP_HELPER_PATH` to that path. A standalone `dist/` deployment points the variable at `dist/libexec/router-cli-owner`. On Linux, `bin/setup` builds it at `native/config-owner`, which needs a C compiler and static libc headers. When the helper is missing or unusable, CLI admission is refused.
- **`USAGE_BATCH_SIZE` is now bounded at `1..2340` (was `1..2520`), because a usage row now binds 28 parameters.** A value from 2341 to 2520 fails boot.
- **`ADMIN_SESSION_TOUCH_INTERVAL_SECONDS` must be less than `ADMIN_SESSION_IDLE_MINUTES * 60`.** The check applies to resolved defaults too, and boot refuses a configuration that fails it.
- **The bundled and development compose files pin `postgres:16.15` by digest** (was `postgres:16`). The data directory is unchanged. CI also covers PostgreSQL 18.6.

### Fixed

- **Upstream credentials are contained.** Upstream error bodies are read up to `UPSTREAM_ERROR_MAX_BYTES`, and a body over that limit is replaced whole rather than truncated. Known credential patterns, the selected account's credential and private driver headers are all scrubbed before an error is logged or returned. Upstream redirects are refused instead of followed. Only an allowlist of client protocol headers reaches a provider.
- **Subscription sessions are isolated per router key.** Claude session aliases are scoped by router key and account, and an actual SDK session is claimed without serializing independent conversations. The session fingerprint now covers up to 1,024 raw bytes of the first non-empty user item, scoped to the key. A request with no usable user opening gets a fresh, unbound session instead of sharing an inferred one.
- **Claude prompts are passed verbatim.** Every SDK query sets `verbatimPrompts: true`, so the CLI never dispatches slash commands or expands `@path` from client text. This needs `claude` 2.1.248 or newer. The host-tool rejection gate is unchanged.
- **Account mutations are fenced across replicas.** A late refresh, login, request result or probe can no longer overwrite a newer reconnect, credential replacement, disable or delete. Each replica used to exchange the same refresh token on its own. Those exchanges are now serialized through a Postgres advisory lock, and a routine successful refresh keeps the operator's status. The validated ChatGPT account identity is stored inside the encrypted credential and used on egress.
- **Recovery admits one designated upstream start per durable generation, fleet-wide.** Previously each replica could fire its own half-open probe. Other callers now get a counted `429` with `Retry-After` (`RECOVERY_RETRY_AFTER_MS`) and no health strike against the account. A failed probe renews the cooldown, and a lost outcome is recorded as `uncertain` and never reissued. A spent window with no named reset becomes eligible for recovery after `ROUTING_QUOTA_STALE_AFTER_MS`.
- **Quota evidence is monotonic.** A late or replayed write can no longer replace a fresher provider reading, and an expiry sweep can no longer clear a window that was updated after it was scanned. Equal-time readings keep the higher utilization and the later reset. A late SDK quota event or gauge reading from a replaced credential or recovery generation is discarded. Late restrictions still apply until EOF.
- **Cooldowns honor what the provider said.** Relative reset durations and explicit retry headers now feed cooldown decisions, and depleted limiter constraints are waited out. A fractional client `Retry-After` rounds up, and a missing reset uses the configured fallback. An OpenRouter content-policy `403` is treated as a request failure, not a credential strike.
- **Admin writes are atomic.** Key and pool writes commit their row, scope or membership, and audit record together, and name checks are serialized. A write against a concurrently deleted reference returns `409`. Deadlocks retry the whole transaction. A completed edit can no longer be served by an older in-flight catalog, price or model load. Editing a key no longer resets its spent rate-limit window.
- **Key verification is bounded.** Concurrent cache misses for one key share a single lookup, and an admin invalidation fences any older result. A full lookup queue, or repeated invalidation, returns `503 key_verification_unavailable` with `Retry-After: 1` instead of `401`.
- **Deleting a Claude subscription account no longer removes its config directory while something still owns it.** That covers a running CLI, a pending login, or a metadata read. A Linux subreaper guardian tracks escaped descendants. When an owner is still active or unknown, cleanup is deferred, and the delete response and console say so. Background probes recheck account eligibility after their preparation waits.
- **Usage accounting is complete and causal.** Authenticated refusals before model selection, such as a key's own rate limit, now write a row with a null model. Each request gets a router-minted correlation UUID that callers can no longer join, and each usage event gets a stable retry id. A protocol error inside an HTTP `200` is recorded as the failure it is. The first observed failure and any partial usage survive a later cancellation, and output-limit stops do not strike account health.
- **Usage history survives raw retention.** Attempts and logical requests are now separate facts. A failover verdict is attributed to the account that actually won, and late events land on their original day exactly once. Summaries read one consistent snapshot and disclose when history is legacy-only or incomplete. Chart buckets cover the whole requested range instead of the first 400 days.
- **Request metrics count terminal outcomes.** A stream is counted when it reaches EOF, fails, is cancelled or is cut by shutdown, not when its headers go out, so a stream that failed mid-body no longer counts as a success.
- **Cross-dialect translation keeps tool turns intact.** Parallel Responses tool calls stay in one Chat assistant turn. Streamed refusals, item-id and output-index fragments, tool-result image order, reasoning summaries, no-argument calls, parallel-tool policy and context-window stops are all preserved. Recognized HTTP-200 error envelopes are reported as errors. Conflicting identities, and deferred state that exceeds `MAX_TRANSLATION_PENDING_BYTES`, produce an honest translation error. The tool is never silently truncated, and the request is never retried after bytes are sent.
- **Data-plane JSON is validated through EOF.** Malformed trailing JSON, nesting deeper than `MAX_REQUEST_JSON_DEPTH`, or a duplicate top-level `model` returns `400` before dispatch. Same-dialect bytes still pass through unchanged. The routing scanner stops once it has the facts it needs, which fixes the large-body overhead.
- **Shutdown is bounded and honest.** Scheduler lock sessions no longer use main-pool connections, which used to deadlock bookkeeping and shutdown. Writers close admission, drain their current and final pending work, and report unconfirmed persistence at the deadline. Crashed task rows are reaped.
- **Admin authentication is bounded.** Password hashing has a global concurrency cap, and the number of tracked IPs is capped. OIDC requests have a deadline, and a callback with an unknown, expired or replayed state is refused before the IdP is contacted. Session revocation propagates across replicas within `ADMIN_SESSION_REVALIDATE_SECONDS`. Admin JSON is size-capped after authentication and before parsing. The debugger configuration no longer carries a login literal. That does not rotate copies already taken (#87).
- **Sentry 11 sends errors only.** It runs with an explicit error-only integration list. Data collection, tracing, logs and metrics are off, and serialized envelopes are tested for redaction.

### Added

- **Account-scoped price overrides.** An account override wins over a provider override, which wins over the shipped rate. Settings shows each rate's source, its verification date, and configured models with no known price. Kimi subscription reference prices ship for `k3`, `k3-256k` and `kimi-for-coding-highspeed`, used for attribution only.
- **Recovery progress in the admin API and console.** Recovery progress (`generation`, `state`, `outcomeAt`, `nextAllowedAt`) and `checkInProgress` are now exposed. `lastCheckedAt` may be `null`. Account deletion returns `cleanup: "removed" | "deferred" | "not_applicable"`.
- **Metrics:**
  - `router_pool_model_requests_total{pool_id,model,result}`: terminal requests per configured pair, with `result` one of `success_here`, `success_elsewhere` or `failure`.
  - `router_pool_model_available_accounts{pool_id,model,admission}`: selectable accounts on this replica, with ordinary capacity and recovery capacity reported separately.
  - `router_session_binding_wait_seconds` and `router_usage_admission_seconds` (histograms).
  - `router_task_runs_total` gains `outcome="skipped_capacity"`: this replica's lock pool was full, so the task retries after `SCHEDULER_LOCAL_CAPACITY_RETRY_MS`. Like `skipped_locked`, it is not an error.
  - No metric was renamed or removed.
- **New environment variables, all optional.** Every variable below has a default, and boot refuses any value outside its stated range:
  - `RECOVERY_COORDINATOR_INTERVAL_MS` = `250`, `RECOVERY_COORDINATOR_BATCH_SIZE` = `100`, `RECOVERY_DEMAND_CAPACITY` = `1000`, `RECOVERY_DEMAND_TTL_MS` = `60000`, `RECOVERY_OUTCOME_CAPACITY` = `1000`, `RECOVERY_PREPARATION_LEASE_MS` = `10000`, `RECOVERY_MAXIMUM_OUTCOME_MS` = `600000`, `RECOVERY_COOLDOWN_MS` = `30000`, `RECOVERY_SHUTDOWN_DRAIN_MS` = `15000`, `RECOVERY_RETRY_AFTER_MS` = `1000`, `ROUTING_QUOTA_STALE_AFTER_MS` = `600000`. Timers are 1–2147483647 and capacities 1–100000.
  - `RECOVERY_OPERATOR_CHECK_LEASE_MS` = `30000`. **Boot refuses values below `17000`.**
  - `BACKGROUND_SHUTDOWN_DRAIN_MS` = `15000`. `SCHEDULER_LOCAL_CAPACITY_RETRY_MS` = `1000` (≤ 60000). `SCHEDULER_LOCK_POOL_MAX_CONNECTIONS` = `1` (≤ 100). `OAUTH_REFRESH_LOCK_POOL_MAX_CONNECTIONS` = `1` (≤ 32).
  - `CLAUDE_OWNERSHIP_HELPER_PATH` = `native/config-owner`; the image sets `/usr/local/libexec/router-cli-owner`.
  - `CLAUDE_OWNERSHIP_MAX_OWNERS_PER_ACCOUNT` = `64` (≤ 4096), `CLAUDE_OWNERSHIP_TERM_GRACE_MS` = `1000` (≤ 60000), `CLAUDE_OWNERSHIP_POLL_MS` = `25` (≤ 1000), `CLAUDE_OWNERSHIP_MAX_CHILDREN` = `256` (≤ 65536), `CLAUDE_OWNERSHIP_ADMISSION_TIMEOUT_MS` = `10000` (≤ 60000), `CLAUDE_OWNERSHIP_CLEANUP_MAX_ENTRIES` = `100000` (≤ 10000000), `CLAUDE_OWNERSHIP_CLEANUP_MAX_DEPTH` = `64` (≤ 256), `CLAUDE_OWNERSHIP_OPERATION_TIMEOUT_MS` = `15000` (≤ 60000).
  - `MAX_REQUEST_JSON_DEPTH` = `256` (2–4096). `MAX_TRANSLATION_PENDING_BYTES` = `1048576` (1024–33554432). `UPSTREAM_ERROR_MAX_BYTES` = `65536` (≤ 33554432). `UPSTREAM_RESPONSE_OBSERVATION_MAX_BYTES` = `65536` (≤ 1048576). `ACTIVE_REQUEST_MAX_ENTRIES` = `65536` (≤ 1048576); when this is full, requests get a `503` before the body is read.
  - `ADMIN_JSON_MAX_BYTES` = `1048576` and `ADMIN_LOGIN_JSON_MAX_BYTES` = `8192`; a larger body gets a `413`. These two are not in `.env.example`.
  - `ADMIN_LOGIN_MAX_CONCURRENT` = `4`, `ADMIN_LOGIN_MAX_TRACKED_IPS` = `10000`, `ADMIN_SESSION_REVALIDATE_SECONDS` = `60`, `ADMIN_OIDC_REQUEST_TIMEOUT_MS` = `10000`.
  - `USAGE_CHART_MAX_POINTS` = `400` (2–2000) and `USAGE_BREAKDOWN_MAX_ROWS` = `100` (≤ 1000).
  - `METRIC_POOL_MODEL_INVENTORY` = `{}`: a JSON map from pool id to an array of models. It accepts at most 256 pairs, labels of up to 128 characters and 65,536 characters in total, and boot refuses duplicate models. It drives the `router_pool_model_*` series only.

### Changed

- **Re-check now no longer sends anything upstream.** It records a durable recovery intent instead. That intent clears a stored `exhausted` and may run a local `claude auth status`, which can recover `needs_reauth`. The cooldown is shared across replicas. The next designated request is the actual probe.
- **Agent SDK 0.3.288 (bundled `claude` CLI 2.1.288).** Also updated: Sentry Bun 11.4.0, `@solidjs/router` 1.0.0, TanStack Solid Query 5.104.1. Dependency advisories drop from 22 to 0. GitHub Actions and the Dockerfile frontend are pinned by digest. The builder stage adds `gcc` and `libc6-dev` to build the helper. Bun stays at 1.4.2, and `bin/setup` and `bin/check` now enforce that version.

## [2.15.0] — 2026-10-02

Driven by a production incident on 2026-10-02: from 02:18 UTC every `k3` request to pool `cn-models-team` failed, and the router said `1 more needs a human (kimi disabled)` about an account whose stored status was `active`.

### Fixed

- **Kimi's plan-limit `403`s are a cooldown in every wording, not an auth failure.** Kimi announces a spent plan window as `403 permission_error` in at least three phrasings — weekly (7-day), 5-hour, and billing cycle — and the driver knew only the billing-cycle one. The 5-hour body ("You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.") fell to `403 → auth`. The driver now matches the property (a limit `reached` within one clause of `usage limit`, or a quota that `will reset` / `will be refreshed`), with one signal per window (`kimi:usage-limit-weekly`, `kimi:usage-limit-5-hour`, `kimi:billing-cycle-limit`, and `kimi:usage-limit` for a window not seen yet). The usage row reads `quota_exhausted`, the client gets `429` + `Retry-After`. A genuine `permission_error` ("You do not have access to model …") stays `auth`.
- **A Kimi suspension is never a spent window.** A `403` that names a suspension, ban, deactivation, terms violation or a disabled account/key stays `auth` (`kimi:account-suspended`) even when it also says a usage limit was reached. A *pause* is not a suspension: a body carrying both a reached limit and a clock that reopens it ("Requests are temporarily suspended until the window ends", "temporarily disabled because you have reached your weekly usage limit") is the spent window it describes, and terms wording counts only when it lays a breach at the account's door in the same sentence as the suspension ("suspended for violating our terms"); "Usage is subject to our Terms of Service" is boilerplate, in its own sentence or tacked onto the pause. The usage-limit rules also accept the reversed order ("usage limit reached", "your 5-hour usage limit has been reached") and a pause named by its end ("suspended until your 5-hour usage limit resets").
- **A limiter reading riding a rejected key's response keeps the `credential-rejected` label.** When the response also carried a limiter reset longer than the auth cooldown, the fresh cooldown it built dropped the label and the refused key was reported as an ordinary spent window. The longer instant still stands; the label and the refusal count are the verdict's.
- **A limit that names no instant cools down for an estimated length, not a 1-second backoff.** A classification rule may carry an estimated reset (`withResetEstimate`), applied only when the response reported none and always labeled `estimated` — the pool message reads `earliest reset <t> (estimated)`. Kimi: 15 minutes for the 5-hour window, 60 for weekly and billing cycle.
- **A rejected API key is no longer the operator's `disabled`, and no longer permanent.** An `api-key` or `none` account's `401`/`403` used to park it at an in-memory `disabled`: never probed, never timed out, cleared only by Re-check or a restart, and reported as `disabled` while the row said `active` (the console offered an Enable button that did nothing). It now cools down as `credential-rejected` for `ROUTING_AUTH_FAILURE_COOLDOWN_MS` and is re-tested by one half-open probe. It is still reported as needing a human — `1 more needs a human (kimi credential rejected upstream, re-checked after <t> (estimated))`, a `503` when nothing else is left — and is never offered as the pool's earliest reset. OAuth is unchanged (`needs_reauth`). The admin view carries `availability.cooldownReason`, and the console says "credential rejected upstream — check the key".

### Added

- `router_credential_rejected{account_id}` gauge: `1` while an account is cooling down because the provider refused its credential. Such an account now reads `router_accounts{status="cooling_down"}` / `router_breaker_state{phase="open"}` like a spent window (through 2.14.0 it read `disabled` / `blocked`), so **re-key any alert on `router_accounts{status="disabled"}` that was standing in for "a key was refused" onto this gauge.**
- `ROUTING_AUTH_FAILURE_COOLDOWN_MS` (default `900000`, `0` refused at boot): how long an account whose API key the provider refused sits out before one request re-tests it, on its first refusal. Each refused re-test doubles it, jittered like every other cooldown step, and a success starts the count over. A refusal counts once, not once per response: requests already in flight when the key was refused come back too — refused, or answered `5xx` or `429` — and while that cooldown runs none of those verdicts, of any kind, moves the count or the label. Only the re-test does. The cooldown is never shortened, and the one thing that still lengthens it is a limiter reset the provider itself named on one of those responses, when it is the later instant.
- `ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS` (default `14400000`, `0` refused at boot): the ceiling on that doubling, so a revoked key is re-tested at most every four hours instead of every fifteen minutes forever.

## [2.14.0] — 2026-10-01

Driven by a read of the 2.13.1 production log and database. (#135)

### Fixed

- **The CLI's refresh-lock contention is no longer read as a dead credential.** `claude` 2.1.286 has three spellings of "another Claude Code process is refreshing the token"; one contains "could not be refreshed" and classified as auth → `needs_reauth`, parking a healthy subscription until a human reconnected it, and another fell through as "a reason this router does not recognize". All three are now `claude-sdk:credential-refresh-contended`, a retryable `503`. "OAuth refresh token is no longer valid" stays auth.
- **A body naming no model is an `invalid_request`, not a `translation_failed`.** Nothing was translated. An empty body now says so, and a `Content-Encoding` request body is refused before it is read with `415 unsupported_content_encoding` — the router routes on a byte sniff and will not decompress to do it. The `request failed` log line carries `content-type`, `content-encoding`, `content-length` and `user-agent`. **`router_requests_total` counts these refusals under `outcome="client_error"`, no longer `translation_failed`** — re-key any alert on the old label.
- **The idle keepalive says why it failed.** A spent subscription window is `info`, not a reasonless `warn`, and the usage gauge is still read when the turn left the credential warm.
- **A model listing that always fails no longer holds the head of the refresh batch**, and the log carries the reason. An endpoint with no `/models` (404/405) is a skip.
- `claude-sonnet-5` priced at the published $2/$10 (was $3/$15).
- The shutdown test pins Bun 1.4's `stop(true)` contract. (#118)

### Added

- **Claude 5.5 family:** price and context-window rows for `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-fable-5-1`; the `opus` and `sonnet` listing aliases follow the bundled CLI's catalog. The model a client sends is still never rewritten.
- `LOG_QUIET_PATHS` (default `/healthz,/readyz`): successful requests to these paths log at `debug`.

### Changed

- **Agent SDK 0.3.286 (bundled `claude` CLI 2.1.286).** Type surface additive only; the five-minute refresh lead and the `auth` command shapes re-verified against the new binary; the host-tool rejection gate untouched.
- **Bun 1.4.2** (image, CI, `engines`). hono 4.13, zod 4.6, vite 8, happy-dom 20, biome 2.5.15, drizzle-orm 0.45.3. The idle probe model is `claude-haiku-4-5-20251001`. `@hono/zod-validator` removed (unused).

## [2.13.1] — 2026-09-16

### Changed

- **Agent SDK 0.3.273 (bundled `claude` CLI 2.1.273).** Re-verified against the new binary before shipping: the CLI still refreshes an access token inside a five-minute lead (`Date.now() + 300000 >= expiresAt`), so the idle-query cold-margin floor from 2.13.0 still holds; `claude auth status` JSON and `claude auth login --claudeai` are unchanged. (#129)
- **README:** logo, social preview, and console screenshots from a demo database with fake data. (#130)

## [2.13.0] — 2026-09-07

### Fixed

- **A turn-free idle query no longer spends a subscription's refresh token — the actual cause of every deauthentication since 2026-09-06, on the third attempt.** The `claude` CLI refreshes an access token at startup whenever it is expired or inside its own five-minute lead, and persists the rotated refresh token only *after* the token endpoint has answered. The router's turn-free queries — the hourly model-catalog sweep and the usage gauge — wanted nothing but the `initialize` handshake, so they closed the query the moment it answered, and the SDK ended the subprocess before that write. The refresh token left on disk was now spent; the next process to present it — a client's turn, the keepalive, or the next probe — was told `invalid_grant`, and the CLI's dead-token handler blanked both tokens. Reconstructed on the 2.12.2 pod for every one of the six accounts lost between 2026-09-06 21:44 and 2026-09-07 12:10 UTC: `afbee92b` (the catalog probe crossed the CLI's lead at 08:11, the next probe at 09:21 blanked it, nothing else touched the directory in between), `27ae4129` (probe at 11:20, blanked by the next client turn at 11:44), and `426a1d04`, the busiest account in the pool at 615 requests a day (probe at 12:10:11, blanked by the next client turn **31 seconds later**). The two refreshes on the same pod that succeeded were both inside real turns, and both produced tokens that lived their full eight hours. `../claude-task-master` wraps the same SDK against the same subscriptions and has never lost one: it runs real turns only.

  2.11.0 read these losses as a double-spend race between two subprocesses; the concurrency data falsified that. 2.12.0 read them as an upstream invalidating idle tokens; the busiest account dying by the same sequence falsified that. `docs/idea/11-anthropic-agent-sdk.md` §3 keeps all three readings, with the timeline and the CLI code paths (`qO`, the `<CLAUDE_CONFIG_DIR>.lock` directory whose creation is visible as the *root's* mtime at each death, the CAS save, `R1e`).

  **The rule: a subprocess that will be ended early must never be the one that refreshes.** `CredentialFreshness.wouldRefresh` answers whether a spawn now would refresh an account's token — metadata, one boolean, nothing on the seam that could hold a token — and `openIdleQuery` asks it **before taking a slot and again after**, refusing with `IdleQueryColdCredentialError` rather than spawning. Inside `CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS` of the access token's expiry the model lister answers `{ kind: "cold" }` and the catalog refresh writes nothing (the previous rows stand, `agent-sdk:credential-cold`); the usage-gauge probe answers `"cold"` and the reading is not taken. Only a real turn — a process that runs to completion — may cross a refresh.

- **The keepalive is re-cut to what a turn can actually do, and runs *before* the gauge read.** A real turn refreshes only when the CLI would — inside that same five-minute lead — so 2.12.x's "warm anything expiring before the next sweep" spent turns that refreshed nothing: the 10:51 keepalive turns on `426a1d04` and `27ae4129` ran with 34 and 14 minutes of token life left, changed no file, and both accounts died on the next probe. `idle_account_probe` now uses the one definition of *cold* every spawn site shares, and the order per account is fixed: the free `claude auth status` check, then — if the token is cold — one small real turn, and **only then** the turn-free gauge read. A cold account that could not be warmed (keepalive off, no probe model, batch full, turn declined or failed) is not read at all and is named in the log. `CLAUDE_SDK_CREDENTIAL_KEEPALIVE=false` now means no probe ever spends a refresh token; the cost is staleness, never a login.

### Added

- `CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS` (default `600`): how close to its access-token expiry a credential counts as cold. **Floored at 300 — the CLI's own lead — and boot refuses anything narrower**, because a margin inside the CLI's window is this bug reinstated by configuration. `CLI_REFRESH_LEAD_MS` pins the CLI constant with its provenance.

### Removed

- `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_BEFORE_MINUTES`. Its premise — that a turn six hours before expiry refreshes anything — was false; the margin that matters is the CLI's, above. A value still set in an operator's environment is ignored.

## [2.12.2] — 2026-09-07

### Fixed

- **The router's own listener was cutting quiet streams.** `Bun.serve` ran with its default `idleTimeout` — 10 s of no bytes in either direction, swept every 4 s — which is shorter than the 15 s heartbeat a quiet SDK stream sends to stay open, so a turn whose tool-call arguments took longer than that to generate (held whole by the rewriter until the block closes, so the client saw nothing) died as `Failed to read … stream` on the client before its first keep-alive went out. Measured on the fleet on 2026-09-07: every such failure on both boxes sat on that 4 s grid with a phase constant per router pod, and a `write_file` call carrying a 1200-word argument reproduced it on demand — start frame at +2.2 s, zero bytes for 11.8 s, socket closed at +14.0 s — while a 93 s text-only answer streamed untouched. `SERVER_IDLE_TIMEOUT_SECONDS` (default `60`, `0` disables, `255` is the ceiling) now sets the listener's clock, `config/listen.ts` is the one seam between `Env` and `Bun.serve`, and a test holds the default to at least two of each keep-alive cadence. (#125)

## [2.12.1] — 2026-09-06

### Fixed

- **The credential keepalive's margin has to span a gap between sweeps, or it never fires.** 2.12.0 shipped a flat 60-minute margin against a 6-hour sweep, which leaves a hole the keepalive can never cover: a token expiring *after* this tick's margin but *before* the next tick is one no sweep sees in time. Against the live pool that was not hypothetical — account `426a1d04` expires at 19:20 with a sweep at 16:31, so it sat 2 h 49 m out (skipped now) and would have been dead by the next tick at ~22:31. The feature was inert for exactly the accounts it exists to protect.

  `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_BEFORE_MINUTES` now defaults to one `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` plus 30 minutes of slack, **derived rather than fixed**, so retuning either keeps them consistent. An explicit setting still wins.

### Field note

The 2.12.0 rollout confirmed the corrected diagnosis prospectively. `idle_account_probe` ran **8 seconds after boot** — it had previously never run at all — and immediately parked `27ae4129`, the account flagged in advance as next to die: idle, access token expired at 11:20, credential blanked at **15:43:13** (509 B → 281 B, both tokens zeroed), with a single process and no concurrency anywhere near it.

## [2.12.0] — 2026-09-06

### Fixed

- **A subscription's credential is kept warm, and the sweep that watches it now survives a restart — the actual cause of the 2026-09-06 deauthentications.** 2.11.0 attributed those three losses to two subprocesses double-spending a rotating refresh token. Reconstructing every request interval from the production log (start = timestamp − `durationMs`, 730 inference requests over ten hours) does not support that: **peak concurrency all day was 2**, at `f97f6dd2`'s blanking **zero** data-plane requests overlapped, and at `a8c0fd1f`'s there was **exactly one** — the request that got the 401. One process on the directory; a double-spend needs two.

  The surviving pattern is the opposite of a race. The accounts doing the work lived (`426a1d04` 12 turns, `df3a4fd0` 2) and the ones nothing routed to died (`a8c0fd1f`, `f97f6dd2`, `afbee92b`, zero each) — which matches Meridian's field note that Anthropic invalidates refresh tokens left unused, and whose remedy is to keep the chain exercised.

  **And only a real turn exercises it.** The turn-free handshake behind the model-catalog sweep and the usage gauge does not rewrite `.credentials.json`: account `27ae4129` sat with an access token three hours expired through three consecutive hourly catalog probes with the file untouched. So the probe that looks like it exercises every account exercises no credential at all, and an unused account goes cold and stays cold until something finally tries to use it.

  `idle_account_probe` now reads each logged-in subscription's **access**-token expiry — metadata, one instant, from a type with no field that could hold a token — and gives any account inside `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_BEFORE_MINUTES` of expiry one small turn to refresh it. This spends a little usage by design; the previous reasoning refused a keepalive because it "cannot move a subscription's refresh-token cliff", which is true of the 30-day *login* cliff and irrelevant here — these tokens were rejected a month before it.

- **A long-interval scheduled task no longer skips itself forever on a restarting pod.** The first gap after boot was measured from process start rather than from the task's last recorded run, so a 24-hour sweep on a container that restarts more often than daily is armed, reported as scheduled, and never fires. `idle_account_probe` had run **zero** times in a ten-hour-old pod, which is exactly why the sweep that exists to notice a dying credential noticed nothing. `ScheduledTaskRun` recorded every run all along; the scheduler simply never read what it wrote. This fixes every long-interval task, not just this one.

### Changed

- `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES` defaults to **360**, down from `1440`. A subscription's access token lives ~8 h, so a daily sweep wakes long after a credential has gone cold and cannot keep one warm however well it works.

### Added

- `CLAUDE_SDK_CREDENTIAL_KEEPALIVE` (default `true`) and `CLAUDE_SDK_CREDENTIAL_KEEPALIVE_BEFORE_MINUTES` (default `60`). With the keepalive off, a cold credential is logged rather than warmed, so the visibility survives either way.

### Documentation

- **`docs/idea/11-anthropic-agent-sdk.md` §3 carried the wrong root cause and is corrected in place**, with the concurrency numbers that falsified it, rather than quietly amended. 2.11.0's refresh-window guard stays — it closes a real hazard the spec had wrongly denied — it just was not what killed these three, and the section now says so at the confidence the evidence carries.

## [2.11.0] — 2026-09-06

### Fixed

- **One `claude` subprocess at a time across an Account's token refresh — the race that deauthenticated half the pool.** Anthropic's OAuth refresh token *rotates* when it is spent, so two subprocesses sharing one `CLAUDE_CONFIG_DIR` across the ~8-hourly refresh instant both present the stored value; the server honours the first and rejects the second, and the losing CLI reads that rejection as a dead login and blanks `.credentials.json` — destroying the winner's freshly rotated credential along with it. On 2026-09-06 that took out three of six production Accounts in nine hours, every one of them with a **month** left on `refreshTokenExpiresAt`: the login was alive, the token string was merely spent. Recovery is an interactive re-login, so this is now prevented rather than detected.

  `providers/claude-sdk/credential-freshness.ts` is the guard. Inside `CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS` of the access token's expiry exactly one subprocess per Account may cross: the first caller is not delayed at all and refreshes as part of whatever it came to do, and the rest wait until the credential file shows the new token, capped by `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS`. No extra subprocess is ever spawned to force a refresh. Outside the window it is one ~500-byte read and nothing else. The 2.11.0 gate had no cross-replica lease and no refusal on a timed-out wait; the current fail-closed admission is recorded under Unreleased.

  It sits *beside* the concurrency semaphore rather than inside it, because that gate bounds memory and only the `query()` paths hold it, while `claude auth status` and the login CLI spawn against the same directory through a raw `Bun.spawn`. Every spawn site takes freshness first and a slot second — one fixed order, so the two cannot deadlock. `CLAUDE_SDK_MAX_CONCURRENCY_PER_ACCOUNT` is deliberately untouched: it is throughput the pool is sized on, and it was never what kept a credential safe.

  The router still reads **metadata, never a token** — two instants and a boolean out of a type with no field that could hold one. The Agent SDK continues to own the credentials and to perform every refresh itself; the gate decides only who waits.

- **The audit reason on a parked credential no longer claims the refresh token expired.** From the router's side a rejected refresh and an expired one look identical, and this incident was the former — three Accounts blanked with a month of refresh-token life left. It now says what is actually known: the CLI has blanked the tokens and the Account needs an interactive re-login.

### Added

- `CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS` (default `300`), `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS` (default `20000`) and `CLAUDE_SDK_CREDENTIAL_REFRESH_POLL_MS` (default `250`). `0` on the skew is legal and means *no lead time* — the window still guards, but only once the token has actually expired.
- `CredentialMetadata.accessTokenExpiresAt`, the access token's own (~8 h) clock, distinct from the `refreshTokenExpiresAt` login clock that was already read. Presence-only on the tokens is unchanged, and the exhaustive key-list assertion that keeps a token from ever riding along now names it.

### Documentation

- **`docs/idea/11-anthropic-agent-sdk.md` §3 recorded the opposite of what happens, and is corrected with the evidence.** It — and the docstring in `concurrency.ts` — had this down as a considered deferral, reasoning that the CLI "carries its own cross-process locking" and that a lost race "fails one request into the ordinary auth classification rather than corrupting the file". Both halves were wrong. The section now carries the file sizes, the timestamps, the mechanism, and the corroborating observation from Meridian's `tokenRefresh.ts` that the refresh token is rotated on every refresh.
- `claude auth status` is documented as deliberately still unguarded, with the reason (its contract says it contacts nobody, and it had not run at all in the window containing the three deaths) and the seam to use if evidence ever contradicts that.

## [2.10.8] — 2026-09-06

### Added

- **The truncation alarm says what the flush closed.** A `tool_use` truncation on 2.10.7 arrived with `lastMessage: "user"` rather than the `"assistant"` that drove the 2.10.7 fix, and could not be reproduced: a stream that ends after a `user` message, one that throws after the block opened, and one that throws immediately all close their blocks correctly, and each is now a test. `flushedBlocks` is the fact that separates them from production — non-zero means the rewriter held that block and closed it, so whatever the renderer still had open was never the rewriter's to close and the discrepancy is between the envelope and the stream; zero means the rewriter was holding nothing at all.

### Documentation

- **Whether a truncated turn can be failed over is answered, and it is a fact about the shape rather than a policy.** A block can only be *open* if its `content_block_start` was forwarded, and on the streaming path a forwarded frame is a written byte — so by the time a turn can be called truncated, the client already holds part of it and "never retry after bytes are on the wire" applies with nothing left to decide. The non-streaming path answers the same question the other way for the same reason: nothing is written until the whole object is, so a truncated fold is still free to be a real status, and it is — which is what already lets the chain try another account there. Two paths, one rule, opposite outcomes, now pinned by tests. The streaming half of that failover was built and then deleted: `primed.done` together with a truncation is unreachable, because opening the block is itself the frame that makes it reachable, and a rule that never fires is one this repo says does not exist.

## [2.10.7] — 2026-09-06

### Fixed

- **A flushed tool-block close was not a `stream_event`, so the renderer never read it.** The enriched alarm answered its question on the first occurrence — `blocks: 1, kinds: ["tool_use"], lastMessage: "assistant", declaredTools: 12, passthrough: true` — putting this squarely in the branch where `ToolRewriter.flush` exists and ran, and still did not close the block. It ran correctly and produced exactly the right events; the last inch undid them. The renderer discriminates on the SDK message's `type`, and the flush added in 2.10.2 reused the filter's `rewrap` helper with whatever message the loop happened to end on. `rewrap` spreads that message and replaces its `event` field — right for every call inside `step()`, where the message *is* the `stream_event` under edit, and wrong at the flush, where the loop's last message is routinely an `assistant` one. The flushed `content_block_stop` then arrived typed `assistant` with a wire event stapled to it, the renderer never looked inside, the block stayed open, and the turn was answered as truncated: exactly as if the flush had never run. Flushed events are now built explicitly as `{ type: "stream_event", event, parent_tool_use_id: null }` — the null parent a fact rather than a default, since the rewriter only ever holds blocks from the turn the client asked for.

  `lastMessage: "assistant"` was in every one of these lines all along; it took the `declaredTools` and `passthrough` fields added in 2.10.6 to know which half of the tree to read it in.

## [2.10.6] — 2026-09-06

### Added

- **The truncation alarm names the tool surface the turn ran with.** Turns still end occasionally on a `tool_use` block that never closes, and the two explanations have opposite fixes: a client that declared tools has a passthrough, so `ToolRewriter.flush` should already have closed that block and something upstream of it is wrong; a client that declared none has no passthrough and no flush at all, and a `tool_use` block appearing at all in that case would mean the built-in catalog `options.ts` elides with `tools: []` was not fully elided — a different bug in a different file. `declaredTools` and `passthrough` on `sdk turn ended mid-answer` say which, instead of costing another measurement round against boxes under live load. Added in the invoker rather than the renderer, which is pure and knows nothing about tools.

### Documentation

- `docs/idea/11-anthropic-agent-sdk.md` §9 records what `lastSystemSubtype` is and is not: the subtype of the last `system` message seen *anywhere* in the turn, **not** the one that ended it. A turn whose stream stops long after a `system` still reports that subtype, and reading it as an ending sent one investigation after a thinking budget that was never involved — the router sets none at all.

## [2.10.5] — 2026-09-06

### Added

- **`request completed` names the conversation and the client.** The line carried method, path, status and the router's own requestId — nothing that says *whose* conversation it was, so a session collision was invisible in production: two requests contending for one SDK session look exactly like one request that died, until you can see they carried the same id. It now carries `x-session-id` and `x-parent-session-id` (a subagent runs in its own session, concurrently with its parent by design, and seeing both is what distinguishes that from two turns of one conversation racing), plus `x-opencode-client` / `-host` / `-model` where a client sets them — a fleet-wide symptom that turns out to be one box, one client build or one model is a different investigation from one that is not. An allowlist rather than "log the headers": a request's headers carry credentials, and the way to be sure none is logged is to name the ones that are not. Values are bounded, like the session key itself.

### Fixed

- **The harness scrub had drifted against opencode 1.18.29.** `BRAND_TOKENS` was case-sensitive, so it matched `OpenCode` and none of the lower-case `opencode` that the built-in `customize-opencode` skill description says a dozen times — the fingerprint travelled anyway. Now case-insensitive, with the longer `OhMyOpenCode` alternative listed first so it is not eaten from the middle. The `You are OpenCode, the best coding agent on the planet.` identity line no longer exists in the V2 prompt, which opens with a generic `You are an AI coding agent.` that carries no brand and is deliberately not scrubbed; that rule is kept and labelled legacy coverage for the older builds a fleet still runs, since it costs nothing when absent.

### Documentation

- `services/dataplane/body/session.ts` states as a rule what was previously an accident: `x-parent-session-id` is **not** a session-key header. A subagent sends its own `x-session-id` and is keyed on that; keying a child on its parent would bind two live conversations to one SDK session, which is the collision rather than the fix. The parent id is logged and routes nothing.

## [2.10.4] — 2026-09-06

### Fixed

- **A translated stream went silent while the upstream was thinking, and the connection died under it.** Same pod, same account, same prompt, back to back, inside the cluster: `/v1/chat/completions` received 210 bytes and the socket closed at 11.9 s, while `/v1/messages` — the byte relay, no translation — carried 20,469 bytes of the same answer and was still streaming when the probe's 22 s cap stopped it. The only difference between the two is the translation. `thinking` and `redacted_thinking` deltas have no openai-chat counterpart and are dropped, correctly — but an extended-thinking model spends its opening stretch emitting nothing else, so the upstream stream is busy while the translated one writes zero bytes and the client's connection sits idle through the whole thinking phase. A chunk that produces no client event now keeps the connection alive when it has been quiet long enough (`DEFAULT_TRANSLATED_KEEPALIVE_MS`, 5 s): an SSE **comment**, which carries no event and no data in any dialect, so a dropped frame never acquires a counterpart just because the connection needed a byte; it does not count as the first byte, for the same reason a forwarded upstream keepalive does not; and it is bounded by a cadence rather than sent per chunk.

  This is the cause behind the truncated agent turns that 2.10.1–2.10.3 chased through tool handling, hidden one-shots and proxy timeouts. Every symptom pointed upstream: the teardown aborts the request, the subprocess dies mid-thinking, and the renderer reports a turn that ended with a `thinking` block open (`sdk turn ended mid-answer`, `lastSystemSubtype: "thinking_tokens"`, no `result`). That diagnostic — added in 2.10.2 and made legible in 2.10.3 — is what found it. It also explains why short requests always succeeded (they finish before the quiet window opens) and why one run of a prompt gave 2 chunks in 11 s while the next gave 3,892 lines in 122 s (the second started emitting text early, so bytes were flowing).

## [2.10.3] — 2026-09-06

### Fixed

- **The truncation alarm 2.10.2 shipped could not answer its own question.** Its first production line read `"kinds":[""]` and `"messages":"[REDACTED]"`: the block's own type was never recorded — `content_block_start` called into the index map without passing it — so a truncated `tool_use` was indistinguishable from a truncated `text`, and the message counter was named `messages`, which is on the log redactor's list because it is what a request body calls its conversation. Block kinds are recorded, the counter is `sdkMessages`, and the alarm additionally carries `lastSystemSubtype`: the line did manage to say that the turn's last SDK message was a `system` one with no `result` after it, and `system` covers several different things whose difference is the difference between a session opening and a run being cut short.

## [2.10.2] — 2026-09-06

### Fixed

- **A turn that stopped mid-answer was handed to the client as a complete one.** Under real fleet load ~1.4% of requests ended with the router logging `sdk stream closed with unterminated content blocks` — and then answering normally. Each one killed an entire agent turn, and the router was the only component that knew the answer was broken and the only one that said nothing about it. Reproduced with a plain **tool-free** request: one run answered in 2 chunks and 11 s where the next gave 3,892 lines and 122 s for the same prompt — so it is not tools, not a harness fingerprint, not session binding, and not an idle timeout anywhere in the path (a 122-second stream survived the whole chain and terminated cleanly). Now, when the stream ends with content blocks still open **and nothing ever stated a stop reason**, the blocks are still closed — a parser is owed sound framing whatever happened — but what follows them is an `error`, not a `message_delta` and a `message_stop`. A client gets a failure it can react to instead of half an answer that looks whole, and a *non-streaming* turn of the same shape becomes a real status before any byte is out, so the failover chain tries the next account instead of the caller ever seeing it. The stop reason separates the two shapes and only one is this failure: an upstream that stated `end_turn` and merely dropped a `content_block_stop` sent a whole answer with one framing event missing, which is repaired and finishes cleanly exactly as before.
- **A tool call's arguments could be lost entirely.** A `tool_use` block's arguments are buffered until its `content_block_stop`, and the early stop ends the SDK loop the instant every emitted call has been denied — a race the stop sometimes wins, taking the held arguments with it. The client then received a block carrying its name, its id and nothing else: `arguments: ""` on the openai wire, which is not JSON, so the reader threw before it could run anything. `ToolRewriter.flush` now empties that hold when the loop ends, preferring the input the `PreToolUse` hook was handed **assembled** over a buffer that may hold only a truncated prefix of it.
- **The truncation alarm now says which early ending it was.** `sdk turn ended mid-answer` carries the open block kinds, the last SDK message and wire event, whether a `result` arrived at all, and how many messages and client frames the turn produced — enough to tell the query iterator completing from a `result` landing mid-block from the subprocess dying, which a bare count never could.
- **A per-request fault was being read as evidence about the account.** An SDK `busy-session` reached the breaker as `server-error`, so it counted toward the failure threshold: three in a row parked a subscription that was answering fine, and under agent load those collisions land on account after account until a healthy pool has walked itself into a cooldown and the next caller is told there is no capacity. Retryable and blameless are different questions, and this is the one kind that answers them differently — the chain still moves on, and the account it left keeps its streak and its status. `subprocess-crash` stays counted, deliberately: a dead subprocess may be this account's config directory or may be this one request, and an ambiguous fault is what a threshold is for.
- **`/api/admin/usage` answered 500, and had since long before 2.10.x.** The operator console's usage dashboard was dead while `/usage/recent` beside it was fine: `TypeError: row2 is not a function`. `usage-read/service.ts` had a module-scope function literally named `row2`, and a bundler renames a local that collides with a hoisted binding by appending a digit — so `row` became `row2`, shadowed the function, and every call site invoked a plain object. The source is correct and every test over it passes, which is why 3,900 tests never saw it: only the shipped artifact has the collision. Renamed to `breakdownRow`, and `bundle-shadowing.test.ts` builds the API with the same command `bin/build` ships and refuses any module-scope function shadowed by a bundler-renamed local at its own call site. (`GET /api/admin/usage?window=24h` → 400 is correct and unchanged: the window is a named enum and the error already says which values it accepts.)

### Documentation

- `docs/idea/11-anthropic-agent-sdk.md` §4 gains "A turn that stopped mid-answer is a failure, not a completion" — the measurement, the stop-reason distinction, and what the alarm now carries. `docs/idea/05-routing-and-failover.md` records that retryable and blameless are separate questions, and which kinds answer them differently.

## [2.10.1] — 2026-09-06

### Fixed

- **A hidden one-shot could take a running conversation's SDK session away from it.** Coding-agent clients fire hidden requests — a conversation title, a summary — carrying the **same** session header as the visible turn and often in parallel with it. Both resolved to one SDK session, the second asked the `claude` CLI to resume a session the first was still running, and the CLI refused — on stderr, behind an `exit 1`, so it read as a subprocess crash, answered `502`, and failed the user's conversation over onto a cold account mid-turn. `providers/claude-sdk/session/inflight.ts` now claims the session key for the duration of a turn: a second request arriving while it is held runs **detached** — a fresh SDK session (`FreshReason: "session-busy"`), and it records nothing. Both halves matter, which is why forking is the backstop and not the answer: a fork would serve the one-shot, but its new session id is what the turn then binds to the conversation, so a throwaway "write me a title" would take ownership of the user's durable lineage. The claim is released by the **answer's own body finishing** — drained, cancelled by a client that went away, or errored — rather than by a callback an invoker could forget, because forgetting it would detach every later turn of every conversation silently. Per replica, and honestly so.
- **The CLI's busy-session wording had drifted, and only the old spelling was matched.** 0.3.x says `is currently running as a background agent`; 2.1.x says `is running as a background session`. The newer one fell past that row to `claude-sdk:subprocess-exit`, which is why the in-place fork recovery that already existed for this condition never ran. Both are matched now, ordered ahead of the crash rule.
- **An openai-chat stream could end with nothing that says it ended.** Two shapes, both measured through the real renderer and the real translator: a turn whose SDK stream stopped mid-block emitted a terminal chunk carrying `finish_reason: null` — nothing in the whole stream ever finished — and a turn whose subprocess died mid-answer emitted an error object and then stopped dead, with no terminal chunk and no `[DONE]`. A client's reader waited at EOF and reported a parse failure with the real cause nowhere in it (opencode's `Failed to read … stream` on a long agent turn). `finish_reason: null` means different things in the two dialects: Anthropic's `stop_reason` is legitimately null, while on the openai wire a null finish says *more is coming*. The mapping stays honest; the **terminal** chunk falls back to the conservative reason the shared table already names, and an upstream error now goes out first — so nothing masks it — followed by a terminal chunk and `[DONE]`. A stream truncated at the transport still gets nothing, deliberately: the upstream never said the message was over.

### Documentation

- `docs/idea/11-anthropic-agent-sdk.md` §4 gains "One conversation, one turn at a time" — why a concurrent turn is detached rather than forked, why the release is the response body, and what one replica does and does not cover — and its §9 classification row records both busy-session spellings. `docs/idea/06-protocol-translation.md` gains the absence and error-termination rules beside the stop-and-finish table.

## [2.10.0] — 2026-09-05

### Fixed

- **Every agent-sized request from opencode answered `400 "the upstream rejected the request as malformed"`.** The request was not malformed. Anthropic meters a subscription request partly by *who appears to be asking*, and the prompt carried a second harness's fingerprints inside a turn the Agent SDK makes as Claude Code: `API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.` Bisected to opencode's environment preamble and its `<env>` block — Claude Code's own preset already injects that preamble, so opencode appending its own copy makes it appear **twice**, and the duplicate is the impersonation signal. Measured on `default`, `opus`, `sonnet`, `haiku` and `claude-opus-5`, and on every account in the pool: not model-specific, not account-specific, and unreachable by failover. `providers/claude-sdk/scrub.ts` removes the fingerprints where the system prompt crosses into `query()` — Agent-SDK egress only, never on the API-key or any other provider path, where the caller's prompt is a passthrough. Each rule is independent (a missing pattern is a no-op), idempotent, and conservative: tool policy, tone rules, task guidance and any user `CLAUDE.md` content survive verbatim. A prompt that was *only* a fingerprint scrubs to nothing, and nothing means the option is omitted, exactly as for a client that sent no system prompt.
- **That `400` read as `invalid-request`, so the router died on it instead of rotating.** `invalid-request` is not retryable — a bad request is bad at every account — so the failover planner never tried another subscription and the client got a dead-end error naming the wrong cause. The sentence is now a named phrase rule (`claude-sdk:extra-usage-gated`) ordered ahead of the bare `apiStatus(400)`, classified `rate-limited`: retryable, so the chain rotates to the next account; the breaker cools the failing one down so the pool is not burned on it again on the very next request; never `credits-exhausted`, which would park a healthy subscription at `402` until a human intervened (non-negotiable 7). When nothing in the pool can serve, the client gets one router-authored sentence naming Extra Usage and `claude.ai/settings/usage` — no account labels, no cooldown timers, no attempt counts.

### Changed

- **Failover walks the whole pool.** `ROUTING_MAX_ATTEMPTS` defaulted to `3`, so a six-subscription pool stopped after two failures with four healthy accounts unasked — the opposite of what a deep pool is for. The default is now the pool itself: the chain tries the next account, and the next, until one serves or every eligible candidate has been tried. It still terminates in at most one attempt per candidate, each a distinct account, and the request deadline still governs the chain. The knob remains for an operator who wants to fail faster than their pool allows; it can only lower the bound, never raise it past the candidates that exist.

### Documentation

- `docs/idea/11-anthropic-agent-sdk.md` §8 gains "the one edit a client's system prompt receives — harness fingerprints" (the measurement, the three properties, and why it is Agent-SDK egress only) and §9 the `Extra Usage gated` classification row. `docs/idea/05-routing-and-failover.md`, `docs/idea/09-deployment.md` and `.env.example` record the new attempt bound.

## [2.9.1] — 2026-09-05

### Fixed

- `/v1/models` on a Claude subscription lists the live handshake rows **and** the shipped family aliases and canonical ids (`opus`, `fable`, `haiku`, `claude-opus-5`, `claude-sonnet-5`, …); live rows win on an alias. A swept subscription had listed only the five rows the CLI reports.

## [2.9.0] — 2026-09-05

### routing

- **Fixed: `round-robin` / `weighted` (and `quota-aware`'s tiebreak) never rotated in production.** The policies read a per-pool `rotationCounter` "owned by the caller", and no caller set it — every rotation policy ran at `0`, a fixed head indistinguishable from the pool's declared order, so twenty new sessions on a six-subscription `round-robin` pool all landed on the first member. The dispatcher now owns a per-pool, per-replica counter (`services/dataplane/rotation.ts`) advanced once per placement the policy actually made: a turn whose Session → Account binding was honored does not move it, so on a Claude subscription pool consecutive *new* sessions land on consecutive subscriptions (20 agents on 6 subs → 4·4·3·3·3·3) and each then stays where it landed.
- **Fixed: a rejected credential mid-chain failed the request.** `401`/`403` (`auth`) was non-retryable, so the first request to land on a subscription whose 30-day login had expired answered `502 upstream_auth_failed` while healthy subscriptions sat beside it; only the *next* request routed around the parked account. `auth` is now retryable in both failure tables (`routing/failover.ts`, `providers/failure/classify.ts`): the account is parked `needs_reauth` / `disabled` exactly as before, one `upstream attempt failed … failureKind=auth` line is logged, and the chain continues to the next candidate — before any byte has reached the client, never after. A bound conversation that hops this way is stamped `x-router-session-restart: failover` and re-bound through the serving account's own session. `client-error` stays non-retryable. The `502` is still the answer when every candidate failed that way or `ROUTING_MAX_ATTEMPTS` ran out.
- **Spec honesty.** `docs/idea/05` no longer calls `round-robin` / `weighted` / `least-used` "unsafe as-is" on subscription pools: the binding is decided before any policy runs and pinned ahead of its ordering, so every policy respects a live binding and only places unbound sessions. `least-used` is documented as implemented (in-flight first, recent tokens as tiebreak; the token window bound stays deferred). The comparison table now says which policy suits a fleet of parallel agents — and that `priority-failover` piles every new agent onto the top account's per-account concurrency gate.
- **Tests.** `test/unit/routing/subscription-pool.test.ts` (6 subs × 20 sessions under every rotation policy; bound-keeps / cooling-rebinds / cooling-fails), `test/unit/dataplane/rotation.test.ts`, `test/integration/claude-sdk-fleet.test.ts` (20 concurrent streaming agents on a 6-sub `round-robin` pool through the real `createSdkConcurrency({global: 24, perAccount: 8})` gate: all served, 3–4 per sub, zero queued, no restart header, second turns resume in place; the same fleet under `priority-failover` queues 12 behind one account's gate), and the expired-login / quota-out mid-chain hops in `claude-sdk-session.test.ts` and `dataplane.test.ts`.

### web

- **Accounts page grouped by provider.** One collapsible section per provider — display name, worst status, `N accounts · M routable`, an attention count, the soonest subscription-login expiry — over the same dense table; groups with an account no clock will fix come first, then the biggest fleet. Sections keep their DOM (and fold state) across refetches, and the provider filter names providers by display name.
- **Subscription login expiry, visible a week early.** Each Claude subscription row reads its plan (`Max 20×`, `Pro`, `Team 5×`) and *Login valid until <local time> · <countdown>* from the new `credential` field, turning warn at 7 days and danger at 2; `present: false` or `needs_reauth` reads *Login expired — reconnect* with the button inline and never a countdown. A dashboard banner on Overview and Accounts (`N Claude subscriptions need a reconnect · M more expire within 7 days`) names the accounts and their deadlines. `exhausted` keeps its own red banner and "needs top-up".
- **Reconnect all.** From the banner or the group header: one guided sequence over the ordinary connect dialog — `Reconnect 2 of 6` in the title, the login started on arrival, authorize URL (copy / open), paste, success → *Next account*, *Skip this account*, *Stop*. Same three server calls as a single reconnect; no second implementation. A regression test pins that a refetched, equal-but-new account row does not restart the login (the first cut looped `POST /connect`, each spawning a `claude` process).
- **Every mutation invalidates its readers on settle, not only on success** — connect start / complete / cancel, re-check, test-now, model discovery — so a completion that failed after the CLI wrote its file, or a test that flipped the status, shows without F5. Test-now also invalidates usage. Accounts and pools poll every `LIVE_POLL_MS` (20 s, `lib/query.ts`) while the tab is visible; focus and reconnect refetches stay on. No client-side timer sends the operator to `/login` — only a server 401 does.
- **Quota gauge readings.** A window with `utilizationSource: "gauge"` renders as a filled bar with its percentage and a *reported* qualifier; the router's own count reads *measured*; a source this build does not know renders as a reading with an *unlabelled* origin instead of crashing the row. The gauge tooltip says where the number came from.
- **Keys → "Point your tool at it" → Claude Code** states that the key must be scoped to a pool holding the Claude subscriptions and, when the key's scope ∩ fleet reaches no `anthropic-oauth` account, says so in a warning on the panel.
- **Polish round.** Settings: the price table opens folded to its first 25 rows with a model/provider search box and *Show all N* / *Fold* (edited rows never fold away; `lib/price-filter.ts`, `PriceTableControls`) — the page drops from ~25 700 px to ~9 400 px. Accounts: usage and cost collapse into one `Usage · 7 days` column that reads *no traffic* for a silent row and puts *metered*/*notional* on hover (`TrafficCell`); the models cell is a count badge with a *show/hide* fold instead of an inline id list; *Weight / prio*; a narrower test-model input. Provider group headers name the pools the group's accounts belong to (joined client-side from the pools read — the accounts read carries no membership). Banners cap the account list at three names + *and N more*. `utilizationSource: "continuous"` — what the SDK's usage-gauge readings actually arrive as — renders exactly like `gauge` (*reported*, filled bar, tooltip "from the subscription's usage endpoint"); `gauge` kept as a synonym, unknown strings still fall back to *unlabelled*.
- UX pass: the usage chart says *No traffic in this window* instead of drawing three flat lines; a refused paste in the connect dialog is shown at the top of the body rather than below the fold; the mobile accounts page no longer scrolls horizontally (a visually-hidden gauge label escaped its table's scroll container); `AccountsRoute` split into `AccountsFilters`, `AccountsNotices`, `AccountDeleteDialog`, and the connect dialog's footer into `ConnectFooter`.

### auth

- **The operator stays signed in across deploys, for thirty days.** Admin sessions now live in Postgres (`admin_sessions`, migration `0023_admin_sessions`): the row stores a SHA-256 hash of the session id (the cookie is the bearer; a dump is not a bag of sessions), the CSRF token as-is, and both expiry bounds. A per-replica read-through cache keeps `authenticate()` off Postgres; the idle slide is written back at most once per `ADMIN_SESSION_TOUCH_INTERVAL_SECONDS` (default 60, replaces `ADMIN_SESSION_SLIDE_FRACTION`), fire-and-forget; logout deletes the row synchronously; `admin_session_purge` is a bounded table sweep under the advisory lock. Defaults raised to `ADMIN_SESSION_IDLE_MINUTES=43200` / `ADMIN_SESSION_ABSOLUTE_HOURS=720` — the trade is written down in docs/idea/13. New knob `ADMIN_SESSION_CACHE_MAX` (1000). Every `bun --watch` restart and every weekly release used to answer `401` on the first console request.
- **Fixed: a reconnected subscription kept reading `needs_reauth` until Re-check.** The request path parks a dead credential in the row *and* in the health store's breaker, and the accounts read overlays the latter; completion cleared only the row. `connect/claude.ts` now calls the same `HealthStore.reset` Re-check does, refreshes the warm catalog, and logs `claude login started` / `completed` / `rejected` / `cancelled` per account — the six-account reconnect had left no line in the pod log at all.
- **Subscription login expiry on the admin API.** Every `anthropic-oauth` account carries `credential: { expiresAt, subscriptionType, rateLimitTier, present }` (null for other providers), read from the CLI's own credential file as *metadata only* — tokens are stripped before anything else touches the object, and a test asserts no token-shaped string survives. Cached per account for `ADMIN_CREDENTIAL_METADATA_TTL_SECONDS` (60). An account whose tokens the CLI has blanked is parked `needs_reauth` on read rather than reported `active`.
- **Real usage percentages for Claude subscriptions.** The Agent SDK's usage gauge (`usage_EXPERIMENTAL…`) is read once per turn *after* the first content frame is out, off the response path, holding the prompt open past `result` so the CLI is alive for exactly one bounded control request; and once per logged-in subscription on the daily sweep through a turn-free query. Readings land in the same per-window buckets as `rate_limit_event`, labelled `utilizationSource: "continuous"`, never as a verdict. `CLAUDE_SDK_USAGE_GAUGE` (true), `CLAUDE_SDK_USAGE_GAUGE_TIMEOUT_MS` (5000), `CLAUDE_SDK_USAGE_GAUGE_MIN_INTERVAL_SECONDS` (60). The console had shown `—` for every window until one was nearly spent.
- **Checking on a subscription never spends usage.** The idle sweep's billed keepalive turn is opt-in (`IDLE_ACCOUNT_PROBE_PAID_TURN`, default `false`); the free `claude auth status` check still runs daily over every subscription. Login completion triggers no probe and no test.
- **`/v1/models` lists the subscription pool.** Claude subscriptions contribute their models — the SDK's `supportedModels()` through a turn-free query, else the shipped Claude table — deduplicated across accounts, alias rows (`opus`, `sonnet`, `haiku`, `fable`) carrying `resolved_model`. A key scoped to six `anthropic-oauth` accounts had answered `{"data": []}`. Migration `0024_model_catalog_source`.
- Tests: `login/status.ts` (the `claude auth status` probe) now has its own suite; the connect flow asserts a completed login clears the live verdict and spends no turn.

## [2.8.0] — 2026-09-05

### wire

- **Claude Code turns are served on translate egress instead of refused.** A cross-dialect hop toward OpenAI now *drops and reports* what the target cannot represent — Anthropic server-side and built-in tools (`web_search_*`, `tool_search_tool_*`, `bash_*`, `text_editor_*`), a `tool_choice` naming one, non-text `document` blocks, `server_tool_use` / `web_search_tool_result` / unknown block types, non-text blocks nested in a `tool_result` — on one `translation dropped fields` warn line per conversion, instead of answering `400 translation_failed`. A `text`-source document travels as text; an image inside a `tool_result` is hoisted into user content after the tool message rather than refused. `400` is reserved for a body that is not a valid Anthropic request. Production had counted 213 such refusals in one week from one Claude Code key.
- **The `request failed` line says why.** A `RouterError`'s scrubbed cause chain (`error`) now rides the line beside `errorClass`/`errorCode`; a translation refusal names its field in the log, not only in the response body.
- **The `upstream attempt failed` line carries the classifier's `signal`, the router's `reason`, and the upstream's own `upstreamMessage`** (bounded by `LOG_REASON_MAX_CHARS`, scrubbed). A subscription pool failing every request had logged `status 502 failureKind server-error` and nothing else.
- **A chain whose every attempt timed out answers `504 upstream_timeout`**, not `503 no_healthy_account` — the timeout is a verdict about a pool that was reached, and the rank table had held the slot for it all along. Connect failures still contribute nothing.
- **Upstream SSE keepalive comments are forwarded on translate egress.** `: OPENROUTER PROCESSING` and friends reached the parser and stopped there, leaving the client a silent socket for exactly the long-TTFT window the upstream was covering. They now go out as comment lines ahead of each chunk's frames, and never count as the first byte.
- **No-candidates messages account for every rejected member (#88).** `2 of 3 accounts … are rate limited (zai, minimax)` now continues `; 1 more needs a human (kimi needs re-auth)`; `disabled` / `needs_reauth` and `model-unsupported` rejections each get a clause, and the all-recoverable case renders exactly as before. Which error class wins is unchanged.
### sdk

- **Fixed:** a Claude subscription whose refresh token had expired was answered as `502` "a reason this router does not recognize" and failed over through every other subscription, while the account read `active` for a week. The renderer now raises a `result` message with `is_error: true` as a real failure (`SdkResultError`, carrying the SDK's `api_error_status` and `terminal_reason`), and the classifier reads every CLI spelling of a dead credential (`Failed to authenticate: OAuth session expired and could not be refreshed`, `Not logged in`, `Please run /login`, `Invalid API key`, `authentication_error`) as `auth` → `401` → `needs_reauth`. (#6 in the deep-dive)
- **Fixed:** `GET /api/admin/usage` answered `500` once a window's token sum crossed 2^31 (`integer out of range` — production measured 4.7 billion cache-read tokens over seven days). Usage aggregates now sum through `float8`, exact to 2^53. (#5)
- **Changed:** the daily `idle_account_probe` tick runs the free `claude auth status` check over **every** subscription account, idle or not, so an expired subscription flips to `needs_reauth` within a day; per-account structured log lines; `partial` now means "cut short" rather than "an account needs a human" (29 consecutive silent partials before), and a sweep that throws records `failed` with its cause. Documented the operator fact behind it: a Claude subscription's refresh token hard-expires ~30 days after login regardless of use — only a re-login moves it.
- **Added:** `sdk_transcript_sweep`, a scheduled task removing the `<session>.jsonl` and `<session>/` artifacts the `claude` CLI leaves under each Account's `CLAUDE_CONFIG_DIR` once older than `RETENTION_SDK_TRANSCRIPT_HOURS` (default 24 h; cadence `SDK_TRANSCRIPT_SWEEP_INTERVAL_MINUTES`, default 60). Pure planner, bounded batch, symlinks never followed, nothing outside the two artifact shapes ever a candidate; a resume onto a swept transcript is a `stale-session` replay, never a failed request. Migration `0022_sdk_transcript_sweep`.
- **Added:** Agent-SDK failure classes for an oversized prompt (`400`, no failover, no breaker strike), a router CLI older than the requested model (`400`, naming the image), an overloaded upstream (`529`, retryable — previously `unknown`, which failed the request outright), the credits-era wordings (`you've reached your <tier> limit`, `you're out of usage credits` → `429`; `organization is out of usage credits`, `usage limit is set to $N` → `402`), a vanished fork point (`No message found with message.uuid` → `stale-session`), and the SDK's structured `api_error_status` as the fallback after every phrase.
- **Changed:** `@anthropic-ai/claude-agent-sdk` `^0.3.220` → `^0.3.261` (bundled CLI 2.1.261). The security gates (`settingSources: []`, empty named allowlist, `canUseTool` deny-by-default, `ANTHROPIC_*` stripped) and the CLI resolution ladder re-verified against it; one type break in the passthrough tool definition fixed. `resumeDropsTurn`, `permissionPrompts: 'none'`, and `user_message_uuid` evaluated and deliberately not adopted (see docs/idea/11).
- **Wired:** `LOG_REASON_MAX_CHARS` into the dispatcher's `log.reasonMaxChars` (bounds the scrubbed upstream text on the `upstream attempt failed` line) and documented it in the env reference.

## [2.5.0] — 2026-08-02

A deep-dive sweep across routing, the Agent SDK layer, usage accounting, the database layer, and the operator console, driven by five parallel audits of the areas v2.4.0 touched.

### Added

- `x-router-session-restart` response header: when a bound session is rebound off a cooling account (preflight) or failed over mid-chain, the response says so — the loss of upstream-side resumability is surfaced, never silent.
- `ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS` (default 30): the `Retry-After` answered when every candidate is out for a clock-recoverable reason but no reset instant is known. Replaces a hard-coded 1-second floor that invited a retry storm.
- Busy-session retry-as-fork on the Agent SDK path: two concurrent turns resuming one SDK session no longer fail over to a cold account — the loser retries once in place with a session fork, full history intact.
- Images nested in `tool_result` blocks are forwarded to the model (hoisted to sibling content blocks) instead of being silently dropped; `image/jpg` is normalized to `image/jpeg`; an image the router cannot forward is named in place (`[image omitted: …]`) instead of a generic label.
- Accounts table shows per-account last-used time (the column v2.4.0 unbroke); account edit dialog gains per-window token-limit ceilings, making the measured quota bars reachable for the first time.
- `describeError` in `@multi-ai-router/core`: every error log walks the cause chain innermost-first (AggregateError included), so a driver's complaint is never hidden behind a wrapper's statement text again — the failure mode that kept the `last_used_at` bug invisible. Six wrapper-only log sites converged on it.
- Live-database integration tests for every raw-SQL repository method that had none (`findIdle`'s NULLs-first ordering, usage series/breakdown/latency/totals), plus a mechanism probe pinning the raw-`Date` bind failure the v2.4.0 fix corrected.

### Fixed

- **Rebind is never worse than `fail`.** A rebind that finds no replacement account no longer destroys the session binding — the whole-pool-cooling case now answers the same honest `429` + `Retry-After` as `fail` mode with the binding kept, and the post-reset retry resumes warm. Rebind also no longer fires on a probe-in-flight hold, and the blocked 429 names the real reason with estimated resets labeled as such.
- **A concurrent rate-limit can no longer demote a dead account.** `recordFailure` now refuses to overwrite a terminal verdict, so an `exhausted` account keeps its `402`/"needs top-up" instead of gaining a countdown and timer retries.
- **SDK-path 429s carry `Retry-After`.** The reset instant delivered by the stream's `rate_limit_event` now reaches the error response instead of being dropped at classification.
- **A mid-turn upstream error on a non-streaming SDK request fails over.** It was relayed as a 502 while recording *success* on the account — no failover, failure streak reset. Zero bytes had reached the client, so trying the next pool account is honest and now happens. Subprocess crashes are also no longer collapsed into "no healthy account".
- **Credit-balance exhaustion on the SDK path classifies as `402`/`exhausted`** (string sourced from the vendored CLI), no longer retried on a timer as if rate-limited.
- Token accounting on tool-call turns: input and cache-read counts are no longer lost on early-stopped turns — the dominant agent-traffic shape under-reported systematically.
- Concurrency permits can no longer leak when a launch fails before the subprocess exists (a leak that silently wedged an account); session-binding writes are serialized per key so a rebind's clear can never land after its new bind.
- The console no longer claims a window-spent account is "Eligible for routing": the routable count and status cell subtract accounts blocked by a spent quota window. Unmeasured latency renders as "—", never "0 ms". Audit log updates after the mutations it records. Quota gauges no longer rebuild every element on each 30-second tick.
- `context_management` (an SDK-only field stock Anthropic clients crash on) is stripped from forwarded stream events; `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `CLAUDE_CODE_SESSION_KIND=bg` are forced on SDK subprocesses (the connectors door is not covered by `strictMcpConfig`; the scratchpad block advertised a router-internal path).
- Boot-migration failures log the actual Postgres complaint (cause chain) through a credential scrubber — the migrate-time logger previously wrote unredacted and wrapper-only.
- Raw-SQL convention: un-cast bind parameters in usage read/rollup queries gained explicit casts; `width_bucket` can no longer be reached with a non-positive slot count.

### Changed

- Dependencies: hono 4.12.33, drizzle-orm 0.45.2, @hono/zod-validator 0.9.0, biome 2.5.6, vite-plugin-solid 2.11.14. (`@anthropic-ai/claude-agent-sdk` 0.3.220 was already latest. Major bumps — TypeScript 7, solid-router 1.0, Vite 8 — deliberately deferred.)
- Log limits and intervals became config: `LOG_REASON_MAX_CHARS` (200), `USAGE_LOG_REPORT_INTERVAL_MS` (60000).
- `ADMIN_OIDC_CLIENT_SECRET` and `ADMIN_API_TOKEN` added to the SDK subprocess env strip list (defense in depth).
- Usage recorder: shutdown flushes late-enqueued records and counts anything a refusing writer stranded; log throttling reports trailing counts instead of under-reporting bursts forever.

## [2.4.0] — 2026-08-02

### Added

- `ROUTING_BOUND_ACCOUNT_COOLING_DOWN` chooses what happens when a session is bound to an account that is merely cooling down: `fail` (the default, unchanged behavior — `429` + `Retry-After`, binding kept) or `rebind` (invalidate the binding and start fresh on another eligible account). `rebind` suits pools with more than one account and clients that resend full history every turn, where the abandoned upstream resumability costs nothing and a spent window stops hard-blocking the session. The routing layer already knew both options; until now no config selected one.

### Fixed

- `last_used_at` stamping worked again — `markUsed` interpolated a raw `Date` into a raw sql template where no column encoder applies, so postgres.js refused it at bind time and every stamp since 1.2.0 silently failed, leaving every account's `last_used_at` NULL and making the idle probe treat busy accounts as never-used. The instant is now bound as an ISO string with an explicit `::timestamptz` cast, and a live-database integration test covers the stamp.
- A refused usage write logs its cause chain innermost-first, not just drizzle's "Failed query" wrapper — the wrapper's statement text had hidden the actual client-side bind failure inside the 200-char budget for days.

## [2.3.2] — 2026-08-01

### Fixed

- Dialogs are wider, and width is now a named size on the shared `Modal` rather than one hardcoded number. The panel was pinned at `34rem`, a width chosen for a one-sentence confirmation and then inherited by the account, pool and key forms — which are two-column and dense, so labels wrapped, member lists were squeezed, and a pool with five accounts rendered as a column of ellipses. `sm`/`md`/`lg` (40/56/76rem) are set as a custom property in one stylesheet; every dialog is wider than before, and the dense forms are much wider.

## [2.3.1] — 2026-08-01

### Fixed

- A completed SSO sign-in returns to the console instead of ending on a "you can close this tab" page. The callback was a dead end, so the operator finished the login by hand. It now navigates to `/` — client-side rather than as a `302`, because this response is the tail of a cross-site chain that began at the identity provider, and a server redirect can arrive without the `SameSite=Strict` session cookie the response just set, bouncing back to `/login` as though the sign-in had failed. A visible link is the no-JS path.

## [2.3.0] — 2026-08-01

### Fixed

- A rejected admin sign-in now leaves a record. The `/oidc/callback` route renders its own HTML and therefore never reached the error handler, so the only trace of a failure was an unstructured `console.error` on stdout — no level, no `requestId`, invisible to a log aggregator, and the sole `console.*` call left in the router. It is now a structured `warn` line (`component: "admin-auth"`, the diagnostic `reason`, the request id) plus an `admin.login_failed` audit row with `method: "oidc"`, which the password path has always written and this one never did. The browser still receives only the one generic sentence.
- A failed token exchange reports the endpoint's HTTP status as its diagnostic instead of being folded into an unlabelled `auth` kind. The response body is deliberately not logged: some providers quote the authorization code and client secret back inside it.

### Changed

- `ADMIN_OIDC_ADMIN_EMAIL` is a comma-separated allowlist. A self-hosted router is normally run by a team, and pinning one address meant every other operator shared a credential or could not sign in at all. Entries are trimmed, lowercased, and deduplicated at boot; a value naming no email (`","`) is refused at boot rather than left to fail every login. This is not multi-user: there are still no user rows, no roles, and no per-person state — every entry maps onto the same single admin principal.
- The admin session and its audit rows carry the email the identity provider actually asserted, not the configured value. With one allowed address the two were the same string; with several, using the configured list would attribute every session and every logout to whichever entry sorted first.

## [2.2.0] — 2026-07-31

### Fixed

- Split spend into its own **COST** column on the accounts and keys tables (#65).
- An unread quota window reads "no reading yet" rather than claiming the provider exposes no signal (#69, #70).

### Changed

- Declared `policy.defaultTier` GREEN so a merge to `main` never deploys (#66).
- Hardened two live-Postgres suites against cross-test interference: the admin credential is evicted and restored rather than the table wiped (#64), and `scheduled_task_runs` is cleared before the last-run assertion (#61).

## [2.1.0] — 2026-07-30

### Added

- Optional local admin password login alongside OIDC — an argon2id hash set by `bin/admin set-password`, off by default, fail-closed on a non-loopback `PUBLIC_URL` (#52, #59).

### Fixed

- The ten confirmed findings from the 2026-07-30 frontend audit (#58).
- `bin/lint` on `main`: `.claude/**` is excluded from Biome.

### Changed

- Completed the admin OIDC rollout and its documentation (#47), and corrected the README claims the new intro still got wrong (#53, #56).

## [2.0.3] — 2026-07-30

### Changed

- Added bounded server-side diagnostic kinds for failed admin OIDC callbacks. The browser still receives one generic verification failure, while operators can distinguish discovery, JWKS, token-claim, principal, and state failures without logging token or claim material.

## [2.0.2] — 2026-07-29

### Fixed

- Widened the shared OAuth-state provider column to text so the internal `admin-oidc` state namespace can coexist with code-defined upstream provider ids without pretending the admin identity provider is an inference provider.
- Repaired the Drizzle migration journal so the widening migration is applied by the runtime migrator.

### Changed

- Relabeled the console action from **Sign in with OIDC** to the operator-facing **Sign in with SSO**.

## [2.0.1] — 2026-07-29

### Changed

- Shipped the SSO button relabel. This release retained the OAuth-state enum mismatch fixed in 2.0.2 and should not be deployed.

## [2.0.0] — 2026-07-29

### Breaking

- Removed `ADMIN_USERNAME`, `ADMIN_PASSWORD`, and `ADMIN_PASSWORD_HASH`. The router no longer ships a local password-login path. Existing deployments must register an OIDC client and configure the required `ADMIN_OIDC_*` values before upgrading; boot fails closed when the relying-party configuration is incomplete.
- Removed `POST /api/admin/auth/login`. Browser authentication now starts at `GET /api/admin/auth/oidc/start` and returns through `/api/admin/auth/oidc/callback`.

### Added

- Generic admin OpenID Connect discovery, authorization code exchange, PKCE S256, JWKS caching, RS256 ID-token verification, nonce validation, verified-email enforcement, and optional immutable subject pinning ([#42](https://github.com/developerz-ai/multi-ai-router/pull/42)).
- One-shot, ten-minute admin OIDC state built on the existing OAuth-state repository.
- OIDC-only console login and a callback result page.
- Provider-agnostic setup and security documentation in [`docs/idea/13-admin-oidc.md`](docs/idea/13-admin-oidc.md).

### Changed

- Admin browser sessions are issued only after the IdP-asserted email matches `ADMIN_OIDC_ADMIN_EMAIL`; `ADMIN_OIDC_ADMIN_SUBJECT` can add an exact `sub` match.
- Login throttling now protects OIDC start and callback by client IP rather than a local username/password attempt.
- `bin/setup` points operators to the OIDC setup contract instead of generating local admin credentials.
- `ADMIN_API_TOKEN` remains the independent, auditable break-glass path for scripts and IdP outages.

## [1.4.1] — 2026-07-28

### Fixed

- **`GET /v1/catalog` answered `data: []` for the first hour after a deploy.**
  Every scheduled task waits one full jittered interval for its first tick, which
  is right for a sweep that deletes rows — nothing is looking at it. The model
  catalog is the first task here whose output someone can *see missing*, and an
  hour of an empty listing is indistinguishable from a broken endpoint. Caught by
  calling the endpoint on production rather than by a test, because no test
  asserted a thing nobody had thought to want yet.

  Tasks may now state a `startupDelayMs`; the catalog asks for thirty seconds and
  nothing else asks for anything. It is the **first gap only** — a task that kept
  using it would run on a cadence nobody configured, which for a sweep making
  outbound requests is a self-inflicted rate problem. Both halves are asserted.

## [1.4.0] — 2026-07-28

### Added

- **A model catalog, refreshed hourly, with each model's context window.** Every
  account's upstream is asked what it serves and the answer is stored with how
  much fits in each model — the data behind the new catalog endpoint and the
  console's model column. It costs nothing to run: a model listing spends no
  tokens and no quota window, unlike the keepalive sweep beside it.

  **It writes a description, never a routing decision.** `supported_models` — the
  column that decides which accounts a request may land on — stays operator-owned
  and is untouched by any timer, exactly as its own note has always said. The new
  `model_catalog` table is read by nothing in selection, which is what lets it
  refresh itself at all: an upstream retiring a model changes what the router
  *says* and never where a request goes.

  Skipped for Claude subscriptions (the Agent SDK owns that catalog and there is
  no endpoint to GET), for `openrouter` (an aggregator of several hundred models
  it does not itself serve), and for accounts the operator disabled. The batch is
  ordered **oldest catalog first**, so a fleet larger than one tick rotates
  through rather than refreshing the same few forever.

- **Context windows for the providers whose listings state none.** Verified
  against the live endpoints rather than assumed: z.ai, MiniMax, OpenAI and
  Anthropic all answer `/v1/models` with an id, an object type and an owner and
  nothing else. Those windows now ship in a pinned table with a date, structured
  exactly like the price tables next door. Google, Mistral, Groq, Together and
  Cerebras are deliberately absent — their listings carry a real size, so the
  parser reads a live number and a shipped row would only be a staler copy.

  Every window is labelled `upstream` or `shipped` wherever it is rendered. Both
  are real published figures; only one can know about a model released after the
  image was built.

- **`GET /v1/catalog` and `GET /v1/providers`** — this router's own listings, with
  context window, price, and how many accounts stand behind each model. Same
  router key, same scope intersection, and the model set comes from the same
  implementation `/v1/models` uses, so the two can never disagree about what a key
  can reach.

  A **passthrough account contributes here and not to `/v1/models`**, which is the
  point of having both: an account declaring no `supported_models` serves any name
  and therefore advertises nothing enumerable, while its upstream has told the
  sweep exactly what it serves. `null` means unknown in every numeric field —
  never zero, never unlimited.

- **A consumption sparkline beside the quota bar.** Two windows both two-thirds
  spent look identical until one of them shows the whole two-thirds went in the
  first hour, and only one of those is about to run out. It is the same
  measurement as the bar — the total is the sum of the slices, from one query —
  and it appears only where the bar is the router's own count, never beside a
  provider-reported percentage.

### Fixed

- **Claude Opus 5 priced as unknown, so subscription usage reported `$0`.** The
  Anthropic price table stopped at the 4.x families. Opus 5, its fast variant, and
  the 4.x models below 4.6 are all named now, along with **Sonnet 4.5 — which the
  keepalive sweep itself sends**, so until now every turn this router billed
  itself priced as free.

  Fast-mode variants are priced **by name, never by multiplying the base model**:
  Opus 4.7 fast bills at 6× its base and Opus 4.8 and 5 fast at 2×, so a derived
  rate would have over-reported one family threefold.

## [1.3.2] — 2026-07-28

### Fixed

- **`GET /api/admin/accounts` answered `500` whenever any account had a token
  ceiling configured.** The measured-usage query aliased a column `window`, which
  is a **reserved keyword** in Postgres (it introduces a window-function clause),
  so the whole statement was a syntax error. Every caller was unit-tested against
  a stub, so nothing caught it until the live console broke. The column is
  `window_kind` now, and a new integration test runs the real statement against a
  real PostgreSQL — the only thing that could have caught this.

## [1.3.1] — 2026-07-28

### Fixed

- **`windowTokenLimits` rejected every realistic map.** Zod treats a record keyed
  by an enum as *exhaustive*, so setting a ceiling for one window answered
  `seven_day_opus: expected number, received undefined` and demanded all five
  kinds. A plan has one or two windows an operator cares about, so a partial map
  is the normal case — `partialRecord` now.

## [1.3.0] — 2026-07-28

### Added

- **A usage progress bar for windows the provider never reports on.** Anthropic
  publishes no numeric quota limit and its SDK sends a `utilization` only when a
  window is already near its edge — so for most of every window the console had
  an empty gauge and an em-dash. An account can now carry operator-set token
  ceilings per window (`windowTokenLimits`), and the console fills the bar from
  tokens **this router measured** against them.

  Two rules keep it honest. The provider's own reading always wins when it
  exists — the measured fraction is only a fallback, never an override. And the
  bar says what it is: measured by us, against a limit you chose, from a provider
  that counts differently. **Nothing in routing reads it** — a guess about
  someone else's accounting must not decide which account serves a request.

  Usage is counted from the window's **own** span (`resetsAt - span`), not from
  "N hours ago": a five-hour window resetting in twenty minutes opened 4h40m ago,
  and the two ranges differ by exactly that much.

## [1.2.0] — 2026-07-28

### Added

- **An idle-account keepalive sweep.** A Claude subscription's tokens are
  refreshed by the Agent SDK, but only *when it runs* — the access token lasts
  hours and the refresh token weeks, so a subscription nobody routes to is not
  idle, it is expired, and the operator finds out at the moment they needed it.
  A daily task now spends one real, billed request on any account unused for
  `IDLE_ACCOUNT_AFTER_DAYS` (default 7). The request *is* the refresh.

  It asks the `claude` CLI whether the account is still logged in **first** —
  free, contacts no provider — and for one that answers "logged out" it marks
  `needs_reauth` and **skips the billed turn entirely**: that test would fail for
  a reason only a human can fix, and paying to re-learn a fact we hold is a slow
  leak rather than a keepalive.

  Cost is bounded by the *threshold*, not the interval: testing an account counts
  as using it, so each account is touched about once per idle window. Bounded per
  tick, resumable, and abort-checked between accounts so a shutdown never lands
  mid-turn.
- `accounts.last_used_at`, stamped by the usage recorder's existing background
  drain (never on the request path), so "has this account gone unused" is one
  indexed question rather than a scan of a table retention prunes.
- `IDLE_ACCOUNT_PROBE_INTERVAL_MINUTES`, `IDLE_ACCOUNT_AFTER_DAYS`,
  `IDLE_ACCOUNT_PROBE_BATCH_SIZE`.

## [1.1.4] — 2026-07-28

### Fixed

- **A spent Claude plan window was not classified at all.** The wording a plan
  actually uses — `"You've hit your weekly limit · resets Jul 30, 11pm (UTC)"` —
  shares no phrase with the rules that existed, so it fell through to
  `UNCLASSIFIED`: an unknown failure for the single most ordinary thing a pooled
  subscription does. It now reads as `rate-limited` (`cooling_down` + `429`),
  never `auth`, which would have parked a perfectly good subscription at
  `needs_reauth` for a window a clock reopens.

## [1.1.3] — 2026-07-28

### Fixed

- **The failed-test log recorded the router's own words, not the upstream's.**
  1.1.2 logged a failed "Test now", but logged the router-authored message — so
  an upstream failing for a reason this build has no rule for was recorded as
  "the Claude Agent SDK failed for a reason this router does not recognize". A
  tautology, and a dead end for whoever has to write the missing rule. The probe
  now carries the upstream's verbatim text through to the log line (never to the
  response body, which is a contract with the console).

## [1.1.2] — 2026-07-28

### Fixed

- **The quota reading "Test now" ingested never reached the console.** 1.1.1 folded
  the turn's `rate_limit_event` into the SDK quota store, but the console and
  routing both read a *health snapshot*, so the reading landed somewhere nothing
  renders and the windows stayed as stale as before. The resulting signal is now
  folded into the health store too — the same hop the dispatch path makes.
- **A failed "Test now" left no trace anywhere.** Its message is router-authored
  by design, so when an upstream fails for a reason this build has no rule for,
  the only copy of what it actually said was the one being discarded — a dead end
  for the operator and for whoever has to write the missing rule. A failed test
  now logs the provider, model and reason at `warn`.

## [1.1.1] — 2026-07-28

### Fixed

- **Every Claude subscription reset instant was being discarded.** The Agent SDK
  reports `rate_limit_info.resetsAt` in epoch **seconds** (verified live against
  SDK 0.3.220); the router read it as milliseconds, landing it in 1970, where it
  failed the "still in the future" check and was dropped as stale. That silently
  cost the whole subscription reset surface — no per-window countdown in the
  console, `resetSource: "unknown"` instead of `provider-reported`, and a circuit
  breaker estimating a backoff while holding the provider's exact answer. Both
  units are now accepted, so an SDK that switches to milliseconds cannot re-break
  it in the other direction.
- **"Test now" billed a turn and threw away the quota reading it paid for.** The
  SDK volunteers `rate_limit_event` on every query, not only near a limit. The
  probe ignored it, so an account's quota windows stayed empty until unrelated
  traffic happened to route through it — backwards for the one button whose job
  is answering "how is this account doing". The readings now land in the same
  store the dispatch path writes to.
- **A spent Claude subscription reported "the Claude Agent SDK turn did not
  succeed (success)".** That failure arrives as `subtype: "success"` with
  `is_error: true` and the reason in `result`; the probe rendered the subtype and
  discarded the reason. It now reads the stated reason through the same
  classification table the data plane uses, so a spent window says so.

## [1.1.0] — 2026-07-27

### Added

- `ADMIN_API_TOKEN` — a bearer credential for `/api/admin/**`, so the admin API
  can be driven by a script, a CI job, or an agent rather than only a browser
  session. Unset by default, which leaves the plane browser-only. Boot refuses a
  token under 32 characters (nothing rate-limits this credential the way the
  browser OIDC start/callback is throttled) or one wearing the `mar_live_` router-key prefix (the
  admin guard rejects that prefix outright, so it would authenticate nothing).
  Router keys still cannot reach the admin plane under any configuration.

### Fixed

- **Kimi: a spent billing cycle disabled the account permanently.** Kimi
  announces it as `403 permission_error`, which fell through to the status
  default `auth` — and an `api-key` account's auth failure parks at `disabled`,
  a state no timer lifts. An operator had to re-enable a credential that was
  never broken, for a quota Kimi refills on its own clock. Now classified
  `rate-limited` off the wording, so the genuine `permission_error` still reads
  as an auth failure.
- **z.ai: a spent weekly plan window was re-probed every five minutes.** z.ai
  reports the reset instant only inside the error message — no `retry-after`, no
  `x-ratelimit-*` — so the breaker fell back to its backoff, capped at five
  minutes, against a window with days left to run. The instant is now parsed and
  reported as `provider-reported`, and `1310` is pinned as its own signal.
- `GET /api/admin/auth/session` no longer risks a `RangeError` when rendering a
  session with no expiry.

## 1.0.0 — 2026-07-26 (never tagged; first released in [v1.1.0](https://github.com/developerz-ai/multi-ai-router/releases/tag/v1.1.0))

First stable release. Multi AI Router is a self-hosted proxy: point your tools
at one OpenAI/Anthropic-compatible endpoint, and it fans out across whatever
pool of provider accounts and API keys you've given it — several Claude
subscriptions side by side, a mix of OpenAI-compatible vendors, local Ollama —
picking a healthy account per request and failing over without you touching
your tooling config.

### Added

- Full data plane: `/v1/messages`, `/v1/chat/completions`, `/v1/responses`,
  `/v1/messages/count_tokens`, `/v1/embeddings`, `GET /v1/models/:id` — with
  cross-dialect translation (OpenAI ⇄ Anthropic) for streaming and
  non-streaming requests alike.
- Claude Max/Pro/Team subscriptions as a first-class provider, driven through
  `@anthropic-ai/claude-agent-sdk` with one `CLAUDE_CONFIG_DIR` per account,
  an explicit tool allowlist, and passthrough-only tool execution on the
  client — the router never runs a tool on its own host.
- ChatGPT/Codex OAuth and 17 provider drivers total, including six
  OpenAI-shaped vendors, native Gemini over Google's OpenAI-compatible
  surface, and Ollama with optional (no-auth) local endpoints.
- Routing: filter → policy → failover chain, health snapshots, circuit
  breaker, `cooling_down` vs `exhausted` distinction (429+`Retry-After` vs
  402), per-account "Test now" real completion probe.
- Router keys: named, encrypted at rest, viewable/copyable any time (no
  "shown once" flow), scope enforced as pool-members ∩ key-scope, per-key
  rate limits.
- Admin plane: full CRUD for accounts, pools, and keys; OAuth connect flows
  for Claude subscriptions and ChatGPT/Codex; guided onboarding walk from
  zero accounts to a working key with copy-paste client snippets (Claude
  Code, Cursor, Codex CLI, Aider, OpenAI SDK, curl).
- Operator console (SolidJS SPA): usage totals per key/account/pool/model
  windowed today/7d/30d/custom, live request feed, quota gauges, top-N,
  inline sparklines, dark-first design tokens — served from the same origin
  as the API, no CORS.
- Scheduler: in-process jittered timers with `pg_try_advisory_lock` per task
  — usage rollup, OAuth-state purge, quota-floor recovery — every task
  idempotent, resumable, bounded-batch, with `ScheduledTaskRun` visibility.
  No broker, no cron, no refresh timer for Claude subscription tokens.
- 11 Drizzle migrations, Postgres 16+ via `postgres.js`.
- Observability: structured JSON logs with request-id propagation and a
  tested credential redactor, Prometheus-style `/metrics` including
  `router_overhead_seconds`, `/healthz` and `/readyz`.
- `bin/bench`: overhead-measurement harness (p50/p95/p99 + added
  time-to-first-token vs a stub upstream), wired as a non-blocking CI report
  against a committed baseline.
- Multi-arch (`amd64`/`arm64`) container image published to
  `ghcr.io/developerz-ai/multi-ai-router` on release tags, `docker compose up
  -d` starting router + Postgres with a health-gated startup.
- `SECURITY.md` with coordinated disclosure, `.github/SETTINGS.md` for
  repo-config guidance.

### Fixed

- **A recovering account now takes exactly one probe, not the whole backlog.**
  The circuit breaker's half-open state promised "one request through as a
  probe", but nothing admitted one: the reset instant passing made the account
  eligible to every waiting request at the same millisecond, so everything that
  queued up during a five-minute cooldown dispatched at it together and rate
  limited it again. One request is now admitted; the rest are dropped as
  `probe-in-flight` and answered `429` with the hold's expiry. The operator's
  **Re-check now** joins the same gate rather than adding a second recovery
  path.
- **`ROUTING_FAILURE_THRESHOLD`, `ROUTING_BASE_BACKOFF_MS`, and
  `ROUTING_MAX_BACKOFF_MS` now reach the breaker.** All three were parsed at
  boot, documented in the environment reference, and read by nothing — the
  breaker silently ran its module defaults. Backoff is also jittered now, so
  accounts tripped in the same second no longer return in the same millisecond
  and re-stampede whatever knocked them over. New `ROUTING_HALF_OPEN_HOLD_MS`
  bounds a probe that never reports.
- **A pool's overflow account can no longer sit outside the pool.** A key
  scoped to a pool used to reach that pool's overflow even when the account
  belonged to no pool the key names — spending it once every member cooled
  down, and advertising its models in `/v1/models`. Candidates are
  `pool_members ∩ key_scope` with no exception: the overflow is now one of the
  pool's own members, held back from the policy. The admin plane refuses a
  write that breaks the rule (`overflow_not_member`, `400`), including an edit
  that would drop the overflow's own membership; routing ignores a reference
  that predates it; migration `0010` backfills existing rows as memberships, so
  behavior is unchanged and the reach becomes visible in the pool's member
  list.
- A `<select>` in the console rendered its first option instead of the stored
  one — a pool on `round-robin` read as `sticky`, and one with an overflow read
  as "None".
- `router_overhead_seconds` no longer double-counts a successful attempt's
  own upstream wait time.
- Session-slide writes to the store throttled instead of firing on every
  request.
- Log redaction gaps closed for JWTs, connection strings, and vendor API
  keys, while still preserving diagnosable structure (host/path kept).
- SPA static-file serving hardened against path traversal, with the fallback
  route never shadowing a real, mounted API request.

### Documentation

- Full spec under `docs/idea/` (architecture, domain model, providers,
  routing/failover, protocol translation, security, observability,
  deployment, roadmap) reconciled against shipped behavior — no more "not
  implemented" framing for features that ship.
- README rewritten around the actual product story: your tools → Multi AI
  Router → providers.

[2.12.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.12.2
[2.13.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.13.0
[2.13.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.13.1
[2.25.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.0
[2.25.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.1
[2.25.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.2
[2.25.3]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.3
[2.25.4]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.4
[2.25.5]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.5
[2.25.6]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.6
[2.25.7]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.7
[2.25.8]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.25.8
[2.26.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.26.0
[2.26.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.26.1
[2.27.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.27.0
[2.28.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.28.0
[2.28.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.28.1
[2.29.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.29.0
[2.30.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.30.0
[2.30.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.30.1
[2.31.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.31.0
[2.32.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.32.0
[2.33.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.33.0
[2.34.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.34.0
[2.35.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.35.0
[2.36.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.36.0
[2.37.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.0
[2.37.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.1
[2.37.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.2
[2.37.3]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.3
[2.37.4]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.4
[2.37.5]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.5
[2.37.6]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.6
[2.37.7]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.7
[2.37.9]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.9
[2.37.10]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.10
[2.38.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.38.0

[2.39.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.0
[2.39.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.1
[2.39.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.2
[2.39.3]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.3

[2.39.4]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.4

[2.39.5]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.5

[2.39.6]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.6

[2.39.7]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.7

[2.39.8]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.8

[2.39.9]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.9

[2.39.10]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.10

[2.39.11]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.11
[2.39.12]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.12
[2.39.13]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.13
[2.39.14]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.14
[2.39.15]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.39.15
[2.40.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.0
[2.40.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.1
[2.40.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.2
[2.40.3]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.40.3
[2.41.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.41.0
[2.42.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.42.1
[2.42.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.42.2
[2.45.5]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.5
[2.45.6]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.6
[2.45.7]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.7
[2.45.8]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.8
[2.45.9]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.45.9
[2.46.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.46.0
[2.47.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.47.0
[2.48.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.48.0
[2.48.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.48.1
[2.49.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.49.0
[2.50.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.50.0
[2.51.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.51.0
[2.52.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.52.0
[2.52.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.52.1
[2.52.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.52.2
[2.53.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.53.0

[2.54.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.54.0

[2.54.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.54.1

[2.54.2]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.54.2

[2.55.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.55.0
[2.56.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.56.0
[2.57.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.57.0
[2.57.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.57.1
[2.58.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.58.0
[2.59.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.59.0
[2.60.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.60.0
[2.60.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.60.1
[2.61.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.61.0
[2.62.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.62.0
[2.63.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.63.0
[2.63.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.63.1
[2.64.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.64.0
[2.65.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.65.0
[2.65.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.65.1
[2.66.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.66.0
[2.67.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.67.0
[2.68.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.68.0
[2.70.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.70.0
[2.70.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.70.1
[2.71.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.71.0
[2.72.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.72.0
[2.75.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.75.0
[2.76.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.76.0
[2.76.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.76.1
[2.77.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.77.0
[2.78.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.78.0
[2.78.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.78.1
[2.79.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.79.0
[2.80.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.80.0
[2.81.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.81.0
[2.82.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.82.0
[2.82.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.82.1
[2.83.0]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.83.0
[2.83.1]: https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.83.1
