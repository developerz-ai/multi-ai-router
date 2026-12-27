import {
  PG_MAX_BIND_PARAMETERS,
  USAGE_RECORD_BIND_PARAMETERS_PER_ROW,
  USAGE_RECORD_MAX_BATCH_ROWS,
} from "@multi-ai-router/db"
import { z } from "zod"

/**
 * The field vocabulary `env.ts` builds its schema from — what a value must *look like*, separate
 * from which variables exist and what they default to.
 *
 * The rule this file exists to make enforceable: **a numeric knob accepts `0` only where zero is
 * a setting an operator could mean.** Everywhere else `0` is a kill switch wearing a number's
 * clothes — the mechanism stops, nothing logs, traffic keeps flowing, and the only symptom is an
 * absence: no usage rows, no retention, no breaker, no cache. Those variables take
 * {@link atLeastOne} and boot refuses zero by name.
 *
 * {@link ZERO_IS_LEGAL} is the other half: the short list where zero *is* a setting, each with
 * what it means. A drift guard walks the schema and holds every numeric variable to one list or
 * the other, so the next knob added cannot default into being a silent kill switch.
 */

export const nonEmpty = z.string().min(1)

/** A name people read in a heading: one line, and short enough to be one. */
export const shortName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^\P{C}*$/u, "must be one line of plain text")

export const wholeNumber = z
  .string()
  .regex(/^\d+$/, "must be a whole number")
  .transform(Number)
  .refine(Number.isSafeInteger, "must be a finite safe integer")

/** For a ceiling where zero is not "unlimited" but "nothing ever runs". */
export const atLeastOne = wholeNumber.refine((v) => v >= 1, "must be at least 1")

/**
 * Rows per usage insert, bounded at both ends because both ends lose *all* usage data
 * silently while traffic keeps flowing.
 *
 * Above the ceiling, the batch outgrows Postgres' bind-parameter limit, so the server
 * rejects the statement — every flush, identically, forever — and the recorder never
 * re-queues a batch its writer refused (that would starve the queue behind it). At zero,
 * the drain takes nothing and the queue simply sheds until it overflows. Either way the
 * only symptom is an empty usage table, which is why this is a boot failure and not a
 * clamp: a router that quietly records nothing is worse than one that will not start.
 */
export const usageBatchSize = atLeastOne.refine(
  (v) => v <= USAGE_RECORD_MAX_BATCH_ROWS,
  `must be at most ${USAGE_RECORD_MAX_BATCH_ROWS}: Postgres binds at most ` +
    `${PG_MAX_BIND_PARAMETERS} parameters per statement and one usage row costs ` +
    `${USAGE_RECORD_BIND_PARAMETERS_PER_ROW} of them ` +
    `(${PG_MAX_BIND_PARAMETERS} / ${USAGE_RECORD_BIND_PARAMETERS_PER_ROW} = ` +
    `${USAGE_RECORD_MAX_BATCH_ROWS})`,
)

export const flag = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")

/** `Bun.serve` keeps `idleTimeout` in a single byte of seconds; this is that byte's ceiling. */
export const SERVER_IDLE_TIMEOUT_MAX_SECONDS = 255

/**
 * `Bun.serve`'s `idleTimeout`, in whole seconds. Refused above the byte rather than clamped or
 * wrapped: a wrapped value is a silent "reap every quiet stream after a few seconds", which is the
 * exact failure this knob exists to end, and a clamp would hide that the operator's number was
 * never the one in force.
 */
export const serverIdleTimeoutSeconds = wholeNumber.refine(
  (v) => v <= SERVER_IDLE_TIMEOUT_MAX_SECONDS,
  `must be at most ${SERVER_IDLE_TIMEOUT_MAX_SECONDS}: Bun stores the idle timeout in one byte of seconds`,
)

/** A share of something, written as a decimal in 0..1. */
export const fraction = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "must be a number")
  .transform(Number)
  .refine((v) => v >= 0 && v <= 1, "must be between 0 and 1")

/**
 * A comma-separated list of account (or router key) UUIDs. Blank entries are dropped and an empty list is valid,
 * but every nonblank entry must be a UUID: the catalog looks these up with an exact `Set.has`, so
 * a model-style glob would silently enable nothing.
 */
export const accountIdList = z
  .string()
  .transform(entriesOf)
  .refine(allUuids, "must be a comma-separated list of UUIDs (blank entries are ignored)")

/** {@link accountIdList}, or `*` alone for every router key. */
export const routerKeys = z
  .string()
  .transform((value) => (value.trim() === "*" ? "all" : entriesOf(value)))
  .refine(
    (keys) => keys === "all" || allUuids(keys),
    "must be * for every router key, or a comma-separated list of UUIDs (blank entries are ignored)",
  )

function entriesOf(value: string): readonly string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function allUuids(entries: readonly string[]): boolean {
  return entries.every((entry) => z.uuid().safeParse(entry).success)
}

/** A price in USD per million tokens, as OpenRouter's `max_price` states one: a plain decimal. */
export const usdPerMillionTokens = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "must be a non-negative decimal number (USD per million tokens)")
  .transform(Number)
  .refine(Number.isFinite, "must be a finite number")

/**
 * A comma-separated list of exact request paths. Each must start with `/`: a bare `healthz` would
 * silently match nothing, and a knob that silently does nothing is worse than one that fails boot.
 */
export const pathList = z
  .string()
  .transform((v) =>
    v
      .split(",")
      .map((path) => path.trim())
      .filter((path) => path.length > 0),
  )
  .refine(
    (paths) => paths.length > 0 && paths.every((path) => path.startsWith("/")),
    "must be a comma-separated list of paths, each starting with /",
  )

/**
 * A comma-separated list of model ids, each an exact id or a trailing-`*` prefix glob. Blank
 * entries are dropped; the whole thing may be empty (it then matches nothing). Non-numeric, so it
 * sits outside the `ZERO_IS_LEGAL` numeric-kill-switch guard entirely. Parsed to the raw list here;
 * the matcher it feeds is built once in composition (`routing/model-globs.ts`).
 */
export const modelGlobList = z.string().transform((v) =>
  v
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0),
)

export const absoluteUrl = z.string().refine((v) => URL.canParse(v), "must be an absolute URL")

/** Browser redirects and discovery cannot use an opaque URL or embed credentials. */
export const oidcUrl = z.string().refine((value) => {
  // Empty is handled by the all-or-nothing OIDC block, including local-only installs.
  if (value === "") return true
  const url = URL.parse(value)
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  )
}, "must be an absolute HTTP(S) URL without credentials or a fragment")

export const oidcScopes = z
  .string()
  .refine((value) => value.split(/\s+/u).includes("openid"), "must include the openid scope")

const ENCRYPTION_KEY_BYTES = 32
const BASE64_SHAPE = /^[A-Za-z0-9+/_-]+={0,2}$/

/** Decodes a base64 (or base64url) `ENCRYPTION_KEY`, or null when it is not 32 bytes. */
export function decodeEncryptionKey(value: string): Uint8Array | null {
  const normalized = value.trim()
  if (normalized.length === 0 || !BASE64_SHAPE.test(normalized)) return null
  const bytes = Buffer.from(normalized, "base64")
  return bytes.byteLength === ENCRYPTION_KEY_BYTES ? new Uint8Array(bytes) : null
}

export const encryptionKey = z
  .string()
  .refine(
    (v) => decodeEncryptionKey(v) !== null,
    `must decode to ${ENCRYPTION_KEY_BYTES} bytes — generate with: openssl rand -base64 32`,
  )

/**
 * The numeric variables where `0` is a setting rather than an off switch, and what it means.
 *
 * Every one of these is a *bound on something optional* — a wait, a cooldown, a negative cache,
 * a spread. Removing the bound leaves the router doing its job, just without that particular
 * courtesy, and the effect is visible in behaviour an operator can see. That is the whole test
 * for membership: with the knob at zero, does the router still route, record, expire and
 * recover? If the answer is no for any of them, the variable belongs on `atLeastOne` instead.
 *
 * Held to the schema by the drift guard in `test/unit/env.test.ts`, which walks every numeric
 * field and demands that anything absent here refuses `0` at boot.
 */
export const ZERO_IS_LEGAL: ReadonlyMap<string, string> = new Map([
  ["PORT", "let the kernel pick an ephemeral port; the boot log names the one it bound"],
  [
    "OPENROUTER_MAX_PRICE_PROMPT",
    "the capped router keys reach only OpenRouter endpoints whose prompt tokens are free",
  ],
  [
    "OPENROUTER_MAX_PRICE_COMPLETION",
    "the capped router keys reach only OpenRouter endpoints whose completion tokens are free",
  ],
  [
    "VEND_REFILL_MIN_BALANCE",
    "call an exhausted vend account refilled once its balance is above zero",
  ],
  [
    "ROUTING_MODEL_THROTTLE_WAIT_MS",
    "answer a 429 that held a model off its only account at once instead of waiting the hold out",
  ],
  [
    "ROUTING_OVERLOAD_RETRIES",
    "answer an all-overloaded chain at once with 503 + Retry-After instead of asking again",
  ],
  [
    "ROUTING_CONNECTION_RETRIES",
    "answer a chain that ended on a dropped connection at once instead of asking that account again",
  ],
  [
    "ROUTING_GATEWAY_RETRY_WITHIN_MS",
    "never read a gateway's own 502, 503 or 504 as a dropped connection, however fast it came",
  ],
  ["TRANSLATION_REUSE_MAX_BYTES", "translate every turn's whole transcript again, keeping none"],
  ["SHUTDOWN_DRAIN_MS", "close in-flight responses immediately instead of waiting for them"],
  [
    "SHUTDOWN_READY_GRACE_MS",
    "close the listener as soon as /readyz starts refusing, without waiting for a load balancer to notice",
  ],
  [
    "SERVER_IDLE_TIMEOUT_SECONDS",
    "never close a connection for inactivity — the client heartbeat and the upstream idle guard " +
      "are then the only clocks on a stream",
  ],
  // postgres.js treats a falsy timer interval as one that never fires (`src/connection.js#timer`),
  // so zero on either of these reads as *never*, not *at once*. Both leave the router routing,
  // recording and recovering — they only give up a courtesy the pool does for long-lived processes.
  ["DB_POOL_IDLE_TIMEOUT_SECONDS", "keep an idle connection open forever instead of closing it"],
  ["DB_POOL_MAX_LIFETIME_SECONDS", "never recycle a pooled connection on age"],
  [
    "DB_POOL_CLOSE_TIMEOUT_SECONDS",
    "destroy the pool at shutdown instead of waiting for in-flight queries",
  ],
  [
    "CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS",
    "guard the refresh window with no lead time — one subprocess at a time only once the access " +
      "token has actually expired, rather than from a margin before it",
  ],
  ["ACCOUNT_RECHECK_COOLDOWN_SECONDS", "no cooldown between manual Re-check now probes"],
  ["ACCOUNT_TEST_NOW_COOLDOWN_SECONDS", "no cooldown between manual Test now presses"],
  ["KEY_CACHE_NEGATIVE_TTL_SECONDS", "do not cache a failed key lookup at all"],
  [
    "KEY_CACHE_STALE_ON_ERROR_SECONDS",
    "never serve an expired key on a store failure — the request gets 503 + Retry-After instead",
  ],
  ["DB_STATEMENT_TIMEOUT_MS", "let a statement run for as long as it takes (Postgres' own off)"],
  [
    "ACCOUNT_LAST_USED_STAMP_INTERVAL_SECONDS",
    "stamp an account's last-used time on every request that reaches it",
  ],
  ["DB_LOCK_TIMEOUT_MS", "wait for a lock for as long as it takes (Postgres' own off)"],
  [
    "DB_IDLE_IN_TRANSACTION_TIMEOUT_MS",
    "never end a session left idle inside a transaction (Postgres' own off)",
  ],
  [
    "MODEL_CATALOG_REFRESH_STARTUP_DELAY_SECONDS",
    "list every account's models at boot instead of after a delay",
  ],
  [
    "MODEL_DISCOVERY_TRIES_PER_DAY",
    "send no request to find a new model — one a client already used is still listed",
  ],
  ["SESSION_CACHE_NEGATIVE_TTL_SECONDS", "do not cache an absent session binding at all"],
  ["SCHEDULER_JITTER_FRACTION", "run every task exactly on its interval, unspread"],
  [
    "ADMIN_SESSION_TOUCH_INTERVAL_SECONDS",
    "persist a session slide on every authenticated request",
  ],
  [
    "ADMIN_CREDENTIAL_METADATA_TTL_SECONDS",
    "re-read a subscription's credential file on every admin accounts read",
  ],
  ["CLAUDE_SDK_USAGE_GAUGE_MIN_INTERVAL_SECONDS", "ask the usage gauge on every subscription turn"],
  ["USAGE_REPORT_HOUR_UTC", "generate the weekly report at midnight UTC on its weekday"],
  ["HEALTH_CLI_PROBE_CACHE_MS", "resolve the claude binary on every /readyz poll"],
  ["USAGE_SUMMARY_CACHE_SECONDS", "read every usage summary from Postgres, uncached"],
  [
    "RECOVERY_PROBE_WAIT_MS",
    "never ride a recovery probe already on the wire — the request wait alone decides",
  ],
  [
    "RECOVERY_REQUEST_WAIT_MS",
    "never hold a request for a recovery permit — the router's own recovery hold answers 429 at once",
  ],
])
