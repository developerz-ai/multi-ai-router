# Unreleased

## Upgrade notes

- Two kinds of setting that used to be accepted now stop the boot, with the name and the reason: an optional `ADMIN_OIDC_*` line left without the rest of its block, and a duration too long for a timer.
- Alerts and dashboards: `router_quota_utilization` has a new `provider` label, and `model` on `router_requests_total` and `router_request_duration_seconds` is `other` for a name that no account declares or aliases, no upstream lists and none has answered for. `router_failovers_total` counts fewer events: only a move to another account.
- On a host sized for the old limit, check memory first: the bundled Compose file gives the router 3 GB.

## Tooling

- Claude trace supports paced PTY input with `--key-delay-ms` and reports request classes and body sizes.
- `router_quota_utilization` carries a `provider` label, so an alert can leave out or single out one kind of account without listing account ids. The metric is no longer keyed by `account_id` and `window` alone: a rule or join that matches on exactly those two labels has to aggregate the new one away.
- The test suite runs on parallel workers that take the next file when free, each with its own database, instead of two pre-split shards. CI's `test` job no longer waits for one overloaded shard. `ROUTER_TEST_SHARDS` is now `ROUTER_TEST_WORKERS`; the old name still works.
- `bun run lint` fails on warnings and runs shellcheck over every shell script in `bin/`.
- `bin/check` exits `75` when it could not grade the change (wrong Bun, no database, a database that refuses, a package registry that does not answer) and says why. Exit `1` now only means the change is red.
- `bun run typecheck` checks the test projects side by side, reports the errors of all of them in one run, and rechecks only what changed: about 3 seconds instead of 23 on a rerun.
- Cancelling `bin/test` or `bin/check` leaves nothing running: every worker, and whatever its tests started, is gone before the script exits. A single-file run uses the database `bin/test` checked.
- Twelve version overrides are gone from `package.json`. The packages that asked for them now resolve to fixed versions on their own.
- A test fails when code or a page cites a documentation section that no longer exists.
- The layout gate serves the console with the headers the router sends, so a page its content security policy would break fails in CI.

## Routing and recovery

- An account that starts answering `429` or `402` now leaves rotation on its first refusal. Before, it could keep receiving and failing requests until the next catalog refresh, up to about 30 seconds.
- Parallel requests that fail together now count as one backoff step. Before, ten `429`s arriving at once could park an account for minutes instead of seconds.
- A request that one account's API cannot express (for example `stop` sent to an OpenAI Responses account) now goes to another account that can take it. The `400` naming the field is returned only when no account can.
- A client that disconnects while its request is testing a recovering account no longer keeps that account out for 30 seconds: the next request may use it at once. If clients keep disconnecting without an answer, the wait grows up to `RECOVERY_COOLDOWN_MS`.
- A recovering account is no longer kept out by one hanging model. The router's own test request now starts with the model that last answered, moves to the next declared model after a failure, and stops within the time a client waits (30 seconds by default) instead of the full upstream timeout.
- A client waiting for a recovering account now takes over from the router's own test request and is served, where it used to wait and then get a `429`. The cut-short test shows as `gave_way` in the audit log.
- A rejected key, an empty balance or an account limit that the router's own test request finds just as a client asks for the account is recorded. It was dropped, and the client was sent to the dead account.
- One replica finishing its test of an account no longer releases another replica's test of the same account.
- An account that declares no models is reopened without waiting for client traffic once a model has answered on it.
- One model failing the router's test no longer lengthens the account's backoff while another declared model is untried; the third one to fail in a row counts against the account. A bad key, an empty balance or an account-wide limit still counts at once.
- The `upstream attempt failed` log line now carries the same attempt number as the usage row when a request walks several models.
- A rate limit, overload or other refusal that Codex sends inside a `200` stream with no `content-type` now moves the request to the next account. Before, the client got the error inside a `200`, even with a healthy account in scope.
- A client that hangs up, or an upstream that resets or goes idle, after the answer's last event no longer turns a finished answer into a failure. The usage row says `success`, the account takes no breaker failure, and no router error event follows `message_stop`, `[DONE]` or `response.incomplete`.
- Usage rows number a request's attempts from 1 upwards across every model a `free` request tries and across a chain run again after a recovery wait. The `attempts` in a broken stream's final event follows the same count.
- A request refused while it waits for a recovery permit, after another account already failed, now has a usage row for that refusal with the `429` the client got.
- `router_failovers_total` counts only a move to another account. Asking the same account again after a dropped connection or an overload was counted, and so was the router's own refusal after a failed attempt.
- A shutdown while a request waits between two attempts no longer writes a second usage row for the attempt that had already ended.
- A request that a shutdown or a leaving client ends between two attempts is no longer charged to the last account that failed: that attempt's usage row has no client status, and the request's own record names no account.
- A stream still open when the router shuts down ends with the documented `router_shutdown` error event. The connection was cut without a word.
- A shutdown records a `free` answer that a second or later model was still streaming. Its usage row was lost.
- An empty `200` body from an upstream is recorded as `upstream_error` / `upstream_protocol_error` instead of `success`.
- A provider's `502`, `503` or `504` that comes back within `ROUTING_GATEWAY_RETRY_WITHIN_MS` (new, default 3000) is now treated like a dropped connection. When no other account can be asked, the same account is asked once more before the client gets the error. `0` turns this off.
- A request that is retried on the same account after a dropped connection now counts as one failure for that account, not one per try.
- A retry on the same account goes to the account that just failed. After an overloaded account was waited for and then dropped its connection, the router could ask a different account again, even one that had just answered `402`. A connection dropped by the last account in the pool is also retried now when an earlier account was overloaded and `ROUTING_OVERLOAD_RETRIES` is used up or `0`.
- The router's own recovery probes resume after an upstream refused them. They stopped until a Re-check, a credential or status edit, or a restart; they now also resume when a client request has been served on the account, or when `supported_models` names a model that has not refused.
- A large request whose first `user` message comes late (a compacted or tool-only transcript) is read about three times faster: 3 ms instead of 10 ms for 640 KB.

## Providers

- Text a client wrote can no longer take an account out of rotation when a provider's error quotes it back. A quoted `it's credit balance is too low` was read as the provider's own words, and one request could mark every account it was tried on as out of credits until an operator stepped in. This covers every HTTP provider and Claude subscriptions on both transports.
- A prompt OpenRouter blocks no longer takes OpenRouter keys out of rotation. A guardrail block, a provider refusal or a content filter (`403`) is now the client's `400`, and every key keeps serving, also when the explanation mentions a key limit. A revoked or disabled key still leaves rotation: OpenRouter answers those with `401`.
- An Anthropic API key at its own spend limit now fails over. It cools until the date Anthropic states, and the request goes to the next key. Before, clients got Anthropic's `400` while the key stayed selected. The usage tier's monthly cap also waits for its stated date.
- A Gemini key with no prepaid credits left now shows as needing a top-up. Clients get `402` instead of a `429` with a one-second `Retry-After`. A project's monthly spending cap cools and is re-tested hourly.
- A model your OpenAI project or Groq organization has not enabled no longer parks the key. Only that model is held for the key; its other models keep serving, and another key is tried.
- An OpenRouter provider throttle that arrives inside a `200` holds that model only. Before, it cooled the whole OpenRouter account.
- A Cloudflare page in front of ChatGPT no longer asks for a new login. An HTML `403` on a request or a token refresh is retried as an outage; a real refusal from OpenAI still marks the account `needs_reauth`.
- An upstream's refusal that arrives inside a `200` on the choice (OpenRouter) keeps its meaning: a throttle is a `429` with a `Retry-After` and holds that model, a spent balance is a `402`, and a request that is too long is a `400` after one account. All were read as an outage and answered `503`. A chat client finds the error at the top of the body, where its SDK looks.

## Claude subscriptions

- A Claude `400` is read by its status, not by numbers in its text. An error naming `messages.401`, `messages.429` or `messages.529` in a long conversation used to park or cool every Claude account the request tried. The client now gets the `400` and every account stays in rotation, on fast mode and on the Agent SDK.
- An unknown request field named after one of Claude's own sentences, such as `credit balance is too low`, can no longer mark a Claude subscription as out of credits or logged out. Anthropic repeats the name in its `400` without quotes, and fast mode forwards such fields.
- A model name that reads like a Claude error, such as `prompt is too long`, is answered as a model the subscription does not serve.
- Fast mode tries the next Claude account when one does not serve the model. When none does, the client hears "the Claude subscription does not serve the requested model" as a `404`, instead of a reason the router does not recognize.
- A tool name with characters such as Chinese or emoji in the history works on fast mode. It failed with a `502` before anything was sent, and repeated requests cooled healthy accounts.
- Fast mode accepts Anthropic tools that have no `name`, such as `computer_toolset_20260801` and `mcp_toolset`. They were refused with a `400`.
- A non-streaming forced tool call that ends in a refusal or at `max_tokens` is returned as it is on fast mode. It was answered with a `502` after being sent to every account. This includes `json_object` on `/v1/chat/completions`.
- A non-streaming request that forces a tool Anthropic runs itself (web search, an MCP toolset) gets its answer on fast mode. It was refused as if no tool had been called, on every account, and ended in a `502`.
- Non-streaming fast-mode answers include `context_management`, as streaming ones already did.
- `bin/claude-trace` redacts every tool-input value by default. Values under keys such as `scope` or `status`, and numbers, were kept in the capture file.
- Claude subscriptions on the Agent SDK transport keep their session across tool calls. A tool turn that ended early lost its session, so the next round replayed the whole conversation on a cold prompt cache.
- Requests waiting for another turn to refresh a Claude subscription's token proceed as soon as the fresh token is on disk, also when it lands just before `CLAUDE_SDK_CREDENTIAL_REFRESH_WAIT_MS` runs out. They used to wait for that whole turn to finish, and after 20 seconds moved to another account or got a `503`.
- The first request into a Claude token refresh is no longer refused when it waited more than 20 seconds for a free slot.
- A Claude request that owned a token refresh and lost its Postgres connection while waiting for a slot now asks again before it starts. It went on as the owner, so two replicas could refresh one login and log the account out.
- Regenerating an earlier answer on a Claude subscription sends every message after the rewind point, not only the last one. After a client-side compaction, going back to an answer from before it starts a fresh session instead of rewinding to an unrelated answer.
- Integers above 2^53 in a tool call keep every digit on a Claude subscription, on the way to the client and when the client sends the call back in the history. They were rounded, which can name another record. Arguments reach the client byte for byte unless one had to be renamed.
- An image or document inside a tool result that a Claude subscription cannot receive is named in the prompt instead of disappearing.
- A Claude session copy that fails partway, for example on a full volume, no longer leaves its partial file behind.
- The deployment guide says how to recover a Claude subscription account that is refused because a killed router left its ownership markers behind.
- A non-streaming request that forces a tool call on a Claude subscription gets its answer and stop reason when the turn ended in `refusal`, `max_tokens`, `model_context_window_exceeded` or `pause_turn`. The Agent SDK transport used to retry it on every account and then answer `502`.
- A tool named like `constructor` or `toString` on a Claude subscription moves the request to an account that can carry it, and is the client's `400` when there is none. It was a `502` that named no cause.

## Translation

- An OpenAI-compatible upstream that breaks off and says so on the choice (`choices[].error` with `finish_reason: "error"`, as OpenRouter does inside a `200`) is now read as a failure. Before the first byte the request fails over; after it, the client gets the error instead of a cut answer that looks finished, and the attempt's row says `upstream_error`.
- A streamed `response_format` answer from an Anthropic-dialect account carries only the JSON in `delta.content`, as the non-streamed one always did. A sentence the model said before the answer (common for `json_object` on Claude subscriptions) used to be streamed in front of it, and an answer the upstream stated in one piece came back empty.
- A tool call that takes no arguments reaches OpenAI Chat and Responses clients as `"{}"`, streamed or not, instead of `""`, which is not JSON.
- A tool call that the token limit cut before its first argument no longer reaches an OpenAI Chat or Responses client with the arguments `{}`. From an Anthropic-dialect account it did, so a client that ran the call anyway ran it without its arguments. It now arrives with empty arguments beside `finish_reason: "length"` or `status: "incomplete"`.
- An answer cut by the token limit now marks what it left unfinished as `status: "incomplete"` for an OpenAI Responses client whose request was translated, streamed or not, and an unfinished call gets no `response.function_call_arguments.done`. Parallel calls from an OpenAI-compatible account are each judged by their own arguments; from an Anthropic-dialect account the last block is the unfinished one. The items said `completed`, so a client could run a call with half its arguments.
- `/v1/responses` accepts a function tool with `parameters: null` or `description: null`, and `/v1/chat/completions` accepts an assistant message with `tool_calls: null`, when the request is translated. OpenAI's own types allow all three; they were a `400`.
- A whole number too large for JavaScript (a 64-bit Discord, X or Snowflake id) that a model writes in a tool call keeps every digit when the answer is translated to or from the Anthropic dialect, however the model writes it (`9.007199254740993e15` too). It used to come back rounded.
- Tool-call arguments that an OpenAI-compatible upstream sends as a JSON object (Mistral's schema allows it) reach the client. They used to become an empty call.
- An Anthropic-dialect stream with more than one `message_delta` gives an OpenAI client one ending, with the stop reason and token counts the upstream stated last, instead of two finish chunks or a finish with the wrong reason.
- A client is told that an answer was cut off as soon as an Anthropic-dialect upstream ends the message without a stop reason, on `/v1/responses` too, and the usage row says so. It could wait for the connection to close, and the row could say `success`.
- `parallel_tool_calls` is no longer sent to an OpenAI upstream when none of the client's Anthropic tools could be translated. OpenAI refuses the field when no tools are sent.
- 64-bit integers in a tool call of the transcript, and in the non-streaming answer of a Claude subscription, keep every digit too.

## API edge

- A model name with non-ASCII characters no longer turns a served answer into a `500`. The answer arrives, its usage is recorded, and `x-router-served-model` carries the name percent-encoded, a literal `%` included, so `decodeURIComponent` gives it back. Plain names are unchanged.
- A request body over `MAX_REQUEST_BODY_BYTES` now gets the documented `413 request_too_large`, in the caller's dialect, with a request id, a usage row and a count in `router_requests_total`. Clients used to get an empty `413` with none of these.
- `GET /v1/models/:id` states the same context window as `GET /v1/models`: the smallest among the accounts behind the name, not the first account's.
- `GET /v1/models/<vendor>/<model>` works without encoding the slash. It answered `404` unless the slash was sent as `%2F`.
- Errors on `GET /v1/models` and `/v1/models/:id` use the Anthropic shape for `x-api-key` clients, as the successful answers already did.
- A request whose `model` is empty or holds a control character gets `400 invalid_request`. An empty name used to be sent upstream.
- `HEAD` requests now write their request log line. They left none.
- The `401` for a missing key names the headers to send instead of showing `[REDACTED]`.

## Usage and cost

- xAI and Gemini reasoning tokens are counted and priced as output. Both leave them out of `completion_tokens`, so usage, cost and the token counts a translated client reads were too low.
- Together's cached prompt tokens are read from the top-level `cached_tokens` some of its models use, and are priced at the cached rate instead of the full input rate.
- An upstream that answers `null` for its Anthropic cache counts no longer loses the whole usage sample: its input and output tokens are recorded.
- GPT-5.6 Sol is priced at $5 / $30 per MTok ($10 / $45 from 272K prompt tokens), now that OpenAI's $4 / $20 promotion has ended.
- `gpt-5.4-pro` and `gpt-5.5-pro` requests from 272K prompt tokens are priced at OpenAI's long-context rate, $60 / $270 per MTok.
- A usage range that ends exactly on midnight, such as the weekly report's own link, no longer charts an extra empty day.
- Usage breakdowns and the weekly report rank by all tokens, cache reads and writes included, so heavily cached models and keys no longer fall to the bottom or off the list.
- A weekly report scheduled late in the week keeps retrying Discord across Monday 00:00 UTC, and one Discord never accepts ends as `failed` with one alert instead of staying `pending`.

## Accounts and key vending

- Replacing a vend account's key now ends the leases on the old key and drops its rate-limit cooldown. An app still holding the old key gets `410 lease_expired` on its next report or renew and leases the new one; before, its late `invalid` or `exhausted` report parked the new key.
- Re-keying or re-enabling a vend account now sends `account.ready` to the apps watching the pool and writes the operator alert line.
- Re-check now on a vend account that is cooling down frees it at once; before, it answered `rechecked: true` and changed nothing.
- Saving a new key on a vend account no longer re-enables it when another tab disabled it at the same moment.
- An OAuth account that is enabled again gets its token refreshed before it expires, without waiting for a restart or a provider `401`. A re-check of an `exhausted` account also restarts a token refresh that had given up.
- Disabling and then enabling an account that never completed its sign-in no longer makes it `active`: it returns to `needs_reauth`. It was offered to requests with no login behind it.
- `GET /v1/pools/:pool/events` streams end when the router shuts down, so a deploy no longer waits the whole `SHUTDOWN_DRAIN_MS` on them. They also end when their router key is revoked, expired, no longer scoped to the pool, or cannot be verified.
- `HEAD /v1/pools/:pool/events` no longer leaves a subscription and a timer behind on each call.
- A reader of `GET /v1/pools/:pool/events` that falls behind gets each account's latest event, not every one between, so a stalled client no longer grows the router's memory.
- A NUL character in a lease's `pool` or a report's `detail` is refused with `400`, and in `/v1/pools/:pool/…` with `404`, before anything changes; before, it was a `500` after the report had already parked the account.
- `POST /v1/leases/:id/renew` with a body that is not JSON answers `400` instead of renewing at the default TTL.
- A lease renewed at the moment `lease_sweep` reached it stays held. The sweep released it with an end time in the future, so the app's next renew or report got `410`.
- An `exhausted` account that was re-tested, served for hours and ran out again waits its next re-test step from then; before, it was re-tested on the next tick.

## Security and sign-in

- A database error no longer puts the values its statement was bound to in the log or in GlitchTip. While Postgres was not answering, an OAuth `state` or an encrypted credential could appear there. The statement and the stack are still recorded.
- A failed statement captured outside a request, such as a boot whose database refuses, loses its bound values too.
- A crash is reported to GlitchTip by the router's own handlers only. The error tracker's listeners ran first, printed an unhandled rejection unredacted on stderr and sent part of a failed statement's values.
- A key revoked on another replica stops working there within `KEY_CACHE_TTL_SECONDS` even while someone sprays unknown keys. The spray could keep it working for `KEY_CACHE_STALE_ON_ERROR_SECONDS` more (15 minutes by default). Re-checks of verified keys now have their own `KEY_VERIFY_MAX_PENDING` ceiling.
- When Postgres does not answer, every admin route, the OIDC sign-in routes and `GET /api/admin/auth/methods` answer `503 admin_auth_unavailable` with `Retry-After` instead of a generic `500`. The OIDC callback answers its `503` page.
- The `model` label on `router_requests_total` and `router_request_duration_seconds` is the requested name only when an account declares or aliases it, its upstream lists it, or an upstream has answered for it since the replica started; otherwise it is `other`. On `router_tokens_total` and `router_cost_basis_total` the name appears from its first answered attempt. Invented names no longer add series on accounts that declare no models.
- Boot refuses when only an optional `ADMIN_OIDC_*` variable is set, such as a client secret with no issuer, and names what is missing. It used to read as "OIDC off". Remove leftover `ADMIN_OIDC_*` lines from a password-only install before upgrading.
- NVIDIA (`nvapi-…`) and Together (`tgp_v1_…`, `tgo_v1_…`) keys are removed from logs and error messages wherever they appear.
- The log redactor finds a key that follows a JSON or percent escape (`\n`, `\u0022`, `%22`), as in an upstream error quoted raw.
- The sign-in throttle and audit rows ignore the port some proxies append in `X-Forwarded-For`. Each new connection from one client used to get its own throttle budget.
- An ID token whose signature does not decode is refused with `401` instead of `503`.
- The console and the sign-in callback pages send a content security policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The console can no longer be framed by another site. API responses are unchanged.
- `bin/admin` writes an audit row for each change: `admin.password_set`, `admin.password_removed`, `admin.sessions_revoked`. A command that cannot write its row says so and exits `1`; a password change whose sign-out of old sessions failed still writes one.

## Operations

- A duration setting too long for a timer is refused at boot with the largest value it accepts. `OPENROUTER_PRICE_REFRESH_HOURS=1000` used to start and then read OpenRouter's price list in a tight loop (it now accepts up to 497); the same check now covers every setting that ends up in a timer, such as `SCHEDULER_TASK_MAX_RUN_MINUTES` and `CLAUDE_SDK_STREAM_IDLE_SECONDS`.
- The idle-account probe reaches every idle account. Each tick takes the next `IDLE_ACCOUNT_PROBE_BATCH_SIZE` accounts until all have had their turn, where it used to probe (and bill) the same oldest ones every time.
- A `/readyz` probe that times out while the database pool is busy no longer ends the queries around it. The one ahead of it could fail with `CONNECTION_DESTROYED`, the one behind it with `canceling statement due to user request`.
- The database pool runs one statement per connection. A short query no longer waits behind a slow one while another connection comes free.
- The router gives up on a database statement 5 s past `DB_STATEMENT_TIMEOUT_MS`, its wait for a free connection included, and closes a connection that never answered. After a database host vanishes without closing its connections, every query and `/readyz` recover within about 70 s at the defaults, whether or not anything polls `/readyz`.
- `DB_STATEMENT_TIMEOUT_MS` also bounds each statement of a usage summary, even when `SERVER_IDLE_TIMEOUT_SECONDS` is higher. Raise both to allow slower ones.
- A daily usage full scan that hits the statement timeout no longer stops the hourly usage registration. The task's run is recorded as failed and the scan is tried again after `USAGE_BACKFILL_FULL_SCAN_HOURS`.
- `claude subscription login renewal due` is logged once per subscription per day with more than one replica running, not once per replica.
- The bundled Compose file gives the router 3 GB instead of 2.5 GB. The old limit was below what ten concurrent Claude subprocesses, the default ceiling, can use.
- The docs say plainly how Claude subscriptions are served. Several pages still said requests never leave as HTTP and no token is read. Fast mode, the default, sends them directly to Anthropic with the account's own access token; both flags off keeps every request on the Agent SDK.
- Every environment variable has a row in the deployment reference. About fifty were missing. `.env.example` and the reference are now tested against the parser: names, defaults, and what `0` means.
- The observability page matches the router. It lists every scheduled task, audit event and `path` label, and no longer describes `GET /v1/usage/quota`, which never existed.
- `docs/free.md` lists free models in the order the router serves them. Ranks 9 to 15 differed.

## Console

- A card's overflow menu works with a mouse again. Pressing any item but the first (Edit, Disable, Delete, Revoke) closed the menu without running it.
- A dialog whose pool, key or member was deleted in another tab stays open and says why the change was refused. It closed silently, or turned into an empty New pool form.
- Keys: a logged-in Claude subscription and a keyless local endpoint now count as routable in a key's reach. Both read as "0 routable" before, and the form refused to save a key scoped to them.
- Keys: an existing key can be renamed or re-scoped while its accounts are cooling down, spent or gone; the form warns and saves. Only minting a key whose selection holds no account at all is blocked.
- Accounts: a Claude subscription's credential reads "logged in", "login lost" or "not connected". It read "not connected" even while it was serving.
- Accounts: the detail pane names the account's egress proxy, or says "direct".
- Accounts: the phone list's runway leaves leased (vend) keys out, as Overview does.
- Accounts and Keys: the request count is labelled "req / 7d", the week it covers. It said "req / day" beside a week's total. An account or key missing from a truncated breakdown shows a dash, not zero.
- Pools: a member's Re-check or Test now that fails says why, on the page and in the test dialog. Two members can be re-checked at once, each with its own spinner.
- Pools: the Edit pool form is usable on a phone, with weight and priority under the member's name. When the accounts list has not loaded, the form says so and no longer claims that no accounts exist.
- Console: Escape closes only the topmost dialog, so cancelling a confirm keeps the dialog or pane under it. Ctrl+K and Cmd+K on Accounts are the browser's again, and J and K do nothing while a dialog is open.
- Console: the account, pool and key forms stay open until their save settles, so a refused save always shows its reason.
- Console: a refused change to a key, pool or account refetches the list, so a row somebody else already deleted disappears without a reload.
- Keys: retyping part of an expiry date (31 Dec to 28 Feb) no longer empties the year and time in the box.
- Settings, prices: a rate typed with a decimal point is saved as typed. Typing 1.25 over an old rate could show and save 251. A comma (1,25) is refused with a message.
- Settings, prices: an edit made while a save is in flight is kept. The finished save threw it away before.
- Accounts and Keys: when the week's usage could not be read, or the breakdown was cut to its row limit, a row shows a dash. It showed zero requests before.
- Usage: a cost too small to print reads "<$0.0001" and a tiny share "<0.01%", so neither looks like zero.
- Usage: the line chart labels each day with the UTC day it counts. West of UTC it named the day before. A screen reader gets the chart's numbers as a table.
- Usage: an opened fold and the chosen breakdown stay as they are when the window or a filter changes.
- Usage: retyping part of a custom range date no longer empties the year and time.
- After signing in again in another tab, the first change made in the old tab goes through. It was refused with a CSRF error.
- When another operator signs in on a second tab, the first tab's console closes, says who is signed in now, and sends no further change until it is reloaded. Its open screens went on working under the new operator's session, and the audit log named the wrong person.
- A fault inside a screen is no longer reported as "the router could not be reached"; only a failed connection is.
- Settings, session: a session that is loading, or that could not be read, says so. It said "Not signed in" to a signed-in operator.
- Settings: a link to a section, such as /settings#audit-heading, scrolls to it.
- Accounts, Pools and Usage load about 27 kB (gzip) less, because the Zod library is no longer sent to the browser.
